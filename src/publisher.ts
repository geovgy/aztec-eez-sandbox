import type { BatchLeg } from './custom.ts';
import type { TreeCall } from './call-tree.ts';
import { rowHashes } from './replies.ts';
import { matchesRouterLog } from './custom-codec.ts';
import { encodeFunctionData, multicall3Abi } from 'viem';
import { read, has, save, artifact } from './state.ts';
import { ethereum, signer, multicall, nativeABI, signedBatchCalldata, signedBundleCalldata, settlementABI } from './ethereum.ts';
import { mockEpochProof } from './mock-epoch-proof.ts';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import type { ViemCommitteeAttestations } from '@aztec-labs/ethereum/contracts/committee-attestations';
import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';

import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import type { Address, Hex } from 'viem';

const routerTag = 0x45455a02n;
const staticRouterTag = 0x45455a03n;
const beginTag = 0x45455a10n;
const finishTag = 0x45455a11n;
const treeTag = 0x45455a12n;
const tag = 0x45455an;
type Row = { id: Hex; fromEthereum: boolean; result: number; isStatic: boolean; customFields?: bigint[];
  aztecTx: Hex; hash: TxHash; scope?: 'begin' | 'finish' | 'missing'; sender?: Hex;
  tree?: { index: number; identity: bigint; result: bigint } };
type MandatoryCall = { target: Address; allowFailure: false; callData: Hex };
const prepared = new WeakMap<Checkpoint, {
  proof: Awaited<ReturnType<typeof mockEpochProof>>;
  settlement?: MandatoryCall;
}>();
function entries(checkpoint: Checkpoint): Row[] {
  const router = has('custom') ? read('custom').router : undefined;
  const sourceRouter = has('source-router') ? read('source-router').router : undefined;
  const noir = has('deployment') ? read('deployment').noir : undefined;
  return checkpoint.blocks.flatMap((block) =>
    block.body.txEffects.flatMap((effect) => {
      const base = { aztecTx: effect.txHash.toString(), hash: effect.txHash, fromEthereum: false, result: 0, isStatic: false };
      const rows: Row[] = effect.publicLogs.flatMap((log): Row[] => {
        const kind = log.fields[0]?.toBigInt();
        const address = log.contractAddress.toString();
        if ((kind === beginTag || kind === finishTag) && address === sourceRouter) {
          return [{ ...base, id: log.fields[1].toString(), sender: log.fields[2].toString(), scope: kind === beginTag ? 'begin' : 'finish' }];
        }
        if (kind === treeTag && address === sourceRouter) {
          return [{ ...base, id: log.fields[1].toString(), tree: { index: Number(log.fields[2].toBigInt()),
            identity: log.fields[3].toBigInt(), result: log.fields[4].toBigInt() } }];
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

// The native publisher's simulation may remove failing requests. It only sees ONE proposal
// here, whose strict inner multicall retains the original blob sidecar.
export async function prepareProposal(checkpoint: Checkpoint, blockSource: L2BlockSource, epoch: EpochNumber) {
  const [proof, settlement] = await Promise.all([
    mockEpochProof(checkpoint, blockSource, epoch),
    prepareSettlement(checkpoint),
  ]);
  prepared.set(checkpoint, { proof, settlement });
}

async function prepareSettlement(checkpoint: Checkpoint): Promise<MandatoryCall | undefined> {
  const all = entries(checkpoint);
  if (!all.length) {
    if (!has('deployment')) return;
    const { registry, settlement } = read('deployment');
    const rpc = ethereum();
    // The registry can start behind the native tip if a developer transacts during deployment.
    const [, previousRoot] = await rpc.readContract({
      address: registry, abi: artifact('EEZ').abi, functionName: 'rollups', args: [1n],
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
    ? submitted && intent?.route && matchesRouterLog(customFields, intent.route)
    : !intent?.route;
  const singleMatches = intent && !intent.calls && !intent.tree && rows.length === 1 && routeMatches &&
    firstDirection === intent.fromEthereum && isStatic === (intent.isStatic ?? false) &&
    result === intent.result && (firstDirection || !intent.failAfterReturn);
  const batchMatches = submitted && intent?.calls?.length === rows.length &&
    rows.every((row, i) => {
      const leg: BatchLeg = intent.calls[i];
      return row.id === id && row.aztecTx === aztecTx && row.fromEthereum === intent.fromEthereum &&
        row.isStatic === leg.isStatic && row.customFields && matchesRouterLog(row.customFields, leg.route);
    });
  const expected = submitted && scopeMatches && intent?.tree?.length === rows.length
    ? await Promise.all((intent.tree as TreeCall[]).map(rowHashes)) : undefined;
  const byIndex = [...rows].sort((a, b) => (a.tree?.index ?? 0) - (b.tree?.index ?? 0));
  const treeMatches = expected && byIndex.every((row, i) => row.id === id && row.aztecTx === aztecTx &&
    row.tree?.index === i + 1 && row.tree.identity === expected[i].identity.toBigInt() &&
    row.tree.result === expected[i].resultHash.toBigInt());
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
        args: [1n],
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
    if (treeMatches) {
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
  if (!proposal) throw Error('Missing prepared mock epoch proof for checkpoint ' + checkpoint.number);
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

export async function discard(
  checkpoint: Checkpoint,
  p2p: { handleFailedExecution(hashes: TxHash[]): Promise<unknown> },
) {
  const seen = new Set<string>();
  for (const row of entries(checkpoint)) {
    if (seen.has(row.aztecTx + row.id)) continue;
    seen.add(row.aztecTx + row.id);
    const d = read('deployment');
    const tracked = has('submitted-' + row.id) && read('submitted-' + row.id).aztecTx === row.aztecTx;
    if (
      (!row.scope || tracked) && await ethereum().readContract({
        address: d.settlement,
        abi: settlementABI(),
        functionName: 'completed',
        args: [row.id],
      })
    ) {
      // The archiver can recover a mined transaction after a lost publisher receipt.
      continue;
    }
    await p2p.handleFailedExecution([row.hash]);
    if (row.scope && !tracked) continue;
    save('failed-' + row.id, {
      id: row.id,
      aztecTx: row.aztecTx,
      reason: has('bundle-error-' + row.id) ? read('bundle-error-' + row.id).reason : 'Joint checkpoint proposal rejected',
    });
  }
}
