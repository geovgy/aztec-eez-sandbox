import type { Address, Hex } from 'viem';
import { callFields, pack } from './custom-codec.ts';

// Row IDs are one-based preorder offsets. Zero represents the user's local
// transaction, not a call across chains.
export const MAX_CROSSINGS = 16;
export type CallIdentity = {
  fromEthereum: boolean;
  noirApp: Hex;
  evmApp: Address;
  data: Hex;
  isStatic: boolean;
};
export type UnquotedCall = CallIdentity & { parent: number; result?: Hex };
export type TreeCall = UnquotedCall & { result: Hex };
export type Probe = { missing: CallIdentity } | { result: Hex } | { done: true };
export type Inspect = (plan: readonly UnquotedCall[], focus: number) => Promise<Probe>;

export function children<T extends { parent: number }>(plan: readonly T[], parent: number) {
  return plan.flatMap((call, i) => call.parent === parent ? [{ call, id: i + 1 }] : []);
}

export function subtreeEnd(plan: readonly { parent: number }[], id: number) {
  let i = id;
  while (i < plan.length && plan[i].parent >= id) ++i;
  return i;
}

export async function discoverTree(fromEthereum: boolean, evm: Inspect, aztec: Inspect) {
  const calls: UnquotedCall[] = [];
  async function visit(focus: number, onEthereum: boolean): Promise<void> {
    for (;;) {
      const probe = await (onEthereum ? evm : aztec)(calls, focus);
      if ('done' in probe) {
        if (focus !== 0) throw Error('Discovery did not complete the selected crossing');
        return;
      }
      if ('result' in probe) {
        if (focus === 0) throw Error('Unexpected result for the outer transaction');
        pack(probe.result);
        calls[focus - 1].result = probe.result;
        return;
      }
      if (calls.length === MAX_CROSSINGS) throw Error(`EEZ call tree exceeds ${MAX_CROSSINGS} crossings`);
      if (probe.missing.fromEthereum !== onEthereum ||
          (focus > 0 && calls[focus - 1].isStatic && !probe.missing.isStatic)) {
        throw Error('Invalid direction or mutable call under a static EEZ frame');
      }
      callFields(probe.missing.data);
      calls.push({ ...probe.missing, parent: focus });
      await visit(calls.length, !onEthereum);
    }
  }
  await visit(0, fromEthereum);
  if (!calls.length) throw Error('The application made no EEZ proxy calls. Use the local chain RPC for this transaction');
  return calls as TreeCall[];
}
