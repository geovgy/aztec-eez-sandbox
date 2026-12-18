import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseEventLogs, zeroHash, type Hex } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { checkpointWait } from '../../src/aztec.ts';
import { registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { registerProxy } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { composeJoint, prepareJoint, publishJoint, registerRollupProxy, withRollups } from '../../src/joint.ts';
import { ETHEREUM, jointConfig, jointLookup } from '../../src/joint-tree.ts';
import { newId } from '../../src/operations.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, onRollup, read, stateDir } from '../../src/state.ts';
import { verifyMinedJoint } from './proofs.ts';

const rpc = ethereum(), wallet = evmWallet();
const { joint, registry, ids, publisher } = jointConfig();
const [a, b] = ids;
assert.equal(ids.length, 2);
const counter = loadArtifact('tests/multi/noir/target/eez_joint-JointCounter.json');
const accounts = ethereumAccounts();
async function mined(hash: Hex) {
  const receipt = await rpc.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  return receipt;
}

await withRollups(async sessions => {
  async function deploy(id: number) {
    return onRollup(id, async () => {
      const az = sessions.get(id)!;
      const { contract } = await Contract.deploy(az.wallet, counter, [read('custom').router, az.user])
        .send({ from: az.operator, wait: checkpointWait });
      return { id, ...await registerProxy(az, contract.address.toString()) };
    });
  }
  const apps = [await deploy(a), await deploy(b)];
  const { contractAddress: target } = await mined(await wallet.deployContract({
    abi: abis.JointOrigin, bytecode: artifact('JointOrigin').bytecode.object,
  }));
  const { contractAddress: relay } = await mined(await wallet.deployContract({
    abi: abis.JointRelay, bytecode: artifact('JointRelay').bytecode.object, args: [apps[0].proxy, apps[1].proxy],
  }));
  assert.ok(target && relay);
  const source = { address: getAddress(target), abi: abis.JointOrigin } as const;
  const via = await onRollup(a, () => registerEthereumProxy(sessions.get(a)!, relay));
  function local(i: number) {
    const az = sessions.get(apps[i].id)!;
    const app = Contract.at(AztecAddress.fromStringUnsafe(apps[i].noirApp), counter, az.wallet);
    return { az, app, tx: { from: az.user, wait: checkpointWait } };
  }
  for (const [i, { id }] of apps.entries()) await onRollup(id, async () => {
    const { app, tx } = local(i);
    await app.methods.bind(BigInt(apps[1 - i].proxy), BigInt(relay), BigInt(target)).send(tx);
  });
  const connect = (i: number, proxy: Hex) => onRollup(ids[i], async () => {
    const { app, tx } = local(i);
    await app.methods.connect(proxy).send(tx);
  });
  async function state() {
    const rows = await Promise.all(ids.map((id, i) => onRollup(id, async () => {
      const { app, az } = local(i);
      const [, root] = await rpc.readContract({ address: registry, abi: abis.EEZ, functionName: 'rollups', args: [BigInt(id)] });
      const native = { address: read('deployment').native, abi: RollupAbi };
      const number = BigInt(await az.node.getCheckpointNumber());
      assert.equal(await rpc.readContract({ ...native, functionName: 'getPendingCheckpointNumber' }), number);
      assert.equal(await rpc.readContract({ ...native, functionName: 'getProvenCheckpointNumber' }), number);
      assert.equal(await rpc.readContract({ ...native, functionName: 'archiveAt', args: [number] }), root);
      const total = (await app.methods.total().simulate({ from: az.user })).result as bigint;
      return { root, number, total };
    })));
    const calls = await rpc.readContract({ ...source, functionName: 'calls' });
    const relayed = await rpc.readContract({ address: relay!, abi: abis.JointRelay, functionName: 'calls' });
    return { rows, calls, relayed };
  }
  function request(slots: number[], amounts: bigint[], sender = accounts[3].address) {
    return { id: newId(), origin: ETHEREUM, sender, to: source.address,
      data: encodeFunctionData({ abi: source.abi, functionName: 'run',
        args: [sender, slots.map(i => apps[i].proxy), amounts] }) };
  }
  async function success(req: ReturnType<typeof request>, expected: bigint[], totals: bigint[]) {
    const before = await state();
    const plan = await prepareJoint(sessions, req);
    const lookup = jointLookup(plan);
    const roots = plan.calls.filter(c => !c.parent);
    const result = await publishJoint(sessions, plan);
    assert.equal(result.status, 'settled', JSON.stringify(result));
    assert.equal(result.applicationSender, req.sender);
    assert.deepEqual(result.rollupIds, ids);
    assert.equal(result.proposals.length, lookup ? 0 : ids.length);
    assert.equal(result.proposals.length, result.transactions.length);
    assert.deepEqual(result.results.map(BigInt), expected);
    assert.ok(result.applicationTx && result.confirmation);
    const block = await rpc.getBlock({ blockNumber: BigInt(result.block) });
    assert.deepEqual(block.transactions, [...result.proposals, result.posting, result.applicationTx, result.confirmation]);
    const posting = await rpc.getTransaction({ hash: result.posting });
    assert.equal(getAddress(posting.from), accounts[publisher].address);
    assert.equal(getAddress(posting.to!), getAddress(joint));
    const decoded = decodeFunctionData({ abi: abis.JointSettlement, data: posting.input });
    assert.equal(decoded.functionName, 'enqueue');
    const [id, anchors, commitment, batch, app] = decoded.args;
    assert.equal(id, req.id);
    assert.equal(commitment, result.commitment);
    assert.deepEqual(app, { sender: req.sender, target: req.to, inputHash: keccak256(req.data) });
    assert.equal(batch.immediateEntryCount, 0n);
    assert.equal(batch.immediateStaticEntryCount, 0n);
    assert.deepEqual(batch.entries.map(e => e.destinationRollupId), roots.filter(c => !c.isStatic).map(c => BigInt(c.target.rollup)));
    assert.deepEqual(batch.staticEntries.map(e => e.destinationRollupId), roots.filter(c => c.isStatic).map(c => BigInt(c.target.rollup)));
    const application = await mined(result.applicationTx);
    assert.equal(getAddress(application.from), req.sender);
    assert.equal(getAddress(application.to!), req.to);
    const [event] = parseEventLogs({ abi: source.abi, eventName: 'Applied', logs: application.logs });
    assert.deepEqual(event.args, { sender: req.sender, origin: req.sender, values: roots.map(c => BigInt(c.result!)) });
    const confirmation = await mined(result.confirmation);
    const [settled] = parseEventLogs({ abi: abis.JointSettlement, eventName: 'Settled', logs: confirmation.logs });
    assert.deepEqual(settled.args, { id, commitment });
    const after = await state();
    assert.equal(after.calls, before.calls + 1n);
    assert.equal(after.relayed, before.relayed + BigInt(plan.calls.filter(c => c.target.rollup === ETHEREUM).length));
    assert.deepEqual(after.rows.map(r => r.total), totals);
    if (lookup) assert.deepEqual(after.rows, before.rows);
    for (const [i, row] of after.rows.entries()) {
      const rollupId = BigInt(ids[i]), previous = before.rows[i].root;
      assert.deepEqual(anchors[i], { rollupId, previous, checkpoint: row.number, archive: row.root,
        aztecTx: result.transactions[i] ?? zeroHash });
      assert.deepEqual(batch.expectedRootPerRollup[i], { rollupId, root: previous });
      assert.equal(row.number, before.rows[i].number + BigInt(!lookup));
      let root = previous, j = 0, k = 0;
      for (const call of roots) {
        if (call.isStatic) assert.deepEqual(batch.staticEntries[k++].expectedRoots[i], { rollupId, root });
        else {
          const update = batch.entries[j++].rollupUpdates[i];
          assert.equal(update.currentRoot, root);
          assert.notEqual(update.newRoot, root);
          root = update.newRoot;
        }
      }
      assert.equal(row.root, root);
    }
    await verifyMinedJoint({ l1: read('network').l1, joint, id, hashes: block.transactions });
    unlinkSync(join(stateDir(), 'joint-result-' + id + '.json'));
    assert.deepEqual(await composeJoint(sessions, req), result);
    await assert.rejects(composeJoint(sessions, { ...req, sender: accounts[1].address }), /conflict/);
    assert.deepEqual(await state(), after);
    console.log('PASS Ethereum-origin', plan.calls.map(c => [c.source.rollup, c.target.rollup]), 'sender, calls, roots, recovery and replay in block', result.block);
  }

  await success(request([0, 1, 0, 1, 1, 0, 1], [0n, 0n, 3n, 0n, 4n, 0n, 0n]), [0n, 0n, 3n, 0n, 4n, 3n, 4n], [3n, 4n]);
  await success(request([1, 0], [0n, 0n], accounts[publisher].address), [4n, 3n], [3n, 4n]);

  const mode = (value: number) => wallet.writeContract({ ...source, functionName: 'setMode', args: [value] }).then(mined);
  // The read-only path has no sequencer to recheck a prepared table.
  // Dropping the last call removes one participant and invalidates the quote.
  const lookup = await prepareJoint(sessions, request([0, 1], [0n, 0n]));
  await mode(2);
  const snapshot = await state();
  const invalid = await publishJoint(sessions, lookup);
  assert.equal(invalid.status, 'reverted');
  assert.match(invalid.reason, /lookup revalidation failed.*at least two Aztec participants/);
  await mode(0);
  assert.deepEqual(await composeJoint(sessions, lookup), invalid);
  assert.deepEqual(await state(), snapshot);
  console.log('PASS stale static joint quote discarded before posting and recovered by ID');

  for (const value of [1, 2]) {
    const plan = await prepareJoint(sessions, request([0, 1], [5n, 6n]));
    const before = await state();
    await mode(value);
    const head = await rpc.getBlock({ blockTag: 'latest' });
    const failed = await publishJoint(sessions, plan);
    assert.equal(failed.status, 'reverted');
    assert.match(failed.reason, new RegExp('Joint transaction ' + (value === 1 ? 3 : 4) + ' reverted'));
    assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, head.hash);
    assert.deepEqual(await state(), before);
    await mode(0);
    console.log('PASS discarded entire joint block after', value === 1 ? 'Ethereum application rejection' : 'unconsumed last write');
  }

  // Only one application mutates, but the same posting pins the peer's read.
  await success(request([1, 0], [0n, 2n]), [4n, 5n], [5n, 4n]);
  await connect(0, via.proxy);
  await mined(await wallet.writeContract({ address: relay, abi: abis.JointRelay, functionName: 'setPath', args: [3] }));
  const sender = accounts[6].address, quote = 11n + BigInt.asUintN(64, BigInt(sender));
  await success(request([0], [7n], sender), [12n + quote, quote, 11n], [12n, 11n]);

  // A -> Ethereum -> B would recurse if B simply forwarded back to A.
  // Use a fresh endpoint for the direct edge into A.
  const other = await deploy(a);
  const route = await registerRollupProxy(sessions, b, a, other.noirApp);
  await onRollup(a, async () => {
    const az = sessions.get(a)!;
    const app = Contract.at(AztecAddress.fromStringUnsafe(other.noirApp), counter, az.wallet);
    await app.methods.bind(BigInt(apps[1].proxy), BigInt(relay), BigInt(target)).send({ from: az.user, wait: checkpointWait });
  });
  await connect(1, route.proxy);
  await success(request([1], [9n], accounts[0].address), [29n, 9n], [12n, 20n]);
  await onRollup(a, async () => {
    const az = sessions.get(a)!;
    const app = Contract.at(AztecAddress.fromStringUnsafe(other.noirApp), counter, az.wallet);
    assert.equal((await app.methods.total().simulate({ from: az.user })).result, 9n);
  });
});
