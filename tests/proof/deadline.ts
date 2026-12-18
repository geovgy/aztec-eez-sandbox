import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SerialQueue } from '@aztec-labs/foundation/queue';
import { withFileLock } from '../../src/lock.ts';
import { toHex, zeroHash } from 'viem';
import { SLOT_MS, publicationTiming, type ProofClock } from '../../src/proof-timing.ts';
import { fileProof } from '../../src/file-prover.ts';
import { proofInstance, proofSignal, withProofWindow } from '../../src/proof-window.ts';

// Keep the original cutoff, even if the prover has only just finished.
// A longer private experiment still has a single slot to consume proofs.
assert.equal(SLOT_MS, 72_000);
const first: ProofClock = { mode: 'native', archive: toHex(1, { size: 32 }), parentBlock: zeroHash,
  start: 100, elapsedMs: SLOT_MS - 1, window: SLOT_MS };
assert.equal(publicationTiming([first], 100 + SLOT_MS - 1).withinSlot, true);
assert.throws(() => publicationTiming([first], 100 + SLOT_MS), /publication window/);
const early = { ...first, window: 7_200_000, elapsedMs: 1_420_000 };
const late = { ...early, archive: toHex(2, { size: 32 }), start: 125, elapsedMs: 2_950_000 };
const ready = late.start + late.elapsedMs;
const report = publicationTiming([early, late], ready + SLOT_MS - 1);
assert.equal(report.deadline, ready + SLOT_MS);
assert.equal(report.withinSlot, false);
assert.equal(report.inclusionMs, SLOT_MS - 1);
assert.equal(report.preparationMs, ready - early.start);
assert.equal(report.totalMs, report.inclusionMs + report.preparationMs);
assert.throws(() => publicationTiming([early, late], ready + SLOT_MS), /builder inclusion window/);
assert.throws(() => publicationTiming([early, late], ready - 1), /Invalid sealed/);
assert.throws(() => publicationTiming([{ ...early, elapsedMs: -1 }], ready), /Invalid sealed/);
assert.throws(() => publicationTiming([early, { ...late, parentBlock: early.archive }], ready), /context/);
assert.throws(() => publicationTiming([early, { ...late, mode: 'simulate' }], ready), /context/);
assert.throws(() => publicationTiming([{ ...early, window: ready - early.start }, late], ready), /publication window/);
console.log('PASS strict and extended budgets keep the earliest cutoff and one immutable slot after the last proof');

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
