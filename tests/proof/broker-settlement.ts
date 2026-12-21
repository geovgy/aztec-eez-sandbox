// Use real broker RPCs, v6 circuit simulation and the private builder.
// Return the deployment result for a different checkpoint deliberately.
import { cliName } from '../../src/cli-name.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { TestCircuitProver } from '@aztec-labs/bb-prover/test';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { InboxParityPrivateInputs } from '@aztec-labs/stdlib/parity';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { aztec } from '../../src/aztec.ts';
import { ethereum } from '../../src/ethereum.ts';
import { runOperation, values } from '../../src/operations.ts';
import { proverId } from '../../src/proof-config.ts';
import { SLOT_MS } from '../../src/proof-timing.ts';
import { proofSignal } from '../../src/proof-window.ts';
import { connectProver } from '../../src/prover-broker.ts';
import { startProverService } from '../../src/prover-service.ts';
import { has, read } from '../../src/state.ts';
import { checkRejectedApplication, checkRejectedDeployment, verifyTiming } from './measure.ts';

if (!process.env.EEZ_RUN_DIR || has('network') || !['simulate', 'native'].includes(process.env.EEZ_PROOF_MODE ?? '')) {
  throw Error(`Run ${cliName} test prover-broker`);
}
const shared = new TestCircuitProver();
const worker = new TestCircuitProver();
const exclusiveJobs = new Set<PropertyKey>();
const exclusive = new Proxy(worker, { get(target, key) {
  const method = Reflect.get(target, key);
  if (typeof method !== 'function') return method;
  return (...args: unknown[]) => {
    exclusiveJobs.add(key);
    return Reflect.apply(method, target, args);
  };
} });
const prove = worker.getRootRollupProof.bind(worker);
let first: Awaited<ReturnType<typeof prove>> | undefined;
let calls = 0;
let interruptedRoot = false;
// Submit other work from a separate client during the first exclusive job.
// One request is cancelled in the queue. The other must resume on release.
const probe = (n: number) => InboxParityPrivateInputs.fromMessages([new Fr(n)], Fr.ZERO, proverId.toField());
const waiting = probe(1337);
const interrupted = probe(1338);
let resumed: Promise<unknown> | undefined;
let probes = 0, cancelledStarts = 0;
const parity = shared.getInboxParityProof.bind(shared);
shared.getInboxParityProof = async input => {
  if (input.toBuffer().equals(interrupted.toBuffer())) cancelledStarts++;
  if (input.toBuffer().equals(waiting.toBuffer())) probes++;
  return parity(input);
};
worker.getRootRollupProof = async (...args) => {
  calls++;
  if (calls === 1) {
    const other = connectProver(service.url, AbortSignal.timeout(30_000));
    resumed = other.prover.getInboxParityProof(waiting).finally(() => other.stop());
    void resumed.catch(() => {});
    const controller = new AbortController();
    const cancelled = connectProver(service.url, controller.signal);
    const aborted = assert.rejects(cancelled.prover.getInboxParityProof(interrupted), /stopped|[Aa]borted/);
    await delay(400);
    controller.abort();
    await cancelled.stop();
    await aborted;
    assert.equal(probes, 0);
  }
  if (calls === 2 && first) return first;
  if (calls === 3) {
    // Stall the final proof. Only the sequencer's original checkpoint
    // deadline should fire, before the worker's own timeout.
    const signal = proofSignal();
    assert.ok(signal);
    try {
      await delay(2 * SLOT_MS, undefined, { signal });
    } finally {
      interruptedRoot = signal.aborted && signal.reason?.name === 'AbortError';
    }
    throw Error('Checkpoint expiry did not interrupt the root proof');
  }
  const result = await prove(...args);
  first ??= result;
  return result;
};
const service = await startProverService(shared, 2 * SLOT_MS, 3, 0, exclusive);
const network = (action: 'up' | 'down') => promisify(execFile)('bash', ['scripts/network.sh', action],
  { env: { ...process.env, EEZ_PROVER_BROKERS: service.url } });
async function simulatedSettlement() {
  await network('up');
  const { native, proofBrokers } = read('network');
  assert.deepEqual(proofBrokers, [service.url]);
  const az = await aztec();
  const rpc = ethereum();
  const tips = (n: bigint) => Promise.all((['getPendingCheckpointNumber', 'getProvenCheckpointNumber'] as const)
    .map(async functionName => assert.equal(await rpc.readContract({ address: native, abi: RollupAbi, functionName }), n)));
  try {
    const before = await values(az);
    assert.equal(calls, 1);
    await tips(1n);
    const wrong = await runOperation(az, true);
    assert.equal(calls, 2);
    assert.equal(wrong.status, 'reverted');
    assert.match(wrong.reason, /differs from the sealed candidate/);
    await tips(1n);
    assert.deepEqual(await values(az), before);
    console.log('PASS stale broker output rejected before either tip or application advanced');
    assert.equal(read('network').proofWindowMs, SLOT_MS);
    const parent = (await rpc.getBlock()).hash;
    const started = Date.now();
    const expired = await runOperation(az, true);
    assert.ok(Date.now() - started >= SLOT_MS);
    await checkRejectedApplication(az, parent, before, expired);
    assert.equal(calls, 3);
    assert.ok(interruptedRoot);
    console.log('PASS the original 72-second deadline cancelled the outstanding root job on the remote broker');
    const success = await runOperation(az, true);
    assert.equal(calls, 4);
    assert.equal(success.status, 'settled');
    const value = before.aztecCounter + 1;
    assert.deepEqual(await values(az), { ...before, aztecCounter: value, ethereumStored: value });
    await tips(2n);
    const receipt = await rpc.getTransactionReceipt({ hash: success.ethereumTx });
    verifyTiming(await rpc.getBlock({ blockHash: receipt.blockHash }), [read('proof-' + success.archive)]);
    console.log('PASS fresh broker checkpoint settled on retry in the original 72-second simulation profile');
  } finally {
    await az.wallet.stop();
  }
}

try {
  if (process.env.EEZ_PROOF_MODE === 'native') {
    // A real wallet and pinned verifier must reject a test agent's output
    // even when its computed public inputs match the sealed checkpoint.
    await assert.rejects(network('up'));
    assert.equal(calls, 1);
    assert.equal(read('network').proofMode, 'native');
    await checkRejectedDeployment('Expected an Aztec v6 epoch proof');
    console.log('PASS native mode rejected simulated broker output without publishing the deployment');
  } else {
    await simulatedSettlement();
  }
  await resumed;
  assert.equal(probes, 1);
  assert.equal(cancelledStarts, 0);
  assert.ok(exclusiveJobs.has('getBlockRootSingleTxRollupProof'));
  assert.ok(exclusiveJobs.has('getCheckpointRootSingleBlockRollupProof'));
  assert.ok(exclusiveJobs.has('getRootRollupProof'));
  assert.ok(!exclusiveJobs.has('getInboxParityProof') && !exclusiveJobs.has('getAvmProof') &&
    !exclusiveJobs.has('getPublicChonkVerifierProof'));
  console.log('PASS exclusive rollup jobs kept concurrent work waiting and honored cancellation before release');
} finally {
  try { await network('down'); } finally { await service.stop(); }
}
