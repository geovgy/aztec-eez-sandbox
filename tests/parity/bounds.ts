import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { zeroAddress, zeroHash, type Hex } from 'viem';
import { pack, unpack, callFields } from '../../src/custom-codec.ts';
import { readComposeFile } from '../../src/compose-file.ts';
import { deliveryGas, gasAt, gasOptions, gasSchedule, matchesSchedule, matchesTreeGas, treeGasOptions } from '../../src/gas.ts';
import { program } from '../../src/replies.ts';
import { discoverTree, type TreeCall } from '../../src/call-tree.ts';

for (const size of [0, 1, 15, 16, 17, 255, 256]) {
  const bytes = ('0x' + 'ff'.repeat(size)) as Hex;
  assert.equal(unpack(pack(bytes)), bytes);
  assert.equal(unpack(callFields(('0x12345678' + bytes.slice(2)) as Hex).args), bytes);
}
assert.throws(() => pack(('0x' + '00'.repeat(257)) as Hex), /256 bytes/);
assert.throws(() => callFields(('0x' + '00'.repeat(261)) as Hex), /256 bytes/);
assert.throws(() => unpack([1n, 1n, ...Array(15).fill(0n)]), /padding/);
assert.deepEqual(gasOptions({ ethereum: 0 }), {});
assert.equal(deliveryGas({ ethereum: 0xffffffff }).ethereum, 0xffffffff);
for (const invalid of [-1, 1.5, NaN, 2 ** 32, true, '100', null]) {
  assert.throws(() => deliveryGas({ aztecL2: invalid }), /uint32/);
}
assert.throws(() => deliveryGas({ gasLeft: 1 }), /Unknown/);
for (const identity of [0, true, null, "gasleft", '']) assert.throws(() => gasSchedule({ identity }), /gas.identity/);
const zero = { parent: 0, gas: deliveryGas(), fromEthereum: false };
const observed = { ...zero, callGas: (1n << 64n) - 1n };
const policy = { identity: 'observed' };
assert.ok(matchesTreeGas(policy, [observed, { ...zero, fromEthereum: true }]));
assert.ok(!matchesTreeGas(policy, [{ ...observed, fromEthereum: true }]));
assert.ok(!matchesTreeGas(policy, [zero]));
assert.ok(!matchesTreeGas(policy, [{ ...observed, callGas: 1n << 64n }]));
assert.ok(!matchesTreeGas({}, [observed]));
assert.deepEqual(treeGasOptions({ ethereum: 0, byDepth: {}, byCall: {} }), {});
for (const overrides of [null, false, [], { 0: { ethereum: 1 } }, { 17: { aztecDa: 1 } }, { '01': { aztecL2: 1 } },
  { 1: {} }, { 2: { aztecL2: -1 } }, { 3: { ethereum: 2 ** 32 } }, { 4: { unknown: 1 } }]) {
  assert.throws(() => gasSchedule({ byDepth: overrides }));
  assert.throws(() => gasSchedule({ byCall: overrides }));
}
const schedule = gasSchedule({ ethereum: 500_000, aztecL2: 300_000, byDepth: { 2: { ethereum: 123, aztecDa: 9 } },
  byCall: { 3: { ethereum: 0, aztecL2: 0xffffffff } } });
const forest = [0, 1, 1, 0].map(parent => ({ parent }));
const expanded = forest.map(({ parent }, i) => ({ parent, gas: gasAt(schedule, forest, parent, i + 1) }));
assert.deepEqual(expanded.map(c => c.gas), [
  { ethereum: 500_000, aztecL2: 300_000, aztecDa: 0 }, { ethereum: 123, aztecL2: 300_000, aztecDa: 9 },
  { ethereum: 0, aztecL2: 0xffffffff, aztecDa: 9 }, { ethereum: 500_000, aztecL2: 300_000, aztecDa: 0 },
]);
assert.ok(matchesSchedule(schedule, expanded));
assert.ok(!matchesSchedule(schedule, expanded.slice(0, 2)));
assert.ok(!matchesSchedule({ ...schedule, byDepth: { ...schedule.byDepth, 3: { ethereum: 5 } } }, expanded));
assert.throws(() => matchesSchedule(schedule, [{ ...expanded[0], parent: 1 }]), /parent/);
const row: TreeCall = { parent: 0, isStatic: true, success: true, fromEthereum: true, evmApp: zeroAddress,
  noirApp: zeroHash, rollback: 0, data: '0x12345678', result: '0x' };
const outgoing = { ...row, fromEthereum: false };
const words = [0n, 0n, 0x12345678n, ...pack('0x')];
const first = await program([outgoing, { ...outgoing, isStatic: false }], true);
assert.equal(String(first[0][8]), String(await poseidon2Hash([1n, ...words])));
assert.equal(String(first[1][8]), String(await poseidon2Hash([0n, ...words])));
const keyed = await program([{ ...outgoing, callGas: '0x300000005' }, { ...outgoing, callGas: '0x300000006' }], true);
assert.equal(String(keyed[0][8]), String(await poseidon2Hash([1n + 2n * ((3n << 32n) | 5n), ...words])));
assert.notEqual(String(keyed[0][8]), String(keyed[1][8]));
assert.equal((keyed[0][27] >> 37n) & 1n, 0n); // Distinct keys never scan one another.
console.log('PASS zero-key compatibility, observed L2 and DA packing, separate static windows');
await assert.rejects(program([{ ...row, callGas: '0x1' }], true), /callGas/);
await assert.rejects(program([{ ...row, fromEthereum: false, callGas: '0x10000000000000000' }], true), /callGas/);
assert.equal((await program(Array(16).fill(row), true)).length, 16);
await assert.rejects(program(Array(17).fill(row), true), /row count/);
const withChunks = (count: number) => ({ ...row, data: ('0x12345678' + 'ff'.repeat(16 * count)) as Hex });
const policyRows = await program([row, { ...row, gas: { ethereum: 0, aztecL2: 0xffffffff, aztecDa: 0xffffffff } }], true);
assert.equal(policyRows[1][27] >> 39n, (1n << 65n) - 1n);
// The v16 router could fit 9 control slots + 16 * 3 incoming slots + 6
// nonempty chunks. Setting both gas dimensions must preserve this budget.
for (const settle of [false, true]) {
  const rows = (chunks: number) => [...Array(15).fill(row), withChunks(chunks)]
    .map(call => ({ ...call, gas: { ethereum: 0, aztecL2: 0xffffffff, aztecDa: 0xffffffff } }));
  assert.equal((await program(rows(6), settle)).length, 16);
  await assert.rejects(program(rows(7), settle), /64 public writes.*63/);
}
await assert.rejects(program(Array(3).fill({ ...row, data: '0x' + 'ff'.repeat(260) }), true), /public writes/);

// At the second probe the inner frame has reverted (bit 2), whereas
// the outer frame (bit 1) is still open at the unanswered crossing.
const missing = { fromEthereum: true, evmApp: zeroAddress, noirApp: zeroHash, data: row.data, isStatic: false };
const nested = await discoverTree(true, async calls => {
  if (!calls.length) return { missing, rollbacks: [1] };
  if (calls.length === 1) return { missing, rollbacks: [3, 1] };
  return { done: true, rollbacks: [3, 1] };
}, async (calls, focus) => {
  assert.deepEqual(calls.map(c => c.rollback), focus === 1 ? [0] : [2, 0]);
  return { success: true, result: '0x' };
});
assert.deepEqual(nested.map(c => c.rollback), [3, 1]);
console.log('PASS speculative probes preserve exited spans and final replay restores all rollback masks');

// A caught failed call can reuse the same physical EEZ row. A second
// budget for that row cannot be applied, even if the request is well formed.
const retry = (gas: Parameters<typeof discoverTree>[3]) => discoverTree(true, async calls => {
  if (!calls.length) return { missing };
  if (calls.length === 1) return { retry: 1 };
  return { done: true };
}, async () => ({ success: false, result: '0x' }), gas);
const retried = await retry({ aztecDa: 64 });
assert.equal(retried[1].gas?.aztecDa, 64);
await assert.rejects(retry({ aztecDa: 64, byCall: { 2: { aztecDa: 128 } } }), /reused EEZ reply/);
await assert.rejects(retry({ byDepth: { 2: { aztecL2: 500 } } }), /unused overrides/);
console.log('PASS gas schedules reject unused depths and incompatible caps for reused replies');

const dir = mkdtempSync(join(tmpdir(), 'eez-bounds-'));
try {
  const path = join(dir, 'request.json');
  const read = (n: number) => {
    const call = { chain: 'ethereum', to: zeroAddress, data: '0x12345678' };
    writeFileSync(path, JSON.stringify({ origin: 'aztec', calls: Array(n).fill(call), gas: { ethereum: 123 } }));
    return readComposeFile(path);
  };
  assert.equal(read(5).gas?.ethereum, 123);
  assert.throws(() => read(6), /one to five/);
  assert.throws(() => read(0), /one to five/);
} finally { rmSync(dir, { recursive: true }); }
console.log('PASS EEZ byte, row, write, JSON and delivery gas bounds');
