import { cliName } from '../../src/cli-name.ts';
import assert from 'node:assert/strict';
import { testRecovery } from './recovery.ts';
import { startAnvil } from '@aztec-labs/ethereum/test';
import { Blob } from '@aztec-labs/blob-lib';
import {
  blobsToCommitments, commitmentsToVersionedHashes, concatHex, createTestClient, encodeFunctionData, http, keccak256,
  parseEventLogs, toBlobs, toHex, zeroHash, type Abi, type Address, type Hex, type TransactionSerialized,
} from 'viem';
import { abis } from '../../out/demo-abis.ts';
import {
  entrySeed, executeIncoming, executeL2Txs, incomingHashes, latestContext, loadTable, lookup, postBatch, postMeta, proveBatch, publicInputs, transition,
  type Batch, type ExecutionTable, type ProofSystem, type Selection,
} from '../../src/batch.ts';
import { deployer, ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { candidateBlock, withL1Lock } from '../../src/l1-bundle.ts';
import { artifact, has, save } from '../../src/state.ts';

if (!process.env.EEZ_STATE || has('network')) throw Error(`Run ${cliName} test batch to use an isolated state directory`);
const net = await startAnvil({ port: 0 });
try {
  save('network', { l1: net.rpcUrl });
  await run();
} finally {
  await net.stop();
}

async function run() {
  const rpc = ethereum(), wallet = evmWallet(), account = deployer.address;
  await testRecovery();
  const word = (n: number) => toHex(n, { size: 32 });
  const hash = (n: number) => keccak256(word(n));
  const mined = async (hash: Hex, success = true) => {
    const receipt = await rpc.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, success ? 'success' : 'reverted', hash);
    return receipt;
  };
  async function deploy(name: keyof typeof abis, args: readonly unknown[] = []) {
    const { bytecode, abi } = artifact(name);
    const { contractAddress } = await mined(await wallet.deployContract({ abi: abi as Abi, bytecode: bytecode.object, args }));
    assert.ok(contractAddress);
    return contractAddress;
  }
  const tx = (to: Address, data: Hex, success = true) =>
    wallet.sendTransaction({ to, data, gas: 7_000_000n }).then(h => mined(h, success));
  const registry = await deploy('EEZ', [account]);
  const eez = { address: registry, abi: abis.EEZ };
  const checker = await deploy('BatchChecks');
  const meta = await deploy('BatchExecutor', [registry, account]);
  const systems: ProofSystem[] = [];
  for (const signer of ethereumAccounts().slice(4, 6)) {
    systems.push({ address: await deploy('ECDSAProofSystem', [account, signer.address]),
      prove: digest => signer.sign({ hash: digest }) });
  }
  async function register(initial: Hex, allowed: ProofSystem[]) {
    const implementation = await deploy('Rollup', [registry]);
    const init = encodeFunctionData({ abi: abis.Rollup, functionName: 'initialize',
      args: [account, BigInt(allowed.length), allowed.map(s => s.address),
        allowed.map(s => keccak256(concatHex([registry, initial, s.address])))] });
    const manager = await deploy('TransparentUpgradeableProxy', [implementation, account, init]);
    await mined(await wallet.writeContract({ ...eez, functionName: 'registerRollup', args: [manager, initial] }));
    const rollupId = await rpc.readContract({ address: manager, abi: abis.Rollup, functionName: 'rollupId' });
    return { rollupId, systems: allowed, manager };
  }
  const one = await register(hash(10), [systems[0]]), two = await register(hash(20), systems.toReversed());
  const a = one.rollupId, b = two.rollupId;
  const selections: Selection[] = [two, one];
  const update = (rollupId: bigint, current: number, next: number) =>
    ({ rollupId, currentRoot: hash(current), newRoot: hash(next), etherDelta: 0n });
  const roots = async (i: number, j: number) => {
    for (const [id, n] of [[a, i], [b, j]] as const) {
      const [, root, balance] = await rpc.readContract({ ...eez, functionName: 'rollups', args: [id] });
      assert.equal(root, hash(n));
      assert.equal(balance, 0n);
    }
  };
  const base = { registry, selections, entries: [transition(a, [update(a, 10, 11), update(b, 20, 21)])],
    callData: hash(999), sender: account, blockNumber: (await rpc.getBlock()).number - 1n };
  const { batch, inputs, rows } = await proveBatch(base);
  assert.deepEqual(batch.rollupIdsWithProofSystems.map(r => r.rollupId), [a, b]);
  assert.notEqual(inputs[0], inputs[1]);
  assert.notEqual(rows[0].customData, '0x');
  const k = Number(batch.rollupIdsWithProofSystems[0].proofSystemIndexes[0]);
  const differentKey = publicInputs(batch, [{ ...rows[0], keys: [hash(777)] }, rows[1]], [], account);
  assert.notEqual(differentKey.inputs[k], inputs[k]);
  assert.equal(differentKey.inputs[1 - k], inputs[1 - k]);
  const rejected = async (bad: Batch, expected: RegExp) => {
    await assert.rejects(rpc.simulateContract({ address: registry, abi: [...abis.EEZ, ...abis.Rollup],
      functionName: 'postAndVerifyBatch', args: [bad], account }), expected);
    await tx(registry, postBatch(bad), false);
    await roots(10, 20);
  };
  const rollups = batch.rollupIdsWithProofSystems;
  await assert.rejects(proveBatch({ ...base, selections: [one, { ...two, systems: [systems[0]] }] }), /ThresholdNotMet/);
  await rejected({ ...batch, rollupIdsWithProofSystems: [rollups[0],
    { ...rollups[1], proofSystemIndexes: [0n] }] }, /ThresholdNotMet/);
  await rejected({ ...batch, proofs: batch.proofs.slice(1) }, /InvalidProofSystemConfig/);
  await rejected({ ...batch, callData: hash(998) }, /InvalidProof/);
  await rejected({ ...batch, bindMsgSenderInPublicInput: false }, /InvalidProof/);
  await rejected({ ...batch, blockNumber: 0n }, /InvalidProof/);
  await rejected({ ...batch, entries: [transition(a, [update(a, 10, 12), update(b, 20, 21)])] }, /InvalidProof/);
  for (const index of [0, 1]) {
    const proofs = [...batch.proofs];
    proofs[index] = await ethereumAccounts()[9].sign({ hash: inputs[index] });
    await rejected({ ...batch, proofs }, /InvalidProof/);
  }
  const setKey = (key: Hex) => wallet.writeContract({ address: one.manager, abi: abis.Rollup,
    functionName: 'updateVerificationKey', args: [systems[0].address, key] }).then(h => mined(h));
  await setKey(hash(777));
  await rejected(batch, /InvalidProof/);
  await setKey(rows[0].keys[0]);
  console.log('PASS threshold, missing and invalid proofs, wrong vkey, changed sender/entries/calldata/context reject atomically');

  const blobs = toBlobs({ data: '0x01234567' });
  const kzg = Blob.getViemKzgInstance();
  const [versioned] = commitmentsToVersionedHashes({ commitments: blobsToCommitments({ blobs, kzg }) });
  const proved = await proveBatch({ ...base, blobs: [{ index: 0n, hash: versioned }] });
  const sendBlob = async (data: Hex, success: boolean) => mined(await wallet.sendTransaction({
    to: registry, data, type: 'eip4844', blobs, kzg, maxFeePerBlobGas: 10_000_000_000n, gas: 5_000_000n,
  }), success);
  await sendBlob(postBatch({ ...proved.batch, proofs: batch.proofs }), false);
  await roots(10, 20);
  const valid = await sendBlob(postBatch(proved.batch), true);
  const posted = parseEventLogs({ abi: abis.EEZ, eventName: 'BatchPosted', logs: valid.logs });
  assert.equal(posted[0].args.sharedPublicInput, proved.shared);
  await roots(11, 21);
  console.log('PASS EIP-4844 commitment, custom data, independently signed [1,2] subsets and both immediate root updates');

  const target = ethereumAccounts()[8].address;
  async function proxyFor(manager: Address, rid: bigint) {
    const contract = { address: manager, abi: abis.EEZ, args: [target, rid] } as const;
    await mined(await wallet.writeContract({ ...contract, functionName: 'getOrCreateCrossChainProxy' }));
    return rpc.readContract({ ...contract, functionName: 'computeCrossChainProxyAddress' });
  }
  const pa = await proxyFor(registry, a), pb = await proxyFor(registry, b);
  const key = (sender: Address, rollup: bigint, tag: number, view = false) => lookup(view, sender, 0n, target, rollup, word(tag));
  const queued = (id: bigint, from: number, to: number, tag: number) =>
    transition(id, [update(id, from, to)], key(account, id, tag), word(tag));
  const entries = [
    transition(a, [update(a, 11, 12)]),
    transition(a, [update(a, 12, 13)], key(meta, a, 2), word(102)),
    queued(a, 13, 14, 3), transition(a, [update(a, 14, 15)]), queued(a, 15, 99, 4),
    transition(b, [update(a, 15, 15), update(b, 21, 22)], key(account, b, 5), word(5)),
  ];
  const metaBatch = await proveBatch({ registry, selections, entries, staticEntries: [{
    destinationRollupId: a, expectedRoots: [{ rollupId: a, root: hash(12) }],
    proxyEntryHash: key(meta, a, 1, true), l2ToL1Calls: [], rollingHash: zeroHash, success: true, returnData: word(101),
  }], sender: meta, immediate: 2, immediateStatics: 1, callData: hash(1000) });
  const hook = [{ to: pa, isStatic: true, data: word(1), success: true, result: word(101) },
    { to: pa, isStatic: false, data: word(2), success: true, result: word(102) }];
  await tx(meta, postMeta(metaBatch.batch, [{ ...hook[0], result: word(102) }, hook[1]]), false);
  await roots(11, 21);
  const replacement = await proveBatch({ registry, selections: [one], immediate: 0,
    entries: [queued(a, 15, 16, 6), queued(a, 16, 97, 7)], sender: account, callData: hash(1001) });
  const check = (id: bigint, root: number, index: bigint, length: bigint) => encodeFunctionData({
    abi: abis.BatchChecks, functionName: 'check', args: [registry, id, hash(root), index, length],
  });
  type Step = [Address, Hex, boolean?];
  async function block(steps: Step[]) {
    return withL1Lock(() => candidateBlock(async ({ submit, mine, initial }) => {
      let nonce = await rpc.getTransactionCount({ address: account, blockTag: 'latest' });
      const hashes: Hex[] = [];
      for (const [to, data] of steps) {
        hashes.push(await submit(await deployer.signTransaction({ chainId: 31337, type: 'eip1559', nonce: nonce++,
          to, data, gas: 7_000_000n, maxFeePerGas: 20_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }) as TransactionSerialized));
      }
      await mine();
      const receipts = await Promise.all(hashes.map(async hash => rpc.getTransactionReceipt({ hash })));
      for (const [i, receipt] of receipts.entries()) {
        assert.equal(receipt.blockNumber, initial.number + 1n);
        assert.equal(receipt.transactionIndex, i);
        if (receipt.status !== (steps[i][2] === false ? 'reverted' : 'success')) {
          const trace: { error?: string; output?: Hex } = await rpc.transport.request({
            method: 'debug_traceTransaction', params: [receipt.transactionHash, { tracer: 'callTracer' }] });
          throw Error('Unexpected status at step ' + i + ' ' + receipt.status + ' ' + trace.output);
        }
      }
      return receipts;
    }));
  }
  const [metaReceipt] = await block([
    [meta, postMeta(metaBatch.batch, hook)], [checker, check(a, 13, 0n, 3n)],
    [pa, word(3)], [registry, executeL2Txs(a)], [checker, check(a, 15, 2n, 3n)],
    [registry, postBatch(replacement.batch)], [checker, check(a, 15, 0n, 2n)], [checker, check(b, 21, 0n, 1n)],
    [pa, word(4), false], [pb, word(5)], [pa, word(6)], [checker, check(a, 16, 1n, 2n)], [checker, check(b, 22, 1n, 1n)],
  ]);
  assert.equal(parseEventLogs({ abi: abis.BatchExecutor, eventName: 'MetaExecuted', logs: metaReceipt.logs })[0].args.count, 2n);
  await tx(pa, word(7), false); // Active slot, but from a previous block.
  await roots(16, 22);
  console.log('PASS immediate L2, transient static and mutable meta calls, deferred executeL2Txs, queue replacement, independent live-root joint queue and stale-block rejection');

  // Upstream also supports binding the candidate timestamp and parent
  // instead of a historical block number. The two negative transactions
  // use the right roots and signer sets in the very same posting block.
  const newest = { registry, selections, entries: [transition(a, [update(a, 16, 17), update(b, 22, 23)])],
    blockNumber: latestContext, callData: hash(1002) };
  await assert.rejects(proveBatch(newest), /candidate block/);
  const parent = await rpc.getBlock({ blockTag: 'latest' });
  const candidate = { timestamp: parent.timestamp + 30n, parentHash: parent.hash };
  const staleTime = await proveBatch({ ...newest, candidate: { ...candidate, timestamp: candidate.timestamp - 1n } });
  const staleParent = await proveBatch({ ...newest, candidate: { ...candidate, parentHash: zeroHash } });
  const current = await proveBatch({ ...newest, candidate });
  assert.equal(current.batch.bindMsgSenderInPublicInput, false);
  const anvil = createTestClient({ mode: 'anvil', transport: http(net.rpcUrl) });
  await anvil.setNextBlockTimestamp({ timestamp: candidate.timestamp });
  const receipts = await block([
    [registry, postBatch(staleTime.batch), false], [registry, postBatch(staleParent.batch), false],
    [registry, postBatch(current.batch)],
  ]);
  const included = await rpc.getBlock({ blockHash: receipts[2].blockHash });
  assert.equal(included.timestamp, candidate.timestamp);
  assert.equal(included.parentHash, candidate.parentHash);
  const events = parseEventLogs({ abi: abis.EEZ, eventName: 'BatchPosted', logs: receipts[2].logs });
  assert.equal(events[0].args.sharedPublicInput, current.shared);
  await roots(17, 23);
  console.log('PASS latest context binds the actual candidate timestamp and parent with optional sender binding disabled');

  const head = await rpc.getBlock({ blockTag: 'latest' });
  const next = { registry, selections, entries: [transition(b, [update(a, 17, 18), update(b, 23, 24)])],
    blockNumber: head.number, callData: hash(1003), sender: account };
  const pinned = await proveBatch(next);
  assert.equal(pinned.batch.blockNumber, head.number);
  for (const row of pinned.rows) assert.equal(row.customData, concatHex([zeroHash, head.hash]));
  assert.ok((await proveBatch({ ...next, blockNumber: 0n })).rows.every(row => row.customData === '0x'));
  await assert.rejects(proveBatch({ ...next, blockNumber: head.number + 1n }), /BlockHashUnavailable/);
  const [wrong, right] = await block([
    [registry, postBatch({ ...pinned.batch, blockNumber: head.number - 1n }), false],
    [registry, postBatch(pinned.batch)],
  ]);
  assert.equal(wrong.blockNumber, head.number + 1n);
  assert.equal(right.blockNumber, head.number + 1n);
  assert.equal((await rpc.getBlock({ blockHash: right.blockHash })).parentHash, head.hash);
  const [verified] = parseEventLogs({ abi: abis.EEZ, eventName: 'BatchPosted', logs: right.logs });
  assert.equal(verified.args.sharedPublicInput, pinned.shared);
  for (const [i, manager] of [one.manager, two.manager].entries()) {
    assert.equal(pinned.rows[i].customData, await rpc.readContract({ address: manager, abi: abis.Rollup,
      functionName: 'getCustomData', args: [head.number], blockNumber: right.blockNumber }));
  }
  await roots(18, 24);
  console.log('PASS both managers bind L1 head', head.number, head.hash, 'for inclusion in block', right.blockNumber);
  await anvil.mine({ blocks: 254 });
  const oldest = { ...next, entries: [transition(a, [update(a, 18, 19), update(b, 24, 25)])] };
  const edge = await proveBatch(oldest);
  const last = await tx(registry, postBatch(edge.batch));
  assert.equal(last.blockNumber, head.number + 256n);
  await roots(19, 25);
  await assert.rejects(proveBatch(oldest), /BlockHashUnavailable/);
  console.log('PASS numbered L1 context works at age 256 and expires before a 257th block');

  // Execute the unmodified upstream L2 consumer on Anvil. The live Noir
  // consumer is checked independently in the two-node suite.
  const l2 = await deploy('EEZL2', [a, account, false, account]);
  const remote = await proxyFor(l2, b);
  const l2Key = (tag: number, view = false) => lookup(view, checker, a, target, b, word(tag));
  const row = (tag: number) => ({ proxyEntryHash: l2Key(tag), incomingCalls: [], expectedOutgoingCalls: [],
    rollingHash: entrySeed([], l2Key(tag)), success: true, returnData: word(tag + 100) });
  const table: ExecutionTable = [[row(1), row(2)], [{ expectedEntryIndex: 1n, proxyEntryHash: l2Key(3, true),
    incomingCalls: [], rollingHash: zeroHash, success: true, returnData: word(103) }]];
  const use = (tag: number, view = false) => encodeFunctionData({ abi: abis.BatchChecks,
    functionName: 'consume', args: [remote, word(tag), view, BigInt(tag + 100)] });
  await block([[l2, loadTable(table)], [checker, use(3, true), false], [checker, use(1)],
    [checker, use(3, true)], [checker, use(2)], [checker, use(1), false],
    [l2, loadTable([[row(4), row(5)], []])], [checker, use(2), false], [checker, use(4)]]);
  assert.equal(await rpc.readContract({ address: l2, abi: abis.EEZL2, functionName: 'entryIndex' }), 1n);
  await tx(checker, use(5), false);
  const data = encodeFunctionData({ abi: abis.BatchChecks, functionName: 'bump' });
  const inbound = { sourceAddress: target, sourceRollupId: b, targetAddress: checker,
    isStatic: false, gas: 0n, value: 0n, revertNextNCalls: 0, data };
  const value = () => rpc.readContract({ address: checker, abi: abis.BatchChecks, functionName: 'value' });
  for (const gas of [-1n, 1n << 64n]) assert.throws(() => incomingHashes(a, { ...inbound, gas }));
  for (const [gas, isStatic] of [[0n, false], [150_000n, false], [50_000n, true]] as const) {
    const call = { ...inbound, gas, isStatic, data: isStatic
      ? encodeFunctionData({ abi: abis.BatchChecks, functionName: 'value' }) : data };
    const { proxyEntryHash: identity, callHash: action } = incomingHashes(a, call);
    assert.equal(identity, lookup(isStatic, target, b, checker, a, call.data, gas));
    assert.equal(action, lookup(isStatic, target, b, checker, a, call.data));
    const expected = await rpc.readContract({ address: l2, abi: abis.EEZL2, functionName: 'computeCrossChainCallHash',
      args: [isStatic, target, b, checker, a, 0n, gas, call.data] });
    assert.equal(identity, expected, 'incoming hash must match the deployed EEZL2');
    const before = await value();
    const answer = isStatic ? before : before + 1n;
    const rolling = (hash: Hex) => keccak256(concatHex([
      keccak256(concatHex([entrySeed([], identity), '0x01', hash])), '0x02', '0x01', word(Number(answer)),
    ]));
    const incoming = { ...row(1), proxyEntryHash: identity, incomingCalls: [call],
      rollingHash: rolling(action), returnData: word(Number(answer)) };
    const reject = async (row: ExecutionTable[0][number], cause: RegExp) => {
      const table: ExecutionTable = [[row], []];
      await assert.rejects(rpc.simulateContract({ address: l2, abi: abis.EEZL2, account,
        functionName: 'executeIncomingCrossChainCall', args: table }), cause);
      await tx(l2, executeIncoming(table), false);
      assert.equal(await value(), before);
    };
    if (gas) {
      assert.notEqual(action, identity);
      await reject({ ...incoming, proxyEntryHash: action }, /EntryHashMismatch/);
      await reject({ ...incoming, incomingCalls: [{ ...call, gas: gas + 1n }] }, /EntryHashMismatch/);
    }
    await reject({ ...incoming, rollingHash: gas ? rolling(identity) : zeroHash }, /RollingHashMismatch/);
    const receipt = await tx(l2, executeIncoming([[incoming], []]));
    const events = parseEventLogs({ abi: abis.EEZL2, eventName: 'IncomingCrossChainCallExecuted', logs: receipt.logs });
    assert.equal(events.length, 1);
    assert.equal(events[0].args.crossChainCallHash, identity);
    assert.equal(events[0].args.callGas, gas);
    assert.equal(await value(), answer);
    assert.equal(await rpc.readContract({ address: checker, abi: abis.BatchChecks, functionName: 'lastSender' }), remote);
    console.log('PASS EEZL2 incoming', isStatic ? 'static' : 'mutable', 'gas', gas, 'entry', identity, 'CALL_BEGIN', action);
  }
  console.log('PASS EEZL2 load, static cursor, one-use, reload, block expiry, incoming hash and source proxy');
}
