import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { SLOT_MS, type ProofClock } from '../../src/proof-timing.ts';
import { read } from '../../src/state.ts';

export function verifyTiming(block: { hash: Hex; parentHash: Hex; number: bigint; transactions: readonly Hex[] },
  clocks: ProofClock[]) {
  const time = read('publication-' + block.hash);
  const start = Math.min(...clocks.map(c => c.start));
  const ready = Math.max(...clocks.map(c => c.start + c.elapsedMs));
  assert.equal(time.hash, block.hash);
  assert.equal(time.block, String(block.number));
  assert.equal(time.parentBlock, block.parentHash);
  assert.deepEqual(time.transactions, block.transactions);
  assert.deepEqual(time.archives, clocks.map(c => c.archive));
  assert.equal(time.start, start);
  assert.equal(time.ready, ready);
  assert.equal(time.preparationMs, ready - start);
  assert.equal(time.totalMs, time.checked - start);
  assert.equal(time.inclusionMs, time.checked - ready);
  assert.equal(time.withinSlot, time.totalMs < SLOT_MS);
  assert.ok(time.inclusionMs >= 0 && time.inclusionMs < SLOT_MS && time.checked < time.deadline);
  assert.equal(time.deadline, Math.min(ready + SLOT_MS, ...clocks.map(c => c.start + c.window)));
  for (const clock of clocks) {
    assert.equal(clock.mode, time.mode);
    assert.equal(clock.parentBlock, block.parentHash);
    assert.ok(time.checked < clock.start + clock.window);
  }
  console.log('PASS', time.mode, 'block', time.block, 'preparation', time.preparationMs, 'ms, inclusion',
    time.inclusionMs, 'ms, total', time.totalMs, 'ms, end to end under 72s', time.withinSlot);
}
