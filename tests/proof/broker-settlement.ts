// Use real broker RPCs, v6 circuit simulation and the private builder.
// Return the deployment result for a different checkpoint deliberately.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TestCircuitProver } from '@aztec-labs/bb-prover/test';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { aztec } from '../../src/aztec.ts';
import { ethereum } from '../../src/ethereum.ts';
import { runOperation, values } from '../../src/operations.ts';
import { startProverService } from '../../src/prover-service.ts';
import { has, read } from '../../src/state.ts';
import { checkRejectedDeployment, verifyTiming } from './measure.ts';

if (!process.env.EEZ_RUN_DIR || has('network') || !['simulate', 'native'].includes(process.env.EEZ_PROOF_MODE ?? '')) {
  throw Error('Use make test-prover-broker');
}
const worker = new TestCircuitProver();
const prove = worker.getRootRollupProof.bind(worker);
let first: Awaited<ReturnType<typeof prove>> | undefined;
let calls = 0;
worker.getRootRollupProof = async (...args) => {
  calls++;
  if (calls === 2 && first) return first;
  const result = await prove(...args);
  first ??= result;
  return result;
};
const service = await startProverService(worker, 72_000, 3);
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
    const success = await runOperation(az, true);
    assert.equal(calls, 3);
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
} finally {
  try { await network('down'); } finally { await service.stop(); }
}
