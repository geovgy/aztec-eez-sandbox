// Replay the entire joint block on an isolated fork of its parent.
// The live archivers stay on the original Anvil.
import { cliName } from '../../src/cli-name.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startAnvil } from '@aztec-labs/ethereum/test';
import { createTestClient, http, zeroHash, type Address, type Hex, type TransactionSerialized } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { ethereum } from '../../src/ethereum.ts';
import { candidateBlock, withL1Lock } from '../../src/candidate-block.ts';
import { SLOT_MS, publicationTiming, type ProofClock } from '../../src/proof-timing.ts';
import { has, read, save } from '../../src/state.ts';
import { rejectChangedProof } from './proofs.ts';

if (!process.env.EEZ_STATE || has('network')) throw Error(`Run ${cliName} test multi`);
const input: {
  l1: string; parent: string; parentHash: Hex; timestamp: string;
  id: Hex; joint: Address; commitment: Hex; hashes: Hex[]; raw: TransactionSerialized[]; clocks: ProofClock[];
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
  if (input.clocks.length) {
    // On the fork, advance only the builder's test clock after the
    // entire valid block mined. A longer proof budget must not save it.
    const ready = Math.max(...input.clocks.map(c => c.start + c.elapsedMs));
    const expired = ready + SLOT_MS;
    const total = Math.min(...input.clocks.map(c => c.start + c.window));
    let checked = ready, mined: Hex | undefined;
    await test.setNextBlockTimestamp({ timestamp: BigInt(input.timestamp) });
    await assert.rejects(withL1Lock(() => candidateBlock(async ({ submit, mine }) => {
      for (const raw of input.raw) await submit(raw);
      await mine();
      assert.equal(await completed(), input.commitment);
      mined = (await latest()).hash;
      checked = expired;
    }, () => publicationTiming(input.clocks, checked))),
    expired < total ? /builder inclusion window/ : /publication window/);
    assert.ok(mined);
    assert.equal(has('publication-' + mined), false);
    assert.equal(has('candidate-block'), false);
    assert.equal((await latest()).hash, input.parentHash);
    assert.equal(await completed(), zeroHash);
    assert.equal(BigInt((await test.getTxpoolStatus()).pending), 0n);
    console.log('PASS deadline after joint mining restores both proposals and the EEZ posting to their parent');
  }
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
