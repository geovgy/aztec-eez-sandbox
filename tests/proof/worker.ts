// Interrupt an actual bb socket job, then acquire the same worker for a
// fresh verified proof. Check process IDs independently of SDK disposal.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BBNativeRollupProver } from '@aztec-labs/bb-prover';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { getProverEnvVars } from '@aztec-labs/prover-client/config';
import { InboxParityPrivateInputs } from '@aztec-labs/stdlib/parity';
import { nativeConfig, proverId } from '../../src/proof-config.ts';
import { serialProofJobs, withProofWindow } from '../../src/proof-window.ts';
import { has, stateDir } from '../../src/state.ts';

if (!process.env.EEZ_STATE || has('network') || process.env.EEZ_PROOF_MODE !== 'native') {
  throw Error('Use make test-native-workers');
}
const dir = stateDir();
const config = nativeConfig();
const log = join(dir, 'pids');
const wrapper = join(dir, 'bb-wrapper');
process.env.EEZ_TEST_BB = config.bbBinaryPath;
process.env.EEZ_TEST_PIDS = log;
writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = msgpack ]; then echo $$ >> "$EEZ_TEST_PIDS"; fi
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
const prover = await BBNativeRollupProver.new({ ...getProverEnvVars(), ...config, bbBinaryPath: wrapper });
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
