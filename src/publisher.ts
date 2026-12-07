import type { BatchLeg } from './custom.ts';
import { matchesRouterLog } from './custom-codec.ts';
import { encodeFunctionData, multicall3Abi } from 'viem';
import { read, has, save, artifact } from './state.ts';
import { ethereum, signer, multicall, nativeABI, signedBatchCalldata, settlementABI } from './ethereum.ts';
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
const tag = 0x45455an;
type MandatoryCall = { target: Address; allowFailure: false; callData: Hex };
const prepared = new WeakMap<Checkpoint, {
  proof: Awaited<ReturnType<typeof mockEpochProof>>;
  settlement?: MandatoryCall;
}>();
function entries(checkpoint: Checkpoint) {
  const router = has('custom') ? read('custom').router : undefined;
  const sourceRouter = has('source-router') ? read('source-router').router : undefined;
  const noir = has('deployment') ? read('deployment').noir : undefined;
  return checkpoint.blocks.flatMap((block) =>
    block.body.txEffects.flatMap((effect) =>
      effect.publicLogs
        .filter((log) => {
          if ([routerTag, staticRouterTag].includes(log.fields[0]?.toBigInt()))
            return [router, sourceRouter].includes(log.contractAddress.toString());
          if (log.fields[0]?.toBigInt() !== tag) return false;
          if (!noir)
            throw Error(
              'EEZ application emitted a call before deployment registration',
            );
          return log.contractAddress.toString() === noir;
        })
        .map((log) => ({
          id: log.fields[1].toString(),
          fromEthereum: log.fields[2].toBigInt() === 1n,
          result: log.fields[0].toBigInt() === tag ? Number(log.fields[3].toBigInt()) : 0,
          isStatic: log.fields[0].toBigInt() === staticRouterTag,
          customFields: log.fields[0].toBigInt() === tag ? undefined : log.fields.slice(3).map(f => f.toBigInt()),
          aztecTx: effect.txHash.toString(),
          hash: effect.txHash,
        })),
    ),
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
  const rows = entries(checkpoint);
  if (!rows.length) {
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
  const { id, fromEthereum, result, aztecTx, customFields, isStatic } = rows[0];
  const intent = has('intent-' + id) ? read('intent-' + id) : undefined;
  const d = read('deployment');
  const rpc = ethereum();
  let settlementData: Hex = '0x';
  const submitted = has('submitted-' + id) && read('submitted-' + id).aztecTx === aztecTx;
  const routeMatches = customFields
    ? submitted && intent?.route && matchesRouterLog(customFields, intent.route)
    : !intent?.route;
  const singleMatches = intent && !intent.calls && rows.length === 1 && routeMatches &&
    fromEthereum === intent.fromEthereum && isStatic === (intent.isStatic ?? false) &&
    result === intent.result && (fromEthereum || !intent.failAfterReturn);
  const batchMatches = submitted && intent?.calls?.length === rows.length &&
    rows.every((row, i) => {
      const leg: BatchLeg = intent.calls[i];
      return row.id === id && row.aztecTx === aztecTx && row.fromEthereum === intent.fromEthereum &&
        row.isStatic === leg.isStatic && row.customFields && matchesRouterLog(row.customFields, leg.route);
    });
  if ((singleMatches || batchMatches) && !has('failed-' + id)) {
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
      fromEthereum,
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
    if (batchMatches) {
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
  save('attempt-' + id, {
    id,
    aztecTx,
    checkpoint: checkpoint.number,
    archive: checkpoint.archive.root.toString(),
  });
  return {
    target: d.settlement,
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
    if (
      await ethereum().readContract({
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
    save('failed-' + row.id, {
      id: row.id,
      aztecTx: row.aztecTx,
      reason: 'Joint checkpoint proposal rejected',
    });
  }
}
