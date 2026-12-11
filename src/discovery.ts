import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startAnvil } from '@aztec-labs/ethereum/test';
import {
  type Address, type Hex, createTestClient, decodeAbiParameters, decodeFunctionData, encodeAbiParameters,
  encodeDeployData, encodeFunctionData, getAddress, http, parseAbi, parseAbiParameters, publicActions,
  toFunctionSelector, zeroHash,
} from 'viem';
import { foundry } from 'viem/chains';
import { deployer, ethereum, settlementABI } from './ethereum.ts';
import { artifact, read, root } from './state.ts';
import { children, type Inspect, type UnquotedCall } from './call-tree.ts';
import { virtualAddress } from './custom-codec.ts';

export type OuterCall = { to: Address; data: Hex };
export type Frame = { from: Address; to?: Address; type: string; input: Hex; output?: Hex; value?: Hex; calls?: Frame[]; error?: string; revertReason?: string };
const functions = parseAbi([
  'function executeCrossChainCall(address source, bytes data) returns (bytes)',
  'function staticCrossChainCall(address source, bytes data) view returns (bytes)',
]);
const selectors = functions.map(fn => toFunctionSelector(fn));
const replayABI = parseAbi([
  'function replayAztecOrigin()',
  'function receiveCall(uint256 id) returns (bytes)',
  'function receiveStatic(uint256 id) view returns (bytes)',
]);
const markers = new Set(replayABI.slice(1).map(fn => toFunctionSelector(fn)));
const rowsABI = parseAbiParameters('(uint256 parent,uint256 scope,uint256 afterWrite,address proxy,address source,address target,bool fromEthereum,bool isStatic,bytes data,bytes result)[]');

export function proxyCalls(frame: Frame, managers: Set<string>, parent?: Frame, reverted = false): {
  proxy: Address; source: Address; data: Hex; isStatic: boolean; reverted: boolean; frame: Frame;
}[] {
  const failed = reverted || !!frame.error;
  if (frame.to && managers.has(frame.to.toLowerCase()) && selectors.some(s => frame.input.startsWith(s))) {
    const { functionName, args: [source, data] } = decodeFunctionData({ abi: functions, data: frame.input });
    if (!parent?.to || frame.from.toLowerCase() !== parent.to.toLowerCase() ||
        source.toLowerCase() !== parent.from.toLowerCase() || data !== parent.input ||
        !['CALL', 'STATICCALL'].includes(parent.type)) throw Error('Expected an ordinary call through an EEZ proxy');
    if (BigInt(parent.value ?? '0x0')) throw Error('EEZ calls to this Aztec network do not carry native ETH');
    return [{ proxy: getAddress(frame.from), source: getAddress(source), data, isStatic: functionName === 'staticCrossChainCall', reverted: failed, frame }];
  }
  return (frame.calls ?? []).flatMap(child => proxyCalls(child, managers, frame, failed));
}

function compiled(name: string) {
  return JSON.parse(readFileSync(join(root, 'out', name + '.sol', name + '.json'), 'utf8'));
}

// A static subtree cannot write the replay cursor. Its rows share the last
// mutable frame and position. Static candidates at that position are keyed
// by the actual authenticated caller and calldata.
function replayPosition(plan: readonly UnquotedCall[], id: number) {
  let boundary = id;
  let scope = plan[id - 1].parent;
  while (scope && plan[scope - 1].isStatic) {
    boundary = plan[scope - 1].parent;
    if (!boundary) return { scope: 0n, afterWrite: 0n };
    scope = plan[boundary - 1].parent;
  }
  let afterWrite = boundary !== id && !plan[boundary - 1].isStatic ? boundary : 0;
  if (!afterWrite) {
    for (const sibling of children(plan, scope)) {
      if (sibling.id >= boundary) break;
      if (!sibling.call.isStatic) afterWrite = sibling.id;
    }
  }
  return { scope: BigInt(scope), afterWrite: BigInt(afterWrite) };
}

function findReceiver(frame: Frame, manager: Address, id: number): Frame | undefined {
  if (frame.from.toLowerCase() === manager.toLowerCase() && frame.to?.toLowerCase() === manager.toLowerCase() &&
      markers.has(frame.input.slice(0, 10) as Hex) &&
      decodeFunctionData({ abi: replayABI, data: frame.input }).args?.[0] === BigInt(id)) return frame;
  for (const child of frame.calls ?? []) {
    const hit = findReceiver(child, manager, id);
    if (hit) return hit;
  }
}

export async function withEthereumReplay<T>(outer: OuterCall | undefined, sender: Address | undefined,
  use: (inspect: Inspect) => Promise<T>) {
  const rpc = ethereum();
  const d = read('deployment');
  const block = await rpc.getBlock();
  const local = await startAnvil({ port: 0 });
  try {
    const fork = createTestClient({ mode: 'anvil', chain: foundry, transport: http(local.rpcUrl) }).extend(publicActions);
    await fork.reset({ jsonRpcUrl: read('network').l1, blockNumber: block.number });
    const manager = getAddress('0x' + randomBytes(20).toString('hex'));
    const table = getAddress('0x' + randomBytes(20).toString('hex'));
    const code = (await fork.call({ account: manager, data: compiled('CrossChainProxy').bytecode.object })).data;
    const shim = compiled('LocalDiscovery');
    const router = (await fork.call({ data: encodeDeployData({
      abi: shim.abi, bytecode: shim.bytecode.object, args: [table, d.registry],
    }) })).data;
    if (!code || !router) throw Error('Could not initialize EEZ discovery fork');
    await fork.setCode({ address: manager, bytecode: router });
    const managers = new Set([manager.toLowerCase(), d.registry.toLowerCase()]);
    const installed = new Map<Hex, Address>();
    const proxyFor = async (noir: Hex) => {
      const existing = installed.get(noir);
      if (existing) return existing;
      const proxy = await fork.readContract({ address: d.registry, abi: artifact('EEZ').abi,
        functionName: 'computeCrossChainProxyAddress', args: [virtualAddress(noir), 1n] });
      await fork.setCode({ address: proxy, bytecode: code });
      installed.set(noir, proxy);
      return proxy;
    };
    const inspect: Inspect = async (plan, focus) => {
      const rows = await Promise.all(plan.map(async (call, i) => ({
        ...call, parent: BigInt(call.parent),
        ...(call.fromEthereum ? replayPosition(plan, i + 1) : { scope: 0n, afterWrite: 0n }),
        proxy: await proxyFor(call.noirApp), source: call.evmApp, target: call.evmApp,
        result: call.result ?? '0x',
      })));
      await fork.setCode({ address: table, bytecode: encodeAbiParameters(rowsABI, [rows]) });
      const trace: Frame = await fork.transport.request({ method: 'debug_traceCall', params: [
        { from: sender ?? deployer.address, ...(outer ?? {
          to: manager, data: encodeFunctionData({ abi: replayABI, functionName: 'replayAztecOrigin' }),
        }) }, 'latest', { tracer: 'callTracer' },
      ] });
      const frame = focus ? findReceiver(trace, manager, focus) : trace;
      if (!frame) throw Error('Ethereum replay did not reach the selected EEZ frame');
      const calls = proxyCalls(frame, managers);
      const seen = children(plan, focus);
      if (seen.some(({ id }, i) => {
        const hit = calls[i], row = rows[id - 1];
        return !hit || hit.proxy.toLowerCase() !== row.proxy.toLowerCase() ||
          hit.source.toLowerCase() !== row.source.toLowerCase() || hit.data !== row.data || hit.isStatic !== row.isStatic;
      })) throw Error('Ethereum proxy call order changed during discovery');
      const next = calls[seen.length];
      if (next) {
        const noirApp = await fork.readContract({ address: d.settlement, abi: settlementABI(),
          functionName: 'noirForProxy', args: [next.proxy] });
        if (noirApp === zeroHash) throw Error('Unknown Aztec target for ' + next.proxy + '. Register its Noir address first');
        return { missing: { fromEthereum: true, noirApp, evmApp: next.source, data: next.data, isStatic: next.isStatic } };
      }
      if (frame.error) throw Error((focus ? 'Ethereum destination' : 'Outer call') + ' reverted in discovery: ' + (frame.revertReason ?? frame.error));
      if (calls.some(hit => hit.reverted)) throw Error('The sandbox cannot settle a proxy call inside a reverted frame');
      return focus ? { result: decodeAbiParameters([{ type: 'bytes' }], frame.output ?? '0x')[0] } : { done: true };
    };
    return await use(inspect);
  } finally {
    await local.stop();
  }
}
