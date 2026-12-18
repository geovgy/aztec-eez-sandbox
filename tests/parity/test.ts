import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { MAX_TOTAL_PUBLIC_DATA_UPDATE_REQUESTS_PER_TX } from '@aztec-labs/constants';
import { TxHash } from '@aztec-labs/stdlib/tx';
import { type Abi, type Address, type Hex, encodeErrorResult, encodeFunctionData, parseAbi, parseEventLogs, toHex } from 'viem';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { composeAztec, composeAztecBatch, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { compose, quoteEthereum, registerProxy } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet, nativeABI } from '../../src/ethereum.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, read } from '../../src/state.ts';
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
  assert.ok(calls.every(row => row.gas.ethereum === gas.ethereum && row.gas.aztecDa === gas.aztecDa));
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
    functionName: 'longArgument' }) }, undefined, owner.address), /256 bytes/);
  for (const fail of [false, true]) {
    await assert.rejects(composeAztecBatch(az, [{ chain: 'ethereum', to: address,
      data: encodeFunctionData({ abi, functionName: 'longOutput', args: [fail] }) }]), /256 bytes/);
  }
  assert.equal(BigInt((await app.methods.ticks().simulate({ from: az.user })).result), 1n);
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  await assert.rejects(many(17), /exceeds 16 crossings/);
  assert.equal(await rpc.getBlockNumber({ cacheTime: 0 }), block);
  console.log('PASS 256-byte arguments and result, 16 crossings, rejected 17th before publication');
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
  if (!only || only === 'capacity') await capacity();
  if (!only || only === 'gas') await deliveryCaps();
  if (!only || only === 'burn') await burn();
  if (!only || only === 'rollback') await rollbackFixtures();
} finally {
  await az.wallet.stop();
}
