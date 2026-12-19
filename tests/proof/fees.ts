// Hold Anvil in the expensive slot while the idle wallet's projections
// advance through the two-slot fee oracle delay. Only L1 time is controlled.
// Both settlement attempts keep the normal proof window.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createTestClient, http } from 'viem';
import { foundry } from 'viem/chains';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { ManaUsageEstimate } from '@aztec-labs/stdlib/gas';
import { Tx } from '@aztec-labs/stdlib/tx';
import { aztec, walletFeePadding } from '../../src/aztec.ts';
import { ethereum } from '../../src/ethereum.ts';
import { runOperation, values } from '../../src/operations.ts';
import { read } from '../../src/state.ts';

const { l1, native, proofMode } = read('network');
assert.equal(proofMode, 'simulate');
const rpc = ethereum();
const test = createTestClient({ chain: foundry, mode: 'anvil', transport: http(l1) });
const rollup = { address: native, abi: RollupAbi } as const;
const az = await aztec();
try {
  // Slot 8 is the first eligible fee update on a fresh v6 rollup.
  const current = await rpc.readContract({ ...rollup, functionName: 'getCurrentSlot' });
  const target = current < 8n ? 8n : current + 5n;
  const duration = await rpc.readContract({ ...rollup, functionName: 'getSlotDuration' });
  const timestamp = await rpc.readContract({ ...rollup, functionName: 'getTimestampForSlot', args: [target] });
  await test.setNextBlockTimestamp({ timestamp });
  await test.setNextBlockBaseFeePerGas({ baseFeePerGas: 7_000_000n });
  const first = await runOperation(az, true);
  assert.equal(first.status, 'settled', JSON.stringify(first));
  const price = (offset: bigint) => rpc.readContract({ ...rollup, functionName: 'getManaMinFeeAt',
    args: [timestamp + offset * duration, true] });
  const pending = await price(1n);
  assert.ok(pending > await price(2n));

  // Let the SDK's clock advance, then refresh its L1-backed fee projection
  // with an empty block. No checkpoint is being proved during this wait.
  await delay(Number(duration) * 2_000 + 5_000);
  await test.mine({ blocks: 1 });
  assert.equal(await rpc.readContract({ ...rollup, functionName: 'getCurrentSlot' }), target);
  let cap = pending;
  for (let i = 0; i < 30 && cap >= pending; i++) {
    await delay(500);
    const projected = await az.node.getPredictedMinFees(ManaUsageEstimate.Limit);
    assert.ok(projected.length);
    cap = projected.reduce((max, f) => f.feePerL2Gas > max ? f.feePerL2Gas : max, 0n) * BigInt(1 + walletFeePadding);
  }
  assert.ok(cap < pending, 'Expected the projected fees with normal wallet padding to miss the pending slot');

  const before = await values(az);
  const result = await runOperation(az, true);
  assert.equal(result.status, 'settled', JSON.stringify(result));
  const tx = Tx.fromBuffer(Buffer.from(read('submitted-' + result.id).raw, 'hex'));
  const signed = tx.data.constants.txContext.gasSettings.maxFeesPerGas.feePerL2Gas;
  assert.ok(signed >= pending);
  const checkpoint = await rpc.readContract({ ...rollup, functionName: 'getCheckpoint', args: [BigInt(result.checkpoint)] });
  assert.equal(checkpoint.slotNumber, target + 1n);
  const value = before.aztecCounter + 1;
  assert.deepEqual(await values(az), { ...before, aztecCounter: value, ethereumStored: value });
  console.log('PASS idle wallet signed for the actual next slot', pending, 'despite a lower projected cap', cap);
} finally {
  await az.wallet.stop();
}
