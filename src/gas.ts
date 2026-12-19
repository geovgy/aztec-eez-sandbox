import { MAX_CROSSINGS } from './limits.ts';

// A request sets per-delivery ceilings. A zero in either AVM dimension
// independently forwards all available gas. Delivery ceilings never stand
// in for an observation of remaining gas at the source.
export type DeliveryGas = { ethereum: number; aztecL2: number; aztecDa: number };
export const uncapped: DeliveryGas = { ethereum: 0, aztecL2: 0, aztecDa: 0 };

export function deliveryGas(input?: unknown): DeliveryGas {
  if (input === undefined) return { ...uncapped };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected a gas object');
  const gas = { ...uncapped };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(gas, key)) throw Error('Unknown delivery gas dimension: ' + key);
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw Error(key + ' gas must be a uint32');
    gas[key as keyof DeliveryGas] = value;
  }
  return gas;
}

// Keep the original request identity for default budgets, including explicit zeros.
export function gasOptions(input?: unknown) {
  const gas = deliveryGas(input);
  return Object.values(gas).some(Boolean) ? { gas } : {};
}

export function sameGas(a: DeliveryGas, b: DeliveryGas) {
  return a.ethereum === b.ethereum && a.aztecL2 === b.aztecL2 && a.aztecDa === b.aztecDa;
}

// Depth and preorder call numbers start at one. Resolve the schedule before
// projecting onto each chain. Each delivery carries only its concrete caps.
type Overrides = Record<number, Partial<DeliveryGas>>;
export type GasSchedule = DeliveryGas & { identity?: 'observed'; byDepth?: Overrides; byCall?: Overrides };
type Row = { parent: number | bigint };

export function gasSchedule(input?: unknown): GasSchedule {
  if (input === undefined) return { ...uncapped };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected a gas object');
  const { identity, byDepth, byCall, ...defaults } = input as Record<string, unknown>;
  const gas: GasSchedule = deliveryGas(defaults);
  if (identity !== undefined && identity !== 'observed') throw Error('Expected gas.identity to be observed or omitted');
  if (identity === 'observed') gas.identity = identity;
  for (const [kind, table] of [['byDepth', byDepth], ['byCall', byCall]] as const) {
    if (table === undefined) continue;
    if (!table || typeof table !== 'object' || Array.isArray(table)) throw Error('Expected a gas.' + kind + ' object');
    const overrides: Overrides = {};
    for (const [key, limits] of Object.entries(table)) {
      const index = Number(key);
      if (String(index) !== key || !Number.isInteger(index) || index < 1 || index > MAX_CROSSINGS) {
        throw Error('Invalid gas.' + kind + ' index ' + key);
      }
      const checked = deliveryGas(limits);
      if (!limits || !Object.keys(limits).length) throw Error('Empty gas override at ' + kind + '.' + key);
      overrides[index] = Object.fromEntries(Object.keys(limits).map(k => [k, checked[k as keyof DeliveryGas]]));
    }
    if (Object.keys(overrides).length) gas[kind] = overrides;
  }
  return gas;
}

export function treeGasOptions(input?: unknown) {
  const gas = gasSchedule(input);
  return Object.values(gas).some(Boolean) ? { gas } : {};
}

function depth(rows: readonly Row[], parent: number | bigint, index: number) {
  let d = 1;
  while (parent) {
    const p = Number(parent);
    if (!Number.isSafeInteger(p) || p < 1 || p >= index || !rows[p - 1]) throw Error('Invalid gas schedule parent');
    index = p;
    parent = rows[p - 1].parent;
    ++d;
  }
  return d;
}

export function gasAt(schedule: GasSchedule, rows: readonly Row[], parent: Row['parent'], index = rows.length + 1): DeliveryGas {
  const { identity: _, byCall, byDepth, ...base } = schedule;
  return { ...base, ...byDepth?.[depth(rows, parent, index)], ...byCall?.[index] };
}

// A typo or a divergent dynamic branch must not leave an override unused.
// Cold recovery compares against the materialized schedule in the mined rows.
export function matchesSchedule(input: unknown, rows: readonly (Row & { gas?: DeliveryGas })[]) {
  const schedule = gasSchedule(input);
  let maxDepth = 0;
  for (const [i, row] of rows.entries()) {
    maxDepth = Math.max(maxDepth, depth(rows, row.parent, i + 1));
    if (!row.gas || !sameGas(row.gas, gasAt(schedule, rows, row.parent, i + 1))) return false;
  }
  return !Object.keys(schedule.byDepth ?? {}).some(k => Number(k) > maxDepth) &&
    !Object.keys(schedule.byCall ?? {}).some(k => Number(k) > rows.length);
}

// Check the mined or journaled policy as well as caps. The gas sample is
// only a key on the Aztec source, never on an Ethereum-originating edge.
export function matchesTreeGas(input: unknown, rows: readonly (Row & {
  gas?: DeliveryGas; fromEthereum: boolean; callGas?: string | bigint;
})[]) {
  const observed = gasSchedule(input).identity === 'observed';
  return matchesSchedule(input, rows) && (!observed || rows.some(c => !c.fromEthereum)) && rows.every(c => {
    const sample = BigInt(c.callGas ?? 0);
    return observed && !c.fromEthereum ? sample > 0n && sample < 1n << 64n : sample === 0n;
  });
}
