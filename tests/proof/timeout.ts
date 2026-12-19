import assert from 'node:assert/strict';
import { proofWindow } from '../../src/proof-config.ts';
import { read } from '../../src/state.ts';
import { checkRejectedDeployment } from './measure.ts';

const { proofMode, proofWindowMs } = read('network');
const native = process.argv[2] === '--native';
assert.equal(proofMode, native ? 'native' : 'simulate');
assert.equal(proofWindowMs, native ? proofWindow() : 1);
// A real worker can finish just as the clock expires. A local proof
// record may survive, but there must be no transaction on the chain.
await checkRejectedDeployment('Aztec proof missed its publication window', { allowPrepared: native });
console.log('PASS', proofMode, 'expiry left both checkpoint tips at zero without a proposal or proof event');
