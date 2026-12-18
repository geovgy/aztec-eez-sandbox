import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { abis } from '../../out/demo-abis.ts';
import { ethereum } from '../../src/ethereum.ts';
import { read, stateDir } from '../../src/state.ts';

const root = stateDir();
const rpc = ethereum();
const { ids, registry, joint } = read('joint');
const before = await rpc.getBlock({ blockTag: 'latest' });
const count = () => rpc.readContract({ address: registry, abi: abis.EEZ, functionName: 'rollupCounter' });
const advanced = process.argv.includes('--after-settlement');
if (!advanced) {
  assert.equal(read('submitted-setup-base').aztecTx, read('interrupted-base').hash);
  assert.deepEqual(ids, [1, 2]);
  assert.equal(await count(), 2n);
  for (const [node, step] of [['', 'register'], ['peer/', 'register'], ['peer/', 'JointSettlement']]) {
    const { hash } = read(node + 'interrupted-' + step);
    const receipt = await rpc.getTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    if (step === 'register') assert.equal(receipt.to, registry);
    else assert.equal(receipt.contractAddress, joint);
  }
  console.log('PASS interrupted registrations and joint deployment resumed with the original transactions');
}

const topology = read('rollups');
const members = ids.map((id: number) => topology[id].path === '.' ? '' : topology[id].path + '/') as string[];
const files = ['rollups', 'joint', ...members.flatMap(node => ['deployment', 'custom', 'source-router'].map(f => node + f))];
const snapshot = () => Object.fromEntries(files.map(file => [file, read(file)]));
const expected = snapshot();
function lose(file: string, suffix: string) {
  const path = join(root, file + '.json');
  renameSync(path, path + '.' + suffix);
}
async function restart(routers: boolean) {
  execFileSync('bash', ['scripts/network.sh', 'up'], { stdio: 'inherit', timeout: 45_000 * members.length });
  if (routers) for (const node of members) {
    execFileSync(process.execPath, ['src/custom-cli.ts', 'up'], {
      env: { ...process.env, EEZ_GROUP: root, EEZ_STATE: join(root, node) }, stdio: 'inherit', timeout: 90_000,
    });
  }
  assert.deepEqual(snapshot(), expected);
  assert.equal(await count(), BigInt(ids.length));
  assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, before.hash);
}
if (advanced) {
  lose('joint', 'advanced');
  lose('rollups', 'advanced');
  for (const node of members) {
    const deployment = read(node + 'deployment');
    const [, live] = await rpc.readContract({ address: registry, abi: abis.EEZ,
      functionName: 'rollups', args: [BigInt(deployment.rollupId)] });
    assert.notEqual(live, deployment.initial);
    lose(node + 'deployment', 'advanced');
    lose(node + 'deployment-record', 'advanced');
    console.log('Advanced rollup', deployment.rollupId, 'from', deployment.initial, 'to', live);
  }
  await restart(false);
  console.log('PASS journal restored', members.length, 'deployments, registry index and joint after settlement without changing L1 head', before.hash);
  process.exit(0);
}
for (const file of ['rollups', 'joint', 'deployment', 'peer/deployment']) lose(file, 'lost');
await restart(false);
for (const node of members) for (const file of ['custom', 'source-router']) lose(node + file, 'lost');
await restart(true);
// Simulate an older installation where only the per-node deployment
// records survived. No replacement contracts or registry entries allowed.
for (const file of ['rollups', 'joint', 'deployment-record', 'peer/deployment-record']) lose(file, 'legacy');
await restart(false);
console.log('PASS restored deployments, topology, joint and router files without moving L1 head', before.hash);
