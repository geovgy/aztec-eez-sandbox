import { AsyncLocalStorage } from 'node:async_hooks';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { DebugLog } from '@aztec-labs/stdlib/logs';
import { CollectionLimitsConfig, PublicSimulatorConfig, type CallStackMetadata, type PublicTxResult } from '@aztec-labs/stdlib/avm';
import type { TxEffect } from '@aztec-labs/stdlib/tx';
import { children, rollbackMasks, staticReplyWindows, staticRoot, type TreeCall, type UnquotedCall } from './call-tree.ts';
import { callFields, pack } from './custom-codec.ts';
import { has, read } from './state.ts';
import { proofMode, proverId } from './proof-config.ts';

const tracing = new AsyncLocalStorage<boolean>();
export const withAvmTrace = <T>(run: () => T) => tracing.run(true, run);
const building = new AsyncLocalStorage<boolean>();
export const withBlockTrace = <T>(run: () => T) => building.run(true, run);
const marker = 'sandbox AVM call frame';

// Preserve the native simulator's frame boundaries on the existing local
// simulation RPC. This never changes transaction execution or receipt logs.
export function simulationDebugLogs(result: PublicTxResult) {
  const logs = result.logs ?? [];
  if (!tracing.getStore()) return logs;
  const frames: DebugLog[] = [];
  const visit = (frame: CallStackMetadata, parent: number) => {
    const id = frames.length + 1;
    frames.push(new DebugLog(AztecAddress.ZERO, 'trace', marker, [
      new Fr(id), new Fr(parent), frame.contractAddress, new Fr(frame.reverted ? 1 : 0),
      new Fr(frame.numNestedCalls === frame.nested.length ? 0 : 1), new Fr(frame.calldata.length),
      ...frame.calldata, ...frame.output,
    ]));
    for (const child of frame.nested) visit(child, id);
  };
  for (const frame of result.callStackMetadata) {
    if ('contractAddress' in frame) visit(frame, 0);
  }
  return [...logs, ...frames];
}

export type AvmFrame = {
  id: number;
  address: bigint;
  reverted: boolean;
  truncated: boolean;
  data: bigint[];
  output?: bigint[];
  children: AvmFrame[];
};

export function avmFrames(logs: DebugLog[]) {
  const roots: AvmFrame[] = [];
  const frames = new Map<number, AvmFrame>();
  for (const log of logs) {
    if (log.message !== marker || !log.contractAddress.equals(AztecAddress.ZERO)) continue;
    const [id, parent, address, reverted, truncated, size, ...payload] = log.fields.map(value => value.toBigInt());
    const frame = { id: Number(id), address, reverted: !!reverted, truncated: !!truncated,
      data: payload.slice(0, Number(size)), output: payload.slice(Number(size)), children: [] };
    if (parent === 0n) roots.push(frame);
    else {
      const enclosing = frames.get(Number(parent));
      if (!enclosing) throw Error('Incomplete Aztec simulation call trace');
      enclosing.children.push(frame);
    }
    frames.set(frame.id, frame);
  }
  return roots;
}

// The public function selectors for the native router ABI. Dispatch still
// uses the ordinary Aztec contracts, not a discovery-only application API.
const deliver = 0x279b5453n; // deliver_tree(u32,Field,Field,u32,[Field;17],u32,u32)
const resolve = 0xc52e0b93n; // resolve((Field),Field,u32,[Field;17],bool)
const staticCandidate = 0xa80e41bbn; // check_static_candidate(u32)
export const aztecStaticField = 21;

export function avmScope(roots: AvmFrame[], focus: number, router: bigint, inbound: bigint) {
  let local = roots;
  if (focus) {
    const find = (frames: AvmFrame[]): AvmFrame | undefined => {
      for (const frame of frames) {
        if (frame.address === inbound && frame.data[0] === deliver && frame.data[1] === BigInt(focus)) return frame;
        const found = find(frame.children);
        if (found) return found;
      }
    };
    const delivery = find(roots);
    if (!delivery) return;
    local = delivery.children;
  }
  // The scope entry point can revert while an incomplete probe bubbles
  // out. Only separate frames within that entry point can be caught.
  return outgoing(local, router);
}

function outgoing(roots: AvmFrame[], router: bigint) {
  const walk = (frame: AvmFrame, path: number[], scopeRoot = false): (AvmFrame & { path: number[] })[] => {
    if (frame.address === router && frame.data[0] === resolve) return [{ ...frame, path }];
    if (frame.truncated) throw Error('Aztec simulation trace was truncated inside an EEZ frame');
    const proxy = frame.children.some(child => child.address === router && child.data[0] === resolve);
    const next = frame.reverted && !scopeRoot && !proxy ? [...path, frame.id] : path;
    return frame.children.flatMap(child => walk(child, next));
  };
  return roots.flatMap(frame => walk(frame, [], true));
}

export function matchesAztecCall(call: UnquotedCall, data?: bigint[]) {
  const { selector, args } = callFields(call.data);
  return !!data && data[1] === BigInt(call.noirApp) && data[2] === BigInt(call.evmApp) && data[3] === selector &&
    args.every((arg, i) => arg === data[i + 4]) && data[aztecStaticField] === BigInt(call.isStatic);
}

type TraceIntent = { tree: TreeCall[]; fromEthereum: boolean };
const verified = new WeakMap<TxEffect, string>();

function candidateIntent(hash: string): TraceIntent | undefined {
  if (!building.getStore()) return;
  const row = ['direct-aztec-', 'composed-inbound-'].map(prefix => prefix + hash).find(key => has(key));
  const id = row && read(row).id;
  if (!id || !has('intent-' + id)) return;
  const intent = read('intent-' + id) as TraceIntent;
  if (intent.tree?.length) return intent;
}

export function candidateTraceConfig(hash: string, config: PublicSimulatorConfig) {
  // A proving sequencer also needs AVM hints for ordinary txs such as
  // deployments. Use the same prover id in the VM and recursive circuits.
  if (building.getStore() && proofMode() !== 'mock') {
    config = PublicSimulatorConfig.from({ ...config, proverId: proverId.toField(),
      collectHints: true, collectPublicInputs: true });
  }
  if (!candidateIntent(hash)) return config;
  return PublicSimulatorConfig.from({ ...config, collectCallMetadata: true,
    collectionLimits: CollectionLimitsConfig.from({ ...config.collectionLimits,
      maxCallStackDepth: 80, maxCallStackItems: 512, maxCalldataSizeInFields: 1024 }) });
}

const equal = (left: readonly bigint[], right?: readonly bigint[]) =>
  left.length === right?.length && left.every((value, i) => value === right[i]);

export function verifyAztecTrace(tree: readonly TreeCall[], fromEthereum: boolean, trace: AvmFrame[], settling = false) {
  const router = BigInt(read('source-router').router);
  const inbound = BigInt(read('deployment').inboundRouter);
  const windows = staticReplyWindows(tree);
  const isCandidate = (frame: AvmFrame) => frame.address === router && frame.data[0] === staticCandidate;
  const deliveries: { frame: AvmFrame; candidate?: number }[] = [];
  const walk = (frame: AvmFrame, candidate?: number, checking = true) => {
    if (frame.truncated) throw Error('Incomplete Aztec execution trace');
    if (isCandidate(frame)) {
      if (frame.reverted || frame.output?.length !== 1 || ![0n, 1n].includes(frame.output[0])) {
        throw Error('Invalid Aztec static candidate trace');
      }
      candidate = Number(frame.data[1]);
      checking &&= frame.output[0] === 1n;
    }
    if (frame.address === inbound && frame.data[0] === deliver) {
      // Include rejected candidate attempts in the budget check.
      const gas = tree[Number(frame.data[1]) - 1]?.gas;
      if (frame.data[22] !== BigInt(gas?.aztecL2 ?? 0) || frame.data[23] !== BigInt(gas?.aztecDa ?? 0)) {
        throw Error('Aztec delivery gas changed');
      }
      if (checking) deliveries.push({ frame, candidate });
    }
    frame.children.forEach(child => walk(child, candidate, checking));
  };
  trace.forEach(frame => walk(frame));
  const parents = tree.flatMap((call, i) => call.fromEthereum ? [i + 1] : []);
  if (deliveries.length !== parents.length) throw Error('Aztec execution changed the number of quoted deliveries');
  const frames = new Map<number, AvmFrame>();
  for (const [i, id] of parents.entries()) {
    const call = tree[id - 1];
    const { frame, candidate } = deliveries[i];
    frames.set(id, frame);
    const { selector, args } = callFields(call.data);
    const outcome = call.aztecRevert?.map(BigInt) ?? pack(call.result);
    let physical = call.replayOf ?? id;
    if (candidate !== undefined) {
      if (!call.isStatic) throw Error('A static candidate executed a mutable Aztec delivery');
      const root = staticRoot(tree, physical);
      if (!windows.get(root)?.candidates.includes(candidate)) throw Error('Wrong Aztec static candidate window');
      physical = candidate + physical - root;
    }
    if (frame.reverted === call.success || !equal([deliver, BigInt(physical), BigInt(call.noirApp),
      BigInt(call.evmApp), selector, ...args, BigInt(call.gas?.aztecL2 ?? 0), BigInt(call.gas?.aztecDa ?? 0)], frame.data) || !equal(outcome, frame.output)) {
      throw Error('Aztec delivery or outcome changed at EEZ row ' + id);
    }
  }
  if (!fromEthereum) parents.unshift(0);
  for (const parent of parents) {
    const expected = children(tree, parent);
    const physicalParent = parent ? Number(frames.get(parent)!.data[1]) : 0;
    const physicalSiblings = children(tree, physicalParent);
    const observed = outgoing(parent ? frames.get(parent)!.children : trace, router);
    if (observed.length !== expected.length) throw Error('Aztec execution changed its EEZ calls in scope ' + parent);
    const masks = rollbackMasks(observed.map(hit => hit.path), observed.map(hit => hit.data[aztecStaticField] === 0n));
    expected.forEach(({ call, id }, i) => {
      const hit = observed[i];
      const selected = Number(hit.output?.[18]);
      if (hit.output?.[19] !== BigInt(call.callGas ?? 0)) {
        throw Error('Aztec outgoing lookup gas changed at EEZ row ' + id);
      }
      const physical = call.replayOf ?? id;
      const options = windows.get(physical)?.candidates ?? [];
      const attempts = hit.children.filter(isCandidate);
      const search = call.isStatic && staticRoot(tree, physical) === physical;
      if (search && ((settling && options.length > 1) || attempts.length)) {
        if (!attempts.length || attempts.some((attempt, n) => Number(attempt.data[1]) !== options[n] ||
            attempt.output?.[0] !== BigInt(n === attempts.length - 1)) || Number(attempts.at(-1)!.data[1]) !== selected) {
          throw Error('Aztec static candidates were not checked in lookup order at EEZ row ' + id);
        }
      } else if (attempts.length) throw Error('Unexpected Aztec static candidate search at EEZ row ' + id);
      if (hit.reverted || !matchesAztecCall(call, hit.data) || masks[i] !== call.rollback ||
          !equal([BigInt(call.success), ...pack(call.result)], hit.output?.slice(0, 18)) ||
          (selected !== physical && (!call.isStatic || !physicalSiblings.some(row =>
            (row.call.replayOf ?? row.id) === selected && matchesAztecCall(row.call, hit.data))))) {
        throw Error('Aztec proxy call or outcome changed at EEZ row ' + id);
      }
    });
  }
}

// Tie the verdict to the actual processed effect carried into this
// checkpoint. RPC simulations and other candidates create different objects.
export function recordCandidateTrace(effect: TxEffect, result: PublicTxResult) {
  const intent = candidateIntent(effect.txHash.toString());
  if (!intent || !result.revertCode.isOK()) return;
  let seq = 0;
  const convert = (frame: CallStackMetadata): AvmFrame => ({
    id: ++seq, address: frame.contractAddress.toBigInt(), reverted: frame.reverted,
    truncated: frame.numNestedCalls !== frame.nested.length, data: frame.calldata.map(value => value.toBigInt()),
    output: frame.output.map(value => value.toBigInt()),
    children: frame.nested.map(convert),
  });
  try {
    const trace = result.callStackMetadata.flatMap(frame => 'contractAddress' in frame ? [convert(frame)] : []);
    verifyAztecTrace(intent.tree, intent.fromEthereum, trace, true);
    verified.set(effect, JSON.stringify(intent.tree));
  } catch (error) {
    if (process.env.EEZ_DEBUG_TREE) console.error('Rejected Aztec candidate trace', error);
  }
}

export function verifiedCandidateTrace(effect: TxEffect, tree: readonly TreeCall[]) {
  return verified.get(effect) === JSON.stringify(tree);
}
