import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, encodeFunctionData, type Hex, keccak256, multicall3Abi, parseAbi, parseEventLogs, slice } from 'viem';
import { composeAztec, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { deployBooks, deployNoirBook } from './deploy.ts';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { uncapped } from '../../src/gas.ts';
import { compose, customCall, simulateCustom, type CustomRequest, registerPair } from '../../src/custom.ts';
import { ethereum, evmWallet, multicall } from '../../src/ethereum.ts';
import { newId, runOperation } from '../../src/operations.ts';
import { submitStaticRead } from '../../src/static-read.ts';
import { artifact, has, read, root, save, stateDir } from '../../src/state.ts';

const az = await aztec();
try {
  const abi = parseAbi([
    'function price(uint256 quantity) returns (uint256)',
    'function buy(uint256 quantity, uint256 ceiling)',
    'function readRemote()',
    'function readBuyRead(uint256 quantity, uint256 expectedBefore)',
    'function lastPrice() view returns (uint256)',
    'function lastCaller() view returns (address)',
    'function remoteBook() view returns (address)',
    'function bindProxy(address proxy)',
  ]);
  const rpc = ethereum();
  const { book, evmApp } = await deployBooks(az);
  const noirApp = book.address.toString();
  const unregistered = {
    direction: 'aztec-to-ethereum',
    noirApp,
    evmApp: read('deployment').counter,
    data: '0x12345678',
  } as const;
  await assert.rejects(customCall(az, unregistered), /Register this contract pair/);
  const registration = await registerPair(az, noirApp, evmApp);
  assert.equal(await rpc.readContract({ address: evmApp, abi, functionName: 'remoteBook' }), registration.proxy);
  await assert.rejects(rpc.simulateContract({
    address: evmApp, abi, functionName: 'bindProxy', args: [registration.proxy], account: evmWallet().account,
  }), /invalid proxy binding/);
  async function assertStaticProxyCall(hash: Hex, sender: string) {
    type Frame = { type: string; from: string; to?: string; calls?: Frame[] };
    const trace: Frame = await rpc.transport.request({
      method: 'debug_traceTransaction', params: [hash, { tracer: 'callTracer' }],
    });
    function matches(frame: Frame): boolean {
      return (frame.type === 'STATICCALL' && frame.from.toLowerCase() === sender.toLowerCase()
        && frame.to?.toLowerCase() === registration.proxy.toLowerCase()) || !!frame.calls?.some(matches);
    }
    assert.ok(matches(trace), 'the mined transaction must enter the EEZ proxy with STATICCALL');
  }
  const states = async () => [
    BigInt((await book.methods.last_price().simulate({ from: az.user })).result),
    await rpc.readContract({ address: evmApp, abi, functionName: 'lastPrice' }),
  ];
  const quantity = (1n << 54n) + 7n;
  const encoded = (n: bigint) => encodeAbiParameters([{ type: 'uint256' }], [n]);
  const data = encodeFunctionData({ abi, functionName: 'price', args: [quantity] });
  const buy = (ceiling: bigint) =>
    encodeFunctionData({
      abi,
      functionName: 'buy',
      args: [quantity, ceiling],
    });
  const inbound: CustomRequest = {
    direction: 'ethereum-to-aztec',
    noirApp,
    evmApp,
    data,
    callback: buy(quantity * 3n),
    returns: 'uint256',
  };
  const outbound: CustomRequest = { direction: 'aztec-to-ethereum', noirApp, evmApp, data, returns: 'uint256' };
  save('example-pair', { noirApp, evmApp });
  save('example-to-aztec', inbound);
  save('example-to-ethereum', outbound);

  const request = { ...inbound, id: newId() };
  const first = await customCall(az, request);
  assert.equal(first.status, 'settled');
  assert.equal(first.result, encoded(quantity * 3n));
  assert.deepEqual(await states(), [quantity * 3n, quantity * 3n]);
  assert.deepEqual(await customCall(az, request), first);
  console.log('Ethereum -> Aztec', first);

  await assert.rejects(simulateCustom(az, { ...outbound, gas: { ethereum: 100 } }), /CallFailed|revert/i);
  await assert.rejects(simulateCustom(az, { ...inbound, gas: { aztecL2: 100 } }), /gas|revert/i);
  const second = await customCall(az, { ...outbound, gas: { ethereum: 250_000 } });
  assert.equal(second.status, 'settled');
  assert.equal(second.result, encoded(quantity * 5n));
  assert.deepEqual(await states(), [quantity * 5n, quantity * 5n]);
  assert.equal(
    await rpc.readContract({ address: evmApp, abi, functionName: 'lastCaller' }),
    registration.proxy,
  );
  console.log('Aztec -> Ethereum', second);

  // The price changes provisionally on Noir before Solidity rejects the returned amount.
  const failed = await customCall(az, { ...inbound, callback: buy(0n) });
  assert.equal(failed.status, 'reverted');
  assert.deepEqual(await states(), [quantity * 5n, quantity * 5n]);
  console.log(
    'PASS rollback, authenticated proxy caller, full-width encoding and idempotent retry',
  );

  // A native Aztec write must be visible to the very next Ethereum static lookup.
  await book.methods.set_price(41n).send({ from: az.user, wait: checkpointWait });
  const checkpoint = await az.node.getCheckpointNumber();
  const readData = encodeFunctionData({ abi, functionName: 'lastPrice' });
  const readAztec = {
    ...inbound, isStatic: true, data: readData,
    callback: encodeFunctionData({ abi, functionName: 'readRemote' }),
  };
  const readEthereum = { ...outbound, isStatic: true, data: readData };
  save('example-read-aztec', readAztec);
  save('example-read-ethereum', readEthereum);

  const readRequest = { ...readAztec, id: newId() };
  const lookup = await customCall(az, readRequest);
  assert.equal(lookup.status, 'settled');
  assert.equal(lookup.result, encoded(41n));
  await assertStaticProxyCall(lookup.ethereumTx, evmApp);
  assert.equal(lookup.checkpoint, checkpoint.toString());
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.ok(!('aztecTx' in lookup));
  assert.deepEqual(await states(), [41n, 41n]);
  assert.deepEqual(await customCall(az, readRequest), lookup);
  await assert.rejects(customCall(az, { ...readRequest, isStatic: false }), /Operation ID conflict/);
  console.log('PASS Solidity view through the EEZ proxy, pinned checkpoint, and static receipt recovery', lookup);

  // The destination changes separately so a cached return cannot satisfy the test.
  const direct = await evmWallet().writeContract({ address: evmApp, abi, functionName: 'price', args: [17n] });
  assert.equal((await rpc.waitForTransactionReceipt({ hash: direct })).status, 'success');
  const aztecRead = await customCall(az, readEthereum);
  assert.equal(aztecRead.status, 'settled');
  assert.equal(aztecRead.result, encoded(85n));
  await assertStaticProxyCall(aztecRead.ethereumTx, read('deployment').registry);
  assert.deepEqual(await states(), [85n, 85n]);
  console.log('PASS Noir view through the router and EEZ static dispatch', aztecRead);

  await assert.rejects(customCall(az, { ...readEthereum, extra: '0x01' }), /application did not request the static call/);
  // Both price(uint256) implementations write storage and fail in a static frame.
  await assert.rejects(customCall(az, { ...readAztec, data }), /static|alter state|side effect/i);
  await assert.rejects(customCall(az, { ...readEthereum, data }), /revert/i);
  assert.deepEqual(await states(), [85n, 85n]);

  // The Ethereum callback issues a mutable CALL for which there is only a static entry.
  const wrongMode = await customCall(az, { ...readAztec, callback: buy(quantity * 3n) });
  assert.equal(wrongMode.status, 'reverted');
  assert.deepEqual(await states(), [85n, 85n]);
  console.log('PASS rejected writes to both static destinations and rolled back the mismatched callback');

  // The previously valid read is stale after the intervening Aztec transaction.
  const staleAnchor = { checkpoint: BigInt(checkpoint), archive: lookup.archive };
  const staleRoute = { gas: uncapped, noirApp: registration.noirApp, evmApp, data: readData, result: encoded(41n), callback: readAztec.callback };
  const stale = await submitStaticRead({ ...staleAnchor, id: newId() }, staleRoute);
  assert.equal(stale.status, 'reverted');
  assert.deepEqual(await states(), [85n, 85n]);

  // Change the Ethereum getter after quoting, immediately before Aztec submission.
  const changed = await customCall({
    ...az,
    async signAndSubmit(id, submit) {
      const hash = await evmWallet().writeContract({ address: evmApp, abi, functionName: 'price', args: [19n] });
      assert.equal((await rpc.waitForTransactionReceipt({ hash })).status, 'success');
      return await az.signAndSubmit(id, submit);
    },
  }, readEthereum);
  assert.equal(changed.status, 'reverted');
  assert.deepEqual(await states(), [85n, 95n]);
  console.log('PASS stale native archive and changed Ethereum getter rejected');

  if (read('network').customProtocolVersion >= 3) {
    const preview = await rpc.readContract({
      address: read('deployment').registry, abi: artifact('LocalRegistry').abi, functionName: 'batchPreview',
    });
    const simulation = {
      address: preview, abi: artifact('LocalBatchPreview').abi, functionName: 'quote',
      args: [[{ rollupId: BigInt(read('deployment').rollupId ?? 1), deliveryGas: 0, source: slice(keccak256(registration.noirApp), 12), target: evmApp, data, isStatic: false }]],
    } as const;
    assert.deepEqual((await rpc.simulateContract(simulation)).result, [encoded(quantity * 5n)]);
    const submittedPreview = await evmWallet().writeContract(simulation);
    assert.equal((await rpc.waitForTransactionReceipt({ hash: submittedPreview })).status, 'success');
    assert.deepEqual(await states(), [85n, 95n], 'even broadcasting a preview must discard its writes');

    save('example-batch-to-aztec', { calls: [readAztec, inbound, readAztec] });
    const groupedCallback = encodeFunctionData({ abi, functionName: 'readBuyRead', args: [quantity, 85n] });
    const batch = { id: newId(), calls: [
      { ...readAztec, callback: groupedCallback }, { ...inbound, callback: undefined }, { ...readAztec, callback: undefined },
    ] };
    const batchPreview = await simulateCustom(az, batch);
    assert.deepEqual(batchPreview.calls.map(c => c.result), [encoded(85n), encoded(quantity * 3n), encoded(quantity * 3n)]);
    assert.deepEqual(await states(), [85n, 95n]);
    assert.ok(!has('intent-' + batch.id) && !has('submitted-' + batch.id));
    const receipt = await customCall(az, batch);
    assert.equal(receipt.status, 'settled');
    assert.deepEqual(receipt.results, [encoded(85n), encoded(quantity * 3n), encoded(quantity * 3n)]);
    assert.deepEqual(await states(), [quantity * 3n, quantity * 3n]);
    assert.deepEqual(await customCall(az, batch), receipt);
    await assert.rejects(customCall(az, { ...batch, calls: batch.calls.slice(0, -1) }), /Operation ID conflict/);
    await assertStaticProxyCall(receipt.ethereumTx, evmApp);
    const checkOnePost = async (tx: Hex) => {
      const mined = await rpc.getTransactionReceipt({ hash: tx });
      const logs = parseEventLogs({ abi: parseAbi(['event BatchPosted(bytes32 sharedPublicInput, uint64[] rollupIds)']),
        logs: mined.logs.filter(l => l.address.toLowerCase() === read('deployment').registry.toLowerCase()) });
      assert.equal(logs.length, 1, 'one EEZ registry batch per transaction');
    };
    await checkOnePost(receipt.ethereumTx);
    console.log('PASS Ethereum-origin read/write/read in one batch', receipt);

    const reverse = { calls: [readEthereum, outbound, readEthereum] };
    save('example-batch-to-ethereum', reverse);
    const reversePreview = await simulateCustom(az, reverse);
    assert.deepEqual(reversePreview.calls.map(c => c.result), [encoded(quantity * 3n), encoded(quantity * 5n), encoded(quantity * 5n)]);
    assert.deepEqual(await states(), [quantity * 3n, quantity * 3n]);
    const reverseReceipt = await customCall(az, reverse);
    assert.equal(reverseReceipt.status, 'settled');
    assert.deepEqual(reverseReceipt.results, [encoded(quantity * 3n), encoded(quantity * 5n), encoded(quantity * 5n)]);
    assert.deepEqual(await states(), [quantity * 5n, quantity * 5n]);
    await assertStaticProxyCall(reverseReceipt.ethereumTx, read('deployment').registry);
    await checkOnePost(reverseReceipt.ethereumTx);
    console.log('PASS Aztec-origin read/write/read in one batch', reverseReceipt);

    const before = await az.node.getCheckpointNumber();
    const onlyReads = await customCall(az, { calls: [readAztec, readAztec] });
    assert.equal(onlyReads.status, 'settled');
    assert.deepEqual(onlyReads.results, [encoded(quantity * 5n), encoded(quantity * 5n)]);
    assert.ok(!('aztecTx' in onlyReads));
    assert.equal(await az.node.getCheckpointNumber(), before);
    await checkOnePost(onlyReads.ethereumTx);
    const revertedReads = await customCall(az, { calls: [{ ...readAztec, callback: buy(quantity * 3n) }, readAztec] });
    assert.equal(revertedReads.status, 'reverted');

    const lateFailure = await customCall(az, { calls: [inbound, readAztec, { ...inbound, callback: buy(0n) }] });
    assert.equal(lateFailure.status, 'reverted');
    assert.deepEqual(await states(), [quantity * 5n, quantity * 5n]);
    assert.equal(await az.node.getCheckpointNumber(), before);
    const twoWrites = await customCall(az, { calls: [inbound, readAztec, inbound] });
    assert.equal(twoWrites.status, 'settled');
    assert.deepEqual(twoWrites.results, Array(3).fill(encoded(quantity * 3n)));
    console.log('PASS static-only batch, intermediate root pinning, late batch rollback');

    const other = await deployBooks(az);
    if (read('network').customProtocolVersion >= 4) {
      assert.equal((await registerEthereumProxy(az, other.evmApp)).proxy, other.ethereumProxy);
      const nativeCall = (ceiling: string) => noirCalldata('buy_on_ethereum(Field)', [ceiling]);
      // An outbound-only Noir caller also works before it has a sender proxy on Ethereum.
      const caller = await deployNoirBook(az, other.evmApp, other.ethereumProxy);
      const source = caller.address.toString() as Hex;
      const identity = await rpc.readContract({
        address: read('deployment').registry, abi: artifact('EEZ').abi, functionName: 'computeCrossChainProxyAddress',
        args: [slice(keccak256(source), 12), 1n],
      });
      assert.equal(await rpc.getCode({ address: identity }), undefined);
      const firstNative = await composeAztec(az, source, await nativeCall('5'));
      assert.deepEqual(firstNative.results, [encoded(0n), encoded(5n)]);
      assert.equal(await rpc.readContract({ address: other.evmApp, abi, functionName: 'lastCaller' }), identity);
      const otherNoirApp = other.book.address.toString() as Hex;
      const pairIsRegistered = () => rpc.readContract({
        address: read('deployment').settlement, abi: artifact('LocalComposer').abi, functionName: 'registered',
        args: [otherNoirApp, other.evmApp],
      });
      assert.equal(await pairIsRegistered(), false);
      await compose(az, { to: other.evmApp,
        data: encodeFunctionData({ abi, functionName: 'buy', args: [7n, 21n] }) });
      const outer = { to: other.evmApp, data: encodeFunctionData({
        abi: parseAbi(['function buyFromLastPrice()']), functionName: 'buyFromLastPrice',
      }) };
      const discovered = await compose(az, outer);
      assert.equal(discovered.status, 'settled');
      assert.deepEqual(discovered.results, [encoded(21n), encoded(66n)]);
      assert.equal((await other.book.methods.last_price().simulate({ from: az.user })).result, 66n);
      assert.equal(await rpc.readContract({ address: other.evmApp, abi, functionName: 'lastPrice' }), 66n);
      await checkOnePost(discovered.ethereumTx);
      assert.deepEqual(await compose(az, outer, discovered.id), discovered);
      assert.equal(await pairIsRegistered(), false);
      console.log('PASS outer call discovered a static read and a dependent write with only the remote proxy registered');

      const input = await nativeCall('400');
      const native = await composeAztec(az, otherNoirApp, input);
      assert.equal(native.status, 'settled');
      assert.deepEqual(native.results, [encoded(66n), encoded(335n)]);
      const getter = encodeFunctionData({ abi: parseAbi(['function lastRemotePrice() view returns (uint256)']), functionName: 'lastRemotePrice' });
      const targets = [evmApp, other.evmApp];
      const aggregate = await compose(az, {
        to: multicall,
        data: encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [
          targets.map(target => ({ target, allowFailure: false, callData: getter })),
        ] }),
      });
      // Both Noir receivers check that their respective Solidity book called the proxy.
      assert.deepEqual(aggregate.results, [encoded(quantity * 3n), encoded(335n)]);
      await checkOnePost(aggregate.ethereumTx);
      await checkOnePost(native.ethereumTx);
      assert.deepEqual(await composeAztec(az, otherNoirApp, input, native.id), native);
      await assert.rejects(composeAztec(az, otherNoirApp, await nativeCall('1')), /above ceiling/);
      assert.equal((await other.book.methods.last_price().simulate({ from: az.user })).result, 335n);
      assert.equal(await rpc.readContract({ address: other.evmApp, abi, functionName: 'lastPrice' }), 335n);
      assert.equal(await rpc.readContract({ address: other.evmApp, abi, functionName: 'lastCaller' }), other.proxy);
      assert.equal(await pairIsRegistered(), false);
      console.log('PASS native Noir entry point discovered an Ethereum getter and dependent write, preserving caller and rollback');
    }
    const otherPair = await registerPair(az, other.book.address.toString(), other.evmApp);
    const readOther = { ...readEthereum, noirApp: otherPair.noirApp, evmApp: other.evmApp };
    const crossPair = { calls: [outbound, readOther] };
    const checkpointBefore = await az.node.getCheckpointNumber();
    const changedRead = await customCall({
      ...az,
      async signAndSubmit(id, submit) {
        const hash = await evmWallet().writeContract({ address: other.evmApp, abi, functionName: 'price', args: [11n] });
        assert.equal((await rpc.waitForTransactionReceipt({ hash })).status, 'success');
        return az.signAndSubmit(id, submit);
      },
    }, crossPair);
    assert.equal(changedRead.status, 'reverted');
    assert.deepEqual(await states(), [quantity * 3n, quantity * 3n]);
    assert.equal(await az.node.getCheckpointNumber(), checkpointBefore);
    const multiplePairs = await customCall(az, crossPair);
    assert.equal(multiplePairs.status, 'settled');
    assert.deepEqual(multiplePairs.results, [encoded(quantity * 5n), encoded(55n)]);
    assert.equal((await other.book.methods.last_price().simulate({ from: az.user })).result, 55n);
    await checkOnePost(multiplePairs.ethereumTx);
    console.log('PASS two registered pairs and rollback after a later Ethereum result changed');

    await assert.rejects(runOperation(az, true, { id: receipt.id }), /Operation ID conflict/);
    const clean = mkdtempSync(join(tmpdir(), 'eez-recovery-'));
    try {
      for (const file of ['network.json', 'deployment.json']) copyFileSync(join(stateDir(), file), join(clean, file));
      const env = { ...process.env, EEZ_STATE: clean, LOG_LEVEL: 'silent' };
      const recoverCli = (id: Hex) => JSON.parse(execFileSync(process.execPath, [join(root, 'src/recover.ts'), id],
        { env, encoding: 'utf8' }));
      const retryCli = (payload: unknown, expectedExit = 0) => {
        const file = join(clean, 'request.json');
        writeFileSync(file, JSON.stringify(payload));
        const outer = payload && typeof payload === 'object' && 'to' in payload;
        const args = outer ? ['compose', '--file', file] : ['call', file];
        const result = spawnSync(process.execPath, [join(root, 'src/custom-cli.ts'), ...args], { env, encoding: 'utf8' });
        if (result.error) throw result.error;
        assert.equal(result.status, expectedExit, result.stderr);
        return JSON.parse(result.stdout);
      };
      if (read('network').customProtocolVersion >= 4) {
        const failed = await submitStaticRead({ ...staleAnchor, id: newId() }, [{ isStatic: true, route: staleRoute }], evmApp);
        assert.equal(failed.status, 'reverted');
        const height = await rpc.getBlockNumber({ cacheTime: 0 });
        assert.deepEqual(retryCli({ id: failed.id, to: evmApp, data: staleRoute.callback }, 1), failed);
        assert.throws(() => retryCli({ id: failed.id, to: evmApp, data: buy(0n) }), /Operation ID conflict/);
        assert.equal(await rpc.getBlockNumber({ cacheTime: 0 }), height, 'a cold retry must not submit another transaction');
      }
      const l1Before = await rpc.getBlockNumber({ cacheTime: 0 });
      assert.deepEqual(recoverCli(first.id), first); // No saved router address.
      assert.deepEqual(recoverCli(wrongMode.id), wrongMode); // No event or local transaction hash.
      assert.deepEqual(recoverCli(revertedReads.id), revertedReads);
      assert.deepEqual(retryCli({ ...readAztec, callback: buy(quantity * 3n), id: wrongMode.id }, 1), wrongMode);
      assert.deepEqual(retryCli({ calls: [{ ...readAztec, callback: buy(quantity * 3n) }, readAztec], id: revertedReads.id }, 1), revertedReads);
      assert.throws(() => retryCli({ ...readAztec, id: wrongMode.id }), /Operation ID conflict/);
      assert.deepEqual(retryCli({ id: onlyReads.id, calls: [readAztec, readAztec] }), onlyReads);
      assert.deepEqual(retryCli(request), first);
      assert.deepEqual(retryCli(batch), receipt);
      assert.deepEqual(retryCli({ ...reverse, id: reverseReceipt.id }), reverseReceipt);
      assert.throws(() => retryCli({ ...batch, calls: [batch.calls[0], batch.calls[2], batch.calls[1]] }), /Operation ID conflict/);
      assert.throws(() => retryCli({ id: second.id, ...outbound, extra: '0x01' }), /Operation ID conflict/);
      assert.equal(await rpc.getBlockNumber({ cacheTime: 0 }), l1Before);
      console.log('PASS cold retries, counter ID collision, and recovery of successful and reverted mined receipts');
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  }
} finally {
  await az.wallet.stop();
}
