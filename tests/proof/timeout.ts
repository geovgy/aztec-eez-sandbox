import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { ethereum } from '../../src/ethereum.ts';
import { has, read, stateDir } from '../../src/state.ts';

const { native, proofMode, proofWindowMs } = read('network');
assert.equal(proofMode, 'simulate');
assert.equal(proofWindowMs, 1);
const records = readdirSync(stateDir()).filter(name => /^rejected-0x[0-9a-f]{64}\.json$/.test(name));
assert.equal(records.length, 1);
assert.deepEqual(read(records[0].slice(0, -5)), { checkpoint: 1, reason: 'Aztec proof missed its publication window' });
assert.equal(has('deployment'), false);
assert.ok(!readdirSync(stateDir()).some(name => name.startsWith('proof-')));
const rpc = ethereum();
for (const functionName of ['getPendingCheckpointNumber', 'getProvenCheckpointNumber'] as const) {
  assert.equal(await rpc.readContract({ address: native, abi: RollupAbi, functionName }), 0n);
}
assert.equal((await rpc.getLogs({ address: native, event: RollupAbi.find(e =>
  e.type === 'event' && e.name === 'CheckpointProposed')!, fromBlock: 0n })).length, 0);
console.log('PASS proving deadline drops the signed deployment without a proposal, proof, or tip advance');
