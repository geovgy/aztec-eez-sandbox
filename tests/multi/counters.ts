import assert from 'node:assert/strict';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { getAddress, type Hex } from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { checkpointWait } from '../../src/aztec.ts';
import { registerEthereumProxy } from '../../src/aztec-discovery.ts';
import { registerProxy } from '../../src/custom.ts';
import { ethereum, evmWallet } from '../../src/ethereum.ts';
import type { Sessions } from '../../src/joint.ts';
import { jointConfig } from '../../src/joint-tree.ts';
import { loadArtifact } from '../../src/replies.ts';
import { artifact, onRollup, read } from '../../src/state.ts';

const rpc = ethereum(), wallet = evmWallet();
const { registry, ids } = jointConfig();
const [a, b] = ids;
assert.equal(ids.length, 2);
export const counter = loadArtifact('tests/multi/noir/target/eez_joint-JointCounter.json');
export async function mined(hash: Hex) {
  const receipt = await rpc.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  return receipt;
}

export async function jointCounters(sessions: Sessions) {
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
      const received = (await app.methods.received().simulate({ from: az.user })).result as bigint;
      return { root, number, total, received };
    })));
    const calls = await rpc.readContract({ ...source, functionName: 'calls' });
    const relayed = await rpc.readContract({ address: relay!, abi: abis.JointRelay, functionName: 'calls' });
    return { rows, calls, relayed };
  }
  return { apps, relay, target, source, via: via.proxy, deploy, connect, state };
}
