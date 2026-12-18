import { isDeepStrictEqual } from 'node:util';
import { jointPlan, jointCommitment, jointConfig, jointTree } from './joint-tree.ts';
import type { BatchLeg } from './custom.ts';
import type { TreeCall } from './call-tree.ts';
import { matchesSchedule } from './gas.ts';
import { verifiedCandidateTrace } from './avm-trace.ts';
import { matchesRouterLog } from './custom-codec.ts';
import { encodeFunctionData, multicall3Abi } from 'viem';
import { read, has, save, shared, artifact, rollupId } from './state.ts';
import { ethereum, signer, multicall, nativeABI, signedBatchCalldata, signedBundleCalldata, settlementABI } from './ethereum.ts';
import type { ProofContext, proveCheckpoint } from './epoch-prover.ts';
import { proofMode } from './proof-config.ts';
import { withL1Lock } from './l1-bundle.ts';
import { mockEpochProof } from './mock-epoch-proof.ts';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import type { ViemCommitteeAttestations } from '@aztec-labs/ethereum/contracts/committee-attestations';
import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';

import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import type { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';
import type { Address, Hex } from 'viem';

const routerTag = 0x45455a02n;
const staticRouterTag = 0x45455a03n;
const beginTag = 0x45455a10n;
const finishTag = 0x45455a11n;
const tag = 0x45455an;
type Row = { id: Hex; fromEthereum: boolean; result: number; isStatic: boolean; customFields?: bigint[];
  aztecTx: Hex; hash: TxHash; effect: TxEffect; scope?: 'begin' | 'finish' | 'missing'; sender?: Hex };
type MandatoryCall = { target: Address; allowFailure: false; callData: Hex };
const prepared = new WeakMap<Checkpoint, {
  proof: Awaited<ReturnType<typeof mockEpochProof | typeof proveCheckpoint>>;
  settlement?: MandatoryCall;
}>();
function entries(checkpoint: Checkpoint): Row[] {
  const router = has('custom') ? read('custom').router : undefined;
  const sourceRouter = has('source-router') ? read('source-router').router : undefined;
  const noir = has('deployment') ? read('deployment').noir : undefined;
  return checkpoint.blocks.flatMap((block) =>
    block.body.txEffects.flatMap((effect) => {
      const base = { aztecTx: effect.txHash.toString(), hash: effect.txHash, effect, fromEthereum: false, result: 0, isStatic: false };
      const rows: Row[] = effect.publicLogs.flatMap((log): Row[] => {
        const kind = log.fields[0]?.toBigInt();
        const address = log.contractAddress.toString();
        if ((kind === beginTag || kind === finishTag) && address === sourceRouter) {
          return [{ ...base, id: log.fields[1].toString(), sender: log.fields[2].toString(), scope: kind === beginTag ? 'begin' : 'finish' }];
        }
        if ((kind === routerTag || kind === staticRouterTag) && (address === router || address === sourceRouter)) {
          return [{ ...base, id: log.fields[1].toString(), fromEthereum: log.fields[2].toBigInt() === 1n,
            isStatic: kind === staticRouterTag, customFields: log.fields.slice(3).map(f => f.toBigInt()) }];
        }
        if (kind !== tag) return [];
        if (!noir) throw Error('EEZ application emitted a call before deployment registration');
        if (address !== noir) return [];
        return [{ ...base, id: log.fields[1].toString(), fromEthereum: log.fields[2].toBigInt() === 1n,
          result: Number(log.fields[3].toBigInt()) }];
      });
      // A reverted app may erase every public log. Don't finalize its fee or
      // checkpoint as an unrelated local transaction.
      const outbox = 'direct-aztec-' + base.aztecTx;
      if (has(outbox) && !rows.some(row => row.scope === 'begin')) {
        rows.unshift({ ...base, id: read(outbox).id, scope: 'missing' });
      }
      const inbound = 'composed-inbound-' + base.aztecTx;
      if (has(inbound) && !rows.some(row => row.scope === 'begin')) {
        rows.unshift({ ...base, id: read(inbound).id, scope: 'missing' });
      }
      return rows;
    }),
  );
}

function jointGuard(checkpoint: Checkpoint) {
  const row = entries(checkpoint)[0];
  if (!row || !has('intent-' + row.id) || !read('intent-' + row.id).joint ||
      !has('submitted-' + row.id) || read('submitted-' + row.id).aztecTx !== row.aztecTx) return;
  return () => shared(() => {
    const result = 'joint-result-' + row.id;
    if (has(result)) throw Error(read(result).reason ?? 'Joint operation already completed');
    if (Date.now() >= read('joint-window-' + row.id).deadline) throw Error('Joint publication deadline expired');
  });
}

// The native publisher's simulation may remove failing requests. It only sees ONE proposal
// here, whose strict inner multicall retains the original blob sidecar.
type Pool = { handleFailedExecution(hashes: TxHash[]): Promise<unknown> };
export async function prepareProposal(checkpoint: Checkpoint, blockSource: L2BlockSource, epoch: EpochNumber,
  context: ProofContext, pool: Pool) {
  try {
    const proof = proofMode() === 'mock'
      ? await mockEpochProof(checkpoint, blockSource, epoch)
      : await (await import('./epoch-prover.ts')).proveCheckpoint(checkpoint, blockSource, epoch, context, jointGuard(checkpoint));
    const settlement = await prepareSettlement(checkpoint);
    prepared.set(checkpoint, { proof, settlement });
    return true;
  } catch (error) {
    // Nothing has been optimistically inserted yet. Never retry proof
    // failures using the development verifier or publish a bare proposal.
    console.error('EEZ rejected unpublished checkpoint', error);
    const reason = error instanceof Error ? error.message : String(error);
    save('rejected-' + checkpoint.archive.root.toString(), { reason, checkpoint: checkpoint.number });
    let rows: Row[] = [];
    try {
      rows = entries(checkpoint);
    } catch (decodeError) {
      console.error('Invalid EEZ checkpoint logs', decodeError);
    }
    if (rows.length) {
      for (const row of rows) save('bundle-error-' + row.id, { reason });
      await discard(checkpoint, pool, rows);
    } else {
      await dropUnpublished(checkpoint, pool);
    }
    return false;
  }
}

async function prepareSettlement(checkpoint: Checkpoint): Promise<MandatoryCall | undefined> {
  const all = entries(checkpoint);
  if (!all.length) {
    if (!has('deployment')) return;
    const { registry, settlement } = read('deployment');
    const rpc = ethereum();
    // The registry can start behind the native tip if a developer transacts during deployment.
    const [, previousRoot] = await rpc.readContract({
      address: registry, abi: artifact('EEZ').abi, functionName: 'rollups', args: [rollupId()],
    });
    const args = [BigInt(checkpoint.number), previousRoot, checkpoint.archive.root.toString()] as const;
    const abi = settlementABI();
    const digest = await rpc.readContract({ address: settlement, abi, functionName: 'nativeProofDigest', args });
    const proof = await signer.sign({ hash: digest });
    return {
      target: settlement, allowFailure: false,
      callData: encodeFunctionData({ abi, functionName: 'syncNative', args: [...args, proof] }),
    };
  }
  const { id, aztecTx } = all[0];
  const rows = all.filter(row => !row.scope);
  const { fromEthereum: firstDirection, result, customFields, isStatic } = rows[0] ?? all[0];
  const intent = has('intent-' + id) ? read('intent-' + id) : undefined;
  const d = read('deployment');
  const rpc = ethereum();
  let settlementData: Hex = '0x';
  let settlementTarget = d.settlement;
  const submitted = has('submitted-' + id) && read('submitted-' + id).aztecTx === aztecTx;
  const hasScope = all.length !== rows.length;
  const first = all[0], last = all.at(-1);
  const scopeMatches = intent?.tree
    ? all.length === rows.length + 2 && first.scope === 'begin' && last?.scope === 'finish' &&
      last.id === id && last.aztecTx === aztecTx && last.sender === first.sender &&
      (!intent.directAztecSender || first.sender === intent.directAztecSender)
    : !hasScope;
  const routeMatches = customFields
    ? submitted && intent?.route && matchesRouterLog(customFields, intent.route, firstDirection)
    : !intent?.route;
  const singleMatches = intent && !intent.calls && !intent.tree && rows.length === 1 && routeMatches &&
    firstDirection === intent.fromEthereum && isStatic === (intent.isStatic ?? false) &&
    result === intent.result && (firstDirection || !intent.failAfterReturn);
  const batchMatches = submitted && intent?.calls?.length === rows.length &&
    rows.every((row, i) => {
      const leg: BatchLeg = intent.calls[i];
      return row.id === id && row.aztecTx === aztecTx && row.fromEthereum === intent.fromEthereum &&
        row.isStatic === leg.isStatic && row.customFields && matchesRouterLog(row.customFields, leg.route, row.fromEthereum);
    });
  const tree = intent?.tree as TreeCall[] | undefined;
  const treeMatches = tree && submitted && scopeMatches && rows.length === 0 && verifiedCandidateTrace(first.effect, tree);
  if (intent?.joint && submitted && !treeMatches) {
    save('bundle-error-' + id, { reason: 'Aztec joint trace mismatch on rollup ' + rollupId() });
  }
  if (scopeMatches && (singleMatches || batchMatches || treeMatches) && !has('failed-' + id)) {
    const [parentArchive, [, previousEEZRoot]] = await Promise.all([
      rpc.readContract({
        address: d.native,
        abi: nativeABI,
        functionName: 'archiveAt',
        args: [BigInt(checkpoint.number) - 1n],
      }),
      rpc.readContract({
        address: d.registry,
        abi: artifact('EEZ').abi,
        functionName: 'rollups',
        args: [rollupId()],
      }),
    ]);
    const op = {
      id,
      fromEthereum: !!intent.fromEthereum,
      result,
      aztecTx,
      checkpoint: BigInt(checkpoint.number),
      archive: checkpoint.archive.root.toString(),
      previousEEZRoot,
      parentArchive,
      failAfterReturn: intent.failAfterReturn,
    };
    const contract = {
      address: d.settlement,
      abi: settlementABI(),
    } as const;
    if (treeMatches && intent.joint) {
      const plan = jointPlan(id);
      const local = Number(rollupId());
      const expectedSender = plan.origin === local ? plan.sender : intent.bundleSender;
      if (jointCommitment(plan) !== intent.joint || first.sender !== expectedSender ||
          !isDeepStrictEqual(tree, jointTree(plan, local))) throw Error('Joint projection does not match the candidate');
      settlementTarget = jointConfig().joint;
      settlementData = encodeFunctionData({ abi: artifact('JointSettlement').abi, functionName: 'prepare',
        args: [id, { rollupId: rollupId(), checkpoint: op.checkpoint, aztecTx, previous: parentArchive, archive: op.archive }] });
    } else if (treeMatches) {
      if (!matchesSchedule(intent.request.gas, tree)) throw Error('Delivery gas disagrees with the requested schedule');
      settlementTarget = d.bundlePoster;
      settlementData = await signedBundleCalldata(op, intent.tree, intent.bundleSender ?? intent.directAztecSender,
        intent.outer, intent.request.data);
    } else if (batchMatches) {
      settlementData = await signedBatchCalldata(op, intent.calls, intent.userSignature, intent.outer);
    } else {
      const digest = intent.route
        ? await rpc.readContract({ ...contract, functionName: isStatic ? 'staticCallProofDigest' : 'customProofDigest', args: [op, intent.route] })
        : await rpc.readContract({ ...contract, functionName: 'proofDigest', args: [op] });
      const proof = await signer.sign({ hash: digest });
      settlementData = isStatic ? encodeFunctionData({
        abi: settlementABI(),
        functionName: 'settleStaticCall',
        args: [op, intent.route, proof],
      }) : intent.route ? encodeFunctionData({
        abi: settlementABI(),
        functionName: 'settleCustom',
        args: [op, intent.route, proof, intent.userSignature],
      }) : encodeFunctionData({
        abi: settlementABI(),
        functionName: 'settle',
        args: [op, proof, intent.userSignature],
      });
    }
  }
  if (!hasScope || submitted) {
    save('attempt-' + id, { id, aztecTx, checkpoint: checkpoint.number, archive: checkpoint.archive.root.toString() });
  }
  return {
    target: settlementTarget,
    allowFailure: false,
    callData: settlementData,
  };
}

export function wrapProposal(
  checkpoint: Checkpoint,
  nativeCall: { to: Address; data: Hex },
  attestations: ViemCommitteeAttestations,
) {
  const proposal = prepared.get(checkpoint);
  if (!proposal) throw Error('Missing prepared epoch proof for checkpoint ' + checkpoint.number);
  const proofData = encodeFunctionData({
    abi: RollupAbi, functionName: 'submitEpochRootProof', args: [{ ...proposal.proof, attestations }],
  });
  return {
    to: multicall,
    data: encodeFunctionData({
      abi: multicall3Abi,
      functionName: 'aggregate3',
      args: [
        [
          {
            target: nativeCall.to,
            allowFailure: false,
            callData: nativeCall.data,
          },
          { target: nativeCall.to, allowFailure: false, callData: proofData },
          ...(proposal.settlement ? [proposal.settlement] : []),
        ],
      ],
    }),
  };
}

function dropUnpublished(checkpoint: Checkpoint, pool: Pool) {
  return pool.handleFailedExecution(checkpoint.blocks.flatMap(block => block.body.txEffects.map(tx => tx.txHash)));
}

export async function discard(checkpoint: Checkpoint, p2p: Pool, rows = entries(checkpoint)) {
  // Ordinary transactions, including the very first deployment, have no
  // EEZ logs. Do not rebuild a rejected native proof with a fresh deadline.
  // Check the committed tip before dropping a tx if an RPC response was lost.
  if (!rows.length && proofMode() !== 'mock') {
    const archive = checkpoint.archive.root.toString();
    const confirmed = await withL1Lock(async () => {
      const native = { address: read('network').native, abi: RollupAbi };
      const number = BigInt(checkpoint.number);
      const rpc = ethereum();
      return await rpc.readContract({ ...native, functionName: 'getProvenCheckpointNumber' }) >= number &&
        await rpc.readContract({ ...native, functionName: 'archiveAt', args: [number] }) === archive;
    });
    if (!confirmed) {
      save('rejected-' + archive, { reason: 'Native proof publication rejected', checkpoint: checkpoint.number });
      await dropUnpublished(checkpoint, p2p);
    }
    return;
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.aztecTx + row.id)) continue;
    seen.add(row.aztecTx + row.id);
    const d = read('deployment');
    const tracked = has('submitted-' + row.id) && read('submitted-' + row.id).aztecTx === row.aztecTx;
    if (tracked && has('intent-' + row.id) && read('intent-' + row.id).joint) {
      const { abortJoint } = await import('./joint-publisher.ts');
      const result = await abortJoint(row.id, has('bundle-error-' + row.id)
        ? read('bundle-error-' + row.id).reason : 'Native proposal rejected on rollup ' + rollupId());
      if (result?.status === 'settled') continue;
    }
    if (
      (!row.scope || tracked) && await withL1Lock(() => ethereum().readContract({
        address: d.settlement,
        abi: settlementABI(),
        functionName: 'completed',
        args: [row.id],
      }))
    ) {
      // The archiver can recover a mined transaction after a lost publisher receipt.
      continue;
    }
    await p2p.handleFailedExecution([row.hash]);
    if (row.scope && !tracked) continue;
    save('failed-' + row.id, {
      id: row.id,
      aztecTx: row.aztecTx,
      reason: has('bundle-error-' + row.id) ? read('bundle-error-' + row.id).reason : 'Native checkpoint proposal rejected',
    });
  }
}
