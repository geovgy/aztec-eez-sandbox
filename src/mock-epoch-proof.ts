import { BatchedBlobAccumulator, getEthBlobEvaluationInputs } from '@aztec-labs/blob-lib';
import type { EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import { getPreviousCheckpointInboxRollingHash, type Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import { deployer } from './ethereum.ts';

// Aztec proves a prefix starting at the first checkpoint of the epoch. Read its
// published checkpoints from the archiver so rejected candidates never enter the prefix.
export async function mockEpochProof(checkpoint: Checkpoint, blockSource: L2BlockSource, epoch: EpochNumber) {
  const published = await blockSource.getCheckpoints({ epoch });
  const prefix = [...published.map(p => p.checkpoint), checkpoint];
  const first = prefix[0];
  const [previousInbox, blobs] = await Promise.all([
    getPreviousCheckpointInboxRollingHash({ blockSource, checkpointNumber: first.number }),
    BatchedBlobAccumulator.batch(prefix.map(cp => cp.toBlobFields())),
  ]);
  return {
    start: BigInt(first.number),
    end: BigInt(checkpoint.number),
    args: {
      previousArchive: first.header.lastArchiveRoot.toString(),
      endArchive: checkpoint.archive.root.toString(),
      outHash: checkpoint.header.epochOutHash.toString(),
      previousInboxRollingHash: previousInbox.toString(),
      endInboxRollingHash: checkpoint.header.inboxRollingHash.toString(),
      proverId: deployer.address,
    },
    provenCheckpointFees: [],
    headers: prefix.map(cp => cp.header.toViem()),
    blobInputs: getEthBlobEvaluationInputs(blobs),
    // The dev rollup's MockVerifier accepts an empty validity proof. The native
    // rollup still checks checkpoint headers, archives, attestations and the blob opening.
    proof: '0x' as const,
  };
}
