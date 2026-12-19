import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { decodeFunctionData, encodeFunctionData, getAddress, parseEventLogs, toHex, type Hex } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { checkpointWait } from '../../src/aztec.ts';
import { noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { MAX_CROSSINGS } from '../../src/limits.ts';
import { registerProxy } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { composeJoint, prepareJoint, publishJoint, registerRollupProxy, withRollups } from '../../src/joint.ts';
import { jointConfig, jointTree, participantIds } from '../../src/joint-tree.ts';
import { newId } from '../../src/operations.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, has, onRollup, read, save, stateDir } from '../../src/state.ts';
import { replayMinedJoint, verifyMinedJoint } from './proofs.ts';

const rpc = ethereum(), wallet = evmWallet();
const { ids, registry, joint, epochSystems } = jointConfig();
const n = ids.length;
assert.ok(n >= 3);
const counter = loadArtifact('tests/multi/noir/target/eez_joint-JointCounter.json');
const deployments = ids.map(id => onRollup(id, () => read('deployment')));
for (const key of ['native', 'manager', 'settlement', 'initial']) {
  assert.equal(new Set(deployments.map(d => d[key])).size, n, 'distinct ' + key);
}
assert.equal(new Set(deployments.map(d => d.network.l2)).size, n);
assert.equal(new Set(deployments.map(d => d.network.l1)).size, 1);
assert.deepEqual(deployments.map(d => d.registry), Array(n).fill(registry));
assert.equal(new Set(deployments.map(d => d.systems.at(-1).account)).size, n);
async function mined(hash: Hex) {
  const receipt = await rpc.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  return receipt;
}
console.log('PASS', n, 'distinct nodes, managers, settlements and signing policies on one L1');

await withRollups(async sessions => {
  async function setup() {
    const apps: Awaited<ReturnType<typeof registerProxy>>[] = [];
    for (const id of ids) await onRollup(id, async () => {
      const az = sessions.get(id)!;
      const { contract } = await Contract.deploy(az.wallet, counter, [read('custom').router, az.user])
        .send({ from: az.operator, wait: checkpointWait });
      apps.push(await registerProxy(az, contract.address.toString()));
    });
    const { contractAddress: relay } = await mined(await wallet.deployContract({
      abi: abis.JointRelay, bytecode: artifact('JointRelay').bytecode.object, args: [apps[0].proxy, apps[1].proxy],
    }));
    assert.ok(relay);
    const { contractAddress: origin } = await mined(await wallet.deployContract({
      abi: abis.JointOrigin, bytecode: artifact('JointOrigin').bytecode.object,
    }));
    assert.ok(origin);
    const via = await onRollup(ids[0], () => registerEthereumProxy(sessions.get(ids[0])!, relay));
    const direct: Hex[] = [];
    for (const [i, id] of ids.entries()) {
      const next = (i + 1) % n;
      const route = await registerRollupProxy(sessions, id, ids[next], apps[next].noirApp);
      direct.push(route.proxy);
      await onRollup(id, async () => {
        const az = sessions.get(id)!;
        const app = Contract.at(AztecAddress.fromStringUnsafe(apps[i].noirApp), counter, az.wallet);
        const tx = { from: az.user, wait: checkpointWait };
        await app.methods.bind(BigInt(apps[(i + n - 1) % n].proxy), BigInt(relay), BigInt(origin)).send(tx);
        if (i > 0 && i < n - 1) await app.methods.connect(route.proxy).send(tx);
      });
    }
    const fixture = { apps, relay, origin, direct, via: via.proxy };
    save('many-fixture', fixture);
    return fixture;
  }

  const { apps, relay, origin, direct, via }: Awaited<ReturnType<typeof setup>> =
    has('many-fixture') ? read('many-fixture') : await setup();
  async function state() {
    const rows = await Promise.all(ids.map((id, i) => onRollup(id, async () => {
      const az = sessions.get(id)!;
      const app = Contract.at(AztecAddress.fromStringUnsafe(apps[i].noirApp), counter, az.wallet);
      const [, root] = await rpc.readContract({ address: registry, abi: abis.EEZ, functionName: 'rollups', args: [BigInt(id)] });
      const native = { address: deployments[i].native, abi: RollupAbi };
      const number = BigInt(await az.node.getCheckpointNumber());
      assert.equal(await rpc.readContract({ ...native, functionName: 'getPendingCheckpointNumber' }), number);
      assert.equal(await rpc.readContract({ ...native, functionName: 'getProvenCheckpointNumber' }), number);
      assert.equal(await rpc.readContract({ ...native, functionName: 'archiveAt', args: [number] }), root);
      const total = (await app.methods.total().simulate({ from: az.user })).result as bigint;
      const received = (await app.methods.received().simulate({ from: az.user })).result as bigint;
      return { total, received, root, number };
    })));
    const relayCalls = await rpc.readContract({ address: relay, abi: abis.JointRelay, functionName: 'calls' });
    return { rows, relayCalls };
  }
  const request = async (slot: number, amount: bigint, routed = false) => ({
    id: newId(), origin: ids[slot], to: apps[slot].noirApp,
    data: await noirCalldata('forward((Field),u128)', [routed ? via : direct[slot], String(amount)]),
  });
  async function success(slot: number, amount: bigint, routed = false) {
    const targets = slot === n - 1 ? [0] : ids.map((_, i) => i).slice(slot + 1);
    const active = [slot, ...targets].sort((a, b) => a - b);
    const before = await state();
    const req = await request(slot, amount, routed);
    const plan = await prepareJoint(sessions, req);
    assert.deepEqual(participantIds(plan), active.map(i => ids[i]));
    const result = await publishJoint(sessions, plan);
    assert.equal(result.status, 'settled', JSON.stringify(result));
    assert.deepEqual(result.rollupIds, active.map(i => ids[i]));
    const after = await state();
    const cumulative = targets.map((_, index) =>
      targets.slice(index).reduce((sum, i) => sum + before.rows[i].total + amount, 0n));
    assert.deepEqual(result.results.map(BigInt), routed ? [cumulative[0], ...cumulative] : cumulative);
    assert.equal(after.relayCalls, before.relayCalls + BigInt(routed));
    for (const [i, row] of after.rows.entries()) {
      const prior = before.rows[i];
      if (!active.includes(i)) {
        assert.deepEqual(row, prior);
        assert.equal(onRollup(ids[i], () => has('submitted-' + req.id)), false);
      } else {
        assert.equal(row.number, prior.number + 1n);
        assert.notEqual(row.root, prior.root);
        assert.equal(row.total, prior.total + (slot === i ? 0n : amount));
        assert.equal(row.received, slot === i ? cumulative[0] : prior.received);
      }
    }
    const block = await rpc.getBlock({ blockNumber: BigInt(result.block) });
    assert.deepEqual(block.transactions, [...result.proposals, result.posting]);
    const tx = await rpc.getTransaction({ hash: result.posting });
    assert.equal(tx.transactionIndex, active.length);
    assert.equal(tx.to?.toLowerCase(), joint.toLowerCase());
    const decoded = decodeFunctionData({ abi: abis.JointSettlement, data: tx.input });
    assert.equal(decoded.functionName, 'settle');
    const [, anchors, commitment, batch] = decoded.args;
    assert.equal(commitment, result.commitment);
    assert.equal(anchors.length, active.length);
    assert.deepEqual(batch.rollupIdsWithProofSystems.map(s => s.rollupId), active.map(i => BigInt(ids[i])));
    assert.equal(batch.entries[0].l2ToL1Calls.length, Number(routed));
    assert.equal(batch.entries[0].expectedL1ToL2Calls.length, Number(routed));
    assert.equal(batch.entries[0].rollupUpdates.length, active.length);
    for (const [j, i] of active.entries()) {
      const d = deployments[i];
      const expected = d.systems.map((s: { address: Hex }) => getAddress(s.address));
      if (epochSystems[ids[i]]) expected.push(epochSystems[ids[i]]);
      assert.deepEqual(batch.rollupIdsWithProofSystems[j].proofSystemIndexes.map(k => batch.proofSystems[Number(k)]).sort(),
        expected.sort());
      assert.deepEqual(anchors[j], { rollupId: BigInt(ids[i]), previous: before.rows[i].root,
        checkpoint: after.rows[i].number, archive: after.rows[i].root, aztecTx: result.transactions[j] });
      assert.deepEqual(batch.entries[0].rollupUpdates[j], { rollupId: BigInt(ids[i]), currentRoot: before.rows[i].root,
        newRoot: after.rows[i].root, etherDelta: 0n });
      const receipt = await mined(result.proposals[j]);
      assert.equal(receipt.type, 'eip4844');
      const events = parseEventLogs({ abi: RollupAbi, eventName: 'L2ProofVerified',
        logs: receipt.logs.filter(log => log.address.toLowerCase() === d.native.toLowerCase()) });
      assert.equal(events.length, 1);
      assert.equal(events[0].args.checkpointNumber, anchors[j].checkpoint);
    }
    const minedJoint = { l1: read('network').l1, joint, id: req.id, hashes: [...result.proposals, result.posting] };
    await verifyMinedJoint(minedJoint);
    if (routed) await replayMinedJoint(minedJoint, block.hash!, result.commitment);
    unlinkSync(join(stateDir(), 'joint-result-' + req.id + '.json'));
    assert.deepEqual(await composeJoint(sessions, req), result);
    assert.deepEqual(await state(), after);
    console.log('PASS', routed ? 'through Ethereum' : 'direct', active.map(i => ids[i]), 'ordered proposals, proofs, roots and replay in L1 block', result.block);
  }

  async function fromEthereum(first: number, amount: bigint) {
    // One root calls the middle of the direct chain, the other its start.
    // The proxy call order on L1 differs from the order of the proposals.
    const sender = ethereumAccounts()[jointConfig().publisher].address;
    const data = encodeFunctionData({ abi: abis.JointOrigin, functionName: 'run',
      args: [sender, [apps[first].proxy, apps[0].proxy], [amount, amount]] });
    const req = { id: newId(), origin: 0, sender, to: origin, data };
    const before = await state();
    const result = await composeJoint(sessions, req);
    assert.equal(result.status, 'settled', JSON.stringify(result));
    const active = ids.filter((_, i) => !i || i >= first);
    assert.deepEqual(result.rollupIds, active);
    assert.equal(result.proposals.length, active.length);
    assert.ok(result.applicationTx && result.confirmation);
    const after = await state();
    for (const [i, row] of after.rows.entries()) {
      const prior = before.rows[i];
      if (!active.includes(ids[i])) assert.deepEqual(row, prior);
      else {
        assert.equal(row.number, prior.number + 1n);
        assert.equal(row.total, prior.total + amount);
        assert.equal(row.received, prior.received);
      }
    }
    const chain = after.rows.slice(first);
    const expected = chain.map((_, i) => chain.slice(i).reduce((total, row) => total + row.total, 0n));
    assert.deepEqual(result.results.map(BigInt), [...expected, after.rows[0].total]);
    const application = await mined(result.applicationTx);
    const [event] = parseEventLogs({ abi: abis.JointOrigin, eventName: 'Applied', logs: application.logs });
    assert.deepEqual(event.args, { sender, origin: sender, values: [expected[0], after.rows[0].total] });
    await verifyMinedJoint({ l1: read('network').l1, joint, id: req.id,
      hashes: [...result.proposals, result.posting, result.applicationTx, result.confirmation] });
    console.log('PASS Ethereum wallet calls', active, 'in reverse root order in L1 block', result.block);
  }

  await success(0, 3n);
  await success(0, 5n, true);
  await success(n - 2, 7n); // Does not involve the primary node.
  await success(n - 1, 11n); // Nonconsecutive IDs, highest ID starts the request.

  await fromEthereum(1, 17n);
  await fromEthereum(n - 1, 19n);

  // The first receiver reverts after the rest of the chain has answered.
  // Later rollups do not see that edge in their own projection, but must
  // discard all its descendants and still commit the final successful call.
  {
    const before = await state();
    const amount = 23n;
    const count = Math.min(n - 1, Math.floor(MAX_CROSSINGS / 3));
    const start = n - count - 1;
    const req = { id: newId(), origin: ids[start], to: apps[start].noirApp,
      data: await noirCalldata('catch_then_commit((Field),u128)', [direct[start], String(amount)]) };
    const plan = await prepareJoint(sessions, req);
    assert.deepEqual(participantIds(plan), ids.slice(start));
    for (const id of ids.slice(start + 2)) {
      const incoming = jointTree(plan, id).filter(c => c.fromEthereum);
      assert.deepEqual(incoming.map(c => c.rollback), [1, 2, 0]);
    }
    const result = await publishJoint(sessions, plan);
    assert.equal(result.status, 'settled', JSON.stringify(result));
    assert.equal(result.outcomes.length, count * 3);
    assert.deepEqual(result.outcomes.map(c => c.discarded), plan.calls.map((_, i) => i < count * 2));
    const after = await state();
    for (const [i, row] of after.rows.entries()) {
      assert.equal(row.total, before.rows[i].total + (i > start ? amount : 0n));
      assert.equal(row.number, before.rows[i].number + BigInt(i >= start));
    }
    assert.equal(after.rows[start].received, after.rows.slice(start + 1).reduce((sum, row) => sum + row.total, 0n));
    assert.deepEqual(await composeJoint(sessions, req), result);
    console.log('PASS', count + 1, 'rollups discard descendants of two hidden failed deliveries before committing the follow-up');
  }

  const before = await state();
  const quote = await prepareJoint(sessions, await request(0, 13n, true));
  for (const roots of [quote.roots.slice(0, -1), [...quote.roots].reverse(), [...quote.roots, quote.roots.at(-1)!]]) {
    await assert.rejects(publishJoint(sessions, { ...quote, roots }), /Invalid joint (participants|endpoint)/);
    assert.equal(has('joint-plan-' + quote.id), false);
  }
  const last = n - 1;
  const setRoot = (root: Hex) => wallet.writeContract({ address: deployments[last].manager,
    abi: abis.Rollup, functionName: 'setRoot', args: [root] }).then(mined);
  await setRoot(toHex(9999, { size: 32 }));
  try {
    const head = await rpc.getBlock({ blockTag: 'latest' });
    const failed = await publishJoint(sessions, quote);
    assert.equal(failed.status, 'reverted');
    assert.ok(failed.reason.includes('ExpectedRootMismatch(' + ids[last] + ')'), failed.reason);
    assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, head.hash);
  } finally {
    await setRoot(before.rows[last].root);
  }
  assert.deepEqual(await state(), before);
  console.log('PASS malformed participant lists and stale final root preserve all', n, 'checkpoints, roots and application balances');
});
