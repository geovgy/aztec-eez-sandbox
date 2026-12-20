import type { Address, Hex } from 'viem';
import { gasAt, gasSchedule, matchesSchedule, type GasSchedule, type DeliveryGas } from './gas.ts';
import { MAX_CROSSINGS } from './limits.ts';
import { callFields, pack } from './custom-codec.ts';

// Row IDs are one-based preorder offsets. Zero represents the user's local
// transaction, not a call across chains.
export { MAX_CROSSINGS };
export type CallIdentity = {
  // The non-Ethereum endpoint on the L1 projection of a joint tree.
  rollupId?: number;
  fromEthereum: boolean;
  gas?: DeliveryGas;
  // Remaining DA (high uint32) and L2 (low uint32) at SourceRouter.resolve.
  callGas?: Hex;
  noirApp: Hex;
  evmApp: Address;
  data: Hex;
  isStatic: boolean;
};
export type CallOutcome = { result: Hex; success: boolean; aztecRevert?: Hex[] };
// Each bit identifies one caught source-chain frame among this row's
// siblings. Bits are allocated outer-first and stay set for the span.
export type UnquotedCall = CallIdentity & { parent: number; rollback: number; replayOf?: number } & Partial<CallOutcome>;
export type TreeCall = UnquotedCall & CallOutcome;
export type Probe = ({ missing: CallIdentity } | { retry: number } | CallOutcome | { done: true }) & { rollbacks?: number[] };
export type Inspect = (plan: readonly UnquotedCall[], focus: number) => Promise<Probe>;

export function children<T extends { parent: number }>(plan: readonly T[], parent: number) {
  return plan.flatMap((call, i) => call.parent === parent ? [{ call, id: i + 1 }] : []);
}

export function subtreeEnd(plan: readonly { parent: number }[], id: number) {
  let i = id;
  while (i < plan.length && plan[i].parent >= id) ++i;
  return i;
}

export function staticRoot(plan: readonly UnquotedCall[], id: number) {
  while (plan[id - 1].parent && plan[plan[id - 1].parent - 1].isStatic) id = plan[id - 1].parent;
  return id;
}

// Static reads share a lookup window until a successful mutable sibling
// changes it. A rolled-back write drops out, and a replay keeps its physical
// row ID because that is the position the router will record.
export function staticReplyWindows(plan: readonly UnquotedCall[]) {
  const windows = new Map<number, { afterWrite: number; candidates: number[] }>();
  const groups = new Map<string, number[]>();
  plan.forEach((call, i) => {
    if (!call.isStatic || call.fromEthereum) return;
    let afterWrite = 0;
    for (let j = 0; j < i; ++j) {
      const prior = plan[j];
      if (prior.parent === call.parent && !prior.isStatic && prior.success &&
          (prior.rollback & call.rollback) === prior.rollback) afterWrite = prior.replayOf ?? j + 1;
    }
    const key = [call.parent, afterWrite, call.noirApp, call.evmApp, call.data, call.callGas ?? '0x0'].join('/').toLowerCase();
    const candidates = groups.get(key) ?? [];
    if (call.replayOf === undefined) candidates.push(i + 1);
    groups.set(key, candidates);
    windows.set(i + 1, { afterWrite, candidates });
  });
  return windows;
}

// Canonicalize the local VM's frame IDs into bits for the crossed calls.
// Frames with exactly the same affected siblings need only one checkpoint.
export function rollbackMasks(paths: readonly number[][], mutable: readonly boolean[]) {
  const ranges = new Map<number, { start: number; end: number }>();
  paths.forEach((path, i) => {
    for (const frame of path) {
      const range = ranges.get(frame);
      if (range) range.end = i;
      else ranges.set(frame, { start: i, end: i });
    }
  });
  const masks = paths.map(() => 0);
  const seen = new Set<string>();
  for (const { start, end } of ranges.values()) {
    if (!mutable.slice(start, end + 1).some(Boolean)) continue;
    const key = start + '/' + end;
    if (seen.has(key)) continue;
    if (seen.size >= 31) throw Error('Too many EEZ rollback frames');
    const bit = 1 << seen.size;
    seen.add(key);
    for (let i = start; i <= end; ++i) masks[i] |= bit;
  }
  return masks;
}

export function discardsAztecLogs(plan: readonly UnquotedCall[], index: number) {
  if (plan[index].rollback) return true;
  for (let parent = plan[index].parent; parent; parent = plan[parent - 1].parent) {
    const ancestor = plan[parent - 1];
    if (ancestor.rollback || (!ancestor.isStatic && ancestor.success === false)) return true;
  }
  return false;
}

// Only keep rollback spans that exited before an unanswered crossing.
// Replaying with the final reply reveals the true enclosing frame outcome.
export function applyRollbacks(calls: { parent: number; rollback: number }[], focus: number, probe: Probe) {
  const siblings = children(calls, focus);
  const next = probe.rollbacks?.[siblings.length] ?? 0;
  if (probe.rollbacks) {
    const open = 'missing' in probe ? next : 0;
    siblings.forEach(({ call }, i) => { call.rollback = (probe.rollbacks?.[i] ?? 0) & ~open; });
  }
  return next;
}

// A retry repeats an already discovered subtree. Its source must have
// restored the earlier lookup position, or selected a static candidate.
export function retryRows<T extends { parent: number; rollback: number; isStatic: boolean } & Partial<CallOutcome>>(
  calls: readonly T[], focus: number, retry: number, rollback: number,
) {
  const source = calls[retry - 1];
  if (!source || source.parent !== focus || source.result === undefined ||
      (!source.isStatic && source.success !== false && (source.rollback & ~rollback) === 0)) {
    throw Error('Invalid EEZ retry after source rollback');
  }
  const replay = calls.slice(retry - 1, subtreeEnd(calls, retry));
  if (calls.length + replay.length > MAX_CROSSINGS) throw Error('EEZ retry exceeds the crossing limit');
  return replay;
}

export async function discoverTree(fromEthereum: boolean, evm: Inspect, aztec: Inspect, budget?: Partial<GasSchedule>) {
  const schedule = gasSchedule(budget);
  const calls: UnquotedCall[] = [];
  async function visit(focus: number, onEthereum: boolean): Promise<void> {
    for (;;) {
      const probe = await (onEthereum ? evm : aztec)(calls, focus);
      const rollback = applyRollbacks(calls, focus, probe);
      if ('done' in probe) {
        if (focus !== 0) throw Error('Discovery did not complete the selected crossing');
        return;
      }
      if ('result' in probe) {
        if (focus === 0) throw Error('Unexpected result for the outer transaction');
        pack(probe.result);
        const { rollbacks: _, ...outcome } = probe;
        Object.assign(calls[focus - 1], outcome);
        return;
      }
      if ('retry' in probe) {
        const replay = retryRows(calls, focus, probe.retry, rollback);
        if (replay[0].fromEthereum !== onEthereum) throw Error('Invalid EEZ retry direction');
        const offset = calls.length + 1 - probe.retry;
        calls.push(...replay.map((call, i) => {
          let replayOf: number | undefined = call.replayOf ?? probe.retry + i;
          // An Ethereum retry only reuses the fork quote. Each delivery to
          // Aztec still has its own row, including remapped inner AVM retries.
          if (onEthereum) replayOf = call.replayOf === undefined ? undefined : call.replayOf + offset;
          return { ...call, replayOf, parent: i ? call.parent + offset : focus, rollback: i ? call.rollback : rollback };
        }));
        continue;
      }
      if (calls.length === MAX_CROSSINGS) throw Error(`EEZ call tree exceeds ${MAX_CROSSINGS} crossings`);
      if (probe.missing.fromEthereum !== onEthereum ||
          (focus > 0 && calls[focus - 1].isStatic && !probe.missing.isStatic)) {
        throw Error('Invalid direction or mutable call under a static EEZ frame');
      }
      callFields(probe.missing.data);
      calls.push({ ...probe.missing, gas: gasAt(schedule, calls, focus), parent: focus, rollback: 0 });
      await visit(calls.length, !onEthereum);
    }
  }
  await visit(0, fromEthereum);
  if (!calls.length) throw Error('The application made no EEZ proxy calls. Use the local chain RPC for this transaction');
  if (!matchesSchedule(schedule, calls)) {
    throw Error('Gas schedule has unused overrides or changes a reused EEZ reply');
  }
  return calls as TreeCall[];
}
