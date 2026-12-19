// Exercise the actual publisher path on an isolated simulation network.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import {
  decodeErrorResult, decodeFunctionData, encodeFunctionData, getAbiItem, multicall3Abi, parseAbi, type Hex, type TransactionSerialized,
} from 'viem';
import { deployer, ethereum, multicall, settlementABI } from '../../src/ethereum.ts';
import { sendPublisherTransaction, withL1Lock } from '../../src/l1-bundle.ts';
import { settlementInputs } from '../../src/settled-request.ts';
import { artifact, has, read, save, stateDir } from '../../src/state.ts';

const { native, proofMode } = read('network');
assert.equal(proofMode, 'simulate');
// Only the two operations rejected in the publisher have a failed record.
// A Noir caller revert deletes the AVM log before a settlement is formed.
const errors = [...artifact('EEZ').abi, ...parseAbi(['error Error(string)'])] as const;
const failed = readdirSync(stateDir()).filter(name => /^failed-0x[0-9a-f]{64}\.json$/.test(name));
assert.equal(failed.length, 2);
const directions = new Set<boolean>();
for (const file of failed) {
  const { id, aztecTx } = read(file.slice(0, -5));
  const { request, failure, isolated, corrected } = read('preview-' + id);
  const { archive, checkpoint } = read('attempt-' + id);
  const { settlement } = read('deployment');
  const bundle = decodeFunctionData({ abi: multicall3Abi, data: request.data });
  assert.equal(bundle.functionName, 'aggregate3');
  const [legs] = bundle.args;
  assert.deepEqual(legs.map(leg => leg.target.toLowerCase()), [native, native, settlement].map(a => a.toLowerCase()));
  assert.ok(legs.every(leg => !leg.allowFailure));
  const proposal = decodeFunctionData({ abi: RollupAbi, data: legs[0].callData });
  assert.equal(proposal.functionName, 'propose');
  assert.equal(proposal.args[0].archive, archive);
  const proof = decodeFunctionData({ abi: RollupAbi, data: legs[1].callData });
  assert.equal(proof.functionName, 'submitEpochRootProof');
  assert.equal(proof.args[0].args.endArchive, archive);
  assert.equal(proof.args[0].end, BigInt(checkpoint));
  const call = decodeFunctionData({ abi: settlementABI(), data: legs[2].callData });
  assert.equal(call.functionName, 'settle');
  const [op] = call.args;
  assert.deepEqual([op.id, op.aztecTx, op.archive, op.checkpoint], [id, aztecTx, archive, BigInt(checkpoint)]);
  assert.equal(failure.success, false);
  assert.deepEqual(decodeErrorResult({ abi: errors, data: failure.returnData }).args, ['Multicall3: call failed']);
  assert.deepEqual(isolated.map((e: { success: boolean }) => e.success), [true, true, false]);
  const cause = decodeErrorResult({ abi: errors, data: isolated[2].returnData });
  directions.add(op.fromEthereum);
  if (op.fromEthereum) {
    assert.equal(op.failAfterReturn, true);
    assert.equal(cause.errorName, 'Error');
    assert.deepEqual(cause.args, ['caller reverted after return']);
    console.log('PASS simulated proposal and epoch succeeded before the Solidity caller reverted after return');
  } else {
    assert.equal(cause.errorName, 'AllImmediateL2TxsFailed');
    assert.equal(corrected.current, op.result);
    assert.equal(corrected.success, true);
    console.log('PASS stale simulated result', op.result, 'rejected, and corrected strict bundle accepted at', op.result + 1);
  }
}
assert.deepEqual(directions, new Set([true, false]));

// Reuse a consumed proposal, so a permissive outer multicall succeeds
// without a new native checkpoint or proof event.
const rpc = ethereum();
const [event] = await rpc.getLogs({ address: native, fromBlock: 0n,
  event: getAbiItem({ abi: RollupAbi, name: 'CheckpointProposed' }) });
const original = await rpc.getTransaction({ hash: event.transactionHash });
const [propose, submit] = settlementInputs(original.to, original.input, native);
const abi = [getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' })] as const;
const { args: [epoch] } = decodeFunctionData({ abi, data: submit });
const record = read('proof-' + epoch.args.endArchive);
const nonce = await rpc.getTransactionCount({ address: deployer.address });
const gasLimit = 12_000_000n;
async function signed(inputs: Hex[]) {
  const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3',
    args: [inputs.map(callData => ({ target: native, allowFailure: true, callData }))] });
  const raw = await deployer.signTransaction({ to: multicall, data, nonce, chainId: 31337,
    type: 'eip1559', gas: gasLimit, maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  return () => sendPublisherTransaction(raw as TransactionSerialized, { to: multicall, data },
    { account: deployer.address, nonce, gasLimit }, async () => assert.fail('Unprotected fallback publication'));
}
const head = await rpc.getBlock({ blockTag: 'latest' });
const replay = await signed([propose, submit]);
mock.timers.enable({ apis: ['Date'], now: record.start + record.elapsedMs });
try {
  for (const invalid of [[propose], [submit], [submit, propose], [propose, submit, submit]]) {
    await assert.rejects((await signed(invalid))(), /Expected one native proposal/);
  }
  const changed = encodeFunctionData({ abi, functionName: 'submitEpochRootProof', args: [{ ...epoch, proof: '0x01' }] });
  await assert.rejects((await signed([propose, changed]))(), /differs from the sealed proof/);
  await assert.rejects(replay(), /stale L1 parent/);
  assert.equal(has('candidate-block'), false);
  console.log('PASS a previously prepared native transaction cannot publish at a different L1 parent');

  // Change only the test record's parent so this consumed proposal can
  // also exercise the independent receipt and expiry guards.
  save('proof-' + record.archive, { ...record, parentBlock: head.hash });
  await assert.rejects(replay(), /Missing native proposal or verified proof/);
  assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, head.hash);
  console.log('PASS missing, reordered, duplicate and substituted proof calls rejected even if the outer receipt succeeds');

  let late: Promise<void> | undefined;
  await withL1Lock(async () => {
    late = assert.rejects(replay(), /missed its publication window/);
    await delay(100);
    mock.timers.setTime(record.start + record.window);
  });
  await late;
  await assert.rejects(replay(), /missed its publication window/);
  assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, head.hash);
  assert.equal(await rpc.getTransactionCount({ address: deployer.address }), nonce);
  assert.equal(has('candidate-block'), false);
  console.log('PASS expiry while waiting for the builder and on resubmission leaves the head and nonce unchanged');
} finally {
  save('proof-' + record.archive, record);
  mock.timers.reset();
}
