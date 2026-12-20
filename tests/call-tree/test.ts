import assert from 'node:assert/strict';
import { encodeErrorResult, encodeFunctionData, parseEventLogs, toHex, type Hex } from 'viem';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { composeAztec, composeAztecBatch, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { compose, registerProxy } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { loadArtifact } from '../../src/replies.ts';
import { children, type TreeCall } from '../../src/call-tree.ts';
import { artifact, has, read, save } from '../../src/state.ts';
import { staticRecovery } from './static-recovery.ts';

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
  const l2Call = (sig: string, args: string[]) => noirCalldata(sig, args).then(data =>
    composeAztec(az, app.address.toString(), data, undefined, az.alternate.toString()));
  const rollbackSpans = async (hash: Hex) => {
    const receipt = await rpc.getTransactionReceipt({ hash });
    const registry = read('deployment').registry.toLowerCase();
    const spans = parseEventLogs({
      abi: artifact('EEZ').abi, eventName: 'CallsReverted',
      logs: receipt.logs.filter(log => log.address.toLowerCase() === registry),
    });
    return spans.map(({ args }) => [args.entryIndex, args.startL2ToL1Call, args.nCalls]);
  };
  const max = (1n << 64n) - 1n;
  await staticRecovery(az, ethRead(4), sender.address);
  assert.deepEqual(await values(), [0n, 0n]);
  const direct = await l2Call('static_read_then_rollback_write()', []);
  assert.equal(direct.status, 'settled');
  assert.ok(direct.aztecTx);
  assert.deepEqual(direct.results, [0n, 5n, 0n].map(value => toHex(value, { size: 32 })));
  const directTree = read('intent-' + direct.id).tree as TreeCall[];
  const directRead = encodeFunctionData({ abi, functionName: 'readChain', args: [0] });
  const bump = encodeFunctionData({ abi, functionName: 'bump', args: [5n] });
  assert.ok(directTree.every(call => call.parent === 0 && !call.fromEthereum && call.success &&
    call.evmApp.toLowerCase() === eth.address.toLowerCase()));
  assert.deepEqual(directTree.map(call => [call.data, call.isStatic, !!call.rollback]),
    [[directRead, true, false], [bump, false, true], [directRead, true, false]]);
  assert.deepEqual(await rollbackSpans(direct.ethereumTx), [[0n, 1n, 1n]]);
  assert.deepEqual(await values(), [0n, 0n]);
  console.log('PASS staticReadThenRollbackWriteL2 reads the Ethereum counter before and after rolling back only bump(5)');

  const l1 = await compose(az, step(max), undefined, sender.address);
  assert.equal(l1.status, 'settled');
  assert.equal(l1.applicationSender, sender.address.toLowerCase());
  assert.equal(read('intent-' + l1.id).tree.length, 5);
  assert.equal(BigInt(l1.results[0]), 15n);
  assert.deepEqual(await values(), [3n, 3n]);
  console.log('PASS five crossings from a direct Ethereum wallet');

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

  const readCall = { chain: 'aztec' as const, to: app.address.toString(), data: await noirCalldata('read_tree(u32)', ['4']) };
  const upper = (address: Hex) => ('0x' + address.slice(2).toUpperCase()) as Hex;
  const batchRead = await composeAztecBatch(az, [{ ...readCall, to: upper(readCall.to) }], undefined, upper(az.alternate.toString()));
  assert.equal(batchRead.status, 'settled');
  const afterBatch = await rpc.getBlock({ blockTag: 'latest' });
  assert.deepEqual(await composeAztecBatch(az, [readCall], batchRead.id, az.alternate.toString()), batchRead);
  // Before normalization the ABI encoder kept the original hex spelling
  // of a bytes32 address inside the persisted account call list.
  const legacy = read('intent-' + batchRead.id);
  const encoded = legacy.request.data;
  legacy.request.data = encoded.replace(readCall.to.slice(2), upper(readCall.to).slice(2));
  assert.notEqual(legacy.request.data, encoded);
  assert.equal(legacy.request.data.toLowerCase(), encoded);
  save('intent-' + batchRead.id, legacy);
  assert.deepEqual(await composeAztecBatch(az, [readCall], batchRead.id, az.alternate.toString()), batchRead);
  const changed = { ...readCall, data: await noirCalldata('read_tree(u32)', ['3']) };
  await assert.rejects(composeAztecBatch(az, [changed], batchRead.id, az.alternate.toString()), /Operation ID conflict/);
  assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, afterBatch.hash);
  console.log('PASS Aztec call-list recovery accepts legacy mixed-case intents and rejects changed bytes', batchRead.id);

  const aztecStaticRates = await l2Call('static_rate_changes()', []);
  assert.equal(aztecStaticRates.status, 'settled');
  assert.ok(aztecStaticRates.aztecTx);
  assert.deepEqual(aztecStaticRates.results.map((result: string) => BigInt(result)), [1n, 2n, 1n]);
  assert.equal(read('intent-' + aztecStaticRates.id).tree.length, 6);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS identical Aztec static reads select the EEZ candidate with the live callback value');

  for (const fromEthereum of [true, false]) {
    const receipt = fromEthereum ? await compose(az, {
      to: eth.address, data: encodeFunctionData({ abi, functionName: 'startAztecNestedRates' }),
    }, undefined, sender.address) : await l2Call('start_ethereum_nested_rates()', []);
    assert.equal(receipt.status, 'settled');
    assert.ok(receipt.aztecTx);
    assert.deepEqual(receipt.results.map((value: string) => BigInt(value)), [121n]);
    const tree = read('intent-' + receipt.id).tree as TreeCall[];
    assert.equal(tree.length, 7);
    assert.deepEqual(children(tree, 0).map(({ id }) => id), [1]);
    const reads = children(tree, 1);
    assert.equal(new Set(reads.map(({ call }) => call.data)).size, 1);
    assert.deepEqual(reads.map(({ call }) => [call.fromEthereum, call.isStatic, BigInt(call.result)]),
      [1n, 2n, 1n].map(value => [!fromEthereum, true, value]));
    assert.deepEqual(reads.map(({ id }) => children(tree, id).map(({ call }) => BigInt(call.result))),
      [[1n], [2n], [1n]]);
    assert.deepEqual(await values(), [6n, 6n]);
    console.log(`PASS ${fromEthereum ? 'Aztec' : 'Ethereum'} reentrant static reads see local writes inside one remote frame`);
  }

  const rejection = encodeErrorResult({ abi, errorName: 'Rejected', args: [123n] });
  for (const fromEthereum of [true, false]) {
    const receipt = fromEthereum ? await compose(az, {
      to: eth.address, data: encodeFunctionData({ abi, functionName: 'staticRateRetry' }),
    }, undefined, sender.address) : await l2Call('static_rate_retry()', []);
    assert.equal(receipt.status, 'settled');
    assert.equal(receipt.results[0], rejection);
    assert.deepEqual(receipt.results.slice(1).map((value: string) => BigInt(value)), [2n]);
    const tree = read('intent-' + receipt.id).tree as TreeCall[];
    assert.deepEqual(children(tree, 0).map(({ call }) => [call.isStatic, call.success]), [[true, false], [true, true]]);
    assert.deepEqual(await values(), [6n, 6n]);
    console.log(`PASS ${fromEthereum ? 'Ethereum' : 'Aztec'} catches an ordinary static revert and retries after a local write`);
  }

  for (const { earlierRead, enclosedRate, retryRate, expected } of [
    { earlierRead: false, enclosedRate: 1, retryRate: 2, expected: [1n, 2n, 1n] },
    { earlierRead: false, enclosedRate: 1, retryRate: 1, expected: [1n, 1n] },
    { earlierRead: true, enclosedRate: 1, retryRate: 1, expected: [1n, 1n, 1n] },
    { earlierRead: true, enclosedRate: 2, retryRate: 1, expected: [1n, 2n, 1n] },
  ]) {
    const receipt = await l2Call('retry_enclosed_static(bool,u128,u128)',
      [earlierRead ? '1' : '0', String(enclosedRate), String(retryRate)]);
    assert.equal(receipt.status, 'settled');
    assert.ok(receipt.aztecTx);
    assert.deepEqual(receipt.results.map((value: string) => BigInt(value)), expected);
    const tree = read('intent-' + receipt.id).tree as TreeCall[];
    const reads = children(tree, 0);
    assert.equal(new Set(reads.map(({ call }) => call.data)).size, 1);
    assert.deepEqual(reads.map(({ call }) => [call.isStatic, call.success, BigInt(call.result)]),
      expected.map(value => [true, true, value]));
    assert.deepEqual(reads.map(({ id }) => children(tree, id).map(({ call }) => BigInt(call.result))),
      expected.map(value => [value]));
    assert.deepEqual(await values(), [6n, 6n]);
    if (earlierRead) assert.equal(reads.at(-1)?.call.replayOf, reads[0].id);
    console.log(`PASS Aztec retries after a caught enclosing revert and reads ${expected.join(', ')} (${earlierRead ? 'with' : 'without'} an earlier read)`);
  }

  for (const fromEthereum of [true, false]) {
    const receipt = fromEthereum ? await compose(az, {
      to: eth.address, data: encodeFunctionData({ abi, functionName: 'repeatFailure' }),
    }, undefined, sender.address) : await l2Call('repeat_failure()', []);
    assert.equal(receipt.status, 'settled');
    assert.deepEqual(receipt.results, [rejection, rejection]);
    const tree = read('intent-' + receipt.id).tree as TreeCall[];
    assert.equal(tree.length, 6);
    assert.deepEqual(children(tree, 0).map(({ call }) => [call.isStatic, call.success]), [[false, false], [false, false]]);
    assert.deepEqual(await values(), [6n, 6n]);
    console.log(`PASS ${fromEthereum ? 'Ethereum' : 'Aztec'} catches both attempts of the same naturally reverting write`);
  }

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
  assert.deepEqual(await rollbackSpans(forcedAztec.ethereumTx), [[0n, 0n, 2n]]);
  console.log('PASS an Aztec catch forces Ethereum span rollback, but retains the follow-up');

  const identical = await compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'forceIdenticalRetry' }),
  }, undefined, sender.address);
  assert.equal(identical.status, 'settled');
  assert.deepEqual(identical.results.map((result: string) => BigInt(result)), [13n, 13n]);
  assert.deepEqual(await values(), [12n, 13n]);
  const retryRegistry = {
    address: read('deployment').registry, abi: artifact('EEZ').abi,
    blockNumber: BigInt(identical.ethereumBlock), args: [1n],
  } as const;
  const [cursor, length, [, root, etherBalance]] = await Promise.all([
    rpc.readContract({ ...retryRegistry, functionName: 'entryQueueIndex' }),
    rpc.readContract({ ...retryRegistry, functionName: 'queueLength' }),
    rpc.readContract({ ...retryRegistry, functionName: 'rollups' }),
  ]);
  assert.equal(cursor, 1n);
  assert.equal(length, 1n);
  assert.equal(root, identical.archive);
  assert.equal(etherBalance, 0n);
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
  assert.deepEqual(aztecRetry.results.map((result: string) => BigInt(result)), [29n, 29n, 14n, 16n]);
  assert.deepEqual(await values(), [16n, 14n]);
  console.log('PASS Aztec retries the identical remote write and callback, then reads the new state and commits a distinct write');

  const staticRates = await compose(az, {
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'staticRateChanges' }),
  }, undefined, sender.address);
  assert.equal(staticRates.status, 'settled');
  assert.deepEqual(staticRates.results.map((result: string) => BigInt(result)), [1n, 2n, 1n]);
  assert.equal(staticRates.aztecTx, undefined);
  assert.deepEqual(await values(), [16n, 14n]);
  console.log('PASS identical Ethereum static reads select the EEZ candidate with the live callback value');

  for (const keepWrite of [false, true]) {
    const [beforeEthereum, beforeAztec] = await values();
    const retained = beforeEthereum + BigInt(keepWrite);
    const receipt = await l2Call('retry_static_after_remote_write(bool)', [keepWrite ? '1' : '0']);
    assert.equal(receipt.status, 'settled');
    assert.ok(receipt.aztecTx);
    assert.deepEqual(receipt.results.map((result: string) => BigInt(result)),
      [...(keepWrite ? [retained] : []), 1n, retained + 1n, 2n, 1n]);
    const tree = read('intent-' + receipt.id).tree as TreeCall[];
    const crossings = children(tree, 0).slice(keepWrite ? 1 : 0);
    assert.deepEqual(crossings.map(({ call }) => [call.isStatic, call.success, !!call.rollback]),
      [[true, true, false], [false, true, true], [true, true, true], [true, true, false]]);
    const reads = crossings.filter(({ call }) => call.isStatic);
    assert.equal(new Set(reads.map(({ call }) => call.data)).size, 1);
    assert.deepEqual(reads.map(({ id }) => children(tree, id).map(({ call }) => BigInt(call.result))),
      [[1n], [2n], [1n]]);
    assert.deepEqual(await values(), [retained, beforeAztec]);
    console.log(`PASS Aztec restores the static lookup window after reverting a remote write (${keepWrite ? 'with' : 'without'} an earlier committed write)`);
  }

} finally {
  await az.wallet.stop();
}
