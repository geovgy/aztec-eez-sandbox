// Exercise the real builder lock, txpool and block journal on isolated Anvil.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Blob } from '@aztec-labs/blob-lib';
import { createTestClient, http, toBlobs, zeroHash, type Hex, type TransactionSerialized } from 'viem';
import { deployer, ethereum, evmWallet } from '../../src/ethereum.ts';
import { candidateBlock, PublicationUncertain, readCommittedHead, withL1Lock } from '../../src/candidate-block.ts';
import { has, read, save } from '../../src/state.ts';
import { publicationTiming } from '../../src/proof-timing.ts';

export async function testRecovery() {
  const network = read('network');
  const test = createTestClient({ mode: 'anvil', transport: http(network.l1) });
  const latest = () => ethereum().getBlock({ blockTag: 'latest' });
  const initialMining = await test.getAutomine();
  const to = deployer.address, gas = 21_000n;
  const wallet = evmWallet();
  const ordinary = await deployer.signTransaction(await wallet.prepareTransactionRequest({ type: 'eip1559', to, gas }));
  const blob = await deployer.signTransaction(await wallet.prepareTransactionRequest({
    type: 'eip4844', to, gas, blobs: toBlobs({ data: '0x9876' }), kzg: Blob.getViemKzgInstance(),
    maxFeePerBlobGas: 10_000_000_000n,
  }));
  const interrupt = (phase: string, raw: Hex) => {
    save('interrupt-tx', { raw });
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./interrupt.ts', import.meta.url)), phase],
      { encoding: 'utf8', timeout: 30_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 70, result.stderr || String(result.signal));
    assert.equal(has('candidate-block'), true);
  };
  const idle = async (hash: Hex, automine: boolean) => {
    assert.equal((await latest()).hash, hash);
    assert.equal(await test.getAutomine(), automine);
    const pool = await test.getTxpoolStatus();
    assert.equal(BigInt(pool.pending) + BigInt(pool.queued), 0n);
    assert.equal(has('candidate-block'), false);
  };
  const before = await latest();
  for (const raw of [ordinary, blob]) {
    for (const phase of ['staged', 'mined']) {
      const original = phase === 'staged';
      await test.setAutomine(original);
      interrupt(phase, raw);
      assert.equal(await test.getAutomine(), false);
      if (phase === 'staged') assert.equal(BigInt((await test.getTxpoolStatus()).pending), 1n);
      else assert.equal((await latest()).number, before.number + 1n);
      // The restoring process can itself die just after evm_revert.
      if (raw === blob && phase === 'mined') await test.revert({ id: read('candidate-block').snapshot });
      await withL1Lock(() => idle(before.hash, original));
    }
  }
  await test.setAutomine(initialMining);
  console.log('PASS interrupted insertion, mining and rollback restore the parent, idle pool and mining mode for blob and ordinary transactions');

  // Both signed transactions are valid individually. Leave the block one
  // gas short of fitting both and require the builder to undo the first.
  const nonce = await ethereum().getTransactionCount({ address: to });
  const second = await deployer.signTransaction(await wallet.prepareTransactionRequest({
    type: 'eip1559', to, gas, nonce: nonce + 1,
  }));
  await test.setBlockGasLimit({ gasLimit: 2n * gas - 1n });
  try {
    await assert.rejects(withL1Lock(() => candidateBlock(async ({ submit, mine }) => {
      const first = await submit(ordinary as TransactionSerialized);
      await submit(second as TransactionSerialized);
      await mine();
      const tentative = await latest();
      assert.equal(tentative.gasLimit, 2n * gas - 1n);
      assert.deepEqual(tentative.transactions, [first]);
      assert.equal(tentative.gasUsed, gas);
    })), /Candidate inclusion or order mismatch/);
    await idle(before.hash, initialMining);
    assert.equal(await ethereum().getTransactionCount({ address: to }), nonce);
  } finally {
    await test.setBlockGasLimit({ gasLimit: before.gasLimit });
  }
  console.log('PASS a block one gas short rejects both transactions and restores the nonce and idle pool');

  // All guards count from the same checkpoint deadline. Fail at lock
  // acquisition, after submission, immediately after mining, and at commit.
  for (const expireAt of [1, 3, 4, 5]) {
    let checks = 0;
    await assert.rejects(withL1Lock(() => candidateBlock(async ({ submit, mine }) => {
      await submit(ordinary as TransactionSerialized);
      await mine();
      assert.equal((await latest()).number, before.number + 1n);
    }, () => {
      if (++checks === expireAt) throw Error('publication window expired');
    })), /publication window expired/);
    assert.equal(checks, expireAt);
    await idle(before.hash, initialMining);
  }
  let observed: Promise<Hex> | undefined, seen = false;
  await assert.rejects(withL1Lock(() => candidateBlock(async ({ submit, mine }) => {
    await submit(blob as TransactionSerialized);
    await mine();
    assert.notEqual((await latest()).hash, before.hash);
    observed = readCommittedHead(async () => {
      seen = true;
      return (await latest()).hash;
    });
    await delay(50);
    assert.equal(seen, false);
    throw Error('delayed trace mismatch');
  })), /delayed trace mismatch/);
  assert.equal(await observed, before.hash);
  await idle(before.hash, initialMining);
  console.log('PASS expired candidates are never committed and the archiver cannot see a rejected tentative block');

  interrupt('accepted', blob);
  const accepted = read('candidate-block');
  const head = await latest();
  // Simulate a crash after accepting this block with a completed proof
  // clock. A delayed receipt must keep that original acceptance time.
  const timing = publicationTiming([{ mode: 'simulate', archive: zeroHash, parentBlock: head.parentHash,
    start: 100, elapsedMs: 11, window: 72_000 }], 212);
  accepted.accepted.timing = timing;
  assert.equal(head.transactions.length, 1);
  assert.equal(head.transactions[0], accepted.staged[0]);
  const expectUnknown = async () => {
    await assert.rejects(withL1Lock(async () => {}), PublicationUncertain);
    assert.equal(has('candidate-block'), true);
    assert.equal(has('publication-' + head.hash), false);
  };
  // Use a port from a test-owned socket, now closed, to simulate an
  // unreachable Anvil without sending requests to another service.
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  server.close();
  await once(server, 'close');
  const l1 = 'http://127.0.0.1:' + address.port;
  save('network', { l1 });
  save('candidate-block', { ...accepted, l1 });
  await expectUnknown();
  save('network', network);
  await expectUnknown(); // endpoint changed
  save('candidate-block', { ...accepted, accepted: { ...accepted.accepted, hash: zeroHash } });
  await expectUnknown();
  save('candidate-block', { ...accepted, staged: [zeroHash] });
  await expectUnknown();
  save('candidate-block', accepted);
  assert.equal(await test.getAutomine(), false);
  await withL1Lock(() => idle(head.hash, initialMining));
  assert.deepEqual(read('publication-' + head.hash), {
    ...timing, hash: head.hash, block: String(head.number), transactions: head.transactions,
  });
  console.log('PASS an accepted journal survives unavailable RPC and canonical mismatches, then recovers the original timing without resubmission');
}
