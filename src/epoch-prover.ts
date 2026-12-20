// A private automine slot contains one checkpoint, one block. Run the v6
// checkpoint and top-tree orchestrators while its world-state fork is still
// open, before exposing the candidate to either archiver or publisher.
import { once } from 'node:events';
import { serialProofJobs, withProofWindow, type ProofWindow } from './proof-window.ts';
import { getEthBlobEvaluationInputs } from '@aztec-labs/blob-lib';
import { BBNativeRollupProver } from '@aztec-labs/bb-prover';
import { TestCircuitProver } from '@aztec-labs/bb-prover/test';
import { BlockNumber, type EpochNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { protocolContractsHash } from '@aztec-labs/protocol-contracts';
import { getProverEnvVars } from '@aztec-labs/prover-client/config';
import { buildFinalBlobChallenges } from '@aztec-labs/prover-client/helpers';
import { CheckpointSubTreeOrchestrator, ChonkCache, TopTreeOrchestrator } from '@aztec-labs/prover-client/orchestrator';
import type { L2BlockSource } from '@aztec-labs/stdlib/block';
import type { Checkpoint } from '@aztec-labs/stdlib/checkpoint';
import type { MerkleTreeWriteOperations, ServerCircuitProver } from '@aztec-labs/stdlib/interfaces/server';
import { CheckpointConstantData } from '@aztec-labs/stdlib/rollup';
import type { ProcessedTx, Tx } from '@aztec-labs/stdlib/tx';
import { connectProver } from './prover-broker.ts';
import { epochEvidence, verifyEpoch } from './epoch-verifier.ts';
import { deployer, ethereum } from './ethereum.ts';
import type { Hex } from 'viem';
import { nativeConfig, proofBrokers, proofMode, proofWindow, proofWorkerLock, proverId } from './proof-config.ts';
import { read, save } from './state.ts';

export type ProofContext = {
  worldState: Parameters<typeof CheckpointSubTreeOrchestrator.start>[0];
  fork: MerkleTreeWriteOperations;
  previousInboxRollingHash: Fr;
  streamingBundle: Fr[];
  buildResult: { usedTxs: Tx[]; processedTxs: ProcessedTx[] };
};

let circuitProver: ServerCircuitProver | undefined;
export async function proveCheckpoint(checkpoint: Checkpoint, source: L2BlockSource, epoch: EpochNumber, context: ProofContext, guard?: () => void) {
  const mode = proofMode();
  if (mode === 'mock') throw Error('A native proof cannot be generated in mock mode');
  // Release the worker before either publisher waits for its counterpart.
  const lock = proofWorkerLock();
  // Pin the candidate before waiting for a shared prover. An intervening
  // L1 block invalidates the prepared bundle even if its roots still match.
  const start = Date.now();
  const { hash: parentBlock } = await ethereum().getBlock({ blockTag: 'latest' });
  return withProofWindow(proofWindow(), timing =>
    buildEpoch(checkpoint, source, epoch, context, mode, timing, !!lock, parentBlock), guard, lock, start);
}

async function buildEpoch(checkpoint: Checkpoint, source: L2BlockSource, epoch: EpochNumber, context: ProofContext,
  mode: 'native' | 'simulate', { start, window, signal, remaining }: ProofWindow, serial: boolean, parentBlock: Hex) {
  const { worldState, fork, previousInboxRollingHash, streamingBundle, buildResult } = context;
  const [block] = checkpoint.blocks;
  if (checkpoint.blocks.length !== 1 || (await source.getCheckpoints({ epoch })).length) {
    throw Error('Proof-backed automine requires one checkpoint per epoch and one block per checkpoint');
  }
  const parent = BlockNumber(block.number - 1);
  const previousBlockHeader = parent === 0 ? fork.getInitialHeader() : (await source.getBlock({ number: parent }))?.header;
  if (!previousBlockHeader) throw Error('Epoch proving requires the previous block header');
  const { chainId, version, timestamp } = block.header.globalVariables;
  const constants = CheckpointConstantData.from({
    chainId, version, vkTreeRoot: getVKTreeRoot(), protocolContractsHash, proverId: proverId.toField(),
    slotNumber: checkpoint.header.slotNumber, coinbase: checkpoint.header.coinbase,
    feeRecipient: checkpoint.header.feeRecipient, gasFees: checkpoint.header.gasFees,
  });
  const queue = new SerialQueue();
  queue.start(1);
  const cache = new ChonkCache();
  // The archive comparison normally reads the already synced block. Here
  // the exact sealed block is still on the sequencer's unpublished fork.
  const provider = new Proxy(worldState, { get(target, key) {
    if (key === 'getSnapshot') return (n: BlockNumber) => n === block.number ? fork : target.getSnapshot(n);
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  let broker: ReturnType<typeof connectProver> | undefined;
  let sub: CheckpointSubTreeOrchestrator | undefined;
  let top: TopTreeOrchestrator | undefined;
  try {
    remaining();
    const network = read('network');
    const url = proofBrokers(mode, network.count)[network.slot];
    if (network.proofBrokers?.[network.slot] !== url) throw Error('Changed Aztec prover broker');
    if (url) broker = connectProver(url, signal);
    const worker = broker?.prover ?? (circuitProver ??= mode === 'native'
      ? await BBNativeRollupProver.new({ ...getProverEnvVars(), ...nativeConfig() })
      : new TestCircuitProver());
    const prover = serial ? serialProofJobs(worker) : worker;
    remaining();
    sub = await CheckpointSubTreeOrchestrator.start(provider, prover, proverId, cache, epoch, true, queue,
      constants, streamingBundle, previousInboxRollingHash, 1, previousBlockHeader);
    remaining();
    const { usedTxs, processedTxs } = buildResult;
    await sub.startChonkVerifierCircuits(usedTxs);
    await sub.startNewBlock(block.number, timestamp, usedTxs.length, streamingBundle);
    await sub.addTxs(processedTxs);
    await sub.setBlockCompleted(block.number, block.header);
    const blobFields = checkpoint.toBlobFields();
    top = new TopTreeOrchestrator(prover, proverId, queue);
    // Startup and input generation use the live fork. Do not tear down
    // the queue while the orchestrator is still installing its jobs.
    const challenges = await buildFinalBlobChallenges([blobFields]);
    remaining();
    const proving = top.prove(epoch, 1, challenges, [{
      subTreeProofs: sub.getSubTreeResult(),
      l2ToL1MsgsPerBlock: [block.body.txEffects.map(tx => tx.l2ToL1Msgs)],
      blobFields, previousBlockHeader, previousArchiveSiblingPath: sub.getPreviousArchiveSiblingPath(),
    }]);
    const result = await Promise.race([proving, once(signal, 'abort').then((): never => { throw signal.reason; })]);
    remaining();
    const p = result.publicInputs;
    if (!p.previousArchiveRoot.equals(checkpoint.header.lastArchiveRoot) || !p.endArchiveRoot.equals(checkpoint.archive.root) ||
        !p.outHash.equals(checkpoint.header.epochOutHash) || !p.previousInboxRollingHash.equals(previousInboxRollingHash) ||
        !p.endInboxRollingHash.equals(checkpoint.header.inboxRollingHash) || !p.constants.proverId.equals(proverId.toField())) {
      throw Error('Aztec circuit output differs from the sealed candidate');
    }
    const evidence = mode === 'native' ? epochEvidence(result.proof, p) : undefined;
    if (evidence) {
      const { epochVerifier, domain } = read('network');
      await verifyEpoch(epochVerifier, domain, evidence);
    }
    const elapsedMs = Date.now() - start;
    remaining();
    save('proof-' + p.endArchiveRoot.toString(), { mode, elapsedMs, window, start, parentBlock, evidence,
      previous: p.previousArchiveRoot.toString(), archive: p.endArchiveRoot.toString(), checkpoint: checkpoint.number });
    return {
      start: BigInt(checkpoint.number), end: BigInt(checkpoint.number),
      args: { previousArchive: p.previousArchiveRoot.toString(), endArchive: p.endArchiveRoot.toString(),
        outHash: p.outHash.toString(), previousInboxRollingHash: p.previousInboxRollingHash.toString(),
        endInboxRollingHash: p.endInboxRollingHash.toString(), proverId: deployer.address },
      provenCheckpointFees: [], headers: [checkpoint.header.toViem()],
      blobInputs: getEthBlobEvaluationInputs(result.batchedBlobInputs),
      proof: evidence?.proof ?? '0x' as const,
    };
  } finally {
    top?.cancel({ abortJobs: true });
    sub?.cancel();
    cache.stop();
    await Promise.all([queue.cancel(), broker?.stop()]);
  }
}
