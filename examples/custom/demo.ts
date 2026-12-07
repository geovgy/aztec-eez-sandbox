import assert from 'node:assert/strict';
import { encodeFunctionData, parseAbi } from 'viem';
import { aztec } from '../../src/aztec.ts';
import { composeAztec, noirCalldata } from '../../src/aztec-discovery.ts';
import { compose, requireDiscovery } from '../../src/custom.ts';
import { ethereum } from '../../src/ethereum.ts';
import { deployNamedBooks } from './deploy.ts';

requireDiscovery();
const az = await aztec();
try {
  const { book, evmApp } = await deployNamedBooks(az);
  const noirApp = book.address.toString();
  const abi = parseAbi(['function buy(uint256,uint256)', 'function buyFromLastPrice()', 'function lastPrice() view returns (uint256)']);
  async function checkPrice(expected: bigint) {
    const [noir, solidity] = await Promise.all([
      book.methods.last_price().simulate({ from: az.user }),
      ethereum().readContract({ address: evmApp, abi, functionName: 'lastPrice' }),
    ]);
    assert.deepEqual([BigInt(noir.result), solidity], [expected, expected]);
  }
  const purchase = { to: evmApp, data: encodeFunctionData({ abi, functionName: 'buy', args: [7n, 21n] }) };
  const bought = await compose(az, purchase);
  assert.equal(bought.status, 'settled');
  assert.deepEqual(bought.results.map(BigInt), [21n]);
  await checkPrice(21n);
  console.log('Ethereum -> Aztec, buy 7 units', bought);

  const dependent = await compose(az, { to: evmApp, data: encodeFunctionData({ abi, functionName: 'buyFromLastPrice' }) });
  assert.equal(dependent.status, 'settled');
  assert.deepEqual(dependent.results.map(BigInt), [21n, 66n]);
  await checkPrice(66n);
  console.log('Ethereum -> Aztec, buy using the last price', dependent);

  const input = await noirCalldata('buy_on_ethereum(Field)', ['400']);
  const reverse = await composeAztec(az, noirApp, input);
  assert.equal(reverse.status, 'settled');
  assert.deepEqual(reverse.results.map(BigInt), [66n, 335n]);
  console.log('Aztec -> Ethereum, buy using the Solidity price', reverse);
  await assert.rejects(composeAztec(az, noirApp, await noirCalldata('buy_on_ethereum(Field)', ['1'])), /above ceiling/);
  assert.deepEqual(await composeAztec(az, noirApp, input, reverse.id), reverse);
  await checkPrice(335n);
} finally {
  await az.wallet.stop();
}
