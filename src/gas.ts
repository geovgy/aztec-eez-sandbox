// A request sets per-delivery ceilings. A zero in either AVM dimension
// independently forwards all available gas. The source lookup key stays
// gas-independent, including on retries and rejected static candidates.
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
