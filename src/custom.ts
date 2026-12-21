import { cliName } from './cli-name.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BatchCall, Contract } from '@aztec-labs/aztec.js/contracts';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { decodeAbiParameters, getAddress, type Hex, parseAbiParameters } from 'viem';
import { type AztecSession, checkpointWait, ensureSetup, setupBlock } from './aztec.ts';
import { submitComposedStaticBundle, submitStaticRead } from './static-read.ts';
import { deployer, ethereum, ethereumAccount, evmWallet, settlementABI, user } from './ethereum.ts';
import { artifact, has, read, root, save, rollupId } from './state.ts';
import { awaitOutcome, existingOperation, newId } from './operations.ts';
import { withEthereumReplay, type OuterCall } from './discovery.ts';
import { gasOptions, treeGasOptions, deliveryGas, type DeliveryGas } from './gas.ts';
import { CUSTOM_PROTOCOL_VERSION } from './limits.ts';
import { discoverTree } from './call-tree.ts';
import { routeCallback, type CustomIdentity } from './settled-request.ts';
import { callFields, hexBytes, noirAddress, pack, pair, type Route, senderAddress, unpack, virtualAddress } from './custom-codec.ts';
import { aztecTree, sourceRouter } from './replies.ts';

const routerArtifact = () =>
  loadContractArtifact(JSON.parse(readFileSync(
    join(root, 'custom-router/target/eez_router-EEZRouter.json'),
    'utf8',
  )));

export async function enableCustom(az: AztecSession) {
  requireDiscovery();
  const deployment = read('deployment');
  if (!has('custom')) {
    const deploy = Contract.deploy(az.wallet, routerArtifact(), [az.operator, az.user, az.alternate], 'constructor',
      { deployer: az.operator, salt: Fr.ZERO });
    const expected = await deploy.getInstance();
    let address = deployment.inboundRouter ? AztecAddress.fromStringUnsafe(deployment.inboundRouter) : expected.address;
    // Legacy inbound deployments used a random salt. Recover the matching
    // published instance if setup stopped before it could save the address.
    if (!deployment.inboundRouter && (!has('deployment-progress') || read('deployment-progress').legacy)) {
      const last = await az.node.getBlockNumber();
      for (let height = 2; height <= last; ++height) {
        const { instances } = await setupBlock(az, height);
        const installed = instances.find(e => e.deployer.equals(az.operator) &&
          e.contractClassId.equals(expected.currentContractClassId) && e.initializationHash.equals(expected.initializationHash));
        if (installed) {
          address = installed.address;
          break;
        }
      }
    }
    await ensureSetup(az, 'inbound', async () => !!await az.node.getContract(address), async () => {
      if (!address.equals(expected.address) || deployment.inboundRouter) throw Error('Recorded inbound router is missing from Aztec');
      await deploy.send({ from: az.operator, wait: checkpointWait });
    });
    save('custom', { router: address.toString() });
  }
  const router: Hex = read('custom').router;
  // The inbound router is now part of the deterministic SourceRouter
  // constructor. Keep it with the network metadata used for cold recovery.
  if (deployment.inboundRouter !== router) save('deployment', { ...deployment, inboundRouter: router });
  await sourceRouter(az, true);
  return router;
}

function composer() {
  return { address: read('deployment').settlement, abi: settlementABI() } as const;
}

export async function registerPair(az: AztecSession, noir: string, evm: string) {
  requireDiscovery();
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

export async function registerProxy(az: AztecSession, noir: string) {
  requireDiscovery();
  const noirApp = noirAddress(noir);
  const address = AztecAddress.fromStringUnsafe(noirApp);
  if (!await az.node.getContract(address)) throw Error('No public Noir contract instance on this network');
  const proxy = await proxyFor(noirApp);
  const rpc = ethereum();
  if (await rpc.readContract({ ...composer(), functionName: 'noirForProxy', args: [proxy] }) !== noirApp) {
    const hash = await evmWallet().writeContract({ ...composer(), functionName: 'registerProxy', args: [noirApp] });
    if ((await rpc.waitForTransactionReceipt({ hash })).status !== 'success') throw Error('Proxy registration reverted');
  }
  return { noirApp, proxy };
}

export function requireDiscovery() {
  if (read('network').customProtocolVersion !== CUSTOM_PROTOCOL_VERSION) {
    throw Error(`EEZ routes require a version ${CUSTOM_PROTOCOL_VERSION} sandbox. Start a fresh network with ${cliName} down and then ${cliName} up`);
  }
}

async function proxyFor(noirApp: Hex) {
  return ethereum().readContract({
    address: read('deployment').registry,
    abi: artifact('EEZ').abi,
    functionName: 'computeCrossChainProxyAddress',
    args: [virtualAddress(noirApp), rollupId()],
  });
}

export async function ethereumProxyForAztec(address: Hex) {
  const noirApp = noirAddress(address);
  const proxy = await proxyFor(noirApp);
  const registered = await ethereum().readContract({ ...composer(), functionName: 'noirForProxy', args: [proxy] });
  if (registered !== noirApp) throw Error(`No Ethereum proxy for ${noirApp}. Run ${cliName} register ${noirApp} first`);
  return proxy;
}

export type CustomRequest = {
  id?: Hex;
  sender?: Hex;
  direction: 'ethereum-to-aztec' | 'aztec-to-ethereum';
  noirApp: string;
  evmApp: string;
  data: Hex;
  callback?: Hex;
  extra?: Hex;
  isStatic?: boolean;
  gas?: Partial<DeliveryGas>;
  returns?: string; // ABI output types for displaying a preview.
};

export type BatchRequest = { id?: Hex; sender?: Hex; calls: Omit<CustomRequest, 'id' | 'sender'>[] };

export function resolveRequestedSender(az: AztecSession, fromEthereum: boolean, value: unknown) {
  const sender = senderAddress(value);
  if (!sender) return;
  return fromEthereum ? hexBytes(ethereumAccount(sender).address, 'sender') : az.account(sender).toString();
}

const relayedSenderError = () => Error('An Ethereum sender cannot pay for a sequencer-published settlement');

export function operationId(value?: Hex) {
  const id = value ?? newId();
  if (!/^0x[0-9a-f]{64}$/.test(id) || BigInt(id) === 0n || BigInt(id) >= 1n << 240n) {
    throw Error('Expected a nonzero operation ID of at most 240 bits, left padded to 32 bytes');
  }
  return id;
}

function normalize(request: CustomRequest, continuation = false) {
  requireDiscovery();
  const allowed = ['id', 'sender', 'direction', 'noirApp', 'evmApp', 'data', 'callback', 'extra', 'isStatic', 'returns', 'gas'];
  for (const name of Object.keys(request)) {
    if (!allowed.includes(name)) throw Error('Unsupported request field: ' + name);
  }
  if (request.returns !== undefined) {
    if (typeof request.returns !== 'string' || !request.returns.trim()) throw Error('returns must contain ABI output types');
    parseAbiParameters(request.returns);
  }
  const { noirApp, evmApp } = pair(request.noirApp, request.evmApp);
  const { isStatic = false } = request;
  if (typeof isStatic !== 'boolean') throw Error('isStatic must be a boolean');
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
  const gas = gasOptions(request.gas);
  if (fromEthereum ? gas.gas?.ethereum : gas.gas?.aztecL2 || gas.gas?.aztecDa) {
    throw Error('Explicit route gas must refer to the destination chain');
  }
  return { fromEthereum, noirApp, evmApp, data, callback, extra, ...gas, ...(isStatic ? { isStatic } : {}) };
}

type Call = CustomIdentity;
export type BatchLeg = { route: Route; isStatic: boolean };

async function requireRegistration({ noirApp, evmApp }: Call) {
  if (!await ethereum().readContract({ ...composer(), functionName: 'registered', args: [noirApp, evmApp] })) {
    throw Error('Register this contract pair first');
  }
}

async function customRouter(az: AztecSession) {
  if (!has('custom')) throw Error(`Run ${cliName} up on this network first`);
  return Contract.at(AztecAddress.fromStringUnsafe(read('custom').router), routerArtifact(), az.wallet);
}

export async function customCall(az: AztecSession, request: CustomRequest | BatchRequest, { registerPairs = false } = {}) {
  if ('calls' in request) return customBatch(az, request, registerPairs);
  const identity: Call = normalize(request);
  const { fromEthereum, isStatic = false } = identity;
  const sender = resolveRequestedSender(az, fromEthereum, request.sender);
  if (sender && fromEthereum && !isStatic) throw relayedSenderError();
  if (!fromEthereum && sender && sender !== az.user.toString()) identity.sender = sender;
  const from = fromEthereum ? az.operator : az.account(sender);
  const id = operationId(request.id);
  const rpc = ethereum();
  const existing = await existingOperation(az, id, identity, request.id !== undefined,
    fromEthereum ? sender : az.account(sender).toString());
  if (existing.receipt) return existing.receipt;
  let intent = existing.intent;
  const router = await customRouter(az);
  // Named CLI calls can register discovery-only pairs, but only after input
  // validation and receipt lookup. Registration can submit a transaction.
  if (registerPairs) await registerPair(az, identity.noirApp, identity.evmApp);
  else await requireRegistration(identity);
  if (!intent) {
    const { legs, readAnchor } = await quoteDestinations(az, router, id, [identity], false);
    const { route } = legs[0];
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
      sender,
      result: 0,
      failAfterReturn: false,
      route,
      userSignature,
      request: identity,
    };
    save('intent-' + id, intent);
  }
  if (fromEthereum && isStatic) {
    return await submitStaticRead({ ...intent.readAnchor, checkpoint: BigInt(intent.readAnchor.checkpoint) }, intent.route, undefined, sender);
  }
  const call = routerCall(router, id, identity, intent.route.result);
  await az.signAndSubmit(
    id,
    () => call.send({ from, wait: 'NO_WAIT' }),
    fromEthereum ? undefined : from,
  );
  return await awaitOutcome(az, id);
}

export async function quoteEthereum(calls: (Pick<Call, 'noirApp' | 'evmApp' | 'data' | 'gas'> & { isStatic?: boolean })[], blockNumber?: bigint) {
  const rpc = ethereum();
  requireDiscovery();
  const preview = await rpc.readContract({
    address: read('deployment').registry, abi: artifact('LocalRegistry').abi, functionName: 'batchPreview',
  });
  const { result } = await rpc.simulateContract({
    address: preview, abi: artifact('LocalBatchPreview').abi, functionName: 'quote', account: deployer.address, blockNumber,
    gas: read('network').highGas ? 50_000_000n : 16_777_216n,
    args: [calls.map(c => ({ rollupId: rollupId(), deliveryGas: c.gas?.ethereum ?? 0,
      source: virtualAddress(c.noirApp), target: c.evmApp, data: c.data, isStatic: !!c.isStatic }))],
  });
  return result;
}

type Router = Awaited<ReturnType<typeof customRouter>>;
type Incoming = Pick<Call, 'noirApp' | 'evmApp' | 'data' | 'gas'> & { isStatic?: boolean };

export async function compose(az: AztecSession, outer: OuterCall, operation?: Hex, requestedSender?: Hex) {
  requireDiscovery();
  const sender = resolveRequestedSender(az, true, requestedSender);
  const bundleSender = sender ?? hexBytes(user.address, 'sender');
  const id = operationId(operation);
  const request = { to: getAddress(outer.to), data: hexBytes(outer.data, 'outer calldata'), ...treeGasOptions(outer.gas) };
  const existing = await existingOperation(az, id, request, operation !== undefined, bundleSender);
  if (existing.receipt) return existing.receipt;
  const tree = await aztecTree(az, id, undefined, [], request.gas?.identity);
  let intent = existing.intent;
  if (!intent) {
    const before = await az.node.getBlock('proposed');
    const calls = await withEthereumReplay(request, bundleSender, inspect => discoverTree(true, inspect, tree.inspect, request.gas));
    if (request.gas?.identity === 'observed') await tree.observeGas(calls);
    else if (!('done' in await tree.inspect(calls, 0))) {
      throw Error('Could not verify the complete Aztec execution');
    }
    if (!before || !(await az.node.getBlock('proposed'))?.hash.equals(before.hash)) {
      throw Error('Aztec state changed during discovery. Retry the outer call');
    }
    const lookupOnly = calls.filter(call => call.parent === 0).every(call => call.isStatic || !call.success || call.rollback);
    intent = { id, request, sender, bundleSender, outer: request.to, tree: calls, fromEthereum: true,
      result: 0, failAfterReturn: false,
      readAnchor: lookupOnly ? { id, checkpoint: before.checkpointNumber, archive: before.archive.root.toString() } : undefined };
    save('intent-' + id, intent);
  }
  if (intent.readAnchor) {
    if (existing.intent && request.gas?.identity === 'observed') await tree.verifyObserved(intent.tree);
    const anchor = { ...intent.readAnchor, checkpoint: BigInt(intent.readAnchor.checkpoint) };
    return submitComposedStaticBundle(anchor, intent.tree, request, bundleSender);
  }
  const tx = await tree.build(intent.tree);
  const fee = await tree.fee(intent.tree);
  await az.signAndSubmit(id, () => az.wallet.sendTx(tx, { from: az.operator, fee, wait: 'NO_WAIT' }));
  return await awaitOutcome(az, id);
}

function normalizeBatch(request: BatchRequest) {
  requireDiscovery();
  if (Object.keys(request).some(k => !['id', 'calls', 'sender'].includes(k))) throw Error('Unexpected batch request field');
  if (!Array.isArray(request.calls) || !request.calls.length) throw Error('Expected a nonempty calls array');
  if (request.calls.length > APP_MAX_CALLS) throw Error(`The Aztec account supports at most ${APP_MAX_CALLS} calls per batch`);
  const calls = request.calls.map((call, i) => {
    if (!call || typeof call !== 'object' || 'id' in call || 'sender' in call) throw Error('Use one operation ID and sender for the batch');
    return normalize(call, i > 0);
  });
  if (calls.some(c => c.fromEthereum !== calls[0].fromEthereum)) throw Error('A batch must have one originating chain');
  return calls;
}

function routerParams(c: Incoming) {
  const { selector, args } = callFields(c.data);
  return [AztecAddress.fromStringUnsafe(c.noirApp), BigInt(c.evmApp), selector, args];
}

function deliverAztec(router: Contract, id: Hex, c: Incoming, staticOnly: boolean) {
  const params = [...routerParams(c), c.gas?.aztecL2 ?? 0, c.gas?.aztecDa ?? 0];
  if (staticOnly) return router.methods.read_aztec(...params);
  return router.methods[c.isStatic ? 'observe' : 'deliver'](BigInt(id), ...params);
}

function routerCall(router: Contract, id: Hex, c: Call, result: Hex) {
  if (c.fromEthereum) return deliverAztec(router, id, c, false);
  return router.methods[c.isStatic ? 'start_static' : 'start'](BigInt(id), ...routerParams(c), pack(c.extra), pack(result));
}

// Both preview and first submission execute the same ordered destination calls.
// This function must never broadcast, record intents, or resume pending operations.
async function quoteDestinations(az: AztecSession, router: Contract, id: Hex, calls: Call[], batch: boolean) {
  const first = calls[0];
  const staticOnly = first.fromEthereum && calls.every(c => c.isStatic);
  const before = staticOnly ? await az.node.getBlock('proposed') : undefined;
  let results: readonly Hex[];
  if (first.fromEthereum) {
    const interactions = calls.map(c => deliverAztec(router, id, c, staticOnly));
    if (batch) {
      const simulated = await new BatchCall(az.wallet, interactions).simulate({ from: az.operator });
      results = simulated.result.map((row: { result: bigint[] }) => unpack(row.result));
    } else {
      results = [unpack((await interactions[0].simulate({ from: az.operator })).result as bigint[])];
    }
    if (staticOnly && (!before || !(await az.node.getBlock('proposed'))?.hash.equals(before.hash))) {
      throw Error('Aztec state changed while quoting the static read');
    }
  } else {
    results = await quoteEthereum(calls);
  }
  const legs: BatchLeg[] = calls.map((call, i) => {
    const { noirApp, evmApp, data } = call;
    const result = results[i];
    pack(result); // Check the Noir buffer limit even when only previewing.
    return { route: { noirApp, evmApp, data, callback: routeCallback(call), result, gas: deliveryGas(call.gas) }, isStatic: !!call.isStatic };
  });
  if (first.fromEthereum && batch) {
    // At the same root the proxy cannot distinguish two reads with the same key.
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
  return { legs, readAnchor: before && { id, checkpoint: before.checkpointNumber, archive: before.archive.root.toString() } };
}

export async function simulateCustom(az: AztecSession, request: CustomRequest | BatchRequest) {
  const batch = 'calls' in request;
  const inputs = batch ? request.calls : [request];
  const calls = batch ? normalizeBatch(request) : [normalize(request)];
  const sender = resolveRequestedSender(az, calls[0].fromEthereum, request.sender);
  const id = operationId(request.id);
  const router = await customRouter(az);
  await Promise.all(calls.map(requireRegistration));
  const { legs } = await quoteDestinations(az, router, id, calls, batch);
  return {
    status: 'simulated',
    scope: 'destination-only',
    direction: inputs[0].direction,
    ...(sender && { sender }),
    calls: legs.map(({ route, isStatic }, i) => {
      const returns = inputs[i].returns;
      return {
        destination: calls[i].fromEthereum ? route.noirApp : route.evmApp,
        selector: route.data.slice(0, 10),
        ...gasOptions(route.gas),
        isStatic,
        result: route.result,
        ...(returns && { returns, decoded: decodeAbiParameters(parseAbiParameters(returns), route.result) }),
      };
    }),
  };
}

async function customBatch(az: AztecSession, request: BatchRequest, registerPairs: boolean) {
  const calls: Call[] = normalizeBatch(request);
  const id = operationId(request.id);
  const { fromEthereum } = calls[0];
  const staticOnly = fromEthereum && calls.every(c => c.isStatic);
  const sender = resolveRequestedSender(az, fromEthereum, request.sender);
  if (sender && fromEthereum && !staticOnly) throw relayedSenderError();
  if (!fromEthereum && sender && sender !== az.user.toString()) calls[0].sender = sender;
  const from = fromEthereum ? az.operator : az.account(sender);
  const existing = await existingOperation(az, id, calls, request.id !== undefined,
    fromEthereum ? sender : az.account(sender).toString());
  if (existing.receipt) return existing.receipt;
  let intent = existing.intent;
  const rpc = ethereum();
  const router = await customRouter(az);
  if (!intent) {
    if (registerPairs) {
      for (const call of calls) await registerPair(az, call.noirApp, call.evmApp);
    } else await Promise.all(calls.map(requireRegistration));
    const { legs, readAnchor } = await quoteDestinations(az, router, id, calls, true);
    const userSignature = fromEthereum && !staticOnly ? await user.sign({ hash: await rpc.readContract({
      ...composer(), functionName: 'batchIntentHash', args: [id, true, legs],
    }) }) : '0x';
    intent = { id, request: calls, sender, calls: legs, fromEthereum, result: 0, failAfterReturn: false, userSignature,
      readAnchor };
    save('intent-' + id, intent);
  }
  if (staticOnly) {
    return submitStaticRead({ ...intent.readAnchor, checkpoint: BigInt(intent.readAnchor.checkpoint) }, intent.calls, undefined, sender);
  }
  const batch = new BatchCall(az.wallet, calls.map((c, i) => routerCall(router, id, c, intent.calls[i].route.result)));
  await az.signAndSubmit(id, () => batch.send({ from, wait: 'NO_WAIT' }), fromEthereum ? undefined : from);
  return await awaitOutcome(az, id);
}
