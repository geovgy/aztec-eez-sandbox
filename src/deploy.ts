import type { Abi, Hex } from 'viem';
import type { abis } from '../out/demo-abis.ts';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import {
  encodeFunctionData,
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  zeroHash,
} from 'viem';
import { aztec, checkpointWait } from './aztec.ts';
import {
  ethereum,
  evmWallet,
  deployer,
  signer,
  user,
  ethereumAccounts,
  nativeABI,
  settlementABI,
} from './ethereum.ts';
import { artifact, read, save, has, shared } from './state.ts';

if (has('deployment')) {
  const authorized = await ethereum().readContract({
    address: read('deployment').settlement, abi: settlementABI(), functionName: 'user',
  });
  if (authorized.toLowerCase() !== user.address.toLowerCase()) {
    throw Error('This deployment uses a different Ethereum user. Set EEZ_RUN_DIR to a fresh directory, export it, and run make eez-up');
  }
  console.log('Local deployment already exists');
  process.exit(0);
}
const az = await aztec();
try {
  const info = await az.node.getNodeInfo();
  const native = info.l1ContractAddresses.rollupAddress.toString();
  const rpc = ethereum(),
    wallet = evmWallet();
  if (
    Number(info.l1ChainId) !== 31337 ||
    (await rpc.getChainId()) !== 31337 ||
    !(await rpc.getCode({ address: native }))
  )
    throw Error('Anvil and Aztec do not share the same rollup');
  const { contract } = await Contract.deploy(az.wallet, az.artifact, [
    az.operator,
    az.user,
  ]).send({ from: az.operator, wait: checkpointWait });
  const noir = contract.address.toString();
  async function receipt(hash: Hex) {
    const r = await rpc.waitForTransactionReceipt({ hash });
    if (r.status !== 'success')
      throw Error('Deployment transaction reverted: ' + hash);
    return r;
  }
  async function deploy(
    name: keyof typeof abis,
    args: readonly unknown[],
    source: string = name,
  ) {
    const a = artifact(name, source);
    const address = (
      await receipt(
        await wallet.deployContract({
          abi: a.abi as Abi,
          bytecode: a.bytecode.object,
          args,
        }),
      )
    ).contractAddress;
    if (!address) throw Error('Missing contract address for ' + name);
    return address;
  }
  const first = read('network').peer ? shared(() => read('deployment')) : undefined;
  if (first && (first.native === native || first.network.l1 !== read('network').l1)) {
    throw Error('Expected two distinct Aztec rollups on the same Ethereum chain');
  }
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
  // The two-rollup profile has one system shared by both and a second
  // independently keyed verifier selected only by the peer rollup.
  const systems = [{ address: verifier, account: 4, key: vkey }];
  if (first) {
    const auxiliary = await deploy('ECDSAProofSystem', [deployer.address, ethereumAccounts()[5].address]);
    const key = keccak256(encodeAbiParameters(parseAbiParameters('bytes32,address'), [vkey, auxiliary]));
    systems.push({ address: auxiliary, account: 5, key });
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
  const number = await rpc.readContract({
    address: native,
    abi: nativeABI,
    functionName: 'getPendingCheckpointNumber',
  });
  const initial = await rpc.readContract({
    address: native,
    abi: nativeABI,
    functionName: 'archiveAt',
    args: [number],
  });
  await receipt(
    await wallet.writeContract({
      address: registry,
      abi: artifact('EEZ').abi,
      functionName: 'registerRollup',
      args: [manager, initial],
    }),
  );
  const rollupId = await rpc.readContract({
    address: registry, abi: artifact('EEZ').abi, functionName: 'rollupCounter',
  });
  const [registeredManager, registeredRoot] = await rpc.readContract({
    address: registry, abi: artifact('EEZ').abi, functionName: 'rollups', args: [rollupId],
  });
  if (registeredManager.toLowerCase() !== manager.toLowerCase() || registeredRoot !== initial) {
    throw Error('Registry assigned a different rollup during deployment');
  }
  const settlement = await deploy('LocalComposer', [
    registry,
    verifier,
    native,
    rollupId,
    vkey,
    noir,
    user.address,
    ethereumAccounts().map(account => account.address),
  ]);
  const bundlePoster = await deploy('LocalBundlePoster', [settlement]);
  await receipt(await wallet.writeContract({ address: settlement, abi: settlementABI(),
    functionName: 'setBundlePoster', args: [bundlePoster] }));
  const contractInfo = {
    address: settlement,
    abi: artifact('LocalComposer').abi,
  };
  const [counter, caller] = await Promise.all(
    (['counter', 'caller'] as const).map((functionName) =>
      rpc.readContract({ ...contractInfo, functionName }),
    ),
  );
  if (first) {
    const second = read('network');
    if (first.network.proofMode !== second.proofMode) throw Error('Both rollups must use the same proof mode');
    const ids = [BigInt(first.rollupId), rollupId];
    const nativeProofs = second.proofMode === 'native';
    const joint = await deploy('JointSettlement', [registry, ethereumAccounts()[7].address,
      ids, [first.native, native], systems.map(s => s.address),
      nativeProofs ? [first.network.domain, second.domain] : [zeroHash, zeroHash]]);
    const epochSystems: Record<string, Hex> = {};
    if (nativeProofs) {
      for (const [i, id] of ids.entries()) {
        const system = await rpc.readContract({ address: joint, abi: artifact('JointSettlement').abi,
          functionName: 'epochSystem', args: [id] });
        const key = await rpc.readContract({ address: system, abi: artifact('AztecEpochProofSystem').abi,
          functionName: 'verificationKey' });
        await receipt(await wallet.writeContract({ address: i === 0 ? first.manager : manager, abi: artifact('Rollup').abi,
          functionName: 'addProofSystem', args: [system, key] }));
        epochSystems[String(id)] = system;
      }
    }
    shared(() => save('joint', { joint, registry, publisher: 7, ids: ids.map(Number), epochSystems }));
  }
  save('deployment', {
    rollupId,
    systems,
    vkey,
    native,
    noir,
    registry,
    verifier,
    manager,
    settlement,
    bundlePoster,
    counter,
    caller,
    initial,
    network: read('network'),
  });
  const path = first ? 'peer' : '.';
  const { l1, l2 } = read('network');
  shared(() => save('rollups', {
    ...(has('rollups') ? read('rollups') : {}),
    [String(rollupId)]: { path, native, registry, settlement, l1, l2 },
  }));
  console.log(
    'Deployed the sandbox settlement, verifier, and base counters',
    { settlement, baseNoirCounter: noir },
  );
} finally {
  await az.wallet.stop();
}
