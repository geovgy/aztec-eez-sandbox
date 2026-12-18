import type { Frame } from './discovery.ts';
import { setTimeout as delay } from 'node:timers/promises';
import {
  decodeErrorResult, decodeFunctionData, encodeAbiParameters, encodeFunctionData, parseAbiParameters, parseEventLogs,
  toFunctionSelector, getAddress, keccak256, zeroHash, type Address, type ContractFunctionArgs, type Hex, type TransactionSerialized,
} from 'viem';
import { abis } from '../out/demo-abis.ts';
import { proveBatch, updatesWire, type ProofSystem, type Selection } from './batch.ts';
import { checkpointEvidence, epochSystem } from './epoch-verifier.ts';
import { publicationTiming } from './proof-timing.ts';
import { ethereum, ethereumAccount, nativeABI, sandboxSigner, evmWallet } from './ethereum.ts';
import { verifyEthereumTrace } from './evm-trace.ts';
import { jointCommitment, jointConfig, jointLookup, jointOutcomes, jointPlan, jointPublisher, jointTree, participantIds, validateJoint, ETHEREUM, type JointPlan } from './joint-tree.ts';
import type { JointResult } from './joint.ts';
import { PublicationUncertain } from './candidate-block.ts';
import { candidateBlock, verifyEpochInclusion, withL1Lock } from './l1-bundle.ts';
import { settlementInputs } from './settled-request.ts';
import { has, onRollup, read, rollupId, save, shared } from './state.ts';

type Anchor = ContractFunctionArgs<typeof abis.JointSettlement, 'nonpayable', 'prepare'>[1];
type Staged = { raw: TransactionSerialized; anchor: Anchor };
const prepare = abis.JointSettlement.find(a => a.type === 'function' && a.name === 'prepare')!;

function localSelection(id: number, anchor: Anchor): Selection {
  const system = jointConfig().epochSystems[id];
  return onRollup(id, () => {
    const local: { address: Address; account: number }[] = read('deployment').systems;
    const systems: ProofSystem[] = local.map(({ address, account }) => ({
      address, prove: hash => sandboxSigner(account).sign({ hash }),
    }));
    const native = read('network').proofMode === 'native';
    if (native !== !!system) throw Error('Incorrect joint proof mode');
    const record = anchor.aztecTx === zeroHash ? undefined : checkpointEvidence(anchor.checkpoint, anchor.previous, anchor.archive);
    if (record?.evidence) systems.push(epochSystem(system, record.evidence));
    return { rollupId: BigInt(id), systems };
  });
}

export function jointPosting(raw: TransactionSerialized, to: string | null, data: Hex) {
  if (!shared(() => has('joint'))) return;
  const { joint } = jointConfig();
  for (const input of settlementInputs(to, data, joint)) {
    if (!input.startsWith(toFunctionSelector(prepare))) continue;
    const { args: [id, anchor] } = decodeFunctionData({ abi: [prepare], data: input });
    if (anchor.rollupId !== rollupId()) throw Error('Wrong rollup publication');
    return rendezvous(id, { raw, anchor });
  }
}

function staged(id: Hex, chain: number): Staged {
  const { raw, anchor } = read('joint-tx-' + id + '-' + chain);
  return { raw, anchor: { ...anchor, rollupId: BigInt(anchor.rollupId), checkpoint: BigInt(anchor.checkpoint) } };
}

// Under the same lock as publication, a missed response must never turn
// an accepted operation into a failure or allow the same intent to run twice.
export async function recoverJoint(id: Hex, abort?: string) {
  return shared(() => withL1Lock(() => recoverLocked(id, abort)));
}

async function recoverLocked(id: Hex, abort?: string): Promise<JointResult | undefined> {
  const file = 'joint-result-' + id;
  if (has(file)) return read(file);
  const rpc = ethereum();
  const { joint } = jointConfig();
  const plan = jointPlan(id);
  const commitment = jointCommitment(plan);
  const [event] = await rpc.getLogs({ address: joint,
    event: abis.JointSettlement.find(a => a.type === 'event' && a.name === 'Settled')!,
    args: { id }, fromBlock: 0n });
  let result: JointResult;
  if (event) {
    const ids = participantIds(plan);
    const l1 = plan.origin === ETHEREUM;
    const n = jointLookup(plan) ? 0 : ids.length;
    if (event.args.commitment !== commitment || event.transactionIndex !== n + (l1 ? 2 : 0)) throw Error('Invalid joint receipt');
    const block = await rpc.getBlock({ blockHash: event.blockHash, includeTransactions: true });
    const posting = block.transactions[n];
    const decoded = decodeFunctionData({ abi: abis.JointSettlement, data: posting.input });
    if (posting.to?.toLowerCase() !== joint.toLowerCase() ||
        (decoded.functionName !== 'settle' && decoded.functionName !== 'enqueue') ||
        (decoded.functionName === 'enqueue') !== l1 || decoded.args[0] !== id || decoded.args[2] !== commitment ||
        decoded.args[1].length !== ids.length || decoded.args[1].some((a, i) =>
          a.rollupId !== BigInt(ids[i]) || a.previous !== plan.roots[i].root || (a.aztecTx === zeroHash) !== !n)) {
      throw Error('Joint request commitment did not match the posted batch');
    }
    const application = block.transactions[n + 1];
    if (l1) {
      const final = block.transactions[n + 2];
      const confirm = encodeFunctionData({ abi: abis.JointSettlement, functionName: 'confirm',
        args: [id, decoded.args[1], commitment] });
      if (final.to?.toLowerCase() !== joint.toLowerCase() || final.input !== confirm ||
          final.hash !== event.transactionHash || (await rpc.getTransactionReceipt({ hash: application.hash })).status !== 'success') {
        throw Error('Invalid joint application confirmation');
      }
      verifyApplication(plan, application);
    }
    result = { status: 'settled', id, commitment, rollupIds: ids, posting: posting.hash, block: String(block.number),
      proposals: block.transactions.slice(0, n).map(t => t.hash), results: plan.calls.map(c => c.result!),
      outcomes: jointOutcomes(plan), transactions: decoded.args[1].slice(0, n).map(a => a.aztecTx),
      ...(l1 ? { applicationTx: application.hash, applicationSender: plan.sender, confirmation: event.transactionHash } : {}) };
  } else {
    if (!abort) return;
    result = { status: 'reverted', id, reason: abort };
  }
  save(file, result);
  return result;
}

export function abortJoint(id: Hex, reason: string) {
  return recoverJoint(id, reason);
}

// Wait for all signed proposals outside the Anvil lock. Other publishers
// may still need that lock to make progress.
async function rendezvous(id: Hex, tx: Staged) {
  const ids = participantIds(jointPlan(id));
  const rid = Number(tx.anchor.rollupId);
  const index = ids.indexOf(rid);
  if (index < 0) throw Error('Unknown joint publisher');
  return shared(async () => {
    const file = 'joint-tx-' + id + '-' + rid;
    if (!has(file)) save(file, tx);
    const deadline = read('joint-window-' + id).deadline;
    const ready = () => ids.every(chain => has('joint-tx-' + id + '-' + chain));
    const done = 'joint-result-' + id;
    while (!ready() && !has(done) && Date.now() < deadline) await delay(100);
    const result = await withL1Lock(() => finishLocked(id, ready()));
    if (result.status === 'reverted') throw Error(result.reason);
    return result.proposals[index];
  });
}

export function publishLookup(plan: JointPlan) {
  if (!jointLookup(plan)) throw Error('Only a joint lookup may post without proposals');
  return shared(() => withL1Lock(() => finishLocked(plan.id, true)));
}

async function finishLocked(id: Hex, ready: boolean): Promise<JointResult> {
  const found = await recoverLocked(id);
  if (found) return found;
  let outcome: JointResult;
  try {
    if (!ready || Date.now() >= read('joint-window-' + id).deadline) throw Error('Joint publication deadline expired');
    const plan = jointPlan(id);
    const txs = jointLookup(plan) ? [] : participantIds(plan).map(chain => staged(id, chain));
    outcome = await publish(plan, txs);
  } catch (error) {
    if (error instanceof PublicationUncertain) throw error;
    outcome = { status: 'reverted', id, reason: error instanceof Error ? error.message : String(error) };
  }
  save('joint-result-' + id, outcome);
  return outcome;
}

function verifyApplication(plan: JointPlan, tx: { from: Address; to: Address | null; input: Hex; value: bigint }) {
  if (getAddress(tx.from) !== plan.sender || !tx.to || getAddress(tx.to) !== plan.to ||
      tx.input !== plan.data || tx.value !== 0n) throw Error('Joint Ethereum application transaction changed');
}

const contextWire = parseAbiParameters(
  'uint256,address,address,bytes32,(uint64 rollupId,uint256 checkpoint,bytes32 aztecTx,bytes32 previous,bytes32 archive)[],bytes32',
);

async function publish(plan: JointPlan, txs: Staged[]): Promise<JointResult> {
  const { joint, registry } = jointConfig();
  const ids = participantIds(plan);
  const { id, origin } = plan;
  await validateJoint(plan);
  const rpc = ethereum();
  const l1 = origin === ETHEREUM;
  const lookup = jointLookup(plan);
  const anchors: Anchor[] = lookup ? await Promise.all(plan.roots.map(async ({ rollupId: rid, root }) => {
    const checkpoint = await rpc.readContract({ address: onRollup(rid, () => read('network').native),
      abi: nativeABI, functionName: 'getPendingCheckpointNumber' });
    return { rollupId: BigInt(rid), checkpoint, previous: root, archive: root, aztecTx: zeroHash };
  })) : txs.map(tx => tx.anchor);
  for (const [i, a] of anchors.entries()) {
    if (a.rollupId !== BigInt(ids[i]) || plan.roots[i].root !== a.previous ||
        (!lookup && onRollup(ids[i], () => read('submitted-' + id).aztecTx) !== a.aztecTx)) {
      throw Error('Stale native anchor for rollup ' + ids[i]);
    }
  }
  const commitment = jointCommitment(plan);
  const projected = jointTree(plan, ETHEREUM);
  const tree = projected.map(c => ({ ...c, parent: BigInt(c.parent), gas: c.gas!, callGas: BigInt(c.callGas ?? 0) }));
  const updates = anchors.map(a => ({ rollupId: a.rollupId, currentRoot: a.previous, newRoot: a.archive, etherDelta: 0n }));
  const builder = await rpc.readContract({ address: onRollup(l1 ? ids[0] : origin, () => read('deployment').settlement),
    abi: abis.LocalComposer, functionName: 'builder' });
  const routes = tree.map(c => BigInt(c.rollupId!));
  const context = [BigInt(await rpc.getChainId()), registry, joint, id, anchors, commitment] as const;
  const app = { sender: plan.sender, target: plan.to, inputHash: keccak256(plan.data) };
  const queue = { address: builder, abi: abis.LocalBatchBuilder } as const;
  const [entries, staticEntries] = l1
    ? await rpc.readContract({ ...queue, functionName: 'jointQueues', args: [id, commitment, updates, tree, routes] })
    : [[await rpc.readContract({ ...queue, functionName: 'jointEntry', args: [updates, tree, routes] })], []] as const;
  const callData = l1 ? encodeAbiParameters([updatesWire, { type: 'bytes32' }], [updates, keccak256(encodeAbiParameters(
    [...contextWire, ...parseAbiParameters('(address sender,address target,bytes32 inputHash)')], [...context, app],
  ))]) : encodeAbiParameters(contextWire, context);
  const { batch, shared: publicInput } = await proveBatch({ registry, sender: joint, callData, entries,
    immediate: l1 ? 0 : 1, staticEntries,
    pins: updates.map(u => ({ rollupId: u.rollupId, root: u.currentRoot })), selections: ids.map((id, i) => localSelection(id, anchors[i])) });
  const abi = abis.JointSettlement;
  const data = l1 ? encodeFunctionData({ abi, functionName: 'enqueue', args: [id, anchors, commitment, batch, app] })
    : encodeFunctionData({ abi, functionName: 'settle', args: [id, anchors, commitment, batch] });
  const account = await jointPublisher();
  // Capture the original clocks once. A retry or fee replacement cannot
  // move the inclusion deadline while the signed proposals are waiting.
  const clocks = lookup || read('network').proofMode === 'mock' ? [] : anchors.map(a =>
    onRollup(Number(a.rollupId), () => checkpointEvidence(a.checkpoint, a.previous, a.archive)!));
  function checkTime() {
    if (Date.now() >= read('joint-window-' + id).deadline) throw Error('Joint publication deadline expired');
    if (clocks.length) return publicationTiming(clocks);
  }
  return candidateBlock(async ({ initial, submit, mine }) => {
    // Each Aztec proposal has its own EIP-4844 sidecar and indexes it
    // starting at zero. Combining the proposals in a multicall breaks this.
    const proposals: Hex[] = [];
    for (const tx of txs) proposals.push(await submit(tx.raw));
    // Use each sender's pending nonce after staging the proposals. A
    // funded sandbox wallet may also be the publisher or a sequencer.
    const next = new Map<Address, number>();
    async function send(from: typeof account, to: Address, input: Hex, gas = 16_777_216n) {
      const nonce = next.get(from.address) ?? await rpc.getTransactionCount({ address: from.address, blockTag: 'pending' });
      const raw = await from.signTransaction(await evmWallet().prepareTransactionRequest({
        account: from, nonce, type: 'eip1559', to, data: input, gas,
      }));
      next.set(from.address, nonce + 1);
      return submit(raw as TransactionSerialized);
    }
    const hash = await send(account, joint, data);
    const application = l1 ? {
      applicationTx: await send(ethereumAccount(plan.sender), plan.to, plan.data),
      applicationSender: plan.sender,
      confirmation: await send(account, joint, encodeFunctionData({ abi, functionName: 'confirm',
        args: [id, anchors, commitment] }), 2_000_000n),
    } : undefined;
    await mine();
    const hashes = [...proposals, hash, ...(application ? [application.applicationTx, application.confirmation] : [])];
    const receipts = await Promise.all(hashes.map(hash => rpc.getTransactionReceipt({ hash })));
    const posting = receipts[proposals.length];
    const last = receipts.at(-1)!;
    for (const [i, receipt] of receipts.entries()) {
      if (receipt.blockNumber !== initial.number + 1n || receipt.blockHash !== last.blockHash ||
          receipt.transactionIndex !== i) throw Error('Joint block failed inclusion or ordering checks at ' + i);
      if (receipt.status !== 'success') {
        const trace: Frame = await rpc.transport.request({ method: 'debug_traceTransaction',
          params: [receipt.transactionHash, { tracer: 'callTracer' }] });
        const errors = new Set<string>();
        function inspect(frame: Frame) {
          if (frame.error && frame.output) {
            try {
              const decoded = decodeErrorResult({ abi: abis.EEZ, data: frame.output });
              errors.add(decoded.errorName + '(' + (decoded.args ?? []).join(',') + ')');
            } catch { errors.add(frame.output.slice(0, 10)); }
          }
          frame.calls?.forEach(inspect);
        }
        inspect(trace);
        throw Error('Joint transaction ' + i + ' reverted: ' + [...errors].join(', '));
      }
      if (i < proposals.length) {
        const native = onRollup(ids[i], () => read('network').native);
        verifyEpochInclusion(receipt, native, anchors[i].checkpoint, anchors[i].archive);
      }
    }
    const posted = parseEventLogs({ abi: abis.EEZ, eventName: 'BatchPosted',
      logs: posting.logs.filter(l => l.address.toLowerCase() === registry.toLowerCase()) });
    if (posted.length !== 1 || posted[0].args.sharedPublicInput !== publicInput) throw Error('Joint public input mismatch');
    const settled = parseEventLogs({ abi, eventName: 'Settled', logs: last.logs.filter(l => l.address.toLowerCase() === joint.toLowerCase()) });
    if (settled.length !== 1 || settled[0].args.id !== id || settled[0].args.commitment !== commitment) {
      throw Error('Joint settlement did not confirm the requested transition');
    }
    if (application) verifyApplication(plan, await rpc.getTransaction({ hash: application.applicationTx }));
    const trace: Frame = await rpc.transport.request({ method: 'debug_traceTransaction',
      params: [application?.applicationTx ?? hash, { tracer: 'callTracer' }] });
    await verifyEthereumTrace(trace, tree, registry, l1, last.blockNumber);
    return { status: 'settled', id, commitment, rollupIds: ids, block: String(last.blockNumber), posting: hash, proposals,
      results: plan.calls.map(c => c.result!), outcomes: jointOutcomes(plan), transactions: txs.map(t => t.anchor.aztecTx), ...application };
  }, checkTime);
}
