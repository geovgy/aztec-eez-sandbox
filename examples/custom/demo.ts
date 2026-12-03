import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeAbiParameters, encodeFunctionData, parseAbi } from 'viem';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { customCall, type CustomRequest, registerPair } from '../../src/custom.ts';
import { ethereum, evmWallet } from '../../src/ethereum.ts';
import { newId } from '../../src/operations.ts';
import { read, root, save } from '../../src/state.ts';

const az = await aztec();
try {
  const abi = parseAbi([
    'constructor(address localComposer)',
    'function price(uint256 quantity) returns (uint256)',
    'function buy(address proxy, uint256 quantity, uint256 ceiling)',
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
} finally {
  await az.wallet.stop();
}
