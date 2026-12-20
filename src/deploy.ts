import type { Abi, Address, Hex } from 'viem';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { deploymentJournal } from './deployment-journal.ts';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import {
  encodeDeployData,
  encodeFunctionData,
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  parseEventLogs,
  zeroHash,
} from 'viem';
import { aztec, checkpointWait, ensureSetup } from './aztec.ts';
import {
  ethereum,
  deployer,
  signer,
  user,
  ethereumAccounts,
  sandboxSigner,
  nativeABI,
  settlementABI,
} from './ethereum.ts';
import { artifact, read, save, has, shared, onNode, nodePath } from './state.ts';

const network = read('network');
const prior = Array.from({ length: network.slot }, (_, i) => onNode(i, () => read('deployment')));
const first = prior[0];
const last = network.slot + 1 === network.count;
const rpc = ethereum();
for (const [i, d] of prior.entries()) {
  if (d.native === network.native || d.network.l1 !== network.l1 || d.network.slot !== i ||
      d.network.proofMode !== network.proofMode || d.network.count !== network.count || d.registry !== first.registry) {
    throw Error('Expected distinct Aztec rollups on the same Ethereum chain and proof mode');
  }
}
if (await rpc.getChainId() !== 31337) throw Error('Expected local Anvil');

type Member = {
  rollupId: string; registry: Address; native: Address; manager: Address;
  network: { domain: Hex }; systems: { address: Address }[];
};

// All members share the first verifier. Each additional node has a
// distinct auxiliary signer. The ordered constructor is also the CREATE
// identity used when rebuilding a missing deployment index.
function jointArgs(members: Member[]) {
  return [members[0].registry, ethereumAccounts()[7].address,
    members.map(m => BigInt(m.rollupId)), members.map(m => m.native),
    members.map((m, i) => m.systems[i === 0 ? 0 : 1].address),
    members.map(m => network.proofMode === 'native' ? m.network.domain : zeroHash)] as const;
}

async function install() {
  const az = await aztec();
  try {
    const info = await az.node.getNodeInfo();
    const native = info.l1ContractAddresses.rollupAddress.toString();
    if (native !== network.native || Number(info.l1ChainId) !== 31337 || !(await rpc.getCode({ address: native }))) {
      throw Error('Anvil and Aztec do not share the same rollup');
    }
    const { progress, persist, submit, deploy } = await deploymentJournal(az);
    const base = Contract.deploy(az.wallet, az.artifact, [az.operator, az.user], 'constructor', {
      deployer: az.operator, salt: Fr.fromString(progress.salt),
    });
    const instance = await base.getInstance();
    if (progress.legacy && progress.legacy.noir !== instance.address.toString()) {
      throw Error('Original Aztec base contract disagrees with deployment');
    }
    await ensureSetup(az, 'base', async () => !!await az.node.getContract(instance.address),
      () => base.send({ from: az.operator, wait: checkpointWait }));
    const noir = instance.address.toString();
    const registry = first?.registry ?? await deploy('LocalRegistry', [deployer.address]);
    const verifier = first?.verifier ?? await deploy('ECDSAProofSystem', [
      deployer.address,
      signer.address,
    ]);
    const impl = await deploy('Rollup', [registry]);
    const vkey = keccak256(
      encodeAbiParameters(parseAbiParameters('uint256,address,address,bytes32'), [
        31337n,
        registry,
        native,
        noir,
      ]),
    );
    const systems = [{ address: verifier, account: 4, key: vkey }];
    if (first) {
      const account = network.slot === 1 ? 5 : ethereumAccounts().length + network.slot - 2;
      const auxiliary = await deploy('ECDSAProofSystem', [deployer.address, sandboxSigner(account).address], 'peer-verifier');
      const key = keccak256(encodeAbiParameters(parseAbiParameters('bytes32,address'), [vkey, auxiliary]));
      systems.push({ address: auxiliary, account, key });
    }
    const init = encodeFunctionData({
      abi: artifact('Rollup').abi,
      functionName: 'initialize',
      args: [deployer.address, 1n, systems.map(s => s.address), systems.map(s => s.key)],
    });
    const manager = await deploy('TransparentUpgradeableProxy', [
      impl,
      deployer.address,
      init,
    ]);
    if (!progress.initial) {
      const number = await rpc.readContract({ address: native, abi: nativeABI, functionName: 'getPendingCheckpointNumber' });
      progress.initial = await rpc.readContract({ address: native, abi: nativeABI, functionName: 'archiveAt', args: [number] });
      persist();
    }
    const initial = progress.initial;
    const registration = await submit('register', encodeFunctionData({
      abi: artifact('EEZ').abi, functionName: 'registerRollup', args: [manager, initial],
    }), registry);
    const rollupId = await rpc.readContract({ address: manager, abi: artifact('Rollup').abi, functionName: 'rollupId' });
    const [registered] = await rpc.readContract({
      address: registry, abi: artifact('EEZ').abi, functionName: 'rollups', args: [rollupId],
    });
    // The live root advances with each checkpoint. The registration receipt
    // remains the evidence for the original root throughout recovery.
    const events = parseEventLogs({ abi: artifact('EEZ').abi, eventName: 'RollupCreated',
      logs: registration.logs.filter(log => log.address.toLowerCase() === registry.toLowerCase()) });
    if (registered.toLowerCase() !== manager.toLowerCase() || events.length !== 1 ||
        events[0].args.rollupId !== rollupId || events[0].args.rollupContract !== registered || events[0].args.initialRoot !== initial) {
      throw Error('Registry assigned a different rollup during deployment');
    }
    const settlement = await deploy('LocalComposer', [
      registry, verifier, native, rollupId, vkey, noir, user.address, ethereumAccounts().map(account => account.address),
    ]);
    const bundlePoster = await deploy('LocalBundlePoster', [settlement]);
    await submit('poster', encodeFunctionData({ abi: settlementABI(),
      functionName: 'setBundlePoster', args: [bundlePoster] }), settlement);
    const [counter, caller] = await Promise.all((['counter', 'caller'] as const).map(functionName =>
      rpc.readContract({ address: settlement, abi: settlementABI(), functionName })));
    const deployment = { rollupId: String(rollupId), systems, vkey, native, noir, registry, verifier, manager,
      settlement, bundlePoster, counter, caller, initial, network, inboundRouter: undefined as Hex | undefined };
    let joint: Address | undefined;
    if (first && last) {
      const members = [...prior, deployment];
      joint = await deploy('JointSettlement', jointArgs(members));
      if (network.proofMode === 'native') {
        for (const member of members) {
          const id = BigInt(member.rollupId);
          const system = await rpc.readContract({ address: joint, abi: artifact('JointSettlement').abi,
            functionName: 'epochSystem', args: [id] });
          const key = await rpc.readContract({ address: system, abi: artifact('AztecEpochProofSystem').abi,
            functionName: 'verificationKey' });
          await submit('epoch-' + id, encodeFunctionData({ abi: artifact('Rollup').abi,
            functionName: 'addProofSystem', args: [system, key] }), member.manager);
        }
      }
    }
    return { deployment, joint };
  } finally {
    await az.wallet.stop();
  }
}

async function* deploymentHistory() {
  for (let n = await rpc.getBlockNumber(); n >= 0n; --n) {
    const block = await rpc.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of block.transactions.reverse()) {
      if (tx.from.toLowerCase() === deployer.address.toLowerCase()) yield tx;
    }
  }
}

// The node records may survive without joint.json. Recover the exact CREATE.
async function originalJoint(d: Deployment): Promise<Address> {
  const artifactData = artifact('JointSettlement');
  const data = encodeDeployData({ abi: artifactData.abi as Abi, bytecode: artifactData.bytecode.object,
    args: jointArgs([...prior, d]) });
  for await (const tx of deploymentHistory()) {
    if (tx.to || tx.input !== data.toLowerCase()) continue;
    const receipt = await rpc.getTransactionReceipt({ hash: tx.hash });
    if (receipt.status === 'success' && receipt.contractAddress) return receipt.contractAddress;
  }
  throw Error('Could not recover the original joint settlement');
}

type Installation = Awaited<ReturnType<typeof install>>;
type Deployment = Installation['deployment'];
const installed = has('deployment-record') || has('deployment');
const resuming = has('deployment-progress');
const record: Installation = has('deployment-record') ? read('deployment-record') : has('deployment')
  ? { deployment: read('deployment'), joint: first && last ? shared(() => has('joint') ? read('joint').joint : undefined) : undefined }
  : await install();
const d = record.deployment;
if (d.native !== network.native || d.network.l1 !== network.l1 || d.network.l2 !== network.l2 ||
    (first && first.registry !== d.registry)) throw Error('Deployment belongs to another network');

const contract = { address: d.settlement, abi: settlementABI() } as const;
const [authorized, native, registry, id, [manager]] = await Promise.all([
  rpc.readContract({ ...contract, functionName: 'user' }),
  rpc.readContract({ ...contract, functionName: 'nativeRollup' }),
  rpc.readContract({ ...contract, functionName: 'registry' }),
  rpc.readContract({ ...contract, functionName: 'rid' }),
  rpc.readContract({ address: d.registry, abi: artifact('EEZ').abi, functionName: 'rollups', args: [BigInt(d.rollupId)] }),
]);
if (authorized.toLowerCase() !== user.address.toLowerCase() || native.toLowerCase() !== d.native.toLowerCase() ||
    registry.toLowerCase() !== d.registry.toLowerCase() || id !== BigInt(d.rollupId) || manager.toLowerCase() !== d.manager.toLowerCase()) {
  throw Error('Deployment disagrees with the live EEZ registry or settlement');
}
if (has('custom')) d.inboundRouter = read('custom').router;
else if (has('deployment')) d.inboundRouter ??= read('deployment').inboundRouter;
const participants: Deployment[] = [...prior, d];
let jointConfig: { joint: Address; registry: Address; publisher: number; ids: number[]; epochSystems: Record<string, Address> } | undefined;
if (first && last) {
  const joint = record.joint ??= await originalJoint(d);
  const config = { address: joint, abi: artifact('JointSettlement').abi } as const;
  const publisher = 7;
  if ((await rpc.readContract({ ...config, functionName: 'registry' })).toLowerCase() !== d.registry.toLowerCase() ||
      (await rpc.readContract({ ...config, functionName: 'publisher' })) !== ethereumAccounts()[publisher].address) {
    throw Error('Joint settlement disagrees with deployment');
  }
  const epochSystems: Record<string, Address> = {};
  for (const participant of participants) {
    const args = [BigInt(participant.rollupId)] as const;
    if ((await rpc.readContract({ ...config, functionName: 'native', args })).toLowerCase() !== participant.native.toLowerCase()) {
      throw Error('Joint native rollup disagrees with deployment');
    }
    if (network.proofMode === 'native') {
      const system = await rpc.readContract({ ...config, functionName: 'epochSystem', args });
      const key = await rpc.readContract({ address: system, abi: artifact('AztecEpochProofSystem').abi,
        functionName: 'verificationKey' });
      const registered = await rpc.readContract({ address: participant.manager, abi: artifact('Rollup').abi,
        functionName: 'verificationKey', args: [system] });
      if (key === zeroHash || registered !== key) throw Error('Unexpected joint epoch key');
      epochSystems[participant.rollupId] = system;
    }
  }
  jointConfig = { joint, registry: d.registry, publisher, ids: participants.map(p => Number(p.rollupId)), epochSystems };
}

// Save a complete record before publishing the derived files, and regenerate
// those indexes even when a previous run already wrote deployment.json.
save('deployment-record', record);
save('deployment', d);
shared(() => {
  // The last participant publishes the complete shared index. A restart
  // of the primary alone must not remove the peer from a running group.
  if (!last) return;
  if (jointConfig) save('joint', jointConfig);
  const rows = participants.map(p => [p.rollupId, { slot: p.network.slot, path: nodePath(p.network.slot), native: p.native,
    registry: p.registry, settlement: p.settlement, l1: p.network.l1, l2: p.network.l2 }]);
  save('rollups', Object.fromEntries(rows));
});
if (installed || resuming || read('deployment-progress').legacy) console.log('Verified local deployment and routing metadata');
else console.log('Deployed the sandbox settlement, verifier, and base counters',
  { settlement: d.settlement, baseNoirCounter: d.noir });
