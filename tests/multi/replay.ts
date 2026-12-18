// Replay the entire joint block on an isolated fork of its parent.
// The live archivers stay on the original Anvil.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startAnvil } from '@aztec-labs/ethereum/test';
import { createTestClient, http, zeroHash, type Address, type Hex } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { ethereum } from '../../src/ethereum.ts';
import { has, read, save } from '../../src/state.ts';
import { rejectChangedProof } from './proofs.ts';

if (!process.env.EEZ_STATE || has('network')) throw Error('Use make test-multi');
const input: {
  l1: string; parent: string; parentHash: Hex; timestamp: string;
  id: Hex; joint: Address; commitment: Hex; hashes: Hex[]; raw: Hex[];
} = JSON.parse(readFileSync(0, 'utf8'));
assert.equal(new URL(input.l1).hostname, '127.0.0.1');
const fork = await startAnvil({ port: 0, chainId: 31337 });
try {
  save('network', { l1: fork.rpcUrl });
  const test = createTestClient({ mode: 'anvil', transport: http(fork.rpcUrl) });
  await test.reset({ jsonRpcUrl: input.l1, blockNumber: BigInt(input.parent) });
  const completed = () => ethereum().readContract({ address: input.joint, abi: abis.JointSettlement,
    functionName: 'completed', args: [input.id] });
  const latest = () => ethereum().getBlock({ blockTag: 'latest' });
  assert.equal((await latest()).hash, input.parentHash);
  assert.equal(await completed(), zeroHash);
  await rejectChangedProof(input);
  assert.equal(await completed(), zeroHash);
  save('interrupt-tx', { raw: input.raw, parent: input.parentHash, timestamp: input.timestamp, hashes: input.hashes });
  for (const phase of ['staged', 'mined', 'commit']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../batch/interrupt.ts', import.meta.url)), phase],
      { encoding: 'utf8', timeout: 90_000 });
    assert.equal(result.status, phase === 'commit' ? 0 : 70, result.stderr.slice(-2000));
    assert.equal(has('candidate-block'), phase !== 'commit');
    if (phase !== 'commit') assert.deepEqual(read('candidate-block').staged, input.hashes);
    const head = await latest();
    if (phase === 'staged') {
      assert.equal(head.hash, input.parentHash);
      assert.equal(BigInt((await test.getTxpoolStatus()).pending), BigInt(input.hashes.length));
      assert.equal(await completed(), zeroHash);
    } else {
      assert.equal(head.parentHash, input.parentHash);
      assert.deepEqual(head.transactions, input.hashes);
      assert.equal(await completed(), input.commitment);
    }
  }
  assert.equal(await test.getAutomine(), true);
  console.log('PASS two crashed builders and one restart recover and commit the exact signed joint block once');
} finally {
  await fork.stop();
}
