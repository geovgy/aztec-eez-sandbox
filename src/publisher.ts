import { encodeFunctionData, multicall3Abi } from 'viem';
import { read, has, save, artifact } from './state.ts';
import { ethereum, signer, nativeABI, settlementABI } from './ethereum.ts';

import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import type { Address, Hex } from 'viem';

const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const tag = 0x45455an;
const prepared = new WeakMap<
  Checkpoint,
  { target: Address; allowFailure: false; callData: Hex }
>();
function entries(checkpoint: Checkpoint) {
  const noir = has('deployment') ? read('deployment').noir : undefined;
  return checkpoint.blocks.flatMap((block) =>
    block.body.txEffects.flatMap((effect) =>
      effect.publicLogs
        .filter((log) => {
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
          result: Number(log.fields[3].toBigInt()),
          aztecTx: effect.txHash.toString(),
          hash: effect.txHash,
        })),
    ),
  );
}

// The native publisher's simulation may remove failing requests. It only sees ONE proposal
// here, whose strict inner multicall contains both legs and retains the original blob sidecar.
export async function prepareProposal(checkpoint: Checkpoint) {
  const rows = entries(checkpoint);
  if (!rows.length) return;
  if (rows.length !== 1)
    throw Error('Local profile allows one EEZ operation per checkpoint');
  const { id, fromEthereum, result, aztecTx } = rows[0];
  const intent = has('intent-' + id) ? read('intent-' + id) : undefined;
  const d = read('deployment');
  const rpc = ethereum();
  let settlementData: Hex = '0x';
  if (
    intent &&
    fromEthereum === intent.fromEthereum &&
    result === intent.result &&
    (fromEthereum || !intent.failAfterReturn) &&
    !has('failed-' + id)
  ) {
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
    const digest = await rpc.readContract({
      address: d.settlement,
      abi: settlementABI(),
      functionName: 'proofDigest',
      args: [op],
    });
    const proof = await signer.sign({ hash: digest });
    settlementData = encodeFunctionData({
      abi: settlementABI(),
      functionName: 'settle',
      args: [op, proof, intent.userSignature],
    });
  }
  save('attempt-' + id, {
    id,
    aztecTx,
    checkpoint: checkpoint.number,
    archive: checkpoint.archive.root.toString(),
  });
  prepared.set(checkpoint, {
    target: d.settlement,
    allowFailure: false,
    callData: settlementData,
  });
}

export function wrapProposal(
  checkpoint: Checkpoint,
  nativeCall: { to: Address; data: Hex },
) {
  const settlementCall = prepared.get(checkpoint);
  if (!settlementCall) {
    if (entries(checkpoint).length)
      throw Error('Missing prepared EEZ checkpoint');
    return nativeCall;
  }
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
          settlementCall,
        ],
      ],
    }),
  };
}

export async function discard(
  checkpoint: Checkpoint,
  p2p: { handleFailedExecution(hashes: TxHash[]): Promise<unknown> },
) {
  for (const row of entries(checkpoint)) {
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
