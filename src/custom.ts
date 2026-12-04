import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';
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
  if (![1, 2, 3].includes(read('network').customProtocolVersion)) {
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

export type BatchRequest = { id?: Hex; calls: Omit<CustomRequest, 'id'>[] };

function operationId(value?: Hex) {
  const id = value ?? newId();
  if (!/^0x[0-9a-f]{64}$/.test(id) || BigInt(id) === 0n || BigInt(id) >= 1n << 240n) {
    throw Error('Expected a nonzero operation ID of at most 240 bits, left padded to 32 bytes');
  }
  return id;
}

function normalize(request: CustomRequest, continuation = false) {
  const allowed = ['id', 'direction', 'noirApp', 'evmApp', 'data', 'callback', 'extra', 'isStatic'];
  for (const name of Object.keys(request)) {
    if (!allowed.includes(name)) throw Error('Unsupported request field: ' + name);
  }
  const { noirApp, evmApp } = pair(request.noirApp, request.evmApp);
  const { isStatic = false } = request;
  if (typeof isStatic !== 'boolean') throw Error('isStatic must be a boolean');
  if (isStatic && !(read('network').customProtocolVersion >= 2)) {
    throw Error('Static calls require network version 2 or later. Start one with EEZ_RUN_DIR=.state/static make custom-up');
  }
  const fromEthereum = request.direction === 'ethereum-to-aztec';
  if (!fromEthereum && request.direction !== 'aztec-to-ethereum') throw Error('Unknown direction');
  const data = hexBytes(request.data, 'data');
  const callback = hexBytes(request.callback ?? '0x', 'callback');
  const extra = hexBytes(request.extra ?? '0x', 'extra');
  if (fromEthereum) {
    if (extra !== '0x') throw Error('Only Aztec-origin calls accept extra');
    const sharesCallback = continuation && callback === '0x';
    if (!sharesCallback && callback.length < 10) throw Error('Ethereum-origin calls require callback calldata');
  } else if (callback !== '0x') {
    throw Error('Only Ethereum-origin calls accept callback calldata');
  }
  callFields(data);
  pack(extra);
  return { fromEthereum, noirApp, evmApp, data, callback, extra, ...(isStatic ? { isStatic } : {}) };
}

type Call = ReturnType<typeof normalize>;
export type BatchLeg = { route: Route; isStatic: boolean };

async function existingIntent(az: AztecSession, id: Hex, request: Call | Call[]) {
  if (!has('intent-' + id)) return {};
  const intent = read('intent-' + id);
  if (JSON.stringify(intent.request) !== JSON.stringify(request)) throw Error('Operation ID conflict');
  const receipt = await recover(az, id);
  if (receipt) return { receipt };
  if (has('failed-' + id)) return { receipt: { status: 'reverted', ...read('failed-' + id) } };
  if (has('submitted-' + id)) {
    await resumeSubmitted(az, id);
    return { receipt: await awaitOutcome(az, id) };
  }
  return { intent };
}

async function requireRegistration({ noirApp, evmApp }: Call) {
  if (!await ethereum().readContract({ ...composer(), functionName: 'registered', args: [noirApp, evmApp] })) {
    throw Error('Register this contract pair first');
  }
}

function customRouter(az: AztecSession) {
  return Contract.at(AztecAddress.fromStringUnsafe(read('custom').router), routerArtifact(), az.wallet);
}

export async function customCall(az: AztecSession, request: CustomRequest | BatchRequest) {
  if ('calls' in request) return customBatch(az, request);
  const identity = normalize(request);
  const { fromEthereum, noirApp, evmApp, data, callback, extra, isStatic = false } = identity;
  const id = operationId(request.id);
  const { selector, args } = callFields(data);
  const packedExtra = pack(extra);
  const rpc = ethereum();
  const existing = await existingIntent(az, id, identity);
  if (existing.receipt) return existing.receipt;
  let intent = existing.intent;
  await requireRegistration(identity);
  const router = customRouter(az);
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
    } else if (read('network').customProtocolVersion >= 3) {
      [result] = await quoteEthereum([identity]);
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
    save('intent-' + id, intent);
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

async function quoteEthereum(calls: Call[]) {
  const rpc = ethereum();
  const preview = await rpc.readContract({
    address: read('deployment').registry, abi: artifact('LocalRegistry').abi, functionName: 'batchPreview',
  });
  const { result } = await rpc.simulateContract({
    address: preview, abi: artifact('LocalBatchPreview').abi, functionName: 'quote', account: deployer.address,
    args: [calls.map(c => ({ source: virtualAddress(c.noirApp), target: c.evmApp, data: c.data, isStatic: !!c.isStatic }))],
  });
  return result;
}

async function customBatch(az: AztecSession, request: BatchRequest) {
  if (!(read('network').customProtocolVersion >= 3)) throw Error('Batches require a version 3 local network');
  if (Object.keys(request).some(k => k !== 'id' && k !== 'calls')) throw Error('Unexpected batch request field');
  if (!Array.isArray(request.calls) || !request.calls.length) throw Error('Expected a nonempty calls array');
  if (request.calls.length > APP_MAX_CALLS) throw Error(`The Aztec account supports at most ${APP_MAX_CALLS} calls per batch`);
  const calls = request.calls.map((call, i) => {
    if (!call || typeof call !== 'object' || 'id' in call) throw Error('Use one operation ID for the batch');
    return normalize(call, i > 0);
  });
  const id = operationId(request.id);
  const { fromEthereum } = calls[0];
  if (calls.some(c => c.fromEthereum !== fromEthereum)) throw Error('A batch must have one originating chain');
  const staticOnly = fromEthereum && calls.every(c => c.isStatic);
  const existing = await existingIntent(az, id, calls);
  if (existing.receipt) return existing.receipt;
  let intent = existing.intent;
  const rpc = ethereum();
  const router = customRouter(az);
  const interactions = (results: Hex[]) => new BatchCall(az.wallet, calls.map((c, i) => {
    const { selector, args } = callFields(c.data);
    const params = [AztecAddress.fromStringUnsafe(c.noirApp), BigInt(c.evmApp), selector, args];
    if (staticOnly) return router.methods.read_aztec(...params);
    if (fromEthereum) return router.methods[c.isStatic ? 'observe' : 'deliver'](BigInt(id), ...params);
    return router.methods[c.isStatic ? 'start_static' : 'start'](BigInt(id), ...params, pack(c.extra), pack(results[i]));
  }));
  if (!intent) {
    await Promise.all(calls.map(requireRegistration));
    const before = staticOnly ? await az.node.getBlock('proposed') : undefined;
    const results: readonly Hex[] = fromEthereum
      ? (await interactions([]).simulate({ from: az.operator })).result.map((row: {result: bigint[]}) => unpack(row.result))
      : await quoteEthereum(calls);
    if (staticOnly && (!before || !(await az.node.getBlock('proposed'))?.hash.equals(before.hash))) {
      throw Error('Aztec state changed while quoting static batch');
    }
    const legs: BatchLeg[] = calls.map(({ noirApp, evmApp, data, callback, isStatic }, i) => {
      pack(results[i]);
      return { route: { noirApp, evmApp, data, callback, result: results[i] }, isStatic: !!isStatic };
    });
    if (fromEthereum) {
      // EEZ resolves a static entry by its proxy key and current root. Two
      // different quotes at the same state would be indistinguishable on L1.
      const reads = new Map<string, Hex>();
      for (const { route, isStatic } of legs) {
        if (!isStatic) {
          reads.clear();
          continue;
        }
        const key = [route.noirApp, route.evmApp, route.data].join('/');
        const previous = reads.get(key);
        if (previous !== undefined && previous !== route.result) throw Error('Ambiguous static result at the same EEZ root');
        reads.set(key, route.result);
      }
    }
    const userSignature = fromEthereum && !staticOnly ? await user.sign({ hash: await rpc.readContract({
      ...composer(), functionName: 'batchIntentHash', args: [id, true, legs],
    }) }) : '0x';
    intent = { id, request: calls, calls: legs, fromEthereum, result: 0, failAfterReturn: false, userSignature,
      readAnchor: before && { id, checkpoint: before.checkpointNumber, archive: before.archive.root.toString() } };
    save('intent-' + id, intent);
  }
  if (staticOnly) {
    return submitStaticRead({ ...intent.readAnchor, checkpoint: BigInt(intent.readAnchor.checkpoint) }, intent.calls);
  }
  const batch = interactions(intent.calls.map((c: BatchLeg) => c.route.result));
  await az.signAndSubmit(id, () => batch.send({ from: fromEthereum ? az.operator : az.user, wait: 'NO_WAIT' }));
  return await awaitOutcome(az, id);
}
