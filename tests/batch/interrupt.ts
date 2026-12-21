// A short-lived builder child. Bypass normal exception cleanup so that
// each new process has to reconcile the previous publisher's journal.
import { cliName } from '../../src/cli-name.ts';
import assert from 'node:assert/strict';
import { createTestClient, http, type Hex } from 'viem';
import { ethereum } from '../../src/ethereum.ts';
import { candidateBlock, withL1Lock } from '../../src/candidate-block.ts';
import { has, read, save } from '../../src/state.ts';

const phase = process.argv[2];
if (!process.env.EEZ_STATE || !['staged', 'mined', 'accepted', 'commit'].includes(phase)) throw Error(`Run ${cliName} test batch`);
const { raw, parent, timestamp, hashes } = read('interrupt-tx');
await withL1Lock(async () => {
  if (parent) {
    const test = createTestClient({ mode: 'anvil', transport: http(read('network').l1) });
    assert.equal((await ethereum().getBlock({ blockTag: 'latest' })).hash, parent);
    assert.equal(has('candidate-block'), false);
    const pool = await test.getTxpoolStatus();
    assert.equal(BigInt(pool.pending) + BigInt(pool.queued), 0n);
    await test.setNextBlockTimestamp({ timestamp: BigInt(timestamp) });
  }
  await candidateBlock(async ({ submit, mine }) => {
    const submitted: Hex[] = [];
    for (const signed of Array.isArray(raw) ? raw : [raw]) submitted.push(await submit(signed));
    if (hashes) assert.deepEqual(submitted, hashes);
    if (phase !== 'staged') await mine();
    if (phase === 'accepted') {
      const receipt = await ethereum().getTransactionReceipt({ hash: submitted[0] });
      assert.equal(receipt.status, 'success');
      save('candidate-block', { ...read('candidate-block'),
        accepted: { hash: receipt.blockHash, number: String(receipt.blockNumber) } });
    }
    if (phase !== 'commit') process.exit(70);
    for (const hash of submitted) assert.equal((await ethereum().getTransactionReceipt({ hash })).status, 'success');
  });
});
