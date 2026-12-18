// The wire types are generated from the pinned registry, including all
// nested dynamic tuples. Digests follow EEZ._verifyProofSystemBatch.
import {
  concatHex, encodeAbiParameters, encodeFunctionData, encodePacked, getAbiItem, getAddress, keccak256,
  parseAbiParameters, zeroAddress, zeroHash, type Address, type ContractFunctionArgs, type Hex,
} from 'viem';
import { abis } from '../out/demo-abis.ts';
import { ethereum } from './ethereum.ts';

export type Batch = ContractFunctionArgs<typeof abis.EEZ, 'nonpayable', 'postAndVerifyBatch'>[0];
export type Entry = Batch['entries'][number];
export type StaticEntry = Batch['staticEntries'][number];
export type Update = Entry['rollupUpdates'][number];
export type MetaAction = ContractFunctionArgs<typeof abis.BatchExecutor, 'nonpayable', 'post'>[1][number];
export type ExecutionTable = ContractFunctionArgs<typeof abis.EEZL2, 'payable', 'loadExecutionTable'>;
export type ProofSystem = {
  address: Address;
  prove: (input: Hex, batch: Batch) => Promise<Hex>;
};
export type Selection = { rollupId: bigint; systems: readonly ProofSystem[] };
export type BatchPlan = {
  registry: Address;
  selections: readonly Selection[];
  entries: readonly Entry[];
  staticEntries?: readonly StaticEntry[];
  immediate?: number;
  immediateStatics?: number;
  pins?: Batch['expectedRootPerRollup'];
  callData: Hex;
  sender?: Address;
  blockNumber?: bigint;
  blobs?: readonly { index: bigint; hash: Hex }[];
  // The max uint64 sentinel is meaningful only for a known candidate block.
  candidate?: { timestamp: bigint; parentHash: Hex };
};
export type VerificationRow = { keys: readonly Hex[]; customData: Hex };
export const latestContext = 2n ** 64n - 1n;
const wire = getAbiItem({ abi: abis.EEZ, name: 'postAndVerifyBatch' }).inputs[0].components;
export const entryWire = { ...wire[1], type: 'tuple' } as const;
export const entryListWire = wire[1];
export const staticListWire = wire[2];
export const updatesWire = entryWire.components[0];
const staticWire = { ...wire[2], type: 'tuple' } as const;
const list = (hashes: readonly Hex[]) => encodeAbiParameters([{ type: 'bytes32[]' }], [hashes]);
const compare = (a: bigint, b: bigint) => a < b ? -1 : a === b ? 0 : 1;

export function publicInputs(batch: Batch, rows: readonly VerificationRow[], blobHashes: readonly Hex[], sender?: Address) {
  if (rows.length !== batch.rollupIdsWithProofSystems.length || blobHashes.length !== batch.blobIndices.length ||
      batch.bindMsgSenderInPublicInput !== !!sender) throw Error('Incomplete EEZ verification context');
  const acc = batch.proofSystems.map((): Hex => zeroHash);
  const custom = rows.map(({ keys, customData }, i) => {
    const { rollupId, proofSystemIndexes } = batch.rollupIdsWithProofSystems[i];
    if (keys.length !== proofSystemIndexes.length) throw Error('Missing EEZ verification key');
    proofSystemIndexes.forEach((index, j) => {
      const k = Number(index);
      acc[k] = keccak256(encodeAbiParameters(parseAbiParameters('bytes32,uint64,bytes32'), [acc[k], rollupId, keys[j]]));
    });
    return keccak256(encodeAbiParameters(parseAbiParameters('uint64,bytes'), [rollupId, customData]));
  });
  const shared = keccak256(concatHex([
    list(batch.entries.map(e => keccak256(encodeAbiParameters([entryWire], [e])))),
    list(batch.staticEntries.map(e => keccak256(encodeAbiParameters([staticWire], [e])))),
    list(blobHashes), keccak256(batch.callData), list(custom), sender ?? zeroAddress,
  ]));
  return { shared, inputs: acc.map(value => keccak256(concatHex([shared, value]))) };
}

export async function proveBatch(plan: BatchPlan) {
  const selections = [...plan.selections].sort((a, b) => compare(a.rollupId, b.rollupId));
  const byAddress = new Map<Address, ProofSystem>();
  if (!selections.length) throw Error('Batch requires a rollup');
  for (const [i, selection] of selections.entries()) {
    if (selection.rollupId <= 0n || selection.rollupId === selections[i - 1]?.rollupId ||
        !selection.systems.length) throw Error('Invalid rollup or empty verifier subset');
    for (const system of selection.systems) {
      const address = getAddress(system.address);
      if (address === zeroAddress) throw Error('Zero EEZ proof system');
      byAddress.set(address, system);
    }
  }
  const proofSystems = [...byAddress.keys()].sort((a, b) => compare(BigInt(a), BigInt(b)));
  const rollupIdsWithProofSystems = selections.map(({ rollupId, systems }) => {
    const indices = systems.map(s => BigInt(proofSystems.indexOf(getAddress(s.address)))).sort(compare);
    if (new Set(indices).size !== indices.length) throw Error('Duplicate EEZ proof system');
    return { rollupId, proofSystemIndexes: indices };
  });
  const immediate = plan.immediate ?? plan.entries.length;
  const immediateStatics = plan.immediateStatics ?? 0;
  if (!Number.isInteger(immediate) || immediate < 0 || immediate > plan.entries.length ||
      !Number.isInteger(immediateStatics) || immediateStatics < 0 || immediateStatics > (plan.staticEntries?.length ?? 0) ||
      plan.entries[immediate]?.proxyEntryHash === zeroHash) {
    throw Error('Invalid immediate entry prefix');
  }
  const blockNumber = plan.blockNumber ?? 0n;
  const batch: Batch = {
    entries: plan.entries, staticEntries: plan.staticEntries ?? [], callData: plan.callData,
    expectedRootPerRollup: plan.pins ?? [], immediateEntryCount: BigInt(immediate),
    immediateStaticEntryCount: BigInt(immediateStatics), proofSystems, rollupIdsWithProofSystems,
    proofs: [], blobIndices: plan.blobs?.map(b => b.index) ?? [], blockNumber, bindMsgSenderInPublicInput: !!plan.sender,
  };
  const rpc = ethereum();
  const rows = await Promise.all(rollupIdsWithProofSystems.map(async ({ rollupId, proofSystemIndexes }) => {
    const [manager] = await rpc.readContract({
      address: plan.registry, abi: abis.EEZ, functionName: 'rollups', args: [rollupId],
    });
    const systems = proofSystemIndexes.map(index => proofSystems[Number(index)]);
    // The manager validates membership, ordering and its current threshold.
    const keys = await rpc.readContract({ address: manager, abi: abis.Rollup,
      functionName: 'checkProofSystemsAndGetVkeys', args: [systems] });
    let customData: Hex;
    if (blockNumber === latestContext) {
      if (!plan.candidate) throw Error('The latest EEZ context requires the candidate block timestamp and parent');
      customData = encodeAbiParameters(parseAbiParameters('uint256,bytes32'),
        [plan.candidate.timestamp, plan.candidate.parentHash]);
    } else {
      // The first possible posting is in the next block. Ask each manager
      // for its own context there, where BLOCKHASH can see the current
      // head and the oldest usable ancestor is one block newer.
      customData = await rpc.readContract({ address: manager, abi: abis.Rollup,
        functionName: 'getCustomData', args: [blockNumber], blockTag: 'pending' });
    }
    return { keys, customData };
  }));
  const { inputs, shared } = publicInputs(batch, rows, plan.blobs?.map(b => b.hash) ?? [], plan.sender);
  const proofs = await Promise.all(proofSystems.map((system, k) => byAddress.get(system)!.prove(inputs[k], batch)));
  if (proofs.some(proof => proof === '0x')) throw Error('Missing EEZ proof');
  return { batch: { ...batch, proofs }, shared, inputs, rows };
}

// Helpers for general immediate, meta, queued and L2 table operations.
// The caller selects the transactions to include in the same block.
export function entrySeed(updates: readonly Update[], key: Hex = zeroHash) {
  let seed: Hex = zeroHash;
  for (const u of updates) {
    seed = keccak256(encodePacked(['bytes32', 'uint64', 'bytes32'], [seed, u.rollupId, u.currentRoot]));
  }
  return keccak256(concatHex([seed, key]));
}

// L1 and ordinary L2 lookups use zero. For an observed-gas L2 lookup,
// callGas is sampled at the manager's hash point.
export function lookup(isStatic: boolean, from: Address, source: bigint, to: Address, destination: bigint, data: Hex,
  callGas = 0n, value = 0n) {
  return keccak256(encodeAbiParameters(parseAbiParameters('bool,address,uint64,address,uint64,uint256,uint64,bytes'),
    [isStatic, from, source, to, destination, value, callGas, data]));
}

// executeIncomingCrossChainCall binds the delivery cap in the entry seed.
// _processIncomingCalls always folds a zero-gas hash at CALL_BEGIN.
export function incomingHashes(destination: bigint, call: ExecutionTable[0][number]['incomingCalls'][number]) {
  const args = [call.isStatic, call.sourceAddress, call.sourceRollupId, call.targetAddress, destination, call.data] as const;
  return {
    proxyEntryHash: lookup(...args, call.gas, call.value),
    callHash: lookup(...args, 0n, call.value),
  };
}

export function transition(destinationRollupId: bigint, rollupUpdates: readonly Update[],
  proxyEntryHash: Hex = zeroHash, returnData: Hex = '0x'): Entry {
  return { destinationRollupId, rollupUpdates, proxyEntryHash, returnData, success: true, l2ToL1Calls: [],
    expectedL1ToL2Calls: [], rollingHash: entrySeed(rollupUpdates, proxyEntryHash) };
}

export const postBatch = (batch: Batch) => encodeFunctionData({ abi: abis.EEZ,
  functionName: 'postAndVerifyBatch', args: [batch] });
export const postMeta = (batch: Batch, hook: readonly MetaAction[]) => encodeFunctionData({ abi: abis.BatchExecutor,
  functionName: 'post', args: [batch, hook] });
export const executeL2Txs = (rollupId: bigint) => encodeFunctionData({ abi: abis.EEZ,
  functionName: 'executeL2Txs', args: [rollupId] });
export const loadTable = (table: ExecutionTable) => encodeFunctionData({ abi: abis.EEZL2,
  functionName: 'loadExecutionTable', args: table });
export const executeIncoming = (table: ExecutionTable) => encodeFunctionData({ abi: abis.EEZL2,
  functionName: 'executeIncomingCrossChainCall', args: table });
