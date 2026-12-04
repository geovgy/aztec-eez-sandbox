import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { read } from './state.ts';
import { recover } from './operations.ts';
const node = createAztecNodeClient(read('network').l2);
const id = process.argv[2];
if (!/^0x[0-9a-f]{64}$/i.test(id))
  throw Error('Expected a 32-byte hex operation ID');
const receipt = await recover({ node }, id as `0x${string}`, { includeMinedFailures: true });
if (!receipt) throw Error('No mined receipt for this operation');
console.log(JSON.stringify(receipt));
