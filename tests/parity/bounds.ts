import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zeroAddress, zeroHash, type Hex } from 'viem';
import { pack, unpack, callFields } from '../../src/custom-codec.ts';
import { readComposeFile } from '../../src/compose-file.ts';
import { deliveryGas, gasOptions } from '../../src/gas.ts';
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
const row: TreeCall = { parent: 0, isStatic: true, success: true, fromEthereum: true, evmApp: zeroAddress,
  noirApp: zeroHash, rollback: 0, data: '0x12345678', result: '0x' };
assert.equal((await program(Array(16).fill(row), true)).length, 16);
await assert.rejects(program(Array(17).fill(row), true), /row count/);
const withChunks = (count: number) => ({ ...row, data: ('0x12345678' + 'ff'.repeat(16 * count)) as Hex });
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
