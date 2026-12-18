import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { withFileLock } from '../../src/lock.ts';
import { fileProof } from '../../src/file-prover.ts';
import { proofInstance, proofSignal, withProofWindow } from '../../src/proof-window.ts';

// Use a deliberately unresponsive executable. No test proof is produced
// or accepted. Expiry must interrupt the active job inside the SDK queue.
const dir = await mkdtemp(join(tmpdir(), 'eez-proof-'));
try {
  const executable = join(dir, 'blocked');
  await writeFile(executable, '#!/bin/sh\ntrap "" TERM\necho $$ > "' + join(dir, 'pid') + '"\nexec sleep 120\n', { mode: 0o700 });
  const started = Date.now();
  let disposed = 0;
  const create = async () => ({ async [Symbol.asyncDispose]() { disposed++; } });
  await assert.rejects(withProofWindow(700, async ({ signal }) => {
    const queue = new SerialQueue();
    queue.start();
    try {
      await queue.put(async () => {
        const completed = await proofInstance(create);
        await completed[Symbol.asyncDispose]();
        assert.equal(disposed, 1);
        await delay(250);
      });
      await queue.put(async () => {
        assert.equal(proofSignal(), signal);
        const running = await proofInstance(create);
        try {
          await fileProof(executable, dir, '', new Uint8Array(), 'unused', 'ultra_keccak_honk');
        } finally {
          await running[Symbol.asyncDispose]();
        }
      });
    } finally {
      await queue.cancel();
    }
  }), /missed its publication window/);
  assert.equal(disposed, 2);
  assert.equal(proofSignal(), undefined);
  const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  // SIGTERM is ignored. SIGKILL and actual exit must precede rejection.
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.ok(Date.now() - started < 5_000, 'Cancellation must not wait for a full circuit to finish');
  const lock = join(dir, 'prover.lock');
  let ran = false;
  await withFileLock(lock, async () => {
    await assert.rejects(withProofWindow(150, ({ signal }) => withFileLock(lock, async () => {
      ran = true;
    }, signal)), /missed its publication window/);
    const now = Date.now();
    await assert.rejects(withProofWindow(5_000,
      ({ signal }) => withFileLock(lock, async () => { ran = true; }, signal),
      () => { if (Date.now() > now + 100) throw Error('peer publication rejected'); }),
      /peer publication rejected/);
    assert.equal(ran, false);
  });
  assert.equal(await withFileLock(lock, async () => 'available'), 'available');
  console.log('PASS proof deadlines and peer rejection cancel a blocked worker without holding a lock');
  console.log('PASS deadline interrupts queued native jobs and disposes active prover instances');
} finally {
  await rm(dir, { recursive: true, force: true });
}
