import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { MAX_TOTAL_PUBLIC_DATA_UPDATE_REQUESTS_PER_TX } from '@aztec-labs/constants';
import { ExecutionPayload, TxHash } from '@aztec-labs/stdlib/tx';
import { type Abi, type Address, type Hex, encodeErrorResult, encodeFunctionData, erc20Abi, parseAbi, parseEventLogs, toHex } from 'viem';
import { avmFrames, verifyAztecTrace, type AvmFrame } from '../../src/avm-trace.ts';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { directCall, composeAztec, composeAztecBatch, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { compose, customCall, quoteEthereum, registerPair, registerProxy } from '../../src/custom.ts';
import { callFields, virtualAddress } from '../../src/custom-codec.ts';
import { composeFile, readComposeFile } from '../../src/compose-file.ts';
import { ethereum, ethereumAccounts, evmWallet, nativeABI } from '../../src/ethereum.ts';
import { aztecTree, loadArtifact } from '../../src/replies.ts';
import { artifact, read, stateDir } from '../../src/state.ts';
import { findBundlePost } from '../../src/settled-request.ts';
import { newId } from '../../src/operations.ts';

const rpc = ethereum(), wallet = evmWallet();
const d = read('deployment');
const az = await aztec();
async function mined(hash: Hex) {
  const receipt = await rpc.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  return receipt;
}
async function deploy(file: string, name: string, args: readonly unknown[] = []) {
  const { abi, bytecode } = JSON.parse(readFileSync(`out/${file}.sol/${name}.json`, 'utf8'));
  const { contractAddress: address } = await mined(await wallet.deployContract({ abi, bytecode: bytecode.object, args }));
  assert.ok(address);
  return { address, abi: abi as Abi };
}
async function fixture(address: Address) {
  const { proxy: outbound } = await registerEthereumProxy(az, address);
  const noir = loadArtifact('tests/call-tree/noir/target/eez_tree_fixture-TreeCounter.json');
  const { contract: app } = await Contract.deploy(az.wallet, noir,
    [read('custom').router, BigInt(address), outbound, az.alternate]).send({ from: az.operator, wait: checkpointWait });
  const { proxy } = await registerProxy(az, app.address.toString());
  return { app, proxy, to: app.address.toString() };
}
const word = (n: number) => toHex(n, { size: 32 });
async function verifyCheckpoint(hash: Hex) {
  const tx = await rpc.getTransaction({ hash });
  const method = findBundlePost(tx.to, tx.input);
  assert.ok(method && tx.blockNumber !== null);
  const [op, , , , rows] = method.args;
  const [, root, balance] = await rpc.readContract({ address: d.registry, abi: artifact('EEZ').abi,
    functionName: 'rollups', args: [BigInt(d.rollupId ?? 1)], blockNumber: tx.blockNumber });
  const archive = await rpc.readContract({ address: d.native, abi: nativeABI,
    functionName: 'archiveAt', args: [op.checkpoint], blockNumber: tx.blockNumber });
  const [, prior] = await rpc.readContract({ address: d.registry, abi: artifact('EEZ').abi,
    functionName: 'rollups', args: [BigInt(d.rollupId)], blockNumber: tx.blockNumber - 1n });
  assert.equal(prior, op.previousEEZRoot);
  assert.equal(prior, op.parentArchive);
  assert.equal(balance, 0n);
  assert.equal(root, archive);
  assert.equal(op.archive, archive);
  assert.notEqual(op.previousEEZRoot, archive);
  return rows;
}
async function rollbackFixtures() {
  const builder = await rpc.readContract({ address: d.settlement,
    abi: parseAbi(['function builder() view returns (address)']), functionName: 'builder' });
  for (const [name, signature, args, final, span] of [
    ['Separate', 'static_read_then_rollback_write()', [], 0, [1n, 1n]],
    ['Mixed', 'rollback_and_continue(bool)', ['0'], 1, [0n, 2n]],
    ['Nested', 'rollback_and_continue(bool)', ['1'], 17, [0n, 4n]],
    ['Caught', 'catch_frame_failure()', [], 0, []],
  ] as const) {
    const actor = await deploy('CallPatternContracts', 'CallPatternActor');
    const { app, proxy, to } = await fixture(actor.address);
    await mined(await wallet.writeContract({ ...actor, functionName: 'configure', args: [proxy] }));
    const check = await deploy('ReferenceChecks', name + 'Check');
    const before = await rpc.getBalance({ address: actor.address });
    const result = await composeAztec(az, to, await noirCalldata(signature, [...args]), undefined, az.alternate.toString());
    assert.equal(result.status, 'settled');
    const rows = await verifyCheckpoint(result.ethereumTx);
    await rpc.readContract({ ...check, functionName: 'check', args: [builder, actor.address, to, rows] });
    assert.equal(await rpc.readContract({ ...actor, functionName: 'total' }), BigInt(final));
    assert.equal(await rpc.getBalance({ address: actor.address }), before);
    assert.equal(BigInt((await app.methods.ticks().simulate({ from: az.user })).result), 0n);
    const receipt = await mined(result.ethereumTx);
    const spans = parseEventLogs({ abi: artifact('EEZ').abi, eventName: 'CallsReverted',
      logs: receipt.logs.filter(l => l.address.toLowerCase() === d.registry.toLowerCase()) });
    // Inner span logs are discarded by the enclosing revert. The complete
    // mined table and its nested markers are checked by the reference above.
    assert.deepEqual(spans.map(({ args: a }) => [a.startL2ToL1Call, a.nCalls]), span.length ? [span] : []);
    if (name === 'Nested') {
      assert.deepEqual(result.results, [1, 3, 7, 9, 1, 17].map(word));
      assert.equal(read('intent-' + result.id).tree[4].replayOf, 1);
    }
    console.log('PASS', name, 'matches the upstream actor, call table, rolling hash and state');
  }
}

async function deliveryCaps() {
  const owner = ethereumAccounts()[1];
  const { address } = await deploy('TreeCounter', 'TreeCounter', [owner.address]);
  const eth = { address, abi: artifact('TreeCounter').abi };
  const { app, proxy, to } = await fixture(address);
  await mined(await wallet.writeContract({ ...eth, account: owner, functionName: 'bind', args: [proxy] }));
  const values = async () => [await rpc.readContract({ ...eth, functionName: 'ticks' }),
    BigInt((await app.methods.ticks().simulate({ from: az.user })).result)];
  const id = newId(), sender = az.alternate.toString();
  const gas = { ethereum: 250_000, aztecL2: 2_000_000, aztecDa: 100_000 };
  const data = await noirCalldata('start(u32,bool)', ['2', '0']);
  const receipt = await composeAztec(az, to, data, id, sender, gas);
  assert.equal(receipt.status, 'settled');
  assert.deepEqual(await values(), [1n, 2n]);
  const calls = await verifyCheckpoint(receipt.ethereumTx);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(row => row.gas.ethereum === gas.ethereum && row.gas.aztecDa === gas.aztecDa && row.callGas === 0n));
  await assert.rejects(composeAztec(az, to, data, id, sender, { ...gas, ethereum: 0 }), /Operation ID conflict/);
  const impossible = { ethereum: 0xffffffff };
  await assert.rejects(composeAztec(az, to, data, undefined, sender, impossible), /Insufficient Ethereum gas/);
  const cheap = encodeFunctionData({ abi: eth.abi, functionName: 'peek', args: [0] });
  await assert.rejects(quoteEthereum([{ data: cheap, evmApp: address, noirApp: to, isStatic: true,
    gas: { ...gas, ...impossible } }]), /reverted|InsufficientCallGas/i);
  assert.deepEqual(await values(), [1n, 2n]);
  const short = await composeAztec(az, to, await noirCalldata('expect_shortage()', []), undefined, sender, { ethereum: 500 });
  assert.equal(short.status, 'settled');
  assert.deepEqual(short.results, ['0x']);
  assert.equal((await verifyCheckpoint(short.ethereumTx))[0].success, false);
  assert.deepEqual(await values(), [1n, 2n]);
  const step = { to: address, data: encodeFunctionData({ abi: eth.abi, functionName: 'step', args: [1, (1n << 64n) - 1n] }) };
  for (const limit of [{ aztecL2: 100 }, { aztecDa: 1 }]) {
    const checkpoint = await az.node.getCheckpointNumber();
    await assert.rejects(compose(az, { ...step, gas: limit }, undefined, owner.address), /revert|gas/i);
    assert.equal(await az.node.getCheckpointNumber(), checkpoint);
    assert.deepEqual(await values(), [1n, 2n]);
  }
  const positive = await compose(az, { ...step, gas }, undefined, owner.address);
  assert.equal(positive.status, 'settled');
  assert.deepEqual(await values(), [2n, 3n]);
  const rates = await compose(az, { to: address, gas,
    data: encodeFunctionData({ abi: eth.abi, functionName: 'staticRateChanges' }) }, undefined, owner.address);
  assert.equal(rates.status, 'settled');
  assert.deepEqual(rates.results, [1, 2, 1].map(word));
  const large = await compose(az, { to: address, gas,
    data: encodeFunctionData({ abi: eth.abi, functionName: 'largeOuter' }) }, undefined, owner.address);
  assert.equal(large.status, 'settled');
  assert.ok((await mined(large.applicationTx)).gasUsed > 11_000_000n);
  console.log('PASS capped nested calls, caught EVM OOG, L2/DA shortages, retry identity and static candidates');
}

async function nestedBudgets() {
  const owner = ethereumAccounts()[1];
  const { address } = await deploy('TreeCounter', 'TreeCounter', [owner.address]);
  const abi = artifact('TreeCounter').abi;
  const { app, proxy, to } = await fixture(address);
  await mined(await wallet.writeContract({ address, abi, account: owner, functionName: 'bind', args: [proxy] }));
  const state = async () => [
    await rpc.readContract({ address, abi, functionName: 'ticks' }),
    BigInt((await app.methods.ticks().simulate({ from: az.user })).result),
    await rpc.getBlockNumber({ cacheTime: 0 }), await az.node.getCheckpointNumber(),
  ];
  const gas = {
    ethereum: 3_500_000, aztecL2: 5_000_000, aztecDa: 150_000,
    byDepth: {
      2: { ethereum: 1_600_000, aztecL2: 3_500_000, aztecDa: 100_000 },
      3: { ethereum: 850_000, aztecL2: 2_000_000, aztecDa: 80_000 },
      4: { ethereum: 350_000, aztecL2: 1_000_000, aztecDa: 60_000 },
      5: { ethereum: 150_000, aztecL2: 500_000, aztecDa: 40_000 },
    },
    byCall: { 5: { ethereum: 125_000, aztecDa: 0 } },
  };
  const id = newId();
  const data = encodeFunctionData({ abi, functionName: 'step', args: [5, (1n << 64n) - 1n] });
  const path = join(stateDir(), 'nested-gas.json');
  writeFileSync(path, JSON.stringify({ origin: 'ethereum', to: address, data, gas, id, sender: owner.address }));
  const fromL1 = await composeFile(az, readComposeFile(path));
  assert.equal(fromL1.status, 'settled');
  assert.deepEqual((await state()).slice(0, 2), [3n, 3n]);
  const expected = [
    { ethereum: gas.ethereum, aztecL2: gas.aztecL2, aztecDa: gas.aztecDa },
    gas.byDepth[2], gas.byDepth[3], gas.byDepth[4], { ...gas.byDepth[5], ...gas.byCall[5] },
  ];
  assert.deepEqual((await verifyCheckpoint(fromL1.ethereumTx)).map(c => c.gas), expected);
  const before = await state();
  const changed = { ...gas, byCall: { 5: { ...gas.byCall[5], aztecDa: 1 } } };
  const conflict = () => compose(az, { to: address, data, gas: changed }, id, owner.address);
  await assert.rejects(conflict(), /Operation ID conflict/);
  for (const file of ['intent-', 'receipt-']) {
    const name = join(stateDir(), file + id + '.json');
    renameSync(name, name + '.old');
  }
  await assert.rejects(conflict(), /Operation ID conflict/);
  assert.deepEqual(await composeFile(az, readComposeFile(path)), fromL1);
  for (const shortage of [{ aztecDa: 1 }, { aztecL2: 100 }]) {
    await assert.rejects(compose(az, { to: address, data, gas: { ...gas, byCall: { 5: shortage } } },
      undefined, owner.address), /revert|gas/i);
  }
  await assert.rejects(compose(az, { to: address, data,
    gas: { ...gas, byCall: { 4: { ethereum: 2_000_000 } } } }, undefined, owner.address), /Insufficient Ethereum gas/);
  assert.deepEqual(await state(), before);
  const fromL2 = await composeAztec(az, to, await noirCalldata('start(u32,bool)', ['5', '0']),
    undefined, az.alternate.toString(), gas);
  assert.equal(fromL2.status, 'settled');
  assert.deepEqual((await verifyCheckpoint(fromL2.ethereumTx)).map(c => c.gas), expected);
  assert.deepEqual((await state()).slice(0, 2), [6n, 6n]);
  console.log('PASS five capped crossings from each origin, independent L2/DA shortages, inner EVM preflight and cold replay');
  const rates = await compose(az, { to: address, gas: { ethereum: 250_000, byCall: { 4: { ethereum: 400_000 } } },
    data: encodeFunctionData({ abi, functionName: 'staticRateChanges' }) }, undefined, owner.address);
  assert.equal(rates.status, 'settled');
  assert.deepEqual(rates.results, [1, 2, 1].map(word));
  console.log('PASS ordered static candidates with separate rejected and selected callback caps');
}

async function observedGas() {
  const owner = ethereumAccounts()[1];
  const { address } = await deploy('TreeCounter', 'TreeCounter', [owner.address]);
  const abi = artifact('TreeCounter').abi;
  const { proxy, to } = await fixture(address);
  await mined(await wallet.writeContract({ address, abi, account: owner, functionName: 'bind', args: [proxy] }));
  const gas = { identity: 'observed' as const, byDepth: { 2: { aztecL2: 2_500_000, aztecDa: 90_000 } } };
  const sender = az.alternate.toString();
  const data = await noirCalldata('start(u32,bool)', ['5', '0']);
  const req = await composeAztec(az, to, data, undefined, sender, gas);
  assert.equal(req.status, 'settled');
  const rows = await verifyCheckpoint(req.ethereumTx);
  const samples = rows.filter(c => !c.fromEthereum).map(c => c.callGas);
  assert.equal(samples.length, 3);
  assert.ok(rows.filter(c => c.fromEthereum).every(c => c.callGas === 0n));
  assert.ok(samples.every(n => (n & 0xffffffffn) > 0n && n >> 32n > 0n));
  assert.ok(samples[0] > samples[1] && samples[1] > samples[2]);
  assert.ok((samples[1] & 0xffffffffn) < 2_500_000n && samples[1] >> 32n <= 90_000n);
  console.log('PASS observed outgoing AVM gas at three depths', samples);
  for (const file of ['intent-', 'receipt-']) {
    const name = join(stateDir(), file + req.id + '.json');
    renameSync(name, name + '.old');
  }
  await assert.rejects(composeAztec(az, to, data, req.id, sender, { byDepth: gas.byDepth }), /Operation ID conflict/);
  assert.deepEqual(await composeAztec(az, to, data, req.id, sender, gas), req);

  const readRates = await noirCalldata('static_rate_changes()', []);
  const rates = await composeAztec(az, to, readRates, undefined, sender, gas);
  assert.equal(rates.status, 'settled');
  assert.deepEqual(rates.results, [1, 2, 1].map(word));
  const statics = (await verifyCheckpoint(rates.ethereumTx)).filter(c => !c.fromEthereum);
  assert.equal(new Set(statics.map(c => c.callGas)).size, 3);
  assert.equal(new Set(statics.map(c => c.data)).size, 1);
  const tree = await aztecTree(az, rates.id, az.alternate, [new ExecutionPayload([directCall({ to, data: readRates })], [], [])]);
  const calls = read('intent-' + rates.id).tree;
  const options = { from: az.alternate, fee: await tree.fee(calls), skipFeeEnforcement: false, skipTxValidation: true };
  let trace: AvmFrame[] = [];
  const tx = await tree.build(calls);
  await az.withPublicSimulation(output => { trace = avmFrames(output.debugLogs); }, () => az.wallet.simulateTx(tx, options));
  verifyAztecTrace(calls, false, trace, true);
  for (const bit of [1n, 1n << 32n]) {
    const changed = structuredClone(calls);
    changed[0].callGas = toHex(BigInt(changed[0].callGas) ^ bit);
    assert.throws(() => verifyAztecTrace(changed, false, trace, true), /outgoing lookup gas changed/);
    await assert.rejects(az.wallet.simulateTx(await tree.build(changed), options));
  }
  console.log('PASS repeated static reads use distinct gas keys, changed L2 or DA sample rejected');

  const retry = await composeAztec(az, to, await noirCalldata('start_identical_retry()', []), undefined, sender, gas);
  assert.equal(retry.status, 'settled');
  const attempts = await verifyCheckpoint(retry.ethereumTx);
  assert.equal(attempts[0].data, attempts[2].data);
  assert.notEqual(attempts[0].callGas, attempts[2].callGas);
  console.log('PASS observed-gas retry after caught rollback');

  for (const isStatic of [true, false]) {
    const input = isStatic ? encodeFunctionData({ abi, functionName: 'peek', args: [4] })
      : encodeFunctionData({ abi, functionName: 'step', args: [4, (1n << 64n) - 1n] });
    const l1 = await compose(az, { to: address, data: input, gas }, undefined, owner.address);
    assert.equal(l1.status, 'settled');
    assert.equal(!l1.aztecTx, isStatic);
    const tx = await rpc.getTransaction({ hash: l1.ethereumTx });
    const post = findBundlePost(tx.to, tx.input)!;
    assert.equal(post.args[4].length, 4);
    assert.ok(post.args[4].every(c => c.fromEthereum === (c.callGas === 0n) && c.isStatic === isStatic));
    if (isStatic) {
      const recorded = read('intent-' + l1.id).tree;
      const lookup = await aztecTree(az, l1.id);
      await lookup.verifyObserved(recorded);
      recorded[1].callGas = toHex(BigInt(recorded[1].callGas) + 1n);
      await assert.rejects(lookup.verifyObserved(recorded));
    }
  }
  console.log('PASS Ethereum-origin lookup and checkpoint bind observed gas on Aztec callbacks only');
}

async function gasBands() {
  const target = await deploy('EEZExpressiveness.t', 'GasSensitiveStaticRead');
  const { to } = await fixture(target.address);
  const sender = az.alternate.toString();
  const data = await noirCalldata('read_gas_bands()', []);
  const byCall = { 1: { ethereum: 200_000 }, 2: { ethereum: 600_000 } };
  // Upstream's no-callback characterization. Zero-key reads have
  // identical lookup evidence and cannot select the second answer.
  await assert.rejects(composeAztec(az, to, data, undefined, sender, { byCall }), /high gas band changed|reused EEZ reply/);
  const result = await composeAztec(az, to, data, undefined, sender, { identity: 'observed', byCall });
  assert.equal(result.status, 'settled');
  assert.deepEqual(result.results, [word(1), word(2)]);
  const [low, high] = await verifyCheckpoint(result.ethereumTx);
  assert.equal(low.data, high.data);
  assert.notEqual(low.callGas, high.callGas);
  assert.deepEqual([low.gas.ethereum, high.gas.ethereum], [200_000, 600_000]);
  console.log('PASS identical upstream static calls at 200k and 600k distinguish both gas bands without callbacks');
}

async function bridgeTokens() {
  const amount = 47n;
  const owner = ethereumAccounts()[1];
  const rid = BigInt(d.rollupId);
  const implementation = await deploy('Bridge', 'Bridge');
  const initialize = encodeFunctionData({ abi: implementation.abi, functionName: 'initialize', args: [wallet.account.address] });
  const { address } = await deploy('TransparentUpgradeableProxy', 'TransparentUpgradeableProxy',
    [implementation.address, wallet.account.address, initialize]);
  const bridge = { address, abi: implementation.abi };
  const asset = await deploy('SwapVault', 'SwapAsset', ['EEZ Demo Token', 'EBT', 1000n]);
  const { proxy } = await registerEthereumProxy(az, address);
  const artifact = loadArtifact('tests/parity/noir/target/eez_bridge_fixture-BridgeReceipt.json');
  const { contract: receipt } = await Contract.deploy(az.wallet, artifact, [
    read('custom').router, BigInt(address), proxy, BigInt(asset.address), BigInt(owner.address), az.alternate, rid,
  ]).send({ from: az.operator, wait: checkpointWait });
  const to = receipt.address.toString();
  await registerProxy(az, to);
  await mined(await wallet.writeContract({ ...bridge, functionName: 'initializeBridge', args: [d.registry, virtualAddress(to), 0n] }));
  await mined(await wallet.writeContract({ ...bridge, functionName: 'setAcceptedSourceRollupId', args: [rid] }));
  const token = { address: asset.address, abi: erc20Abi };
  await mined(await wallet.writeContract({ ...token, functionName: 'transfer', args: [owner.address, amount] }));
  await mined(await wallet.writeContract({ ...token, functionName: 'approve', account: owner, args: [address, amount] }));
  const balances = async () => [
    await rpc.readContract({ ...token, functionName: 'balanceOf', args: [owner.address] }),
    await rpc.readContract({ ...token, functionName: 'balanceOf', args: [address] }),
    BigInt((await receipt.methods.balance().simulate({ from: az.user })).result),
  ];
  const decimals = await rpc.readContract({ ...token, functionName: 'decimals' });
  assert.equal(decimals, 0);
  const send = (recipient: Address, id?: Hex) => compose(az, { to: address, data: encodeFunctionData({ abi: bridge.abi,
    functionName: 'bridgeTokens', args: [asset.address, amount, rid, recipient] }) }, id, owner.address);
  const payload = (source: bigint, symbol = 'EBT') => encodeFunctionData({ abi: bridge.abi,
    functionName: 'receiveTokens', args: [asset.address, 0n, owner.address, amount, 'EEZ Demo Token', symbol, decimals, source] });
  assert.equal((payload(0n).length - 10) / 2, 384);
  await assert.rejects(send(wallet.account.address), /Outer call reverted/);
  assert.deepEqual(await balances(), [amount, 0n, 0n]);
  const deposit = await send(owner.address);
  assert.equal(deposit.status, 'settled');
  assert.equal((await verifyCheckpoint(deposit.ethereumTx))[0].data, payload(0n));
  assert.deepEqual(await balances(), [0n, amount, amount]);
  assert.deepEqual(await send(owner.address, deposit.id), deposit);
  const redeem = async (symbol: string, sender = az.alternate, id?: Hex) => composeAztec(az, to,
    await noirCalldata('redeem([Field;17])', callFields(payload(rid, symbol)).args.map(String)), id, sender.toString());
  await assert.rejects(redeem('EBT', az.user), /wrong owner/);
  await assert.rejects(redeem('BAD'), /expected EBT/);
  assert.deepEqual(await balances(), [0n, amount, amount]);
  const release = await redeem('EBT');
  assert.equal(release.status, 'settled');
  assert.equal((await verifyCheckpoint(release.ethereumTx))[0].data, payload(rid));
  assert.deepEqual(await redeem('EBT', az.alternate, release.id), release);
  assert.deepEqual(await balances(), [amount, 0n, 0n]);
  console.log('PASS pinned Bridge through its proxy, 384-byte token metadata, lock, wrapped balance, authenticated release and replay');
}

async function capacity() {
  const owner = ethereumAccounts()[1];
  const { address } = await deploy('TreeCounter', 'TreeCounter', [owner.address]);
  const abi = artifact('TreeCounter').abi;
  const { app, proxy } = await fixture(address);
  await mined(await wallet.writeContract({ address, abi, account: owner, functionName: 'bind', args: [proxy] }));
  const full = ('0x' + 'ff'.repeat(32)) as Hex;
  const echo = await compose(az, { to: address, data: encodeFunctionData({ abi, functionName: 'echo',
    args: [[full, full, full, full, full, full, full, full]] }) }, undefined, owner.address);
  assert.equal(echo.status, 'settled');
  assert.deepEqual(echo.results, ['0x' + 'ff'.repeat(256)]);
  for (const [length, fail] of [[257, false], [496, false], [496, true]] as const) {
    const payload = ('0x' + 'f1'.repeat(length)) as Hex;
    const wide = await compose(az, { to: address, data: encodeFunctionData({ abi, functionName: 'echoPayload',
      args: [payload, fail] }) }, undefined, owner.address);
    assert.equal(wide.status, 'settled');
    assert.deepEqual(wide.results, [payload]);
    const tx = await rpc.getTransaction({ hash: wide.ethereumTx });
    const row = findBundlePost(tx.to, tx.input)!.args[4][0];
    assert.equal(row.success, !fail);
    assert.equal(row.data.slice(10), payload.slice(2));
    assert.equal(row.result, payload);
  }
  console.log('PASS original 256 and wide 257–496 byte arguments, exact return and caught revert bytes');
  const noirApp = app.address.toString();
  await registerPair(az, noirApp, address);
  const explicit = (bytes: number) => {
    const payload = ('0x' + 'c8'.repeat(bytes)) as Hex;
    return { direction: 'ethereum-to-aztec' as const, noirApp, evmApp: address,
      data: ('0x94ba9056' + payload.slice(2)) as Hex,
      callback: encodeFunctionData({ abi, functionName: 'echoPayload', args: [payload, false] }) };
  };
  const registered = await customCall(az, explicit(496));
  assert.equal(registered.status, 'settled');
  assert.equal(registered.result, '0x' + 'c8'.repeat(496));
  const batch = await customCall(az, { calls: [explicit(384), explicit(496)] });
  assert.equal(batch.status, 'settled');
  assert.deepEqual(batch.results, [384, 496].map(n => '0x' + 'c8'.repeat(n)));
  console.log('PASS wide registered calls, signed settlement and ordered batch');
  const raw = ('0x' + 'ff'.repeat(496)) as Hex;
  const rawCall = (encodeFunctionData({ abi, functionName: 'echoRaw' }) + raw.slice(2)) as Hex;
  const outbound = await composeAztecBatch(az, [{ chain: 'ethereum', to: address, data: rawCall }]);
  assert.equal(outbound.status, 'settled');
  assert.deepEqual(outbound.results, [raw]);
  const [delivered] = await verifyCheckpoint(outbound.ethereumTx);
  assert.equal(delivered.data, rawCall);
  assert.equal(delivered.result, raw);
  console.log('PASS Aztec-origin 496-byte all-ones arguments and response via the Ethereum proxy');
  const many = (count: number) => compose(az, { to: address,
    data: encodeFunctionData({ abi, functionName: 'readMany', args: [count] }) }, undefined, owner.address);
  const atLimit = await many(16);
  assert.equal(atLimit.status, 'settled');
  assert.deepEqual(atLimit.results, Array(16).fill(word(0)));
  const fill = (write: boolean, chunks: number) => compose(az, { to: address,
    gas: write ? { aztecL2: 2_000_000, aztecDa: 100_000 } : undefined,
    data: encodeFunctionData({ abi, functionName: 'fillSlots', args: [write, chunks] }) }, undefined, owner.address);
  const packed = await fill(false, 6);
  assert.equal(packed.status, 'settled');
  assert.equal(packed.results[14], '0x' + 'ff'.repeat(96) + '00'.repeat(160));
  let deliveryGas = 0;
  const changed = await az.withPublicSimulation(output => {
    if (!output.revertReason) deliveryGas = output.gasUsed.totalGas.l2Gas;
  }, () => fill(true, 5));
  assert.equal(changed.status, 'settled');
  assert.equal(changed.results[15], word(1));
  assert.equal((await verifyCheckpoint(changed.ethereumTx)).length, 16);
  const minedCall = await az.node.getTxReceipt(TxHash.fromString(changed.aztecTx), { includeTxEffect: true });
  // 62 router writes plus the application counter and one protocol fee write.
  assert.equal(minedCall.txEffect?.publicDataWrites.length, MAX_TOTAL_PUBLIC_DATA_UPDATE_REQUESTS_PER_TX);
  assert.ok(deliveryGas > 0 && deliveryGas <= (await az.node.getNodeInfo()).txsLimits.gas.l2Gas);
  console.log('PASS 16 rows plus 6 nonempty chunks, or 5 chunks and a capped application write using', deliveryGas, 'L2 gas');
  const block = await rpc.getBlockNumber({ cacheTime: 0 });
  const checkpoint = await az.node.getCheckpointNumber();
  // With one more chunk the table still fits, but the application write
  // fails in the AVM. Its empty revert is carried back to the EVM caller.
  const overflow = encodeErrorResult({ abi: parseAbi(['error AztecRevert(uint256[] data)']), args: [[]] });
  await assert.rejects(fill(true, 6), { message: /Outer call reverted in discovery/, cause: overflow });
  await assert.rejects(fill(false, 7), /64 public writes.*63/);
  await assert.rejects(compose(az, { to: address, data: encodeFunctionData({ abi,
    functionName: 'longArgument' }) }, undefined, owner.address), /496 bytes/);
  for (const fail of [false, true]) {
    await assert.rejects(composeAztecBatch(az, [{ chain: 'ethereum', to: address,
      data: encodeFunctionData({ abi, functionName: 'longOutput', args: [fail] }) }]), /496 bytes/);
  }
  assert.equal(BigInt((await app.methods.ticks().simulate({ from: az.user })).result), 1n);
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  await assert.rejects(many(17), /exceeds 16 crossings/);
  assert.equal(await rpc.getBlockNumber({ cacheTime: 0 }), block);
  console.log('PASS 497-byte arguments, returns and reverts rejected, 16 crossings accepted, 17th rejected before publication');
}

async function burn() {
  assert.equal(read('network').highGas, true, 'Use the high-gas test network');
  const target = await deploy('E2EGasBurnMulti.s', 'GasBurner');
  await registerEthereumProxy(az, target.address);
  const data = encodeFunctionData({ abi: target.abi, functionName: 'burn', args: [14_000_000n] });
  const call = { chain: 'ethereum' as const, to: target.address, data };
  const receipt = await composeAztecBatch(az, [call, call]);
  assert.equal(receipt.status, 'settled');
  assert.deepEqual(receipt.results, [word(1), word(2)]);
  const rows = await verifyCheckpoint(receipt.ethereumTx);
  assert.ok(rows.every(row => row.gas.ethereum === 0));
  for (const index of [1n, 2n]) {
    const gas = await rpc.readContract({ ...target, functionName: 'burnedGas', args: [index] }) as bigint;
    assert.ok(gas >= 14_000_000n && gas < 14_001_000n);
  }
  console.log('PASS upstream GasBurner twice in one settlement, uncapped, measured 14M each');
}

try {
  const only = process.argv[2];
  if (!only || only === 'bridge') await bridgeTokens();
  if (!only || only === 'bands') await gasBands();
  if (!only || only === 'observed') await observedGas();
  if (!only || only === 'capacity') await capacity();
  if (!only || only === 'schedule') await nestedBudgets();
  if (!only || only === 'gas') await deliveryCaps();
  if (!only || only === 'burn') await burn();
  if (!only || only === 'rollback') await rollbackFixtures();
} finally {
  await az.wallet.stop();
}
