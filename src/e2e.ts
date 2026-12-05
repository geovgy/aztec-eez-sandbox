import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAbiItem,
  multicall3Abi,
} from 'viem';
import { aztec } from './aztec.ts';
import { ethereum, evmWallet, settlementABI, nativeABI } from './ethereum.ts';
import {
  values,
  runOperation,
  incrementOutsideComposer,
} from './operations.ts';
import { read, has, artifact, root } from './state.ts';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';

const az = await aztec(),
  rpc = ethereum(),
  d = read('deployment');
const logEvent = getAbiItem({ abi: settlementABI(), name: 'Settled' });
const aggregateABI = multicall3Abi.filter((item) => item.name === 'aggregate3');
const sameBlockMockProof = read('network').sameBlockMockProof === true;
const provenTip = (blockNumber?: bigint) => rpc.readContract({
  address: d.native, abi: RollupAbi, functionName: 'getProvenCheckpointNumber', blockNumber,
});
const evidence = [];
try {
  for (const direction of [true, false]) {
    const before = await values(az);
    const success = await runOperation(az, direction);
    assert.equal(success.status, 'settled');
    const after = await values(az);
    const value = direction
      ? before.aztecCounter + 1
      : before.ethereumCounter + 1;
    assert.equal(success.result, value);
    assert.deepEqual(
      after,
      direction
        ? { ...before, aztecCounter: value, ethereumStored: value }
        : { ...before, ethereumCounter: value, aztecStored: value },
    );
    const tx = await rpc.getTransaction({ hash: success.ethereumTx });
    const [outer] = decodeFunctionData({
      abi: aggregateABI,
      data: tx.input,
    }).args;
    const bundle = outer
      .map((x) => x.callData)
      .map((data) => {
        try {
          return decodeFunctionData({ abi: aggregateABI, data }).args[0];
        } catch {
          return [];
        }
      })
      .find(
        (items) =>
          items.length === (sameBlockMockProof ? 3 : 2) &&
          items.at(-1)?.target.toLowerCase() === d.settlement.toLowerCase(),
      );
    assert.ok(
      bundle,
      'native checkpoint and settlement must be in same mined transaction',
    );
    assert.equal(bundle[0].target.toLowerCase(), d.native.toLowerCase());
    assert.ok(
      bundle.every((item) => item.allowFailure === false),
      'all inner calls must be mandatory',
    );
    if (sameBlockMockProof) {
      assert.equal(bundle[1].target.toLowerCase(), d.native.toLowerCase());
      const proof = decodeFunctionData({ abi: RollupAbi, data: bundle[1].callData });
      assert.ok(proof.functionName === 'submitEpochRootProof');
      assert.equal(proof.args[0].end, BigInt(success.checkpoint));
      assert.ok(Number.isInteger(success.mockProofLogIndex));
      assert.equal(await provenTip(BigInt(success.ethereumBlock)), BigInt(success.checkpoint));
      console.log('PASS checkpoint', success.checkpoint, 'mock-proven and settled in L1 transaction', tx.hash);
    }
    console.log(
      'PASS synchronous call, returned value, and strict checkpoint grouping',
      direction ? 'Ethereum -> Aztec' : 'Aztec -> Ethereum',
    );
    evidence.push({ proposal: bundle[0] });
  }

  for (const direction of [true, false]) {
    const before = await values(az);
    const provenBefore = direction && sameBlockMockProof ? await provenTip() : undefined;
    const failed = await runOperation(az, direction, { failAfterReturn: true });
    assert.equal(failed.status, 'reverted');
    assert.deepEqual(await values(az), before);
    assert.equal(
      (
        await rpc.getLogs({
          address: d.settlement,
          event: logEvent,
          args: { id: failed.id },
          fromBlock: 0n,
        })
      ).length,
      0,
    );
    if (direction) {
      const attempt = read('attempt-' + failed.id);
      if (provenBefore !== undefined) {
        assert.equal(BigInt(attempt.checkpoint), provenBefore + 1n);
        assert.equal(await provenTip(), provenBefore, 'a failed EEZ settlement must also roll back the mock proof');
      }
      const tip = await rpc.readContract({
        address: d.native,
        abi: nativeABI,
        functionName: 'getPendingCheckpointNumber',
      });
      if (tip >= BigInt(attempt.checkpoint)) {
        const archive = await rpc.readContract({
          address: d.native,
          abi: nativeABI,
          functionName: 'archiveAt',
          args: [BigInt(attempt.checkpoint)],
        });
        assert.notEqual(archive, attempt.archive);
      }
    } else {
      assert.ok(
        !has('attempt-' + failed.id),
        'reverted AVM public log must not authorize settlement',
      );
    }
    console.log(
      'PASS late caller revert left both applications unchanged',
      direction ? 'Solidity caller' : 'Noir caller',
      failed.aztecTx,
    );
  }

  const before = await values(az);
  const stale = await runOperation(az, false, {
    beforeSubmit: incrementOutsideComposer,
  });
  assert.equal(stale.status, 'reverted');
  assert.deepEqual(await values(az), {
    ...before,
    ethereumCounter: before.ethereumCounter + 1,
  });
  console.log(
    'PASS stale return value rolled back the proposal and preserved independent Ethereum write',
  );

  const prior = evidence[0];
  const counterABI = artifact('LocalCounter', 'LocalComposer').abi;
  const aggregate = '0xcA11bde05977b3631167028862bE2a173976CA11';
  // Replay an already consumed native proposal after an actual Ethereum increment.
  // The old checkpoint is invalid; the outer EVM receipt must revert the preceding write.
  const oldValue = await values(az);
  const input = encodeFunctionData({
    abi: aggregateABI,
    functionName: 'aggregate3',
    args: [
      [
        {
          target: d.counter,
          allowFailure: false,
          callData: encodeFunctionData({
            abi: counterABI,
            functionName: 'increment',
          }),
        },
        prior.proposal,
      ],
    ],
  });
  const hash = await evmWallet().sendTransaction({
    to: aggregate,
    data: input,
    gas: 6_000_000n,
  });
  assert.equal(
    (await rpc.waitForTransactionReceipt({ hash })).status,
    'reverted',
  );
  assert.deepEqual(await values(az), oldValue);
  console.log(
    'PASS invalid native checkpoint reverted a preceding Ethereum write',
    hash,
  );

  // Hand off immediately after broadcast. No process has written a receipt when both nodes commit.
  const submitted = await runOperation(az, true, { submitOnly: true });
  const id = submitted.id;
  for (let i = 0; i < 180; i++) {
    const l2 = await az.node.getTxReceipt(TxHash.fromString(submitted.aztecTx));
    if (['checkpointed', 'proven', 'finalized'].includes(l2.status)) break;
    await sleep(300);
  }
  assert.equal(
    (
      await rpc.getLogs({
        address: d.settlement,
        event: logEvent,
        args: { id },
        fromBlock: 0n,
      })
    ).length,
    1,
  );
  assert.ok(!has('receipt-' + id));
  const committedValues = await values(az);
  const output = execFileSync(
    process.execPath,
    [join(root, 'src/recover.ts'), id],
    { encoding: 'utf8', timeout: 90000 },
  );
  const line = output.trim().split('\n').at(-1);
  assert.ok(line, 'Recovery process must return a receipt');
  const recovered = JSON.parse(line);
  assert.equal(recovered.status, 'settled');
  assert.equal(recovered.aztecTx, submitted.aztecTx);
  assert.deepEqual(await runOperation(az, true, { id }), recovered);
  assert.deepEqual(await values(az), committedValues);
  assert.equal(
    (
      await rpc.getLogs({
        address: d.settlement,
        event: logEvent,
        args: { id },
        fromBlock: 0n,
      })
    ).length,
    1,
  );
  console.log(
    'PASS fresh-process receipt recovery and idempotent duplicate submission',
    id,
  );
} finally {
  await az.wallet.stop();
}
