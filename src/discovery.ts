import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startAnvil } from '@aztec-labs/ethereum/test';
import {
  type Address, type Hex, createTestClient, decodeAbiParameters, decodeFunctionData, encodeAbiParameters,
  encodeDeployData, encodeFunctionData, getAddress, http, parseAbi, parseAbiParameters, publicActions,
  toFunctionSelector, toHex, zeroHash,
} from 'viem';
import { foundry } from 'viem/chains';
import { deployer, ethereum, settlementABI } from './ethereum.ts';
import { artifact, read, root, rollupId } from './state.ts';
import { children, rollbackMasks, staticRoot, type Inspect, type UnquotedCall } from './call-tree.ts';
import type { GasSchedule } from './gas.ts';
import { virtualAddress } from './custom-codec.ts';

export type OuterCall = { to: Address; data: Hex; gas?: Partial<GasSchedule> };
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
  'function replayMutable(uint256 id) returns (bytes)',
]);
const staticReceiver = toFunctionSelector(replayABI[2]);
const mutableReplay = toFunctionSelector(replayABI[3]);
const markers = new Set([toFunctionSelector(replayABI[1]), staticReceiver]);
const rowsABI = parseAbiParameters('(uint256 parent,uint256 scope,uint256 afterWrite,address proxy,address source,address target,bool fromEthereum,bool isStatic,bool success,bool ready,uint32 rollback,uint32 deliveryGas,bytes data,bytes result)[]');

export function proxyCalls(frame: Frame, managers: Set<string>, parent?: Frame, rollback: number[] = [],
  nextFrame = { id: 0 }): {
  proxy: Address; source: Address; data: Hex; isStatic: boolean; rollback: number[]; frame: Frame;
}[] {
  if (frame.to && managers.has(frame.to.toLowerCase()) && selectors.some(s => frame.input.startsWith(s))) {
    const { functionName, args: [source, data] } = decodeFunctionData({ abi: functions, data: frame.input });
    if (!parent?.to || frame.from.toLowerCase() !== parent.to.toLowerCase() ||
        source.toLowerCase() !== parent.from.toLowerCase() || data !== parent.input ||
        !['CALL', 'STATICCALL'].includes(parent.type)) throw Error('Expected an ordinary call through an EEZ proxy');
    if (BigInt(parent.value ?? '0x0')) throw Error('EEZ calls to this Aztec network do not carry native ETH');
    return [{ proxy: getAddress(frame.from), source: getAddress(source), data, isStatic: functionName === 'staticCrossChainCall', rollback, frame }];
  }
  // The proxy and its manager are the same logical call. A revert there
  // is its own outcome, not a rollback by an enclosing application frame.
  const proxyFrame = frame.calls?.some(child => child.to && managers.has(child.to.toLowerCase()) &&
    selectors.some(selector => child.input.startsWith(selector)));
  const path = frame.error && !proxyFrame ? [...rollback, ++nextFrame.id] : rollback;
  return (frame.calls ?? []).flatMap(child => proxyCalls(child, managers, frame, path, nextFrame));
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
  if (plan[id - 1].isStatic) {
    // The EVM projection dispatches each incoming static tree separately.
    // Its driver can set a replay scope before STATICCALL, while the
    // actual static frames must not write any storage. In settlement the
    // same deliveries instead have distinct EEZ rolling-hash positions.
    const entry = staticRoot(plan, id);
    if (!plan[entry - 1].fromEthereum) return { scope: BigInt(entry), afterWrite: 0n };
  }
  while (scope && plan[scope - 1].isStatic) {
    boundary = plan[scope - 1].parent;
    if (!boundary) return { scope: 0n, afterWrite: 0n };
    scope = plan[boundary - 1].parent;
  }
  let afterWrite = boundary !== id && !plan[boundary - 1].isStatic ? boundary : 0;
  if (!afterWrite) {
    for (const sibling of children(plan, scope)) {
      if (sibling.id >= boundary) break;
      if (!sibling.call.isStatic && sibling.call.success &&
          (sibling.call.rollback & plan[boundary - 1].rollback) === sibling.call.rollback) {
        // The replay contract sets lastWrite to the row it actually
        // matched. Reusing a rolled-back sibling leaves that physical ID.
        const prior = sibling.call.replayOf;
        afterWrite = prior && plan[prior - 1].parent === scope ? prior : sibling.id;
      }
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
  use: (inspect: Inspect) => Promise<T>, routes?: readonly { id: number; settlement: Address }[]) {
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
    const installed = new Map<string, Address>();
    const localId = Number(rollupId());
    const proxyFor = async (noir: Hex, id = localId) => {
      const key = id + '/' + noir;
      const existing = installed.get(key);
      if (existing) return existing;
      const proxy = await fork.readContract({ address: d.registry, abi: artifact('EEZ').abi,
        functionName: 'computeCrossChainProxyAddress', args: [virtualAddress(noir), BigInt(id)] });
      await fork.setCode({ address: proxy, bytecode: code });
      installed.set(key, proxy);
      return proxy;
    };
    const inspect: Inspect = async (plan, focus) => {
      const rows = await Promise.all(plan.map(async (call, i) => ({
        ...call, parent: BigInt(call.parent), deliveryGas: call.gas?.ethereum ?? 0,
        ...(call.fromEthereum ? replayPosition(plan, i + 1) : { scope: 0n, afterWrite: 0n }),
        proxy: await proxyFor(call.noirApp, call.rollupId), source: call.evmApp, target: call.evmApp,
        result: call.result ?? '0x',
        success: call.success ?? true,
        ready: call.result !== undefined,
      })));
      await fork.setCode({ address: table, bytecode: encodeAbiParameters(rowsABI, [rows]) });
      const trace: Frame = await fork.transport.request({ method: 'debug_traceCall', params: [
        { gas: toHex(!outer && read('network').highGas ? 50_000_000n : 16_777_216n),
          from: sender ?? deployer.address, ...(outer ? { to: outer.to, data: outer.data } : {
          to: manager, data: encodeFunctionData({ abi: replayABI, functionName: 'replayAztecOrigin' }),
        }) }, 'latest', { tracer: 'callTracer' },
      ] });
      const failedPreflight = (f: Frame): boolean =>
        !!(f.error && f.to?.toLowerCase() === d.registry.toLowerCase() &&
          f.input.startsWith(toFunctionSelector('checkDelivery(uint64,uint256)'))) ||
        (f.calls ?? []).some(failedPreflight);
      if (failedPreflight(trace)) throw Error('Insufficient Ethereum gas for the requested delivery cap');
      const destinationOf = (frame: Frame, id: number) => frame.calls?.find(child =>
        child.to?.toLowerCase() === rows[id - 1].proxy.toLowerCase())?.calls?.find(child =>
        child.to?.toLowerCase() === rows[id - 1].target.toLowerCase());
      function receiverFor(id: number): Frame | undefined {
        const row = rows[id - 1];
        const parent = Number(row.parent);
        if (!row.isStatic || !parent || !rows[parent - 1].isStatic) return findReceiver(trace, manager, id);
        const ancestor = Number(rows[parent - 1].parent);
        const local = ancestor ? receiverFor(ancestor) : trace;
        const app = local && (ancestor ? destinationOf(local, ancestor) : local);
        if (!app) return;
        const position = children(plan, ancestor).findIndex(item => item.id === parent);
        const source = proxyCalls({ ...app, error: undefined }, managers)[position]?.frame;
        // A read can select an earlier candidate again. Quote its actual
        // callback at this occurrence, without bypassing live-state checks.
        return source?.calls?.findLast(child => {
          if (child.from.toLowerCase() !== manager.toLowerCase() || child.to?.toLowerCase() !== manager.toLowerCase() ||
              child.input.slice(0, 10) !== staticReceiver) return false;
          const candidate = rows[Number(decodeFunctionData({ abi: replayABI, data: child.input }).args![0]) - 1];
          return candidate?.proxy === row.proxy && candidate.target === row.target && candidate.data === row.data;
        });
      }
      const frame = focus ? receiverFor(focus) : trace;
      if (!frame) throw Error('Ethereum replay did not reach the selected EEZ frame');
      // Start inside the destination, not the receiver/proxy wrappers that
      // also revert when the destination does. Only a separate failed frame
      // inside the destination counts as an enclosing rollback.
      const destination = focus ? destinationOf(frame, focus) : frame;
      if (!destination) throw Error('Ethereum replay did not reach the destination contract');
      const calls = proxyCalls(focus ? { ...destination, error: undefined } : destination, managers);
      const seen = children(plan, focus);
      if (seen.some(({ id }, i) => {
        const hit = calls[i], row = rows[id - 1];
        return !hit || hit.proxy.toLowerCase() !== row.proxy.toLowerCase() ||
          hit.source.toLowerCase() !== row.source.toLowerCase() || hit.data !== row.data || hit.isStatic !== row.isStatic;
      })) throw Error('Ethereum proxy call order changed during discovery');
      const next = calls[seen.length];
      const prefix = calls.slice(0, seen.length + 1);
      const rollbacks = rollbackMasks(prefix.map(hit => hit.rollback), prefix.map(hit => !hit.isStatic));
      if (next) {
        const replay = next.frame.calls?.find(child => child.from.toLowerCase() === manager.toLowerCase() &&
          child.to?.toLowerCase() === manager.toLowerCase() &&
          child.input.slice(0, 10) === mutableReplay);
        if (replay) {
          const { args: [row] } = decodeFunctionData({ abi: [replayABI[3]], data: replay.input });
          const earlier = seen.findIndex(({ id }) => id === Number(row));
          if (earlier >= 0 && (seen[earlier].call.success === false ||
              (rollbacks[earlier] & ~rollbacks[seen.length]) !== 0)) return { retry: Number(row), rollbacks };
        }
        for (const route of routes ?? [{ id: localId, settlement: d.settlement }]) {
          const noirApp = await fork.readContract({ address: route.settlement, abi: settlementABI(),
            functionName: 'noirForProxy', args: [next.proxy] });
          if (noirApp === zeroHash) continue;
          return { missing: { fromEthereum: true, ...(routes ? { rollupId: route.id } : {}),
            noirApp, evmApp: next.source, data: next.data, isStatic: next.isStatic }, rollbacks };
        }
        throw Error('Unknown Aztec target for ' + next.proxy + '. Register its Noir address first');
      }
      if (!focus && frame.error) {
        throw Error('Outer call reverted in discovery: ' + (frame.revertReason ?? frame.error), { cause: frame.output });
      }
      for (const [i, { call }] of seen.entries()) {
        if (call.success === undefined) continue;
        const evmFrame = calls[i].frame;
        const data = evmFrame.error ? evmFrame.output ?? '0x'
          : decodeAbiParameters([{ type: 'bytes' }], evmFrame.output ?? '0x')[0];
        if (!!evmFrame.error === call.success || data !== call.result) throw Error('EEZ proxy outcome changed during discovery');
      }
      if (!focus) return { done: true, rollbacks };
      return frame.error ? { success: false, result: frame.output ?? '0x', rollbacks }
        : { success: true, result: decodeAbiParameters([{ type: 'bytes' }], frame.output ?? '0x')[0], rollbacks };
    };
    return await use(inspect);
  } finally {
    await local.stop();
  }
}
