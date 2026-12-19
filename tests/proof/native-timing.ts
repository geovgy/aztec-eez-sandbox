// A cold native network needs a setup checkpoint before it can settle
// this one EEZ request. Report the two clocks separately for each block.
import assert from 'node:assert/strict';
import { decodeFunctionData, getAbiItem, parseEventLogs, toFunctionSelector } from 'viem';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { aztec } from '../../src/aztec.ts';
import { verifyEpoch } from '../../src/epoch-verifier.ts';
import { ethereum } from '../../src/ethereum.ts';
import { runOperation, values } from '../../src/operations.ts';
import { proofBrokers, proofWindow } from '../../src/proof-config.ts';
import { settlementInputs } from '../../src/settled-request.ts';
import { artifact, read } from '../../src/state.ts';
import { checkRejectedApplication, verifyTiming } from './measure.ts';

const { native, proofMode, proofWindowMs, epochVerifier, domain } = read('network');
assert.equal(proofMode, 'native');
assert.equal(proofWindowMs, proofWindow());
assert.deepEqual(read('network').proofBrokers, proofBrokers('native', 1));
const rpc = ethereum();
const az = await aztec();
try {
  const before = await values(az);
  const parent = (await rpc.getBlock()).hash;
  const result = await runOperation(az, true);
  if (result.status === 'reverted' && result.reason === 'Aztec proof missed its publication window') {
    await checkRejectedApplication(az, parent, before, result);
  }
  assert.equal(result.status, 'settled', JSON.stringify(result));
  const next = before.aztecCounter + 1;
  assert.equal(result.result, next);
  assert.deepEqual(await values(az), { ...before, aztecCounter: next, ethereumStored: next });
  const events = await rpc.getLogs({ address: native, fromBlock: 0n, strict: true,
    event: getAbiItem({ abi: RollupAbi, name: 'CheckpointProposed' }) });
  assert.equal(events.length, 2);
  assert.equal(events[1].transactionHash, result.ethereumTx);
  assert.equal(events[1].args.archive, result.archive);
  for (const event of events) {
    const { archive, checkpointNumber } = event.args;
    const clock = read('proof-' + archive);
    assert.equal(clock.mode, proofMode);
    assert.equal(clock.window, proofWindowMs);
    assert.equal(clock.archive, archive);
    assert.equal(BigInt(clock.checkpoint), checkpointNumber);
    const block = await rpc.getBlock({ blockHash: event.blockHash });
    verifyTiming(block, [clock]);
    await verifyEpoch(epochVerifier, domain, clock.evidence);
    const tx = await rpc.getTransaction({ hash: event.transactionHash });
    const submit = getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' });
    const calls = [...settlementInputs(tx.to, tx.input, native)].filter(data => data.startsWith(toFunctionSelector(submit)));
    assert.equal(calls.length, 1);
    const { args: [epoch] } = decodeFunctionData({ abi: [submit], data: calls[0] });
    assert.equal(epoch.proof, clock.evidence.proof);
    assert.equal(epoch.args.endArchive, archive);
    assert.equal(epoch.args.previousArchive, clock.previous);
    const receipt = await rpc.getTransactionReceipt({ hash: event.transactionHash });
    assert.equal(receipt.status, 'success');
    const proofs = parseEventLogs({ abi: RollupAbi, eventName: 'L2ProofVerified',
      logs: receipt.logs.filter(l => l.address.toLowerCase() === native.toLowerCase()) });
    assert.equal(proofs.length, 1);
    assert.equal(proofs[0].args.checkpointNumber, checkpointNumber);
    assert.ok(proofs[0].logIndex > event.logIndex);
    if (event.transactionHash === result.ethereumTx) {
      const { registry, rollupId } = read('deployment');
      const posts = parseEventLogs({ abi: artifact('EEZ').abi, eventName: 'BatchPosted',
        logs: receipt.logs.filter(l => l.address.toLowerCase() === registry.toLowerCase()) });
      assert.equal(posts.length, 1);
      assert.ok(posts[0].logIndex > proofs[0].logIndex);
      assert.equal((await rpc.readContract({ address: registry, abi: artifact('EEZ').abi,
        functionName: 'rollups', args: [BigInt(rollupId)], blockNumber: event.blockNumber }))[1], archive);
    }
  }
  assert.deepEqual(await runOperation(az, true, { id: result.id }), result);
  assert.deepEqual(await values(az), { ...before, aztecCounter: next, ethereumStored: next });
  console.log('PASS fresh Ethereum to Aztec settlement, verified native proofs, EEZ root and receipt replay', result.ethereumTx);
} finally {
  await az.wallet.stop();
}
