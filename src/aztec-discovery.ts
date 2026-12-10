// A missing table row is returned as structured AVM revert data during
// simulation. The submitted transaction uses the same router and consumes the
// entire table inside the application's frame before the checkpoint can settle.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Contract, type ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { FunctionSelector, loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { SimulationError } from '@aztec-labs/stdlib/errors';
import { type Hex, concatHex, encodeAbiParameters, getAddress, parseAbiParameters, toHex } from 'viem';
import { type AztecSession, checkpointWait } from './aztec.ts';
import { type BatchLeg, operationId, quoteEthereum, requireDiscovery, resolveRequestedSender } from './custom.ts';
import { callFields, hexBytes, noirAddress, pack, unpack } from './custom-codec.ts';
import { ethereum } from './ethereum.ts';
import { awaitOutcome, existingOperation } from './operations.ts';
import { bindAztecSender } from './settled-request.ts';
import { has, read, root, save } from './state.ts';

const maxCalls = 5; // SourceRouter's bounded reply table.
function loadArtifact(path: string) {
  return loadContractArtifact(JSON.parse(readFileSync(join(root, path), 'utf8')));
}

async function sourceRouter(az: AztecSession, create = false) {
  const artifact = loadArtifact('discovery-router/target/eez_discovery-SourceRouter.json');
  if (!has('source-router')) {
    // The address and registration survive a retry after deployment.
    const deploy = Contract.deploy(az.wallet, artifact, [az.operator, az.user, az.alternate], 'constructor', {
      deployer: az.operator, salt: Fr.ZERO,
    });
    const instance = await deploy.getInstance();
    if (!await az.node.getContract(instance.address)) {
      if (!create) throw Error('Register an Ethereum destination with ./eez register EVM_ADDRESS first');
      await deploy.send({ from: az.operator, wait: checkpointWait });
    }
    if (create) save('source-router', { router: instance.address.toString() });
    return Contract.at(instance.address, artifact, az.wallet);
  }
  return Contract.at(AztecAddress.fromStringUnsafe(read('source-router').router), artifact, az.wallet);
}

export async function registerEthereumProxy(az: AztecSession, address: string) {
  requireDiscovery();
  const evmApp = getAddress(address);
  if (!await ethereum().getCode({ address: evmApp })) throw Error('No Ethereum contract at ' + evmApp);
  const router = await sourceRouter(az, true);
  const target = BigInt(evmApp);
  const current = (await router.methods.proxy_for(target).simulate({ from: az.operator })).result;
  if (BigInt(current.toString())) return { evmApp, proxy: current.toString(), router: router.address.toString() };
  const deploy = Contract.deploy(az.wallet, loadArtifact('ethereum-proxy/target/ethereum_proxy-EthereumProxy.json'), [router.address], 'constructor', {
    deployer: az.operator, salt: new Fr(target),
  });
  const instance = await deploy.getInstance();
  if (!await az.node.getContract(instance.address)) await deploy.send({ from: az.operator, wait: checkpointWait });
  await router.methods.register_proxy(target, instance.address).send({ from: az.operator, wait: checkpointWait });
  return { evmApp, proxy: instance.address.toString(), router: router.address.toString() };
}

function field(value: string) {
  const n = BigInt(value);
  if (n < 0n || n >= Fr.MODULUS) throw Error('Expected a canonical Aztec field');
  return n;
}

export async function noirCalldata(signature: string, args: string[]): Promise<Hex> {
  const selector = await FunctionSelector.fromSignature(signature);
  return concatHex([toHex(selector.value, { size: 4 }), ...args.map(arg => toHex(field(arg), { size: 32 }))]);
}

function missingCall(error: unknown, id: Hex, index: number, router: AztecAddress) {
  if (!(error instanceof SimulationError)) throw error;
  const fields = error.revertData.slice(1).map(f => f.toBigInt());
  if (fields.length !== 24 || fields[0] !== 0x45455a04n || fields[1] !== BigInt(id) ||
      fields[2] !== BigInt(index) || !error.getCallStack().at(-1)?.contractAddress.equals(router)) throw error;
  const [, , , mode, source, target, selector, ...args] = fields;
  return {
    isStatic: mode === 1n, noirApp: toHex(source, { size: 32 }), evmApp: getAddress(toHex(target, { size: 20 })),
    data: concatHex([toHex(selector, { size: 4 }), unpack(args)]),
  };
}

function noirFields(data: Hex) {
  const args = data.slice(10);
  if (data.length < 10 || args.length % 64 || args.length > 64 * 64) {
    throw Error('Expected a four-byte Noir selector followed by up to 64 serialized fields');
  }
  return [BigInt(data.slice(0, 10)), ...Array.from({ length: args.length / 64 },
    (_, i) => field('0x' + args.slice(64 * i, 64 * (i + 1))))];
}

type ReplyTable = [count: number, keys: bigint[], answers: bigint[][]];
type AztecCall = { to: Hex; data: Hex };
type BuildCall = (id: Hex, table: ReplyTable) => ContractFunctionInteraction;

export function composeAztec(az: AztecSession, to: string, input: Hex, operation?: Hex, sender?: Hex) {
  requireDiscovery();
  const request = { to: noirAddress(to), data: hexBytes(input, 'outer Noir calldata') };
  const fields = noirFields(request.data);
  return composeAztecRequest(az, request, operation, sender, async () => {
    const router = await sourceRouter(az);
    const app = AztecAddress.fromStringUnsafe(request.to);
    return { router, run: (id, table) => router.methods.compose(BigInt(id), app, fields.length,
      [...fields, ...Array(65 - fields.length).fill(0n)], ...table) };
  });
}

export async function composeAztecBatch(az: AztecSession, calls: (AztecCall & { chain: 'ethereum' | 'aztec' })[], operation?: Hex, sender?: Hex) {
  if (!(read('network').customProtocolVersion >= 5)) {
    throw Error('Aztec call lists need a version 5 network. Set EEZ_RUN_DIR to a new directory, export it, and run make eez-up');
  }
  if (!calls.length || calls.length > maxCalls) throw Error(`Expected one to ${maxCalls} calls`);
  const router = await sourceRouter(az);
  const proxySelector = await FunctionSelector.fromSignature('call_ethereum(u32,[Field;17])');
  const resolved: AztecCall[] = [];
  for (const call of calls) {
    if (call.chain === 'aztec') {
      resolved.push(call);
      continue;
    }
    const proxy: AztecAddress = (await router.methods.proxy_for(BigInt(call.to)).simulate({ from: az.operator })).result;
    if (BigInt(proxy.toString()) === 0n) throw Error(`No Aztec proxy for ${call.to}. Run ./eez register ${call.to} first`);
    const { selector, args } = callFields(call.data);
    resolved.push({ to: proxy.toString(), data: concatHex([toHex(proxySelector.value, { size: 4 }),
      ...[selector, ...args].map(arg => toHex(arg, { size: 32 }))]) });
  }
  const fields = resolved.map(call => noirFields(call.data));
  const targets = resolved.map(call => AztecAddress.fromStringUnsafe(call.to));
  const padded = [...fields, ...Array.from({ length: maxCalls - fields.length }, () => [] as bigint[])];
  // Commit to the resolved targets and calldata, not the JSON spelling or reply table.
  const request = { to: router.address.toString(), data: encodeAbiParameters(
    parseAbiParameters('string, (bytes32 to, bytes data)[]'), ['aztec-call-list-v1', resolved],
  ) };
  return composeAztecRequest(az, request, operation, sender, async () => ({ router,
    run: (id, table) => router.methods.compose_batch(BigInt(id), calls.length,
      [...targets, ...Array(maxCalls - targets.length).fill(AztecAddress.ZERO)], padded.map(row => row.length),
      padded.map(row => [...row, ...Array(65 - row.length).fill(0n)]), ...table),
  }));
}

async function composeAztecRequest(az: AztecSession, request: AztecCall, operation: Hex | undefined, requestedSender: Hex | undefined,
  prepare: () => Promise<{ router: Awaited<ReturnType<typeof sourceRouter>>; run: BuildCall }>) {
  const id = operationId(operation);
  const sender = resolveRequestedSender(az, false, requestedSender);
  const from = az.account(sender);
  const bound = { ...request, data: bindAztecSender(request.data, from.equals(az.user) ? undefined : sender) };
  const existing = await existingOperation(az, id, bound, operation !== undefined, from.toString());
  if (existing.receipt) return existing.receipt;
  const { router, run } = await prepare();
  const build = async (legs: BatchLeg[]) => {
    const keys = await Promise.all(legs.map(({ route, isStatic }) => {
      const { selector, args } = callFields(route.data);
      return poseidon2Hash([isStatic ? 1n : 0n, BigInt(route.noirApp), BigInt(route.evmApp), selector, ...args]);
    }));
    return run(id, [
      legs.length, [...keys, ...Array(maxCalls - keys.length).fill(0n)],
      [...legs.map(leg => pack(leg.route.result)), ...Array(maxCalls - legs.length).fill(pack('0x'))],
    ]);
  };

  let intent = existing.intent;
  if (!intent) {
    const legs: BatchLeg[] = [];
    const before = await az.node.getBlock('proposed');
    const blockNumber = await ethereum().getBlockNumber({ cacheTime: 0 });
    for (;;) {
      try {
        await (await build(legs)).simulate({ from });
        break;
      } catch (error) {
        const { isStatic, ...call } = missingCall(error, id, legs.length, router.address);
        if (legs.length === maxCalls) throw Error('SourceRouter supports at most five Ethereum calls');
        const results = await quoteEthereum([...legs.map(l => ({ ...l.route, isStatic: l.isStatic })), { ...call, isStatic }], blockNumber);
        if (legs.some((leg, i) => leg.route.result !== results[i])) throw Error('Ethereum results changed during discovery');
        legs.push({ isStatic, route: { ...call, result: results[legs.length], callback: legs.length === 0 ? bound.data : '0x' } });
      }
    }
    if (!legs.length) throw Error('The Noir application made no Ethereum proxy calls');
    if (!before || !(await az.node.getBlock('proposed'))?.hash.equals(before.hash)) throw Error('Aztec state changed during discovery');
    intent = { id, request: bound, sender, outer: bound.to, calls: legs, fromEthereum: false, result: 0, failAfterReturn: false, userSignature: '0x' };
    save('intent-' + id, intent);
  }
  const tx = await build(intent.calls);
  await az.signAndSubmit(id, () => tx.send({ from, wait: 'NO_WAIT' }), from);
  return await awaitOutcome(az, id);
}
