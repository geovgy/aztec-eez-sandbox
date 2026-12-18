import assert from 'node:assert/strict';
import type { Hex } from 'viem';
import { SLOT_MS, type ProofClock } from '../../src/proof-timing.ts';
import { readdirSync } from 'node:fs';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { ethereum } from '../../src/ethereum.ts';
import { has, read, stateDir } from '../../src/state.ts';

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

export async function checkRejectedDeployment(reason: string) {
  const { native } = read('network');
  const records = readdirSync(stateDir()).filter(name => /^rejected-0x[0-9a-f]{64}\.json$/.test(name));
  assert.equal(records.length, 1);
  assert.deepEqual(read(records[0].slice(0, -5)), { checkpoint: 1, reason });
  assert.equal(has('deployment'), false);
  assert.ok(!readdirSync(stateDir()).some(name => name.startsWith('proof-') || name.startsWith('publication-')));
  const rpc = ethereum();
  for (const functionName of ['getPendingCheckpointNumber', 'getProvenCheckpointNumber'] as const) {
    assert.equal(await rpc.readContract({ address: native, abi: RollupAbi, functionName }), 0n);
  }
  assert.equal((await rpc.getLogs({ address: native, event: RollupAbi.find(e =>
    e.type === 'event' && e.name === 'CheckpointProposed')!, fromBlock: 0n })).length, 0);
}
