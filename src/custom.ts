import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { encodeAbiParameters, type Hex, keccak256, slice } from 'viem';
import { type AztecSession, checkpointWait } from './aztec.ts';
import { submitStaticRead } from './static-read.ts';
import { deployer, ethereum, evmWallet, settlementABI, user } from './ethereum.ts';
import { artifact, has, read, root, save } from './state.ts';
import { awaitOutcome, newId, recover, resumeSubmitted } from './operations.ts';
import { callFields, hexBytes, pack, pair, type Route, unpack } from './custom-codec.ts';

const routerArtifact = () =>
  loadContractArtifact(JSON.parse(readFileSync(
    join(root, 'custom-router/target/eez_router-EEZRouter.json'),
    'utf8',
  )));

export async function enableCustom(az: AztecSession) {
  if (![1, 2].includes(read('network').customProtocolVersion)) {
    throw Error(
      'This network predates custom routing. Start a fresh network with EEZ_RUN_DIR=.state/custom make custom-up',
    );
  }
  if (!has('custom')) {
    const { contract } = await Contract.deploy(az.wallet, routerArtifact(), [az.operator, az.user])
      .send({ from: az.operator, wait: checkpointWait });
    save('custom', { router: contract.address.toString() });
  }
  return read('custom').router as Hex;
}

function composer() {
  return { address: read('deployment').settlement, abi: settlementABI() } as const;
}

export async function registerPair(az: AztecSession, noir: string, evm: string) {
  const { noirApp, evmApp } = pair(noir, evm);
  const rpc = ethereum();
  if (!await az.node.getContract(AztecAddress.fromStringUnsafe(noirApp))) {
    throw Error('No public contract instance at noirApp on this network');
  }
  if (!await rpc.getCode({ address: evmApp })) throw Error('No bytecode at evmApp');
  if (
    !await rpc.readContract({ ...composer(), functionName: 'registered', args: [noirApp, evmApp] })
  ) {
    const tx = await evmWallet().writeContract({
      ...composer(),
      functionName: 'registerPair',
      args: [noirApp, evmApp],
    });
    if ((await rpc.waitForTransactionReceipt({ hash: tx })).status !== 'success') {
      throw Error('Registration reverted');
    }
  }
  return { noirApp, evmApp, proxy: await proxyFor(noirApp), router: read('custom').router };
}

function virtualAddress(noirApp: Hex) {
  return slice(keccak256(encodeAbiParameters([{ type: 'bytes32' }], [noirApp])), 12);
}

async function proxyFor(noirApp: Hex) {
  return ethereum().readContract({
    address: read('deployment').registry,
    abi: artifact('EEZ').abi,
    functionName: 'computeCrossChainProxyAddress',
    args: [virtualAddress(noirApp), 1n],
  });
}

export type CustomRequest = {
  id?: Hex;
  direction: 'ethereum-to-aztec' | 'aztec-to-ethereum';
  noirApp: string;
  evmApp: string;
  data: Hex;
  callback?: Hex;
  extra?: Hex;
  isStatic?: boolean;
};

export async function customCall(az: AztecSession, request: CustomRequest) {
  const allowed = ['id', 'direction', 'noirApp', 'evmApp', 'data', 'callback', 'extra', 'isStatic'];
  for (const name of Object.keys(request)) {
    if (!allowed.includes(name)) throw Error('Unsupported request field: ' + name);
  }
  const { noirApp, evmApp } = pair(request.noirApp, request.evmApp);
  const id = request.id ?? newId();
  if (!/^0x[0-9a-f]{64}$/.test(id) || BigInt(id) === 0n || BigInt(id) >= 1n << 240n) {
    throw Error('Expected a nonzero operation ID of at most 240 bits, left padded to 32 bytes');
  }
  const { isStatic = false } = request;
  if (typeof isStatic !== 'boolean') throw Error('isStatic must be a boolean');
  if (isStatic && read('network').customProtocolVersion !== 2) {
    throw Error('Static calls require a version 2 network. Start one with EEZ_RUN_DIR=.state/static make custom-up');
  }
  const fromEthereum = request.direction === 'ethereum-to-aztec';
  if (!fromEthereum && request.direction !== 'aztec-to-ethereum') throw Error('Unknown direction');
  const data = hexBytes(request.data, 'data');
  const callback = hexBytes(request.callback ?? '0x', 'callback');
  const extra = hexBytes(request.extra ?? '0x', 'extra');
  if (fromEthereum ? callback.length < 10 || extra !== '0x' : callback !== '0x') {
    throw Error(
      'Ethereum-origin calls require callback calldata. Only Aztec-origin calls accept extra.',
    );
  }
  const { selector, args } = callFields(data);
  const packedExtra = pack(extra);
  const rpc = ethereum();
  const key = 'intent-' + id;
  const identity = { fromEthereum, noirApp, evmApp, data, callback, extra, ...(isStatic ? { isStatic } : {}) };
  let intent;
  if (has(key)) {
    intent = read(key);
    if (JSON.stringify(intent.request) !== JSON.stringify(identity)) {
      throw Error('Operation ID conflict');
    }
    const receipt = await recover(az, id);
    if (receipt) return receipt;
    if (has('failed-' + id) || has('submitted-' + id)) {
      if (!has('failed-' + id)) await resumeSubmitted(az, id);
      return await awaitOutcome(az, id);
    }
  }
  if (
    !await rpc.readContract({ ...composer(), functionName: 'registered', args: [noirApp, evmApp] })
  ) {
    throw Error('Register this contract pair first');
  }
  const router = Contract.at(
    AztecAddress.fromStringUnsafe(read('custom').router),
    routerArtifact(),
    az.wallet,
  );
  const callArgs = [
    BigInt(id),
    AztecAddress.fromStringUnsafe(noirApp),
    BigInt(evmApp),
    selector,
    args,
  ];
  if (!intent) {
    let result: Hex;
    let readAnchor;
    if (fromEthereum && isStatic) {
      const before = await az.node.getBlock('proposed');
      if (!before) throw Error('Missing Aztec block for static read');
      const quoted = await router.methods.read_aztec(...callArgs.slice(1)).simulate({ from: az.operator });
      const after = await az.node.getBlock('proposed');
      if (!after || !after.hash.equals(before.hash)) throw Error('Aztec state changed while quoting the static read');
      readAnchor = { id, checkpoint: before.checkpointNumber, archive: before.archive.root.toString() };
      result = unpack(quoted.result as bigint[]);
    } else if (fromEthereum) {
      result = unpack((await router.methods.deliver(...callArgs).simulate({ from: az.operator })).result as bigint[]);
    } else if (isStatic) {
      result = await rpc.readContract({
        address: read('deployment').registry, abi: artifact('LocalRegistry').abi,
        account: deployer.address, functionName: 'previewStatic', args: [virtualAddress(noirApp), evmApp, data],
      });
    } else {
      result = (await rpc.call({ account: await proxyFor(noirApp), to: evmApp, data })).data ?? '0x';
    }
    pack(result); // Reject oversized responses before journaling or submitting.
    const route: Route = { noirApp, evmApp, data, callback, result };
    const userSignature = fromEthereum && !isStatic
      ? await user.sign({
        hash: await rpc.readContract({
          ...composer(),
          functionName: 'customIntentHash',
          args: [id, true, route],
        }),
      })
      : '0x';
    intent = {
      id,
      fromEthereum,
      isStatic,
      readAnchor,
      result: 0,
      failAfterReturn: false,
      route,
      userSignature,
      request: identity,
    };
    save(key, intent);
  }
  if (fromEthereum && isStatic) {
    return await submitStaticRead({ ...intent.readAnchor, checkpoint: BigInt(intent.readAnchor.checkpoint) }, intent.route);
  }
  const call = fromEthereum
    ? router.methods.deliver(...callArgs)
    : router.methods[isStatic ? 'start_static' : 'start'](...callArgs, packedExtra, pack(intent.route.result));
  await az.signAndSubmit(
    id,
    () => call.send({ from: fromEthereum ? az.operator : az.user, wait: 'NO_WAIT' }),
  );
  return await awaitOutcome(az, id);
}
