import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { zeroAddress, zeroHash, type Hex } from 'viem';
import { pack, unpack, callFields, matchesRouterLog } from '../../src/custom-codec.ts';
import { readComposeFile } from '../../src/compose-file.ts';
import { deliveryGas, gasAt, gasOptions, gasSchedule, matchesSchedule, matchesTreeGas, treeGasOptions } from '../../src/gas.ts';
import { program } from '../../src/replies.ts';
import { discoverTree, type TreeCall } from '../../src/call-tree.ts';
import { project, type Crossing } from '../../src/joint-tree.ts';

for (let size = 0; size <= 496; ++size) {
  const bytes = ('0x' + Array.from({ length: size }, (_, i) => ((255 - i) & 255).toString(16).padStart(2, '0')).join('')) as Hex;
  const packed = pack(bytes);
  assert.equal(packed.length, 17);
  assert.equal(unpack(packed), bytes);
  assert.equal(unpack(callFields(('0x12345678' + bytes.slice(2)) as Hex).args), bytes);
  const width = size <= 256 ? 16 : 31;
  if (size >= width) assert.equal(packed[1], BigInt(bytes.slice(0, width * 2 + 2)));
  if (size < 16 * width) {
    const noncanonical = [...packed];
    noncanonical[16] |= 1n;
    assert.throws(() => unpack(noncanonical), /padding/);
  }
  packed[1] = 1n << BigInt(8 * width);
  assert.throws(() => unpack(packed), /chunk/);
}
assert.throws(() => pack(('0x' + '00'.repeat(497)) as Hex), /496 bytes/);
assert.throws(() => callFields(('0x' + '00'.repeat(501)) as Hex), /496 bytes/);
assert.throws(() => unpack([497n, ...Array(16).fill(0n)]), /length/);
assert.throws(() => unpack([1n, 1n, ...Array(15).fill(0n)]), /padding/);
assert.equal(unpack([496n, ...Array(16).fill((1n << 248n) - 1n)]), '0x' + 'ff'.repeat(496));
const wideResult = ('0x' + 'ee'.repeat(496)) as Hex;
const wideRoute = { noirApp: zeroHash, evmApp: zeroAddress, data: ('0x01020304' + 'ff'.repeat(384)) as Hex,
  gas: deliveryGas(), result: wideResult };
const wideFields = [0n, 0n, 0x01020304n, ...callFields(wideRoute.data).args, ...pack(wideResult)];
assert.ok(matchesRouterLog(wideFields, wideRoute, false));
assert.ok(matchesRouterLog([...wideFields, 0n, 0n], wideRoute, true));
wideFields[wideFields.length - 1] ^= 1n;
assert.ok(!matchesRouterLog(wideFields, wideRoute, false));
console.log('PASS every length 0..496, canonical short and wide packing, padding, full-width limbs and route logs');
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

// A projected incoming span can combine several hidden frames from
// different chains. Keep each frame open only over its own descendants.
function edge(parent: number, from: number, to: number, rollback = 0): Crossing {
  const endpoint = (rollup: number) => ({ rollup, address: rollup === 0 ? zeroAddress : zeroHash,
    ...(from && to ? { proxy: zeroAddress } : {}) });
  return { parent, source: endpoint(from), target: endpoint(to), data: '0x12345678',
    gas: deliveryGas(), isStatic: false, success: true, result: '0x', rollback };
}
for (const last of [0, 3]) {
  const calls = [
    edge(0, 1, 2, 1), edge(1, 2, last), edge(1, 2, last, 1), edge(1, 2, last),
    { ...edge(0, 1, 2), success: false }, edge(5, 2, last), edge(5, 2, last),
    edge(0, 1, 2), edge(8, 2, last),
  ];
  assert.deepEqual(project(calls, last).rows.map(r => r.rollback), [1, 3, 1, 4, 4, 0]);
  assert.deepEqual(project(calls, 2).rows.map(r => r.rollback), [1, 0, 1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(project(calls, 1).rows.map(r => r.rollback), [1, 0, 0]);
}
const loop = [
  edge(0, 1, 2, 1), edge(1, 2, 3), edge(2, 3, 1),
  { ...edge(0, 1, 2), retryOf: 1 }, edge(4, 2, 3), edge(5, 3, 1),
];
assert.deepEqual(project(loop, 1).rows.map(c => c.replayOf), [undefined, undefined, 1, 2]);
for (const id of [2, 3]) {
  const rows = project(loop, id).rows;
  assert.ok(rows.every(c => c.replayOf === undefined));
  assert.deepEqual(rows.map(c => c.rollback), [1, 0, 0, 0]);
}
console.log('PASS joint projections restore nested and failed frames and reuse physical rows only on the retrying VM');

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
