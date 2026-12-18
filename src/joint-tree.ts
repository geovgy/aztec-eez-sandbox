import { abis } from '../out/demo-abis.ts';
import { virtualAddress, callFields, pack, noirAddress, hexBytes } from './custom-codec.ts';
import { ethereum, ethereumAccount, ethereumAccounts } from './ethereum.ts';
import { MAX_CROSSINGS } from './call-tree.ts';
import { matchesTreeGas, type GasSchedule } from './gas.ts';
import { encodeAbiParameters, getAddress, zeroAddress, keccak256, padHex, parseAbiParameters, type Address, type Hex } from 'viem';
import { type CallOutcome, type TreeCall, type UnquotedCall } from './call-tree.ts';
import { type DeliveryGas } from './gas.ts';
import { read, shared, onRollup } from './state.ts';

export const ETHEREUM = 0;
export type Endpoint = { rollup: number; address: Hex; proxy?: Address };
export type Crossing = {
  parent: number;
  source: Endpoint;
  target: Endpoint;
  data: Hex;
  isStatic: boolean;
  gas: DeliveryGas;
  callGas?: Hex;
} & Partial<CallOutcome>;
export type JointPlan = {
  id: Hex;
  origin: number;
  sender: Hex;
  to: Hex;
  data: Hex;
  gas: GasSchedule;
  roots: { rollupId: number; root: Hex }[];
  calls: Crossing[];
};
export type JointConfig = { joint: Address; registry: Address; publisher: number; ids: number[]; epochSystems: Record<number, Address> };
export function jointConfig(): JointConfig {
  const config: JointConfig = shared(() => read('joint'));
  if (config.ids.length < 2 || config.ids.some((id, i) =>
    !Number.isSafeInteger(id) || id <= (config.ids[i - 1] ?? 0))) throw Error('Invalid joint topology');
  return config;
}

// A request commits to the ordered subset it actually touches. Publishers,
// recovery and the CLI all use this order to match proposals to rollups.
export function participantIds(plan: JointPlan) {
  return plan.roots.map(r => r.rollupId);
}
// A pure lookup pins already proven archives. No wallet or sequencer
// should manufacture a checkpoint for a read-only Ethereum request.
export function jointLookup(plan: JointPlan) {
  return plan.origin === ETHEREUM && plan.calls.every(c => c.parent !== 0 || c.isStatic || !c.success);
}

// An Aztec-origin tree executes its Ethereum legs in the joint posting
// transaction. The proxy still supplies msg.sender at each destination.
export async function jointPublisher() {
  const { joint, publisher } = jointConfig();
  const account = Number.isSafeInteger(publisher) && ethereumAccounts()[publisher];
  const expected = await ethereum().readContract({ address: joint, abi: abis.JointSettlement, functionName: 'publisher' });
  if (!account || account.address !== getAddress(expected)) throw Error('Joint publisher does not match settlement');
  return account;
}
// Aztec addresses are field elements. Use one spelling for file identity,
// proxy resolution and comparisons against bytes32 values returned by L1.
function canonicalPlan(plan: JointPlan): JointPlan {
  const endpoint = (e: Endpoint) => e.rollup === ETHEREUM ? e : { ...e, address: noirAddress(e.address) };
  const outer = plan.origin === ETHEREUM
    ? { sender: ethereumAccount(plan.sender).address, to: getAddress(plan.to) }
    : { sender: noirAddress(plan.sender), to: noirAddress(plan.to) };
  return { ...plan, ...outer, data: hexBytes(plan.data, 'joint calldata'),
    calls: plan.calls.map(c => ({ ...c, source: endpoint(c.source), target: endpoint(c.target) })) };
}

export function jointPlan(id: Hex): JointPlan {
  return canonicalPlan(shared(() => read('joint-plan-' + id)));
}

// Resolve parent IDs in the projection, skipping frames confined to other
// chains. Direct L2 calls use each party's canonical L1 EEZ proxy as its
// unambiguous 160-bit routing identity. No L1 call is executed for that edge.
export function project(calls: readonly Crossing[], chain: number) {
  const rows: UnquotedCall[] = [];
  const indices = [0];
  for (const [i, edge] of calls.entries()) {
    const { parent, source, target, data, gas, isStatic, success, result } = edge;
    if (parent > i || source.rollup === target.rollup || (parent && calls[parent - 1].target.rollup !== source.rollup)) {
      throw Error('Invalid joint EEZ call path');
    }
    const incoming = target.rollup === chain;
    if (!incoming && source.rollup !== chain) {
      indices.push(indices[parent]);
      continue;
    }
    const local = incoming ? target : source;
    const remote = incoming ? source : target;
    const l1 = chain === ETHEREUM;
    const noir = l1 ? remote : local;
    const evmApp = l1 ? local.address : (remote.rollup === ETHEREUM ? remote.address : remote.proxy);
    if (!evmApp || evmApp.length !== 42 || noir.address.length !== 66) throw Error('Unresolved joint route');
    const fromEthereum = l1 ? !incoming : incoming;
    const p = indices[parent];
    if (p && rows[p - 1].fromEthereum === fromEthereum) throw Error('Unbalanced joint EEZ frame');
    rows.push({ parent: p, fromEthereum, noirApp: noir.address, evmApp, data, isStatic, gas, rollback: 0,
      ...(l1 ? { rollupId: noir.rollup } : {}),
      ...(!fromEthereum && edge.callGas !== undefined ? { callGas: edge.callGas } : {}),
      ...(result === undefined ? {} : { success, result }) });
    indices.push(rows.length);
  }
  return { rows, indices };
}

export function jointTree(plan: JointPlan, chain: number): TreeCall[] {
  const { rows } = project(plan.calls, chain);
  if (rows.some(r => r.result === undefined || !r.success)) throw Error('Incomplete joint EEZ outcome');
  return rows as TreeCall[];
}

// The EEZ L1 projection intentionally omits direct L2 edges. Bind the full
// cross-rollup trace and outer request in the signed batch's callData.
export function jointCommitment(plan: JointPlan) {
  return keccak256(encodeAbiParameters(parseAbiParameters(
    'string,bytes32,uint64,bytes32,bytes32,bytes,(uint64,bytes32)[],(uint32,uint64,bytes32,uint64,bytes32,address,address,bool,bytes,bytes,uint32,uint32,uint32,uint64)[]',
  ), ['eez-joint-v3', plan.id, BigInt(plan.origin), padHex(plan.sender), padHex(plan.to), plan.data,
    plan.roots.map(r => [BigInt(r.rollupId), r.root] as const),
    plan.calls.map(c => {
      if (!c.success || !c.result) throw Error('Cannot commit an incomplete or rejected delivery');
      return [c.parent, BigInt(c.source.rollup), padHex(c.source.address), BigInt(c.target.rollup),
        padHex(c.target.address), c.source.proxy ?? zeroAddress, c.target.proxy ?? zeroAddress, c.isStatic, c.data, c.result, c.gas.ethereum, c.gas.aztecL2, c.gas.aztecDa,
        BigInt(c.callGas ?? 0)] as const;
    })]));
}

// Treat a prepared plan like any other input. Bind aliases in the digest
// and independently resolve them against the configured registry again.
export async function validateJoint(input: JointPlan) {
  const plan = canonicalPlan(input);
  const { ids: configured, registry } = jointConfig();
  const ids = participantIds(plan);
  if ((plan.origin !== ETHEREUM && !ids.includes(plan.origin)) || ids.length < 2 ||
      ids.some((id, i) => !configured.includes(id) || id <= (ids[i - 1] ?? 0)) ||
      !plan.calls.length || plan.calls.length > MAX_CROSSINGS) throw Error('Invalid joint participants');
  if (!matchesTreeGas(plan.gas, plan.calls.map(c => ({ ...c, fromEthereum: c.source.rollup === ETHEREUM })))) {
    throw Error('Invalid joint gas schedule');
  }
  const rpc = ethereum();
  let parent = 0;
  for (const [i, c] of plan.calls.entries()) {
    while (parent && parent !== c.parent) parent = plan.calls[parent - 1].parent;
    if (parent !== c.parent || (!parent && c.source.rollup !== plan.origin) ||
        (parent && plan.calls[parent - 1].isStatic && !c.isStatic)) throw Error('Invalid joint row ' + i);
    callFields(c.data);
    if (!c.success || !c.result) throw Error('Incomplete joint row ' + i);
    pack(c.result);
    const direct = c.source.rollup !== ETHEREUM && c.target.rollup !== ETHEREUM;
    for (const endpoint of [c.source, c.target]) {
      if (endpoint.rollup !== ETHEREUM) {
        if (!ids.includes(endpoint.rollup)) throw Error('Invalid joint endpoint');
      } else getAddress(endpoint.address);
      if (!direct) {
        if (endpoint.proxy) throw Error('Unexpected direct proxy for L1 delivery');
        continue;
      }
      const settlement = onRollup(endpoint.rollup, () => read('deployment').settlement);
      const expected = await rpc.readContract({ address: registry, abi: abis.EEZ,
        functionName: 'computeCrossChainProxyAddress', args: [virtualAddress(endpoint.address), BigInt(endpoint.rollup)] });
      if (!endpoint.proxy || getAddress(endpoint.proxy) !== expected || await rpc.readContract({
        address: settlement, abi: abis.LocalComposer, functionName: 'noirForProxy', args: [expected],
      }) !== endpoint.address) throw Error('Noncanonical direct proxy on rollup ' + endpoint.rollup);
    }
    parent = i + 1;
  }
  for (const id of ids) if (!jointTree(plan, id).length) throw Error('Absent participant in joint EEZ trace');
  return plan;
}
