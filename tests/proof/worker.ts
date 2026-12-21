// Interrupt an actual bb socket job, then acquire the same worker for a
// fresh verified proof. Check process IDs independently of SDK disposal.
import { cliName } from '../../src/cli-name.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BBNativeRollupProver } from '@aztec-labs/bb-prover';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { getProverEnvVars } from '@aztec-labs/prover-client/config';
import { InboxParityPrivateInputs } from '@aztec-labs/stdlib/parity';
import { once } from 'node:events';
import { connectProver } from '../../src/prover-broker.ts';
import { startProverService } from '../../src/prover-service.ts';
import { nativeConfig, proverId } from '../../src/proof-config.ts';
import { serialProofJobs, withProofWindow } from '../../src/proof-window.ts';
import { has, stateDir } from '../../src/state.ts';

if (!process.env.EEZ_STATE || has('network') || process.env.EEZ_PROOF_MODE !== 'native') {
  throw Error(`Run ${cliName} test native-workers`);
}
const dir = stateDir();
const config = nativeConfig();
const log = join(dir, 'pids');
const wrapper = join(dir, 'bb-wrapper');
process.env.EEZ_TEST_BB = config.bbBinaryPath;
process.env.EEZ_TEST_PIDS = log;
const threadLog = join(dir, 'threads');
process.env.EEZ_TEST_THREADS = threadLog;
writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = msgpack ]; then
  echo "$HARDWARE_CONCURRENCY" >> "$EEZ_TEST_THREADS"
  echo $$ >> "$EEZ_TEST_PIDS"
fi
exec "$EEZ_TEST_BB" "$@"
`, { mode: 0o700 });
const workers = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(Number) : [];
function assertExited() {
  for (const pid of workers()) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
}
const lock = join(dir, 'prover.lock');
const workerConfig = { ...getProverEnvVars(), ...config, eezProverThreads: 1, bbBinaryPath: wrapper };
const prover = await BBNativeRollupProver.new(workerConfig);
const id = proverId.toField();
const input = InboxParityPrivateInputs.fromMessages([Fr.ONE], Fr.ZERO, id);
let interrupt = false;
await assert.rejects(withProofWindow(30_000, async timing => {
  const serial = serialProofJobs(prover);
  // A second job is waiting on the same prover when the peer rejects.
  const result = Promise.allSettled([serial.getInboxParityProof(input), serial.getInboxParityProof(input)]);
  while (!workers().length) {
    timing.remaining();
    await delay(10);
  }
  await delay(75);
  assert.equal(workers().length, 1);
  process.kill(workers()[0], 0);
  interrupt = true;
  try { timing.remaining(); } finally { await result; }
}, () => { if (interrupt) throw Error('peer publication rejected'); }, lock), /peer publication rejected/);

const proof = await withProofWindow(60_000, async () => {
  assert.equal(workers().length, 1, 'A queued job started after cancellation');
  assertExited();
  return prover.getInboxParityProof(input);
}, undefined, lock);
assert.ok(proof.inputs.proverId.equals(id));
assert.ok(!proof.proof.binaryProof.isEmpty());
assert.ok(workers().length >= 3, 'Expected separate prover and verification processes');
assertExited();
console.log('PASS cancelled native bb exited before the same worker produced and verified a fresh inbox proof');

// Exercise the complete SDK producer and worker path with native bb.
// An interrupted request must release its child even if the broker has
// no follow-up work to assign to the idle agent.
const service = await startProverService(prover, 60_000, 1);
try {
  const before = workers().length;
  const controller = new AbortController();
  const client = connectProver(service.url, controller.signal);
  const pending = assert.rejects(client.prover.getInboxParityProof(input), /stopped|[Aa]borted/);
  try {
    const limit = AbortSignal.timeout(10_000);
    while (workers().length === before) await delay(10, undefined, { signal: limit });
    process.kill(workers()[before], 0);
  } finally {
    controller.abort();
    await client.stop();
    await pending;
  }
  assertExited();
  const verified = await withProofWindow(60_000, async ({ signal }) => {
    const retry = connectProver(service.url, signal);
    try {
      return await Promise.race([
        retry.prover.getInboxParityProof(input),
        once(signal, 'abort').then((): never => { throw signal.reason; }),
      ]);
    } finally {
      await retry.stop();
    }
  });
  assert.ok(!verified.proof.binaryProof.isEmpty());
  assert.deepEqual(verified.inputs.toBuffer(), proof.inputs.toBuffer());
  assert.ok(workers().length >= before + 3);
  assertExited();
  console.log('PASS broker cancelled native bb before retrying the identical input and verifying the new proof');
  assert.deepEqual(readFileSync(threadLog, 'utf8').trim().split('\n'), workers().map(() => '1'));
  console.log('PASS the configured native thread count reached every bb socket process');
} finally {
  await service.stop();
}
