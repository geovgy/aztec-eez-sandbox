import { decodeAbiParameters, decodeFunctionData, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem';
import type { DeliveryGas } from './gas.ts';
import { rollbackMasks } from './call-tree.ts';
import { proxyCalls, type Frame } from './discovery.ts';
import { virtualAddress } from './custom-codec.ts';
import { ethereum } from './ethereum.ts';
import { artifact, rollupId } from './state.ts';

type Row = {
  rollupId?: number;
  parent: bigint;
  fromEthereum: boolean;
  noirApp: Hex;
  evmApp: Address;
  data: Hex;
  result: Hex;
  isStatic: boolean;
  success: boolean;
  rollback: number;
  gas: DeliveryGas;
};
const dispatchABI = parseAbi(['function executeOnBehalf(address destination,uint64 gas,bytes data)']);
const dispatch = toFunctionSelector(dispatchABI[0]);
const forcedSpan = toFunctionSelector('executeInContextAndRevert((uint16,bool,uint64,address,uint64,address,uint256,bytes)[])');
const addressEquals = (a?: string, b?: string) => a?.toLowerCase() === b?.toLowerCase();

export function traceFrame(root: Frame, test: (frame: Frame) => boolean): Frame | undefined {
  if (test(root)) return root;
  for (const child of root.calls ?? []) {
    const hit = traceFrame(child, test);
    if (hit) return hit;
  }
}

// A reverted EEZ sub-frame can erase logs and hash writes. The actual EVM
// trace, including reverted subcalls, is the complementary delivery record.
export async function verifyEthereumTrace(trace: Frame, tree: readonly Row[], registry: Address,
  fromEthereum: boolean, blockNumber: bigint) {
  const rpc = ethereum();
  const localId = rollupId();
  const proxies = new Map(await Promise.all(tree.map(async call => [call, await rpc.readContract({
    address: registry, abi: artifact('EEZ').abi, functionName: 'computeCrossChainProxyAddress',
    args: [virtualAddress(call.noirApp), BigInt(call.rollupId ?? localId)], blockNumber,
  })] as const)));
  const managers = new Set([registry.toLowerCase()]);
  const children = (parent: number) => tree.flatMap((call, index) =>
    call.parent === BigInt(parent) ? [{ call, id: index + 1 }] : []);
  const deliveries = (frame: Frame, rolledBack = false): { frame: Frame; rolledBack: boolean }[] => {
    if (addressEquals(frame.from, registry) && frame.input.startsWith(dispatch)) return [{ frame, rolledBack }];
    const forced = addressEquals(frame.from, registry) && addressEquals(frame.to, registry) && frame.input.startsWith(forcedSpan);
    if (forced && !frame.error) throw Error('Ethereum EEZ rollback span unexpectedly succeeded');
    return (frame.calls ?? []).flatMap(child => deliveries(child, rolledBack || forced));
  };
  function outgoing(frame: Frame, parent: number) {
    // The destination itself can revert naturally. Do not treat its own
    // error as an enclosing *source* rollback.
    const hits = proxyCalls(parent ? { ...frame, error: undefined } : frame, managers);
    const rollback = rollbackMasks(hits.map(hit => hit.rollback), hits.map(hit => !hit.isStatic));
    const expected = children(parent);
    if (hits.length !== expected.length) throw Error('Ethereum execution changed its EEZ calls in scope ' + parent);
    expected.forEach(({ call, id }, i) => {
      const hit = hits[i];
      const output = hit.frame.output ?? '0x';
      if (rollback[i] !== call.rollback || hit.isStatic !== call.isStatic || !!hit.frame.error === call.success ||
          (hit.frame.error ? output : decodeAbiParameters([{ type: 'bytes' }], output)[0]) !== call.result ||
          hit.data !== call.data || !addressEquals(hit.source, call.evmApp) ||
          !addressEquals(hit.proxy, proxies.get(call))) {
        throw Error('Ethereum proxy call or outcome changed at EEZ row ' + id);
      }
      incoming(hit.frame, id, call.isStatic);
    });
  }
  function incoming(frame: Frame, parent: number, staticLookup = false) {
    const found = deliveries(frame);
    const expected = children(parent);
    // Upstream static resolution may try several callback hashes. Only the
    // selected, final candidate belongs to the logical application trace.
    if (found.length < expected.length || (!staticLookup && found.length !== expected.length) ||
        found.slice(0, found.length - expected.length).some(hit => hit.frame.type !== 'STATICCALL')) {
      throw Error('Ethereum execution changed its EEZ deliveries in scope ' + parent);
    }
    // A rejected static candidate spends real gas too. Check every
    // speculative dispatch against the operation's per-delivery ceiling.
    for (const { frame: attempt } of found.slice(0, found.length - expected.length)) {
      const { args: [, cap] } = decodeFunctionData({ abi: dispatchABI, data: attempt.input });
      if (cap !== BigInt(tree[parent - 1].gas.ethereum)) throw Error('Static candidate gas changed');
    }
    const hits = found.slice(found.length - expected.length);
    expected.forEach(({ call, id }, i) => {
      const { frame: hit, rolledBack } = hits[i];
      const { args: [target, gas, data] } = decodeFunctionData({ abi: dispatchABI, data: hit.input });
      if (!addressEquals(hit.to, proxies.get(call)) || !addressEquals(target, call.evmApp) ||
          data !== call.data || gas !== BigInt(call.gas.ethereum) || (hit.type === 'STATICCALL') !== call.isStatic || rolledBack !== !!call.rollback ||
          !!hit.error === call.success || (hit.output ?? '0x') !== call.result) {
        throw Error('Ethereum delivery or outcome changed at EEZ row ' + id);
      }
      const app = hit.calls?.find(child => addressEquals(child.to, target) && child.input === data);
      if (!app) throw Error('Missing Ethereum destination at EEZ row ' + id);
      outgoing(app, id);
    });
  }
  if (fromEthereum) outgoing(trace, 0);
  else incoming(trace, 0);
}
