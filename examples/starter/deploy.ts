import { join } from 'node:path';
import { encodeFunctionData, parseAbi } from 'viem';
import { deployPair } from '../../src/deploy-pair.ts';
import { read } from '../../src/state.ts';

const abi = parseAbi([
  'function price(uint256 quantity) returns (uint256)',
  'function buy(address proxy, uint256 quantity, uint256 ceiling)',
]);
const data = encodeFunctionData({ abi, functionName: 'price', args: [7n] });

await deployPair({
  forgeScript: join(import.meta.dirname, 'Deploy.s.sol'),
  forgeSignature: 'run(address)',
  forgeArgs: [read('deployment').settlement],
  noirArtifact: join(import.meta.dirname, 'noir/target/eez_starter-Quote.json'),
  noirArgs: evmApp => [read('custom').router, BigInt(evmApp)],
  requests: proxy => ({
    'aztec-to-ethereum': { data, returns: 'uint256' },
    'ethereum-to-aztec': {
      data, returns: 'uint256',
      callback: encodeFunctionData({ abi, functionName: 'buy', args: [proxy, 7n, 21n] }),
    },
  }),
});
