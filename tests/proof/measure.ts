import assert from 'node:assert/strict';
import { getAbiItem, type Hex } from 'viem';
import { SLOT_MS, type ProofClock } from '../../src/proof-timing.ts';
import { readdirSync } from 'node:fs';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import type { AztecSession } from '../../src/aztec.ts';
import { verifyEpoch } from '../../src/epoch-verifier.ts';
import { ethereum, settlementABI } from '../../src/ethereum.ts';
import { runOperation, values } from '../../src/operations.ts';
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

export async function checkRejectedDeployment(reason: string, { allowPrepared = false } = {}) {
  const { native, epochVerifier, domain, proofWindowMs } = read('network');
  const files = readdirSync(stateDir());
  const records = files.filter(name => /^rejected-0x[0-9a-f]{64}\.json$/.test(name));
  assert.equal(records.length, 1);
  assert.deepEqual(read(records[0].slice(0, -5)), { checkpoint: 1, reason });
  assert.equal(has('deployment'), false);
  assert.ok(!files.some(name => name.startsWith('publication-')));
  for (const name of files.filter(name => name.startsWith('proof-'))) {
    assert.ok(allowPrepared);
    assert.equal(name, records[0].replace('rejected-', 'proof-'));
    const proof = read(name.slice(0, -5));
    assert.equal(proof.mode, 'native');
    assert.equal(proof.window, proofWindowMs);
    assert.equal(proof.checkpoint, 1);
    assert.equal(proof.archive, name.slice(6, -5));
    assert.deepEqual(proof.evidence.fields.slice(0, 2), [proof.previous, proof.archive]);
    await verifyEpoch(epochVerifier, domain, proof.evidence);
  }
  const rpc = ethereum();
  for (const functionName of ['getPendingCheckpointNumber', 'getProvenCheckpointNumber'] as const) {
    assert.equal(await rpc.readContract({ address: native, abi: RollupAbi, functionName }), 0n);
  }
  for (const name of ['CheckpointProposed', 'L2ProofVerified'] as const) {
    const event = getAbiItem({ abi: RollupAbi, name });
    assert.equal((await rpc.getLogs({ address: native, event, fromBlock: 0n })).length, 0);
  }
}

// Both cold timing tests begin with exactly one accepted setup checkpoint.
// An expired application must leave that checkpoint and the L1 head intact,
// even when the caller repeats the request after losing the response.
export async function checkRejectedApplication(az: AztecSession, parent: Hex, before: Awaited<ReturnType<typeof values>>,
  result: { id: Hex; status: string; reason: string }) {
  assert.equal(result.status, 'reverted');
  assert.equal(result.reason, 'Aztec proof missed its publication window');
  const { native, proofMode } = read('network');
  const { settlement } = read('deployment');
  const rpc = ethereum();
  assert.deepEqual(await runOperation(az, true, { id: result.id }), result);
  assert.deepEqual(await values(az), before);
  assert.equal((await rpc.getBlock()).hash, parent);
  assert.equal(await rpc.readContract({ address: settlement, abi: settlementABI(),
    functionName: 'completed', args: [result.id] }), false);
  for (const functionName of ['getPendingCheckpointNumber', 'getProvenCheckpointNumber'] as const) {
    assert.equal(await rpc.readContract({ address: native, abi: RollupAbi, functionName }), 1n);
  }
  assert.equal(readdirSync(stateDir()).filter(name => name.startsWith('publication-')).length, 1);
  assert.ok(!has('receipt-' + result.id));
  console.log('PASS', proofMode, 'application expiry and replay preserved the L1 head, both tips and both applications');
}
