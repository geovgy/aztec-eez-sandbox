import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { decodeErrorResult, decodeFunctionData, encodeFunctionData, parseEventLogs, toHex } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { ethereum, ethereumAccounts } from '../../src/ethereum.ts';
import { composeJoint, prepareJoint, publishJoint, registerRollupProxy, withRollups } from '../../src/joint.ts';
import { ETHEREUM, jointCommitment, jointConfig, jointLookup, jointTree, type JointPlan } from '../../src/joint-tree.ts';
import { newId } from '../../src/operations.ts';
import { onRollup, read, stateDir } from '../../src/state.ts';
import { jointCounters, mined } from './counters.ts';
import { verifyMinedJoint } from './proofs.ts';

const rpc = ethereum();
const { joint, ids } = jointConfig();
const [a, b] = ids;

await withRollups(async sessions => {
  const { apps, target: origin, relay, via, connect, state } = await jointCounters(sessions);
  const { proxy: direct } = await registerRollupProxy(sessions, a, b, apps[1].noirApp);
  await connect(0, via);

  async function settle(plan: JointPlan, before: Awaited<ReturnType<typeof state>>) {
    const result = await publishJoint(sessions, plan);
    assert.equal(result.status, 'settled', JSON.stringify(result));
    const after = await state();
    const lookup = jointLookup(plan);
    assert.equal(result.proposals.length, lookup ? 0 : ids.length);
    if (lookup) assert.deepEqual(after.rows, before.rows);
    for (const [i, row] of after.rows.entries()) {
      assert.equal(row.number, before.rows[i].number + BigInt(!lookup));
    }
    const block = await rpc.getBlock({ blockNumber: BigInt(result.block) });
    await verifyMinedJoint({ l1: read('network').l1, joint, id: plan.id, hashes: block.transactions });
    unlinkSync(join(stateDir(), 'joint-result-' + plan.id + '.json'));
    assert.deepEqual(await composeJoint(sessions, plan), result);
    assert.deepEqual(await state(), after);
    const posting = decodeFunctionData({ abi: abis.JointSettlement, data: (await rpc.getTransaction({ hash: result.posting })).input });
    assert.ok(posting.functionName === 'settle' || posting.functionName === 'enqueue');
    return { after, result, batch: posting.args[3] };
  }

  // Mirror pinned nestedRollbackGroupsRestoreStateBeforeContinuationL2,
  // with one real callback to the second rollup for every L1 delivery.
  {
    const before = await state();
    const plan = await prepareJoint(sessions, { id: newId(), origin: a, to: apps[0].noirApp,
      data: await noirCalldata('nested_rollback((Field))', [via]) });
    const values = [1n, 3n, 7n, 9n, 1n, 17n];
    const masks = [1, 3, 3, 1, 0, 0];
    const sender = jointTree(plan, a);
    assert.deepEqual(sender.map(c => c.rollback), masks);
    assert.deepEqual(sender.map(c => c.replayOf), [undefined, undefined, undefined, undefined, 1, undefined]);
    assert.deepEqual(jointTree(plan, b).map(c => c.rollback), masks);
    const { after, result, batch } = await settle(plan, before);
    assert.deepEqual(result.results.map(BigInt), values.flatMap(n => [n, n]));
    assert.deepEqual(result.outcomes.map(c => c.discarded), masks.flatMap(m => [!!m, !!m]));
    assert.ok(result.outcomes.every(c => c.success));
    assert.equal(result.outcomes[8].retryOf, 1);
    const entry = batch.entries[0];
    assert.deepEqual(entry.l2ToL1Calls.map(c => c.revertNextNCalls), [4, 2, 0, 0, 0, 0]);
    assert.deepEqual(entry.l2ToL1Calls.map(c => c.data), [1n, 2n, 4n, 8n, 1n, 16n].map(amount =>
      amount < 8n ? encodeFunctionData({ abi: abis.JointRelay, functionName: 'bump', args: [amount] })
        : encodeFunctionData({ abi: abis.JointRelay, functionName: 'observeAndBump', args: [1n, amount] })));
    assert.deepEqual(entry.expectedL1ToL2Calls.map(c => BigInt(c.returnData)), values);
    const posting = await mined(result.posting);
    const spans = parseEventLogs({ abi: abis.EEZ, eventName: 'CallsReverted', logs: posting.logs });
    // The outer self-call erases the inner revert event. Its nested
    // two-call span survives in the mined execution table checked above.
    assert.deepEqual(spans.map(({ args: s }) => [s.startL2ToL1Call, s.nCalls]), [[0n, 4n]]);
    assert.equal(await rpc.readContract({ address: relay, abi: abis.JointRelay, functionName: 'total' }), 17n);
    assert.equal(after.relayed, before.relayed + 2n);
    assert.equal(after.rows[0].total, 0n);
    assert.equal(after.rows[0].received, 17n);
    assert.equal(after.rows[1].total, 17n);
    assert.equal(after.rows[1].received, 0n);
    console.log('PASS joint nested rollback groups return 1,3,7,9,1,17 and mine spans 4,2 before restoring both participants', result.block);
  }

  // Both the direct proxy and the Ethereum relay can return a failure.
  // A relay revert must erase its successful callback on the other rollup.
  for (const proxy of [direct, via]) for (const retry of [false, true]) {
    const name = retry ? 'retry_pair' : 'catch_then_commit';
    const amount = 5n;
    const req = { id: newId(), origin: a, to: apps[0].noirApp,
      data: await noirCalldata(name + '((Field),u128)', [proxy, String(amount)]) };
    const before = await state();
    const plan = await prepareJoint(sessions, req);
    const roots = plan.calls.filter(c => !c.parent);
    const first = before.rows[1].total + amount;
    const total = retry ? first + amount + 1n : first;
    assert.deepEqual(roots.map(c => c.success), retry ? [true, true, true, true] : [false, false, true]);
    assert.deepEqual(roots.map(c => BigInt(c.result!)), retry ? [first, total, first, total] : [amount, amount, first]);
    if (retry) {
      assert.deepEqual(roots.map(c => c.rollback), [1, 1, 0, 0]);
      assert.deepEqual(jointTree(plan, a).map(c => c.replayOf), [undefined, undefined, 1, 2]);
      const wrong = structuredClone(plan);
      wrong.calls.find(c => c.retryOf)!.retryOf = 99;
      assert.notEqual(jointCommitment(wrong), jointCommitment(plan));
      await assert.rejects(publishJoint(sessions, wrong), /Invalid joint retry/);
      const altered = structuredClone(plan);
      altered.calls[0].rollback = 2;
      assert.notEqual(jointCommitment(altered), jointCommitment(plan));
      await assert.rejects(publishJoint(sessions, altered), /Invalid joint rollback span/);
    } else if (proxy === via) {
      assert.deepEqual(jointTree(plan, b).map(c => c.rollback), [1, 2, 0]);
    }
    const { result, after, batch } = await settle(plan, before);
    assert.deepEqual(result.outcomes.map(c => c.discarded),
      roots.flatMap((_, i) => Array(proxy === via ? 2 : 1).fill(i < 2)));
    assert.equal(after.rows[1].total, total);
    assert.equal(after.rows[0].received, total);
    assert.equal(after.rows[0].total, before.rows[0].total);
    assert.equal(after.calls, before.calls);
    assert.equal(after.relayed, before.relayed + (proxy === via ? (retry ? 2n : 1n) : 0n));
    const deliveries = batch.entries[0].l2ToL1Calls;
    assert.equal(deliveries.length, proxy === via ? roots.length : 0);
    if (retry && proxy === via) assert.deepEqual(deliveries.map(c => c.revertNextNCalls), [2, 0, 0, 0]);
    console.log('PASS Aztec', name, proxy === via ? 'through Ethereum' : 'direct', 'root, caller, outcomes and recovery', result.block);
  }

  for (const name of ['catchFailures', 'retryPair'] as const) for (const keep of [false, true]) {
    const amount = 7n, retry = name === 'retryPair';
    const req = { id: newId(), origin: ETHEREUM, to: origin, sender: ethereumAccounts()[3].address,
      data: encodeFunctionData({ abi: abis.JointOrigin, functionName: name,
        args: [apps[0].proxy, apps[1].proxy, amount, keep] }) };
    const before = await state();
    const plan = await prepareJoint(sessions, req);
    assert.equal(jointLookup(plan), !keep);
    const roots = plan.calls.filter(c => !c.parent);
    if (retry) {
      assert.deepEqual(roots.map(c => c.rollback), keep ? [1, 1, 0, 0, 0, 0] : [1, 1]);
      if (keep) assert.deepEqual(roots.map(c => c.retryOf), [undefined, undefined, 1, 4, undefined, undefined]);
      assert.deepEqual(jointTree(plan, b).map(c => c.rollback), keep ? [1, 1, 0, 0, 0, 0] : [1, 1]);
    } else {
      assert.deepEqual(roots.map(c => c.success), keep ? [false, false, false, true] : [false, false, false]);
      assert.equal(roots[1].retryOf, 1);
      assert.equal(roots[0].result, toHex(amount, { size: 32 }));
      assert.deepEqual(roots[2].aztecRevert?.map(BigInt), [7n, 9n]);
      const changed = structuredClone(plan);
      changed.calls.find(c => c.isStatic)!.aztecRevert = ['0x08', '0x09'];
      assert.notEqual(jointCommitment(changed), jointCommitment(plan));
      await assert.rejects(publishJoint(sessions, changed), /Invalid joint AVM revert data/);
    }
    const { after, result, batch } = await settle(plan, before);
    assert.ok(result.applicationTx);
    if (!retry) {
      const receipt = await mined(result.applicationTx);
      const [event] = parseEventLogs({ abi: abis.JointOrigin, eventName: 'Caught', logs: receipt.logs });
      assert.equal(event.args.reason, roots[0].result);
      assert.deepEqual(decodeErrorResult({ abi: abis.JointOrigin, data: event.args.fields }).args, [[7n, 9n]]);
    }
    assert.equal(after.calls, before.calls + 1n);
    assert.equal(after.relayed, before.relayed + BigInt(keep && retry));
    assert.equal(after.rows[0].total, before.rows[0].total + (keep && retry ? amount : 0n));
    assert.equal(after.rows[1].total, before.rows[1].total + (keep ? (retry ? 3n * amount + 1n : amount) : 0n));
    assert.equal(batch.entries.length, (retry ? 2 : 1) + Number(keep));
    assert.deepEqual(result.outcomes.map(c => c.discarded),
      plan.calls.map((_, i) => !keep || i < (retry ? 4 : 7)));
    console.log('PASS Ethereum', name, keep ? 'with follow-up' : 'all discarded', 'native revert data, roots and recovery', result.block);
  }

  // A -> B is absent from the L1 projection. B calls Ethereum and then
  // reverts twice. The pinned registry must force both L1 calls to roll
  // back independently, retaining the third call and its precise result.
  const terminal = await onRollup(b, () => registerEthereumProxy(sessions.get(b)!, origin));
  await connect(1, terminal.proxy);
  const before = await state();
  const amount = 9n;
  const plan = await prepareJoint(sessions, { id: newId(), origin: a, to: apps[0].noirApp,
    data: await noirCalldata('catch_then_commit((Field),u128)', [direct, String(amount)]) });
  assert.deepEqual(jointTree(plan, ETHEREUM).map(c => c.rollback), [1, 2, 0]);
  const { result, after, batch } = await settle(plan, before);
  assert.deepEqual(batch.entries[0].l2ToL1Calls.map(c => c.revertNextNCalls), [1, 1, 0]);
  assert.deepEqual(result.outcomes.map(c => c.discarded), [true, true, true, true, false, false]);
  assert.equal(after.calls, before.calls + 1n);
  assert.equal(after.rows[1].total, before.rows[1].total + amount);
  assert.equal(after.rows[0].received, after.rows[1].total + after.calls + amount);
  console.log('PASS hidden direct Aztec failures force two separate Ethereum rollbacks and keep the third delivery', result.block);
});
