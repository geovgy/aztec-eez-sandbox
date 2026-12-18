import assert from 'node:assert/strict';
import { read } from '../../src/state.ts';
import { checkRejectedDeployment } from './measure.ts';

const { proofMode, proofWindowMs } = read('network');
assert.equal(proofMode, 'simulate');
assert.equal(proofWindowMs, 1);
await checkRejectedDeployment('Aztec proof missed its publication window');
console.log('PASS proving deadline drops the signed deployment without a proposal, proof, or tip advance');
