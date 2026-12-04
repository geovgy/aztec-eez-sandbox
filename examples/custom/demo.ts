import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, encodeFunctionData, type Hex, parseAbi } from 'viem';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { customCall, type CustomRequest, registerPair } from '../../src/custom.ts';
import { ethereum, evmWallet } from '../../src/ethereum.ts';
import { newId } from '../../src/operations.ts';
import { submitStaticRead } from '../../src/static-read.ts';
import { read, root, save } from '../../src/state.ts';

const az = await aztec();
try {
  const abi = parseAbi([
    'constructor(address localComposer)',
    'function price(uint256 quantity) returns (uint256)',
    'function buy(address proxy, uint256 quantity, uint256 ceiling)',
    'function readRemote(address proxy)',
    'function lastPrice() view returns (uint256)',
    'function lastCaller() view returns (address)',
  ]);
  const rpc = ethereum();
  const solidity = JSON.parse(readFileSync(join(root, 'out/PriceBook.sol/PriceBook.json'), 'utf8'));
  const deployment = await rpc.waitForTransactionReceipt({
    hash: await evmWallet().deployContract({
      abi,
      bytecode: solidity.bytecode.object,
      args: [read('deployment').settlement],
    }),
  });
  const evmApp = deployment.contractAddress;
  assert.ok(deployment.status === 'success' && evmApp);
  const noirArtifact = loadContractArtifact(JSON.parse(readFileSync(
    join(root, 'examples/custom/noir/target/eez_example-PriceBook.json'),
    'utf8',
  )));
  const { contract: book } = await Contract.deploy(az.wallet, noirArtifact, [
    read('custom').router,
    BigInt(evmApp),
  ])
    .send({ from: az.operator, wait: checkpointWait });
  const noirApp = book.address.toString();
  const unregistered = {
    direction: 'aztec-to-ethereum',
    noirApp,
    evmApp,
    data: '0x12345678',
  } as const;
  await assert.rejects(customCall(az, unregistered), /Register this contract pair/);
  const registration = await registerPair(az, noirApp, evmApp);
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
      args: [registration.proxy, quantity, ceiling],
    });
  const inbound: CustomRequest = {
    direction: 'ethereum-to-aztec',
    noirApp,
    evmApp,
    data,
    callback: buy(quantity * 3n),
  };
  const outbound: CustomRequest = { direction: 'aztec-to-ethereum', noirApp, evmApp, data };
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

  const second = await customCall(az, outbound);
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
    callback: encodeFunctionData({ abi, functionName: 'readRemote', args: [registration.proxy] }),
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
  const stale = await submitStaticRead(
    { id: newId(), checkpoint: BigInt(checkpoint), archive: lookup.archive },
    { noirApp: registration.noirApp, evmApp, data: readData, result: encoded(41n), callback: readAztec.callback },
  );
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
} finally {
  await az.wallet.stop();
}
