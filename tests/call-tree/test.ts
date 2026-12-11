import assert from 'node:assert/strict';
import { encodeErrorResult, encodeFunctionData, parseAbi, parseEventLogs } from 'viem';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { composeAztec, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { compose, registerProxy } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, has, read } from '../../src/state.ts';

const az = await aztec();
try {
  const rpc = ethereum();
  const sender = ethereumAccounts()[1];
  const { abi, bytecode } = artifact('TreeCounter');
  const deployed = await rpc.waitForTransactionReceipt({
    hash: await evmWallet().deployContract({ abi, bytecode: bytecode.object, args: [sender.address] }),
  });
  assert.equal(deployed.status, 'success');
  assert.ok(deployed.contractAddress);
  const eth = { address: deployed.contractAddress, abi };
  const outbound = await registerEthereumProxy(az, eth.address);
  const noir = loadArtifact('tests/call-tree/noir/target/eez_tree_fixture-TreeCounter.json');
  const { contract: app } = await Contract.deploy(az.wallet, noir,
    [read('custom').router, BigInt(eth.address), outbound.proxy, az.alternate])
    .send({ from: az.operator, wait: checkpointWait });
  const { proxy } = await registerProxy(az, app.address.toString());
  assert.equal((await rpc.waitForTransactionReceipt({ hash: await evmWallet().writeContract({
    ...eth, account: sender, functionName: 'bind', args: [proxy],
  }) })).status, 'success');

  const values = async () => Promise.all([
    rpc.readContract({ ...eth, functionName: 'ticks' }),
    app.methods.ticks().simulate({ from: az.user }).then(({ result }) => BigInt(result)),
  ]);
  const step = (deadline: bigint, hops = 5) => ({
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'step', args: [hops, deadline] }),
  });
  const ethRead = (hops: number) => ({
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'peek', args: [hops] }),
  });
  const max = (1n << 64n) - 1n;
  assert.deepEqual(await values(), [0n, 0n]);
  const l1 = await compose(az, step(max), undefined, sender.address);
  assert.equal(l1.status, 'settled');
  assert.equal(l1.applicationSender, sender.address.toLowerCase());
  assert.equal(read('intent-' + l1.id).tree.length, 5);
  assert.equal(BigInt(l1.results[0]), 15n);
  assert.deepEqual(await values(), [3n, 3n]);
  console.log('PASS five crossings from a direct Ethereum wallet');

  const l2Call = (sig: string, args: string[]) => noirCalldata(sig, args).then(data =>
    composeAztec(az, app.address.toString(), data, undefined, az.alternate.toString()));
  const l2 = await l2Call('start(u32,bool)', ['5', '0']);
  assert.equal(l2.status, 'settled');
  assert.equal(read('intent-' + l2.id).tree.length, 5);
  assert.equal(BigInt(l2.results[0]), 30n);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS five crossings from a direct Aztec wallet');

  const reads1 = await compose(az, ethRead(4), undefined, sender.address);
  assert.equal(reads1.status, 'settled');
  assert.equal(reads1.aztecTx, undefined);
  assert.equal(BigInt(reads1.results[0]), 24n);
  const reads2 = await l2Call('read_tree(u32)', ['4']);
  assert.equal(reads2.status, 'settled');
  assert.equal(BigInt(reads2.results[0]), 24n);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS nested static calls in both directions');

  const aztecStaticRates = await l2Call('static_rate_changes()', []);
  assert.equal(aztecStaticRates.status, 'settled');
  assert.ok(aztecStaticRates.aztecTx);
  assert.deepEqual(aztecStaticRates.results.map((result: string) => BigInt(result)), [1n, 2n, 1n]);
  assert.equal(read('intent-' + aztecStaticRates.id).tree.length, 6);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS identical Aztec static reads select the EEZ candidate with the live callback value');

  const checkpoint = await az.node.getCheckpointNumber();
  const block = await rpc.getBlockNumber({ cacheTime: 0 });
  const failed = await compose(az, step(block), undefined, sender.address);
  assert.equal(failed.status, 'reverted');
  assert.equal(await rpc.getBlockNumber({ cacheTime: 0 }), block);
  await assert.rejects(l2Call('start(u32,bool)', ['5', '1']), /late Aztec failure/);
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS atomic rollback after nested calls from either origin');

  // Change Ethereum after discovery, so rollback must happen in settlement
  // rather than being an early rejection in the composer.
  const stale = await composeAztec({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      const independent = await evmWallet().writeContract({
        ...eth, account: sender, functionName: 'step', args: [0, max],
      });
      assert.equal((await rpc.waitForTransactionReceipt({ hash: independent })).status, 'success');
      return az.signAndSubmit(id, submit, feePayer);
    },
  }, app.address.toString(), await noirCalldata('start(u32,bool)', ['5', '0']), undefined, az.alternate.toString());
  assert.equal(stale.status, 'reverted');
  assert.ok(has('attempt-' + stale.id), 'a nested Aztec settlement must have been attempted');
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.deepEqual(await values(), [7n, 6n]);
  console.log('PASS stale data in an Aztec-origin call tree reverts both chains and retains the independent write');

  const rejection = encodeErrorResult({ abi, errorName: 'Rejected', args: [123n] });
  const catchAztec = (keepGoing: boolean) => compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'catchFailure', args: [2, keepGoing] }),
  }, undefined, sender.address);
  const lookup = await catchAztec(false);
  assert.equal(lookup.status, 'settled');
  assert.equal(lookup.results[0], rejection);
  assert.equal(lookup.aztecTx, undefined);
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.deepEqual(await values(), [7n, 6n]);
  const ethCaught = await catchAztec(true);
  assert.equal(ethCaught.status, 'settled');
  assert.equal(ethCaught.results[0], rejection);
  assert.deepEqual(await values(), [8n, 7n]);
  console.log('PASS Ethereum receives Aztec revert bytes, rolls back failed callbacks and can commit a later crossing');

  const azCaught = await l2Call('start_catch(u32)', ['2']);
  assert.equal(azCaught.status, 'settled');
  assert.equal(azCaught.results[0], rejection);
  assert.deepEqual(await values(), [9n, 9n]);
  console.log('PASS Aztec receives Ethereum revert bytes, rolls back failed callbacks and can commit a later crossing');

  const nested = await l2Call('start_nested_catch(u32)', ['2']);
  assert.equal(nested.status, 'settled');
  assert.deepEqual(await values(), [10n, 10n]);
  const staticEth = await compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'catchReadFailure' }),
  }, undefined, sender.address);
  assert.equal(staticEth.status, 'settled');
  assert.equal(staticEth.aztecTx, undefined);
  const staticAztec = await l2Call('start_catch_static()', []);
  assert.equal(staticAztec.status, 'settled');
  assert.equal(staticAztec.results[0], rejection);
  assert.deepEqual(await values(), [10n, 10n]);
  console.log('PASS nested caught reverts and failed static reads, including native AVM revert fields');

  const forceEthereum = (keepGoing: boolean) => compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'forceRollback', args: [keepGoing] }),
  }, undefined, sender.address);
  const forcedOnly = await forceEthereum(false);
  assert.equal(forcedOnly.status, 'settled');
  assert.equal(forcedOnly.aztecTx, undefined);
  assert.deepEqual(await values(), [10n, 10n]);
  const forcedEth = await forceEthereum(true);
  assert.equal(forcedEth.status, 'settled');
  assert.deepEqual(forcedEth.results.map((result: string) => BigInt(result)), [23n, 12n, 11n]);
  assert.deepEqual(await values(), [11n, 11n]);
  console.log('PASS an Ethereum catch rolls back successful remote sibling calls, but retains the follow-up');

  const forcedAztec = await l2Call('start_force_rollback(bool)', ['1']);
  assert.equal(forcedAztec.status, 'settled');
  assert.deepEqual(forcedAztec.results.map((result: string) => BigInt(result)), [25n, 13n, 12n]);
  assert.deepEqual(await values(), [12n, 12n]);
  const forcedReceipt = await rpc.getTransactionReceipt({ hash: forcedAztec.ethereumTx });
  const spans = parseEventLogs({
    abi: parseAbi(['event CallsReverted(uint256 indexed entryIndex,uint256 first,uint256 count)']),
    logs: forcedReceipt.logs.filter(log => log.address.toLowerCase() === read('deployment').registry.toLowerCase()),
  });
  assert.deepEqual(spans.map(log => [log.args.first, log.args.count]), [[0n, 2n]]);
  console.log('PASS an Aztec catch forces Ethereum span rollback, but retains the follow-up');

  const identical = await compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'forceIdenticalRetry' }),
  }, undefined, sender.address);
  assert.equal(identical.status, 'settled');
  assert.deepEqual(identical.results.map((result: string) => BigInt(result)), [13n, 13n]);
  assert.deepEqual(await values(), [12n, 13n]);
  console.log('PASS Ethereum retries the identical remote write with only one durable Aztec effect');

  const rethrown = await l2Call('start_catch_rethrow()', []);
  assert.equal(rethrown.status, 'settled');
  assert.equal(rethrown.results[0], rejection);
  assert.deepEqual(await values(), [13n, 13n]);
  console.log('PASS Aztec can catch an ordinary proxy rethrow and commit a later crossing');

  const staticFrame = await l2Call('start_catch_static_frame()', []);
  assert.equal(staticFrame.status, 'settled');
  assert.deepEqual(staticFrame.results.map((result: string) => BigInt(result)), [13n, 14n]);
  assert.deepEqual(await values(), [14n, 13n]);
  console.log('PASS a caught Aztec frame containing only a remote static read does not strand the cursor');

  const aztecRetry = await l2Call('start_identical_retry()', []);
  assert.equal(aztecRetry.status, 'settled');
  assert.deepEqual(aztecRetry.results.map((result: string) => BigInt(result)), [29n, 29n, 16n]);
  assert.deepEqual(await values(), [16n, 14n]);
  console.log('PASS Aztec retries the identical remote write and callback, then commits a distinct write');

  const staticRates = await compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'staticRateChanges' }),
  }, undefined, sender.address);
  assert.equal(staticRates.status, 'settled');
  assert.deepEqual(staticRates.results.map((result: string) => BigInt(result)), [1n, 2n, 1n]);
  assert.equal(staticRates.aztecTx, undefined);
  assert.deepEqual(await values(), [16n, 14n]);
  console.log('PASS identical Ethereum static reads select the EEZ candidate with the live callback value');

} finally {
  await az.wallet.stop();
}
