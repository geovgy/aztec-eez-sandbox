import assert from 'node:assert/strict';
import { encodeFunctionData } from 'viem';
import { aztec, checkpointWait } from '../../src/aztec.ts';
import { composeAztec, noirCalldata, registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { compose, registerProxy } from '../../src/custom.ts';
import { ethereum, ethereumAccounts, evmWallet } from '../../src/ethereum.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, has, read } from '../../src/state.ts';

const az = await aztec();
try {
  const rpc = ethereum();
  const sender = ethereumAccounts()[1];
  const { abi, bytecode } = artifact('TreeCounter');
  const deployed = await rpc.waitForTransactionReceipt({
    hash: await evmWallet().deployContract({ abi, bytecode: bytecode.object, args: [sender.address] }),
  });
  assert.equal(deployed.status, 'success');
  assert.ok(deployed.contractAddress);
  const eth = { address: deployed.contractAddress, abi };
  const outbound = await registerEthereumProxy(az, eth.address);
  const noir = loadArtifact('tests/call-tree/noir/target/eez_tree_fixture-TreeCounter.json');
  const { contract: app } = await Contract.deploy(az.wallet, noir,
    [read('custom').router, BigInt(eth.address), outbound.proxy, az.alternate])
    .send({ from: az.operator, wait: checkpointWait });
  const { proxy } = await registerProxy(az, app.address.toString());
  assert.equal((await rpc.waitForTransactionReceipt({ hash: await evmWallet().writeContract({
    ...eth, account: sender, functionName: 'bind', args: [proxy],
  }) })).status, 'success');

  const values = async () => Promise.all([
    rpc.readContract({ ...eth, functionName: 'ticks' }),
    app.methods.ticks().simulate({ from: az.user }).then(({ result }) => BigInt(result)),
  ]);
  const step = (deadline: bigint, hops = 5) => ({
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'step', args: [hops, deadline] }),
  });
  const ethRead = (hops: number) => ({
    to: eth.address, data: encodeFunctionData({ abi, functionName: 'peek', args: [hops] }),
  });
  const max = (1n << 64n) - 1n;
  assert.deepEqual(await values(), [0n, 0n]);
  const l1 = await compose(az, step(max), undefined, sender.address);
  assert.equal(l1.status, 'settled');
  assert.equal(l1.applicationSender, sender.address.toLowerCase());
  assert.equal(read('intent-' + l1.id).tree.length, 5);
  assert.equal(BigInt(l1.results[0]), 15n);
  assert.deepEqual(await values(), [3n, 3n]);
  console.log('PASS five crossings from a direct Ethereum wallet');

  const l2Call = (sig: string, args: string[]) => noirCalldata(sig, args).then(data =>
    composeAztec(az, app.address.toString(), data, undefined, az.alternate.toString()));
  const l2 = await l2Call('start(u32,bool)', ['5', '0']);
  assert.equal(l2.status, 'settled');
  assert.equal(read('intent-' + l2.id).tree.length, 5);
  assert.equal(BigInt(l2.results[0]), 30n);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS five crossings from a direct Aztec wallet');

  const reads1 = await compose(az, ethRead(4), undefined, sender.address);
  assert.equal(reads1.status, 'settled');
  assert.equal(reads1.aztecTx, undefined);
  assert.equal(BigInt(reads1.results[0]), 24n);
  const reads2 = await l2Call('read_tree(u32)', ['4']);
  assert.equal(reads2.status, 'settled');
  assert.equal(BigInt(reads2.results[0]), 24n);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS nested static calls in both directions');

  const checkpoint = await az.node.getCheckpointNumber();
  const block = await rpc.getBlockNumber({ cacheTime: 0 });
  const failed = await compose(az, step(block), undefined, sender.address);
  assert.equal(failed.status, 'reverted');
  assert.equal(await rpc.getBlockNumber({ cacheTime: 0 }), block);
  await assert.rejects(l2Call('start(u32,bool)', ['5', '1']), /late Aztec failure/);
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.deepEqual(await values(), [6n, 6n]);
  console.log('PASS atomic rollback after nested calls from either origin');

  // Change Ethereum after discovery, so rollback must happen in settlement
  // rather than being an early rejection in the composer.
  const stale = await composeAztec({
    ...az,
    async signAndSubmit(id, submit, feePayer) {
      const independent = await evmWallet().writeContract({
        ...eth, account: sender, functionName: 'step', args: [0, max],
      });
      assert.equal((await rpc.waitForTransactionReceipt({ hash: independent })).status, 'success');
      return az.signAndSubmit(id, submit, feePayer);
    },
  }, app.address.toString(), await noirCalldata('start(u32,bool)', ['5', '0']), undefined, az.alternate.toString());
  assert.equal(stale.status, 'reverted');
  assert.ok(has('attempt-' + stale.id), 'a nested Aztec settlement must have been attempted');
  assert.equal(await az.node.getCheckpointNumber(), checkpoint);
  assert.deepEqual(await values(), [7n, 6n]);
  console.log('PASS stale data in an Aztec-origin call tree reverts both chains and retains the independent write');
} finally {
  await az.wallet.stop();
}
