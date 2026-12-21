import { cliName } from './cli-name.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { encodeFunctionData } from 'viem';
import { aztec, checkpointWait } from './aztec.ts';
import { composeAztec, noirCalldata, registerEthereumProxy } from './aztec-discovery.ts';
import { compose, registerProxy, requireDiscovery } from './custom.ts';
import { ethereum, evmWallet, user } from './ethereum.ts';
import { values } from './operations.ts';
import { artifact, has, read, save } from './state.ts';

requireDiscovery();
const az = await aztec();
try {
  const d = read('deployment');
  const noir = loadContractArtifact(JSON.parse(readFileSync(
    new URL('../examples/counter/noir/target/eez_counter-Counter.json', import.meta.url), 'utf8',
  )));
  const caller = artifact('LocalCaller', 'LocalComposer');
  if (!has('counter-demo')) {
    const target = await registerEthereumProxy(az, d.counter);
    const { contract } = await Contract.deploy(az.wallet, noir, [read('custom').router, az.user, target.proxy])
      .send({ from: az.operator, wait: checkpointWait });
    const remote = await registerProxy(az, contract.address.toString());
    const hash = await evmWallet().deployContract({
      abi: caller.abi, bytecode: caller.bytecode.object, args: [remote.proxy, d.settlement, user.address],
    });
    const receipt = await ethereum().waitForTransactionReceipt({ hash });
    assert.ok(receipt.status === 'success' && receipt.contractAddress, 'Solidity caller deployment failed');
    save('counter-demo', { noirApp: remote.noirApp, evmApp: receipt.contractAddress });
  }
  const { noirApp, evmApp } = read('counter-demo');
  const app = Contract.at(AztecAddress.fromStringUnsafe(noirApp), noir, az.wallet);
  const state = () => values(az, app, evmApp);
  const before = await state();
  const inbound = await compose(az, { to: evmApp, data: encodeFunctionData({ abi: caller.abi, functionName: 'incrementAztec' }) });
  const middle = await state();
  const aztecValue = before.aztecCounter + 1;
  assert.equal(inbound.status, 'settled');
  assert.deepEqual(inbound.results.map(BigInt), [BigInt(aztecValue)]);
  assert.deepEqual(middle, { ...before, aztecCounter: aztecValue, ethereumStored: aztecValue });
  console.log(JSON.stringify({ direction: 'Ethereum -> Aztec', before, after: middle, receipt: inbound }, null, 2));

  const outbound = await composeAztec(az, noirApp, await noirCalldata('increment_ethereum_and_store()', []));
  const after = await state();
  const ethereumValue = middle.ethereumCounter + 1;
  assert.equal(outbound.status, 'settled');
  assert.deepEqual(outbound.results.map(BigInt), [BigInt(ethereumValue)]);
  assert.deepEqual(after, { ...middle, ethereumCounter: ethereumValue, aztecStored: ethereumValue });
  console.log(JSON.stringify({ direction: 'Aztec -> Ethereum', before: middle, after, receipt: outbound }, null, 2));
  console.log('Increment the Aztec counter from Ethereum');
  console.log(`${cliName} compose --chain ethereum ${evmApp} 'incrementAztec()'`);
  console.log('Increment the Ethereum counter from Aztec');
  console.log(`${cliName} compose --chain aztec ${noirApp} 'increment_ethereum_and_store()'`);
} finally {
  await az.wallet.stop();
}
