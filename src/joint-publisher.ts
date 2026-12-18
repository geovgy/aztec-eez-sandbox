import type { Frame } from './discovery.ts';
import { setTimeout as delay } from 'node:timers/promises';
import {
  decodeErrorResult, decodeFunctionData, encodeAbiParameters, encodeFunctionData, parseAbiParameters, parseEventLogs,
  toFunctionSelector, type Address, type ContractFunctionArgs, type Hex, type TransactionSerialized,
} from 'viem';
import { abis } from '../out/demo-abis.ts';
import { proveBatch, type ProofSystem, type Selection } from './batch.ts';
import { checkpointEvidence, epochSystem } from './epoch-verifier.ts';
import { ethereum, sandboxSigner, evmWallet } from './ethereum.ts';
import { verifyEthereumTrace } from './evm-trace.ts';
import { jointCommitment, jointConfig, jointPlan, jointPublisher, jointTree, participantIds, validateJoint, ETHEREUM, type JointPlan } from './joint-tree.ts';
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
    const record = checkpointEvidence(anchor.checkpoint, anchor.previous, anchor.archive);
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
    if (event.args.commitment !== commitment || event.transactionIndex !== ids.length) throw Error('Invalid joint receipt');
    const block = await rpc.getBlock({ blockHash: event.blockHash, includeTransactions: true });
    const posting = block.transactions[event.transactionIndex];
    const decoded = decodeFunctionData({ abi: abis.JointSettlement, data: posting.input });
    if (decoded.functionName !== 'settle' || decoded.args[0] !== id || decoded.args[2] !== commitment ||
        decoded.args[1].length !== ids.length || decoded.args[1].some((a, i) =>
          a.rollupId !== BigInt(ids[i]) || a.previous !== plan.roots[i].root)) {
      throw Error('Joint request commitment did not match the posted batch');
    }
    result = { status: 'settled', id, commitment, rollupIds: ids, posting: event.transactionHash, block: String(block.number),
      proposals: block.transactions.slice(0, ids.length).map(t => t.hash), results: plan.calls.map(c => c.result!),
      transactions: decoded.args[1].map(a => a.aztecTx) };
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
    const result: JointResult = await withL1Lock(async () => {
      const found = await recoverLocked(id);
      if (found) return found;
      let outcome: JointResult;
      try {
        if (!ready() || Date.now() >= deadline) throw Error('Joint publication deadline expired');
        outcome = await publish(jointPlan(id), ids.map(chain => staged(id, chain)));
      } catch (error) {
        if (error instanceof PublicationUncertain) throw error;
        outcome = { status: 'reverted', id, reason: error instanceof Error ? error.message : String(error) };
      }
      save(done, outcome);
      return outcome;
    });
    if (result.status === 'reverted') throw Error(result.reason);
    return result.proposals[index];
  });
}

async function publish(plan: JointPlan, txs: Staged[]): Promise<JointResult> {
  const { joint, registry } = jointConfig();
  const ids = participantIds(plan);
  const { id, origin } = plan;
  await validateJoint(plan);
  const rpc = ethereum();
  const anchors = txs.map(tx => tx.anchor);
  for (const [i, a] of anchors.entries()) {
    if (a.rollupId !== BigInt(ids[i]) || plan.roots[i].root !== a.previous ||
        onRollup(ids[i], () => read('submitted-' + id).aztecTx) !== a.aztecTx) {
      throw Error('Stale native anchor for rollup ' + ids[i]);
    }
  }
  const commitment = jointCommitment(plan);
  const projected = jointTree(plan, ETHEREUM);
  const tree = projected.map(c => ({ ...c, parent: BigInt(c.parent), gas: c.gas!, callGas: BigInt(c.callGas ?? 0) }));
  const updates = anchors.map(a => ({ rollupId: a.rollupId, currentRoot: a.previous, newRoot: a.archive, etherDelta: 0n }));
  const builder = await rpc.readContract({ address: onRollup(origin, () => read('deployment').settlement),
    abi: abis.LocalComposer, functionName: 'builder' });
  const entry = await rpc.readContract({ address: builder, abi: abis.LocalBatchBuilder, functionName: 'jointEntry',
    args: [updates, tree, tree.map(c => BigInt(c.rollupId!))] });
  const callData = encodeAbiParameters(parseAbiParameters(
    'uint256,address,address,bytes32,(uint64 rollupId,uint256 checkpoint,bytes32 aztecTx,bytes32 previous,bytes32 archive)[],bytes32',
  ), [BigInt(await rpc.getChainId()), registry, joint, id, anchors, commitment]);
  const { batch, shared: publicInput } = await proveBatch({ registry, sender: joint, callData, entries: [entry],
    pins: updates.map(u => ({ rollupId: u.rollupId, root: u.currentRoot })), selections: ids.map((id, i) => localSelection(id, anchors[i])) });
  const data = encodeFunctionData({ abi: abis.JointSettlement, functionName: 'settle', args: [id, anchors, commitment, batch] });
  const account = await jointPublisher();
  const posting = await account.signTransaction(await evmWallet().prepareTransactionRequest({
    account, type: 'eip1559', to: joint, data, gas: 16_777_216n,
  }));
  function checkTime() {
    if (Date.now() >= read('joint-window-' + id).deadline) throw Error('Joint publication deadline expired');
    for (const a of anchors) onRollup(Number(a.rollupId), () => checkpointEvidence(a.checkpoint, a.previous, a.archive));
  }
  return candidateBlock(async ({ initial, submit, mine }) => {
    // Each Aztec proposal has its own EIP-4844 sidecar and indexes it
    // starting at zero. Combining the proposals in a multicall breaks this.
    const proposals: Hex[] = [];
    for (const tx of txs) proposals.push(await submit(tx.raw));
    const hash = await submit(posting as TransactionSerialized);
    await mine();
    const receipts = await Promise.all([...proposals, hash].map(hash => rpc.getTransactionReceipt({ hash })));
    const last = receipts[proposals.length];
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
      if (i < anchors.length) {
        const native = onRollup(ids[i], () => read('network').native);
        verifyEpochInclusion(receipt, native, anchors[i].checkpoint, anchors[i].archive);
      }
    }
    const posted = parseEventLogs({ abi: abis.EEZ, eventName: 'BatchPosted',
      logs: last.logs.filter(l => l.address.toLowerCase() === registry.toLowerCase()) });
    if (posted.length !== 1 || posted[0].args.sharedPublicInput !== publicInput) throw Error('Joint public input mismatch');
    const trace: Frame = await rpc.transport.request({ method: 'debug_traceTransaction', params: [hash, { tracer: 'callTracer' }] });
    await verifyEthereumTrace(trace, tree, registry, false, last.blockNumber);
    return { status: 'settled', id, commitment, rollupIds: ids, block: String(last.blockNumber), posting: hash, proposals,
      results: plan.calls.map(c => c.result!), transactions: anchors.map(a => a.aztecTx) };
  }, checkTime);
}
