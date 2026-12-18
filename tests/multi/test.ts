import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { decodeAbiParameters, decodeFunctionData, getAbiItem, parseEventLogs, toFunctionSelector,
  toHex, type Address, type ContractFunctionArgs, type Hex } from 'viem';
import { entryWire, type Batch } from '../../src/batch.ts';
import { verifyEpoch } from '../../src/epoch-verifier.ts';
import { settlementInputs } from '../../src/settled-request.ts';
import { abis } from '../../out/demo-abis.ts';
import { checkpointWait } from '../../src/aztec.ts';
import { noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { ethereumProxyForAztec, registerProxy } from '../../src/custom.ts';
import { mergeSenders } from '../../src/custom-codec.ts';
import { ethereum, ethereumAccounts, evmWallet, nativeABI } from '../../src/ethereum.ts';
import { composeJoint, prepareJoint, publishJoint, registerRollupProxy, withRollups } from '../../src/joint.ts';
import { jointConfig, jointCommitment } from '../../src/joint-tree.ts';
import { newId } from '../../src/operations.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, has, onRollup, read, root, save, stateDir } from '../../src/state.ts';
import { verifyMinedJoint } from './proofs.ts';
import { expireStagedJoint } from './deadline.ts';

const rpc = ethereum(), wallet = evmWallet();
const { ids: [a, b], registry } = jointConfig();
const chains = [a, b];
function mixed(address: Hex): Hex {
  let index = 0;
  return address.toLowerCase().replace(/[a-f]/g, c => index++ % 2 ? c : c.toUpperCase()) as Hex;
}
const deployment = (id: number) => onRollup(id, () => read('deployment'));
const counter = loadArtifact('tests/multi/noir/target/eez_joint-JointCounter.json');
async function mined(hash: Hex) {
  const r = await rpc.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success');
  return r;
}

type Anchor = ContractFunctionArgs<typeof abis.JointSettlement, 'nonpayable', 'prepare'>[1];

async function verifyProposal(j: number, hash: Hex, blockHash: Hex, anchor: Anchor, batch: Batch, parent: Hex, next: Hex) {
  const row = batch.rollupIdsWithProofSystems[j];
  const native = read('network').proofMode === 'native';
  const submit = getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' });
  const id = chains[j];
  const proposal = await rpc.getTransaction({ hash });
  assert.equal(proposal.type, 'eip4844');
  assert.equal(proposal.blockHash, blockHash);
  assert.equal(proposal.transactionIndex, j);
  const { native: address, epochVerifier, domain } = deployment(id).network;
  const verified = parseEventLogs({ abi: RollupAbi, eventName: 'L2ProofVerified',
    logs: (await mined(proposal.hash)).logs.filter(l => l.address.toLowerCase() === address.toLowerCase()) });
  assert.equal(verified.length, 1);
  assert.equal(verified[0].args.checkpointNumber, anchor.checkpoint);
  const calls = [...settlementInputs(proposal.to, proposal.input, address)]
    .filter(data => data.startsWith(toFunctionSelector(submit)));
  assert.equal(calls.length, 1);
  const { args: [epoch] } = decodeFunctionData({ abi: [submit], data: calls[0] });
  assert.ok(epoch.start <= epoch.end);
  if (read('network').proofMode !== 'mock') assert.equal(epoch.start, epoch.end);
  assert.equal(epoch.end, anchor.checkpoint);
  assert.equal(anchor.previous, parent);
  assert.equal(anchor.archive, next);
  if (epoch.start === epoch.end) assert.equal(epoch.args.previousArchive, parent);
  assert.equal(epoch.args.endArchive, next);
  assert.equal(epoch.proof !== '0x', native);
  assert.equal(row.rollupId, BigInt(id));
  if (!native) return;
  const system = jointConfig().epochSystems[id];
  const index = batch.proofSystems.indexOf(system);
  assert.ok(index >= 0 && row.proofSystemIndexes.includes(BigInt(index)));
  const [entry, callData, fields, proof] = decodeAbiParameters(
    [entryWire, { type: 'bytes' }, { type: 'bytes32[]' }, { type: 'bytes' }], batch.proofs[index]);
  assert.deepEqual(entry, batch.entries[0]);
  assert.equal(callData, batch.callData);
  assert.equal(proof, epoch.proof);
  const record = onRollup(id, () => read('proof-' + anchor.archive));
  assert.deepEqual({ proof, fields }, record.evidence);
  await verifyEpoch(epochVerifier, domain, record.evidence);
  console.log('PASS fresh Honk proof for rollup', id, 'verified in native and EEZ settlement after', record.elapsedMs, 'ms');
}

await withRollups(async sessions => {
  async function setup() {
    const apps: Awaited<ReturnType<typeof registerProxy>>[] = [];
    for (const id of chains) {
      const az = sessions.get(id)!;
      apps.push(await onRollup(id, async () => {
        const { contract } = await Contract.deploy(az.wallet, counter, [read('custom').router, az.user])
          .send({ from: az.operator, wait: checkpointWait });
        return registerProxy(az, contract.address.toString());
      }));
    }
    const bytecode = artifact('JointRelay').bytecode.object;
    const { contractAddress: relay } = await mined(await wallet.deployContract({
      abi: abis.JointRelay, bytecode, args: [apps[0].proxy, apps[1].proxy],
    }));
    assert.ok(relay);
    const helper = await rpc.readContract({ address: relay, abi: abis.JointRelay, functionName: 'helper' });
    const via = await onRollup(a, () => registerEthereumProxy(sessions.get(a)!, relay));
    for (const [i, id] of chains.entries()) {
      const az = sessions.get(id)!;
      await onRollup(id, async () => {
        const app = Contract.at(AztecAddress.fromStringUnsafe(apps[i].noirApp), counter, az.wallet);
        await app.methods.bind(BigInt(apps[1 - i].proxy), BigInt(relay), BigInt(helper)).send({ from: az.user, wait: checkpointWait });
      });
    }
    const fixture = { apps, relay, helper, via: via.proxy };
    save('joint-fixture', fixture);
    return fixture;
  }
  type Fixture = Awaited<ReturnType<typeof setup>>;
  const { apps, relay, helper, via }: Fixture = has('joint-fixture') ? read('joint-fixture') : await setup();
  const relayInfo = { address: relay as Address, abi: abis.JointRelay };
  const manager = (id: number) => ({ address: deployment(id).manager as Address, abi: abis.Rollup });
  const threshold = (n: bigint) => wallet.writeContract({ ...manager(b), functionName: 'setThreshold', args: [n] }).then(mined);
  const setRoot = (id: number, root: Hex) => wallet.writeContract({ ...manager(id), functionName: 'setRoot', args: [root] }).then(mined);
  const bias = (n: bigint) => wallet.writeContract({ ...relayInfo, functionName: 'setBias', args: [n] }).then(mined);
  const rollup = (id: number) => rpc.readContract({ address: registry, abi: abis.EEZ, functionName: 'rollups', args: [BigInt(id)] });
  const readState = async () => {
    const values = await Promise.all(chains.map((id, i) => onRollup(id, async () => {
      const az = sessions.get(id)!;
      const app = Contract.at(AztecAddress.fromStringUnsafe(apps[i].noirApp), counter, az.wallet);
      const total = (await app.methods.total().simulate({ from: az.user })).result as bigint;
      const received = (await app.methods.received().simulate({ from: az.user })).result as bigint;
      const number = await rpc.readContract({ address: deployment(id).native, abi: nativeABI,
        functionName: 'getPendingCheckpointNumber' });
      const archive = await rpc.readContract({ address: deployment(id).native, abi: nativeABI,
        functionName: 'archiveAt', args: [number] });
      const [, root, balance] = await rollup(id);
      assert.equal(balance, 0n);
      assert.equal(root, archive);
      assert.equal(BigInt(await az.node.getCheckpointNumber()), number);
      assert.equal(await rpc.readContract({ address: deployment(id).native, abi: RollupAbi,
        functionName: 'getProvenCheckpointNumber' }), number);
      return { total, received, number, root };
    })));
    return { values, calls: await rpc.readContract({ ...relayInfo, functionName: 'calls' }) };
  };
  const request = async (viaProxy: Hex, amount: number, origin = a) => ({
    id: newId(), origin, to: apps[origin === a ? 0 : 1].noirApp,
    gas: { ethereum: 600_000, ...([2, 3].includes(amount) ? { identity: 'observed' as const } : {}),
      ...(viaProxy === via ? { byDepth: { 2: { aztecL2: 800_000, aztecDa: 10_000 } } } : {}) },
    data: await noirCalldata('forward((Field),u128)', [viaProxy, String(amount)]),
  });
  async function success(proxy: Hex, amount: number, origin = a, extra = 0n) {
    const before = await readState();
    const req = await request(proxy, amount, origin);
    const result = await composeJoint(sessions, req);
    assert.equal(result.status, 'settled', JSON.stringify(result));
    const i = origin === a ? 0 : 1;
    const total = before.values[1 - i].total + BigInt(amount);
    assert.deepEqual(result.results.map(BigInt), proxy === via ? [total + extra, total] : [total]);
    const after = await readState();
    assert.equal(after.calls, before.calls + BigInt(proxy === via));
    assert.equal(after.values[1 - i].total, total);
    assert.equal(after.values[i].received, total + extra);
    assert.equal(after.values[i].total, before.values[i].total);
    for (const k of [0, 1]) {
      assert.equal(after.values[k].number, before.values[k].number + 1n);
      assert.notEqual(after.values[k].root, before.values[k].root);
    }
    const post = await rpc.getTransaction({ hash: result.posting });
    assert.equal(post.from.toLowerCase(), ethereumAccounts()[jointConfig().publisher].address.toLowerCase());
    const decoded = decodeFunctionData({ abi: abis.JointSettlement, data: post.input });
    assert.equal(decoded.functionName, 'settle');
    const batch = decoded.args[3];
    assert.equal(batch.entries[0].l2ToL1Calls.length, proxy === via ? 1 : 0);
    assert.equal(batch.entries[0].expectedL1ToL2Calls.length, proxy === via ? 1 : 0);
    const native = read('network').proofMode === 'native';
    assert.deepEqual(batch.rollupIdsWithProofSystems.map(r => r.proofSystemIndexes.length), native ? [2, 3] : [1, 2]);
    assert.equal(batch.proofSystems.length, native ? 4 : 2);
    assert.equal(batch.proofs.length, batch.proofSystems.length);
    assert.equal(post.transactionIndex, 2);
    assert.ok(post.blockHash);
    for (const j of [0, 1]) {
      await verifyProposal(j, result.proposals[j], post.blockHash, decoded.args[1][j], batch,
        before.values[j].root, after.values[j].root);
    }
    const minedJoint = { l1: read('network').l1, id: result.id, joint: jointConfig().joint,
      hashes: [...result.proposals, result.posting] };
    await verifyMinedJoint(minedJoint);
    if (proxy === via && amount === 5) {
      const head = await rpc.getBlock({ blockHash: post.blockHash });
      const state = mkdtempSync(join(stateDir(), 'replay-'));
      const posting: Hex = await rpc.transport.request({ method: 'eth_getRawTransactionByHash', params: [result.posting] });
      const raw = [...chains.map(chain => read('joint-tx-' + result.id + '-' + chain).raw), posting];
      const input = JSON.stringify({ ...minedJoint, parent: String(head.number - 1n), parentHash: head.parentHash,
        timestamp: String(head.timestamp), commitment: result.commitment, raw });
      const output = execFileSync(process.execPath, ['--import', join(root, 'src/node-hooks.ts'),
        join(root, 'tests/multi/replay.ts')], {
        env: { ...process.env, EEZ_GROUP: state, EEZ_STATE: state }, input, encoding: 'utf8', timeout: 300_000,
      });
      assert.match(output, /PASS two crashed builders/);
      console.log(output.trim());
    }
    // Simulate a lost receipt after both proposals and settlement mined.
    unlinkSync(join(stateDir(), 'joint-result-' + result.id + '.json'));
    assert.deepEqual(await composeJoint(sessions, req), result);
    assert.deepEqual(await readState(), after);
    console.log('PASS', proxy === via ? 'Aztec → Ethereum → Aztec' : 'direct Aztec → Aztec',
      'origin', origin, 'L1 block', result.block, 'both roots, quorum, result and replay');
    return result;
  }
  // The focused native test only needs the Ethereum relay. Each extra
  // proxy deployment and registration would require its own epoch proof.
  const focused = process.argv.includes('--one-settlement');
  const aliases = focused ? undefined : {
    direct: (await registerRollupProxy(sessions, a, b, mixed(apps[1].noirApp))).proxy,
    reverse: (await registerRollupProxy(sessions, b, a, apps[0].noirApp)).proxy,
  };
  await threshold(2n);
  try {
    if (!aliases) return await success(via, 5);
    const { direct, reverse } = aliases;
    const peerKey = 'peer-' + apps[1].proxy.toLowerCase();
    const target = mixed(apps[1].noirApp);
    assert.notEqual(target, apps[1].noirApp);
    assert.equal(await onRollup(b, () => ethereumProxyForAztec(target)), apps[1].proxy);
    const peer = onRollup(a, () => read(peerKey));
    assert.equal(peer.address, apps[1].noirApp);
    // Exercise a registration left behind by the old mixed-case writer.
    onRollup(a, () => save(peerKey, { ...peer, address: target }));
    const delivered = await success(direct, 3);
    const canonical = read('joint-plan-' + delivered.id);
    assert.equal(canonical.calls[0].target.address, apps[1].noirApp);
    assert.ok(BigInt(canonical.calls[0].callGas) > 0n);
    const wrongGas = structuredClone(canonical);
    wrongGas.calls[0].callGas = toHex(BigInt(wrongGas.calls[0].callGas) + 1n);
    assert.notEqual(jointCommitment(wrongGas), delivered.commitment);
    await assert.rejects(publishJoint(sessions, wrongGas), /Operation ID conflict/);
    delete wrongGas.calls[0].callGas;
    await assert.rejects(publishJoint(sessions, wrongGas), /Invalid joint gas schedule/);
    console.log('PASS joint direct delivery committed the observed source gas and rejects changed or missing observations');
    const variant = structuredClone(canonical);
    variant.sender = mixed(variant.sender);
    variant.to = mixed(variant.to);
    variant.calls[0].source.address = mixed(variant.calls[0].source.address);
    variant.calls[0].target.address = target;
    assert.equal(mergeSenders(variant.sender, canonical.sender), canonical.sender);
    assert.equal(jointCommitment(variant), delivered.commitment);
    assert.deepEqual(await publishJoint(sessions, variant), delivered);
    assert.deepEqual(await composeJoint(sessions, variant), delivered);
    await assert.rejects(publishJoint(sessions, { ...variant, to: toHex(0, { size: 32 }) }), /canonical Aztec address/);
    console.log('PASS mixed-case Aztec registration, existing peer, plan, sender and same-ID recovery');
    const setPath = (path: number) => wallet.writeContract({ ...relayInfo, functionName: 'setPath', args: [path] }).then(mined);
    const helperCalls = () => rpc.readContract({ address: helper, abi: abis.JointHelper, functionName: 'calls' });
    await setPath(3);
    try {
      const publisher = ethereumAccounts()[jointConfig().publisher].address;
      const extra = BigInt.asUintN(64, BigInt(publisher));
      assert.notEqual(extra, BigInt.asUintN(64, BigInt(wallet.account.address)));
      const configured = jointConfig();
      try {
        save('joint', { ...configured, publisher: 0 });
        await assert.rejects(prepareJoint(sessions, await request(via, 4)), /Joint publisher does not match settlement/);
      } finally {
        save('joint', configured);
      }
      const quoted = await prepareJoint(sessions, await request(via, 4));
      assert.equal(BigInt(quoted.calls[0].result!) - BigInt(quoted.calls[1].result!), extra);
      await success(via, 4, a, extra);
      console.log('PASS tx.origin-dependent quote matches the mined joint publisher', publisher);
    } finally {
      await setPath(0);
    }
    await setPath(1);
    try {
      const prior = await helperCalls();
      const routed = await success(via, 2);
      const { calls } = read('joint-plan-' + routed.id);
      assert.equal(calls[0].target.address.toLowerCase(), relay.toLowerCase());
      assert.equal(calls[1].source.address.toLowerCase(), helper.toLowerCase());
      assert.ok(BigInt(calls[0].callGas) > 0n);
      assert.equal(calls[1].callGas, undefined);
      assert.deepEqual(calls[1].gas, { ethereum: 600_000, aztecL2: 800_000, aztecDa: 10_000 });
      const changed = structuredClone(read('joint-plan-' + routed.id));
      changed.calls[1].gas.aztecDa++;
      await assert.rejects(publishJoint(sessions, changed), /Invalid joint gas schedule/);
      await assert.rejects(composeJoint(sessions, { ...changed, gas: { ethereum: 600_000 } }), /Operation ID conflict/);
      console.log('PASS nested AVM cap follows the joint crossing through projection and recovery');
      assert.equal(await helperCalls(), prior + 1n);
      await setPath(2);
      const before = await readState();
      await assert.rejects(prepareJoint(sessions, await request(via, 2)), /without speculative retries/);
      assert.deepEqual(await readState(), before);
      assert.equal(await helperCalls(), prior + 1n);
      console.log('PASS Solidity helper authenticates the second crossing and distinguishes a real rollback');
    } finally {
      await setPath(0);
    }
    await success(reverse, 7, b);
    await success(via, 5);
    for (const chain of [...chains, 0]) {
      const before = await readState();
      const plan = await prepareJoint(sessions, await request(via, 11));
      if (chain) await setRoot(chain, toHex(900 + chain, { size: 32 }));
      else await bias(1n);
      try {
        const block = await rpc.getBlock({ blockTag: 'latest' });
        const rejected = await publishJoint(sessions, plan);
        assert.equal(rejected.status, 'reverted');
        assert.match(rejected.reason, /^Strict L1 bundle rejected: Joint transaction 2 reverted:/);
        if (chain) assert.ok(rejected.reason.includes('ExpectedRootMismatch(' + chain + ')'), rejected.reason);
        else assert.match(rejected.reason, /AllImmediateL2TxsFailed.*RollingHashMismatch/);
        assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, block.hash);
      } finally {
        if (chain) await setRoot(chain, before.values[chains.indexOf(chain)].root);
        else await bias(0n);
      }
      assert.deepEqual(await readState(), before);
      console.log('PASS', chain ? 'stale root ' + chain : 'mismatched Ethereum result',
        'rejected both native checkpoints, EEZ roots, and application writes');
    }
    const before = await readState();
    const quote = await prepareJoint(sessions, await request(direct, 11));
    for (const endpoint of ['source', 'target'] as const) {
      const changed = structuredClone(quote);
      changed.calls[0][endpoint].proxy = relay;
      assert.notEqual(jointCommitment(changed), jointCommitment(quote));
      await assert.rejects(publishJoint(sessions, changed), /Noncanonical direct proxy/);
      assert.equal(has('joint-plan-' + changed.id), false);
    }
    assert.deepEqual(await readState(), before);
    console.log('PASS substituted peer caller and destination aliases rejected before either submission');
    const bad = structuredClone(quote);
    bad.calls[0].result = toHex(555, { size: 32 });
    const mismatch = await publishJoint(sessions, bad);
    assert.equal(mismatch.status, 'reverted');
    assert.match(mismatch.reason, /Aztec joint trace mismatch/);
    assert.deepEqual(await readState(), before);
    console.log('PASS mismatched direct Aztec result discarded on both nodes');

    for (const failure of ['both', 'single', 'timeout'] as const) {
      const plan = { ...quote, id: newId() };
      const broken = new Map(sessions);
      for (const id of failure === 'both' ? chains : [b]) {
        const az = sessions.get(id)!;
        broken.set(id, { ...az, signAndSubmit: async <T>() => {
          if (failure === 'timeout') return undefined as T;
          throw Error('injected submission interruption');
        } });
      }
      const aborted = await publishJoint(broken, plan, failure === 'timeout' ? 5000 : 60_000);
      assert.equal(aborted.status, 'reverted');
      assert.match(aborted.reason, failure === 'timeout' ? /deadline/ : /submission interruption/);
      assert.deepEqual(await publishJoint(sessions, plan), aborted);
      assert.deepEqual(await readState(), before);
      console.log('PASS', failure, 'submission interruption resolved with a stable outcome and no state changes');
    }
    if (read('network').proofMode === 'simulate' && read('network').serialProver) {
      await expireStagedJoint(sessions, quote);
      assert.deepEqual(await readState(), before);
      await success(direct, 11);
    }
    await success(via, 11);
  } finally {
    await threshold(1n);
  }
});
