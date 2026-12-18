// A missing table row is returned as structured AVM revert data during
// simulation. The wallet enqueues the preparation, direct application calls
// and final table check in the same Aztec transaction.
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { FunctionCall, FunctionSelector, FunctionType } from '@aztec-labs/stdlib/abi';
import { ExecutionPayload } from '@aztec-labs/stdlib/tx';
import { type Hex, concatHex, encodeAbiParameters, getAddress, parseAbiParameters, toHex } from 'viem';
import { type AztecSession, checkpointWait } from './aztec.ts';
import { operationId, requireDiscovery, resolveRequestedSender } from './custom.ts';
import { callFields, hexBytes, noirAddress } from './custom-codec.ts';
import { ethereum } from './ethereum.ts';
import { treeGasOptions, type GasSchedule } from './gas.ts';
import { discoverTree } from './call-tree.ts';
import { withEthereumReplay } from './discovery.ts';
import { awaitOutcome, existingOperation } from './operations.ts';
import { bindAztecSender } from './settled-request.ts';
import { read, save } from './state.ts';
import { aztecTree, loadArtifact, sourceRouter } from './replies.ts';

export async function registerEthereumProxy(az: AztecSession, address: string) {
  requireDiscovery();
  const evmApp = getAddress(address);
  if (!await ethereum().getCode({ address: evmApp })) throw Error('No Ethereum contract at ' + evmApp);
  const router = await sourceRouter(az, true);
  const target = BigInt(evmApp);
  const current = (await router.methods.proxy_for(target).simulate({ from: az.operator })).result;
  if (BigInt(current.toString())) return { evmApp, proxy: current.toString(), router: router.address.toString() };
  const deploy = Contract.deploy(az.wallet, loadArtifact('ethereum-proxy/target/ethereum_proxy-EthereumProxy.json'), [router.address, target], 'constructor', {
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

function noirFields(data: Hex) {
  const args = data.slice(10);
  if (data.length < 10 || args.length % 64 || args.length > 64 * 64) {
    throw Error('Expected a four-byte Noir selector followed by up to 64 serialized fields');
  }
  return [BigInt(data.slice(0, 10)), ...Array.from({ length: args.length / 64 },
    (_, i) => field('0x' + args.slice(64 * i, 64 * (i + 1))))];
}

type AztecCall = { to: Hex; data: Hex };

function requireDirectAztec() {
  if (!(read('network').customProtocolVersion >= 18)) {
    throw Error('Composition requires a version 18 sandbox. Set EEZ_RUN_DIR to a fresh directory and run make eez-up');
  }
}

export function directCall(call: AztecCall) {
  const [selector, ...args] = noirFields(call.data);
  return FunctionCall.from({ name: call.data.slice(0, 10), to: AztecAddress.fromStringUnsafe(call.to),
    selector: FunctionSelector.fromField(new Fr(selector)), type: FunctionType.PUBLIC,
    hideMsgSender: false, isStatic: false, args: args.map(arg => new Fr(arg)) });
}

export function composeAztec(az: AztecSession, to: string, input: Hex, operation?: Hex, sender?: Hex, gas?: Partial<GasSchedule>) {
  requireDirectAztec();
  const request = { to: noirAddress(to), data: hexBytes(input, 'outer Noir calldata') };
  return composeAztecRequest(az, request, [directCall(request)], operation, sender, gas);
}

export async function composeAztecBatch(az: AztecSession, calls: (AztecCall & { chain: 'ethereum' | 'aztec' })[], operation?: Hex, sender?: Hex, gas?: Partial<GasSchedule>) {
  requireDirectAztec();
  if (!calls.length || calls.length > APP_MAX_CALLS) throw Error(`Expected one to ${APP_MAX_CALLS} calls`);
  const router = await sourceRouter(az);
  const proxySelector = await FunctionSelector.fromSignature('call_ethereum(u32,[Field;17])');
  const resolved: AztecCall[] = [];
  for (const call of calls) {
    if (call.chain === 'aztec') {
      resolved.push({ to: noirAddress(call.to), data: hexBytes(call.data, 'outer Noir calldata') });
      continue;
    }
    const proxy: AztecAddress = (await router.methods.proxy_for(BigInt(call.to)).simulate({ from: az.operator })).result;
    if (BigInt(proxy.toString()) === 0n) throw Error(`No Aztec proxy for ${call.to}. Run ./eez register ${call.to} first`);
    const { selector, args } = callFields(call.data);
    resolved.push({ to: proxy.toString(), data: concatHex([toHex(proxySelector.value, { size: 4 }),
      ...[selector, ...args].map(arg => toHex(arg, { size: 32 }))]) });
  }
  // Commit to the resolved targets and calldata, not the JSON spelling or reply table.
  const request = { to: router.address.toString(), data: encodeAbiParameters(
    parseAbiParameters('string, (bytes32 to, bytes data)[]'), ['aztec-call-list-v1', resolved],
  ) };
  return composeAztecRequest(az, request, resolved.map(directCall), operation, sender, gas);
}

async function composeAztecRequest(az: AztecSession, request: AztecCall, apps: FunctionCall[], operation?: Hex,
  requestedSender?: Hex, gas?: Partial<GasSchedule>) {
  const id = operationId(operation);
  const sender = resolveRequestedSender(az, false, requestedSender);
  const from = az.account(sender);
  const bound = { ...request, ...treeGasOptions(gas), data: bindAztecSender(request.data, from.equals(az.user) ? undefined : sender) };
  const existing = await existingOperation(az, id, bound, operation !== undefined, from.toString());
  if (existing.receipt) return existing.receipt;
  const payload = (calls: FunctionCall[]) => new ExecutionPayload(calls, [], []);
  // Two of the account's five slots are reserved for the router. For a longer
  // list, the same account entrypoint enqueues the remaining calls, keeping
  // the wallet as the sender for each public application request.
  const front = APP_MAX_CALLS - 3;
  const appPayloads = apps.length <= APP_MAX_CALLS - 2 ? [payload(apps)] : [
    payload(apps.slice(0, front)), await az.wrapAccountCalls(from, payload(apps.slice(front))),
  ];
  const tree = await aztecTree(az, id, from, appPayloads, bound.gas?.identity);
  let intent = existing.intent;
  if (!intent) {
    const before = await az.node.getBlock('proposed');
    const calls = await withEthereumReplay(undefined, undefined,
      inspect => discoverTree(false, inspect, tree.inspect, bound.gas));
    if (bound.gas?.identity === 'observed') await tree.observeGas(calls);
    if (!before || !(await az.node.getBlock('proposed'))?.hash.equals(before.hash)) throw Error('Aztec state changed during discovery');
    intent = { id, request: bound, sender, directAztecSender: from.toString(), outer: bound.to, tree: calls,
      fromEthereum: false, result: 0, failAfterReturn: false };
    save('intent-' + id, intent);
  }
  const tx = await tree.build(intent.tree);
  const fee = await tree.fee(intent.tree);
  await az.signAndSubmit(id, () => az.wallet.sendTx(tx, { from, fee, wait: 'NO_WAIT' }), from);
  return await awaitOutcome(az, id);
}
