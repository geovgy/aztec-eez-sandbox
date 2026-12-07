import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getAddress, type Address } from 'viem';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { aztec, checkpointWait, type AztecSession } from '../../src/aztec.ts';
import { registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { ethereum, evmWallet } from '../../src/ethereum.ts';
import { registerPair, registerProxy } from '../../src/custom.ts';
import { read, root, save } from '../../src/state.ts';

export async function deployNoirBook(az: AztecSession, evmApp: Address, ethereumProxy: string) {
  const noir = loadContractArtifact(JSON.parse(readFileSync(
    join(root, 'examples/custom/noir/target/eez_example-PriceBook.json'), 'utf8',
  )));
  const { contract } = await Contract.deploy(az.wallet, noir, [
    read('custom').router, BigInt(evmApp), ethereumProxy,
  ]).send({ from: az.operator, wait: checkpointWait });
  return contract;
}

export async function deployBooks(az: AztecSession) {
  const solidity = JSON.parse(readFileSync(join(root, 'out/PriceBook.sol/PriceBook.json'), 'utf8'));
  const tx = await evmWallet().deployContract({
    abi: solidity.abi, bytecode: solidity.bytecode.object, args: [read('deployment').settlement],
  });
  const receipt = await ethereum().waitForTransactionReceipt({ hash: tx });
  assert.ok(receipt.status === 'success' && receipt.contractAddress, 'Solidity deployment failed');
  const evmApp = getAddress(receipt.contractAddress);

  const discovery = read('network').customProtocolVersion >= 4;
  // Older networks make outbound calls through the shared Noir router.
  const ethereumProxy = discovery ? (await registerEthereumProxy(az, evmApp)).proxy : AztecAddress.ZERO.toString();
  const book = await deployNoirBook(az, evmApp, ethereumProxy);
  const noirApp = book.address.toString();
  const { proxy } = discovery ? await registerProxy(az, noirApp) : await registerPair(az, noirApp, evmApp);
  const bind = await evmWallet().writeContract({
    address: evmApp, abi: solidity.abi, functionName: 'bindProxy', args: [proxy],
  });
  assert.equal((await ethereum().waitForTransactionReceipt({ hash: bind })).status, 'success', 'Proxy binding failed');
  return { book, evmApp, proxy, ethereumProxy };
}

export async function deployNamedBooks(az: AztecSession) {
  const books = await deployBooks(az);
  const { book, evmApp, proxy } = books;
  const pair = { noirApp: book.address.toString(), evmApp, proxy, router: read('custom').router };
  save('pair-books', pair);
  console.log(JSON.stringify(pair, null, 2));
  return books;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const az = await aztec();
  try {
    await deployNamedBooks(az);
  } finally {
    await az.wallet.stop();
  }
}
