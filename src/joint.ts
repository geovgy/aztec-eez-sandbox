import { proofWorkerLock, publicationWaitMs } from './proof-config.ts';
import { withFileLock } from './lock.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { ExecutionPayload, TxHash } from '@aztec-labs/stdlib/tx';
import { createTestClient, getAddress, http, zeroHash, type Address, type Hex } from 'viem';
import { foundry } from 'viem/chains';
import { abis } from '../out/demo-abis.ts';
import { aztec, type AztecSession } from './aztec.ts';
import { directCall, registerEthereumProxy } from './aztec-discovery.ts';
import { applyRollbacks, type Inspect, MAX_CROSSINGS, retryRows } from './call-tree.ts';
import { operationId, ethereumProxyForAztec } from './custom.ts';
import { callFields, hexBytes, noirAddress, pack } from './custom-codec.ts';
import { withEthereumReplay } from './discovery.ts';
import { ethereum, ethereumAccount, nativeABI } from './ethereum.ts';
import { gasAt, gasSchedule, matchesSchedule, type GasSchedule } from './gas.ts';
import {
  ETHEREUM, jointCommitment, jointConfig, jointLookup, jointOutcomes, jointPlan, jointPublisher, jointTree, participantIds, project, validateJoint,
  type Crossing, type Endpoint, type JointPlan,
} from './joint-tree.ts';
import { abortJoint, publishLookup, recoverJoint } from './joint-publisher.ts';
import { aztecTree } from './replies.ts';
import { has, onRollup, read, save, shared } from './state.ts';

export type Sessions = Map<number, AztecSession>;
export type JointRequest = { origin: number; sender?: Hex; to: Hex; data: Hex; gas?: Partial<GasSchedule>; id?: Hex };

export async function withRollups<T>(run: (sessions: Sessions) => Promise<T>) {
  const sessions: Sessions = new Map();
  try {
    for (const id of jointConfig().ids) sessions.set(id, await onRollup(id, aztec));
    return await run(sessions);
  } finally {
    await Promise.all([...sessions].map(([id, az]) => onRollup(id, () => az.wallet.stop())));
  }
}

export async function registerRollupProxy(sessions: Sessions, from: number, to: number, app: Hex) {
  if (from === to || !sessions.has(from) || !sessions.has(to)) throw Error('Expected two configured Aztec rollups');
  const address = noirAddress(app);
  const proxy = await onRollup(to, () => ethereumProxyForAztec(address));
  return onRollup(from, async () => {
    const registered = await registerEthereumProxy(sessions.get(from)!, proxy);
    save('peer-' + proxy.toLowerCase(), { rollup: to, address, proxy });
    return registered;
  });
}

function originFor(sessions: Sessions, request: JointRequest) {
  if (request.origin === ETHEREUM) {
    return { origin: ETHEREUM, sender: ethereumAccount(request.sender).address, to: getAddress(request.to),
      data: hexBytes(request.data, 'outer Ethereum calldata'), gas: gasSchedule(request.gas) };
  }
  const az = sessions.get(request.origin);
  if (!az) throw Error('Use origin 0 for Ethereum or a configured Aztec rollup ID');
  return { origin: request.origin, sender: az.account(request.sender).toString(),
    to: noirAddress(request.to), data: hexBytes(request.data, 'outer Noir calldata'), gas: gasSchedule(request.gas) };
}

function adapter(az: AztecSession, chain: number, plan: JointPlan) {
  return onRollup(chain, () => chain === plan.origin
    ? aztecTree(az, plan.id, az.account(plan.sender), [new ExecutionPayload([directCall(plan)], [], [])], plan.gas.identity)
    : aztecTree(az, plan.id, undefined, [], plan.gas.identity));
}

export async function prepareJoint(sessions: Sessions, request: JointRequest): Promise<JointPlan> {
  const { ids, registry } = jointConfig();
  const publisher = await jointPublisher();
  const rpc = ethereum();
  const routes = ids.map(id => onRollup(id, () => ({ id, ...read('deployment') })));
  const roots = await Promise.all(routes.map(async route => {
    const [, root] = await rpc.readContract({ address: registry, abi: abis.EEZ,
      functionName: 'rollups', args: [BigInt(route.id)] });
    const number = await rpc.readContract({ address: route.native, abi: nativeABI, functionName: 'getPendingCheckpointNumber' });
    const archive = await rpc.readContract({ address: route.native, abi: nativeABI, functionName: 'archiveAt', args: [number] });
    return { rollupId: route.id as number, root, current: root === archive && registry === route.registry };
  }));
  const plan: JointPlan = { ...originFor(sessions, request), id: operationId(request.id), roots: [], calls: [] };
  const { calls, id, origin } = plan;
  const inspectors = new Map<number, Inspect>();
  const heads = new Map<number, string>();
  for (const chain of ids) {
    const az = sessions.get(chain)!;
    heads.set(chain, (await az.node.getBlock('proposed'))!.hash.toString());
    const tree = await adapter(az, chain, plan);
    inspectors.set(chain, (rows, focus) => onRollup(chain, () => tree.inspect(rows, focus)));
  }

  async function visit(chain: number, focus: number): Promise<void> {
    for (;;) {
      const { rows, indices } = project(calls, chain);
      const probe = await inspectors.get(chain)!(rows, indices[focus]);
      // All children of this focus leave the same source VM. Map a
      // physical quote back to its global row before cloning its subtree.
      const rollback = applyRollbacks(calls, focus, probe);
      if ('retry' in probe) {
        const retry = indices.indexOf(probe.retry);
        const replay = retryRows(calls, focus, retry, rollback);
        if (replay[0].source.rollup !== chain) throw Error('Invalid joint retry origin');
        const offset = calls.length + 1 - retry;
        for (const [i, row] of replay.entries()) {
          calls.push(i === 0 ? { ...row, rollback, retryOf: retry } : { ...row, parent: row.parent + offset,
            ...(row.retryOf ? { retryOf: row.retryOf + offset } : {}) });
        }
        continue;
      }
      if ('done' in probe) {
        if (focus) throw Error('Missing joint result');
        return;
      }
      if ('result' in probe) {
        if (!focus) throw Error('Unexpected joint result for the outer transaction');
        pack(probe.result);
        const { rollbacks: _, ...outcome } = probe;
        Object.assign(calls[focus - 1], outcome);
        return;
      }
      if (calls.length >= MAX_CROSSINGS) throw Error('Joint EEZ tree exceeds ' + MAX_CROSSINGS + ' crossings');
      const m = probe.missing;
      if (m.fromEthereum !== (chain === ETHEREUM) || (focus && calls[focus - 1].isStatic && !m.isStatic)) {
        throw Error('Invalid joint direction or mutable call under a static frame');
      }
      callFields(m.data);
      let source: Endpoint, target: Endpoint;
      if (chain === ETHEREUM) {
        if (!m.rollupId || !ids.includes(m.rollupId)) throw Error('Unknown EEZ destination');
        source = { rollup: ETHEREUM, address: m.evmApp };
        target = { rollup: m.rollupId, address: m.noirApp };
      } else {
        const name = 'peer-' + m.evmApp.toLowerCase();
        const peer = onRollup(chain, () => has(name) ? read(name) as Endpoint : undefined);
        source = { rollup: chain, address: m.noirApp };
        if (peer) {
          const expected = await onRollup(peer.rollup, () => ethereumProxyForAztec(peer.address));
          if (getAddress(m.evmApp) !== getAddress(expected)) throw Error('Peer proxy registration changed');
          source.proxy = await onRollup(chain, () => ethereumProxyForAztec(m.noirApp));
          target = { ...peer, address: noirAddress(peer.address), proxy: expected };
        } else target = { rollup: ETHEREUM, address: m.evmApp };
      }
      const edge: Crossing = { parent: focus, source, target, rollback: 0, isStatic: m.isStatic, data: m.data, gas: gasAt(plan.gas, calls, focus) };
      calls.push(edge);
      await visit(target.rollup, calls.length);
    }
  }

  const outer = origin === ETHEREUM ? { to: plan.to, data: plan.data } : undefined;
  await withEthereumReplay(outer, outer ? plan.sender : publisher.address, async inspect => {
    inspectors.set(ETHEREUM, inspect);
    await visit(origin, 0);
  }, routes);
  for (const { rollupId: chain, root, current } of roots) {
    const tree = jointTree(plan, chain);
    if (!tree.length) continue;
    if (!current) throw Error('Stale EEZ root for rollup ' + chain);
    plan.roots.push({ rollupId: chain, root });
    if (plan.gas.identity === 'observed' && tree.some(row => !row.fromEthereum)) {
      const router = await adapter(sessions.get(chain)!, chain, plan);
      await onRollup(chain, () => router.observeGas(tree));
      const { indices } = project(calls, chain);
      calls.forEach((edge, i) => {
        if (edge.source.rollup === chain) edge.callGas = tree[indices[i + 1] - 1].callGas;
      });
    } else if (chain !== origin && !('done' in await inspectors.get(chain)!(tree, 0))) throw Error('Unverified inbound EEZ table');
    if ((await sessions.get(chain)!.node.getBlock('proposed'))?.hash.toString() !== heads.get(chain)) {
      throw Error('Aztec state changed during joint discovery');
    }
  }
  if (plan.roots.length < 2) throw Error('Joint requests require at least two Aztec participants. Use single-rollup compose');
  if (!matchesSchedule(plan.gas, calls)) throw Error('Joint gas schedule has unused overrides');
  return plan;
}

export type JointResult = {
  status: 'settled'; id: Hex; commitment: Hex; block: string; posting: Hex; proposals: Hex[];
  rollupIds: number[]; results: Hex[]; outcomes: ReturnType<typeof jointOutcomes>; transactions: Hex[];
  applicationTx?: Hex; applicationSender?: Address; confirmation?: Hex;
} | { status: 'reverted'; id: Hex; reason: string };

export async function jointOutcome(sessions: Sessions, id: Hex): Promise<JointResult> {
  const { joint } = jointConfig();
  const plan = jointPlan(id);
  const ids = participantIds(plan);
  const lookup = jointLookup(plan);
  const deadline = shared(() => read('joint-window-' + id).deadline) as number;
  const waitUntil = Math.max(deadline, Date.now()) + 60_000;
  let result = await recoverJoint(id);
  if (!result && lookup && Date.now() < deadline) {
    // The absence of native transactions also means no sequencer can
    // validate the quoted rows. Re-simulate the exact plan before posting.
    let fresh: JointPlan | undefined;
    try {
      fresh = await prepareJoint(sessions, plan);
    } catch (error) {
      result = await abortJoint(id, 'Joint lookup revalidation failed: ' + String(error));
    }
    if (fresh) result = isDeepStrictEqual(plan, fresh)
      ? await publishLookup(plan) : await abortJoint(id, 'Joint lookup changed before publication');
  }
  while (Date.now() < waitUntil) {
    result ??= shared(() => has('joint-result-' + id) ? read('joint-result-' + id) as JointResult : undefined);
    if (!result && Date.now() >= deadline) result = await abortJoint(id, 'Joint publication deadline expired');
    if (result?.status === 'settled') {
      const commitment = await ethereum().readContract({ address: joint, abi: abis.JointSettlement,
        functionName: 'completed', args: [id] });
      if (commitment !== result.commitment || commitment !== jointCommitment(plan) || commitment === zeroHash ||
          !isDeepStrictEqual(result.outcomes, jointOutcomes(plan)) ||
          !isDeepStrictEqual(result.results, plan.calls.map(c => c.result)) || !isDeepStrictEqual(result.rollupIds, ids) ||
          result.proposals.length !== (lookup ? 0 : ids.length) || result.transactions.length !== result.proposals.length ||
          (plan.origin === ETHEREUM && (!result.applicationTx || result.applicationSender !== plan.sender || !result.confirmation))) {
        throw Error('Joint receipt does not match L1');
      }
      if (lookup) return result;
      const { transactions } = result;
      const receipts = await Promise.all(ids.map((rid, i) =>
        sessions.get(rid)!.node.getTxReceipt(TxHash.fromString(transactions[i]))));
      if (receipts.every(r => ['checkpointed', 'proven', 'finalized'].includes(r.status) && r.executionResult === 'success')) return result;
    } else if (result) {
      const discarded = await Promise.all(ids.map(rid => onRollup(rid, async () => {
        if (!has('submitted-' + id) || has('failed-' + id)) return true;
        const hash = TxHash.fromString(read('submitted-' + id).aztecTx);
        // An RPC can reject after the wallet recorded the signed bytes but
        // before the node accepted them. Wait for any actual candidate.
        return !has('attempt-' + id) && (await sessions.get(rid)!.node.getTxReceipt(hash)).status === 'dropped';
      })));
      if (discarded.every(Boolean)) return result;
    }
    await delay(200);
  }
  throw Error('Joint publication outcome unknown. Recover with the same operation ID: ' + id);
}

export async function publishJoint(sessions: Sessions, input: JointPlan, windowMs = Math.max(120_000, publicationWaitMs() + 40_000)) {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw Error('Invalid joint publication window');
  operationId(input.id);
  const plan = await validateJoint(input);
  const ids = participantIds(plan);
  const { id } = plan;
  if (shared(() => has('joint-plan-' + id))) {
    if (!isDeepStrictEqual(jointPlan(id), plan)) throw Error('Operation ID conflict');
    return jointOutcome(sessions, id);
  }
  for (const chain of ids) {
    if (onRollup(chain, () => has('intent-' + id) || has('submitted-' + id))) throw Error('Operation ID conflict');
  }
  const remember = () => shared(() => {
    save('joint-window-' + id, { deadline: Date.now() + windowMs });
    save('joint-plan-' + id, plan);
  });
  if (jointLookup(plan)) {
    remember();
    return jointOutcome(sessions, id);
  }
  const commitment = jointCommitment(plan);
  const inputs = await Promise.all(ids.map(async chain => {
    const az = sessions.get(chain)!;
    const tree = jointTree(plan, chain);
    const router = await adapter(az, chain, plan);
    const fromEthereum = plan.origin !== chain;
    const from = fromEthereum ? az.operator : az.account(plan.sender);
    const tx = await onRollup(chain, () => router.build(tree));
    const fee = await router.fee(tree);
    const intent = { id, tree, joint: commitment, fromEthereum, ...(fromEthereum
      ? { bundleSender: from.toString() } : { directAztecSender: plan.sender }) };
    return { chain, az, tx, from, intent, fee };
  }));
  const test = createTestClient({ mode: 'anvil', chain: foundry, transport: http(read('network').l1) });
  // Advance past the last-built slots before the sequencers select a slot.
  const head = await ethereum().getBlock({ blockTag: 'latest' });
  await test.setNextBlockTimestamp({ timestamp: head.timestamp + 144n });
  remember();
  for (const { chain, intent } of inputs) onRollup(chain, () => save('intent-' + id, intent));
  const send = ({ chain, az, tx, from, fee }: typeof inputs[number]) => onRollup(chain,
    () => az.signAndSubmit(id, () => az.wallet.sendTx(tx, { from, fee, wait: 'NO_WAIT' }), from));
  const lock = proofWorkerLock();
  try {
    if (lock) {
      // Keep sequencers from proving checkpoints while other wallets
      // build their ClientIVC proofs. NO_WAIT releases the lock once
      // every participating node has accepted its transaction.
      await withFileLock(lock, async () => {
        for (const input of inputs) {
          if (Date.now() >= shared(() => read('joint-window-' + id).deadline)) throw Error('Joint publication deadline expired');
          await send(input);
        }
      }, AbortSignal.timeout(Math.min(windowMs, 2_147_483_647)));
    } else {
      const sends = await Promise.allSettled(inputs.map(send));
      const failure = sends.find(s => s.status === 'rejected');
      if (failure) throw failure.reason;
    }
  } catch (error) {
    await abortJoint(id, 'Wallet submission failed: ' + String(error));
  }
  return jointOutcome(sessions, id);
}

export async function composeJoint(sessions: Sessions, request: JointRequest) {
  const id = operationId(request.id);
  if (shared(() => has('joint-plan-' + id))) {
    const prior = jointPlan(id);
    if (!isDeepStrictEqual(originFor(sessions, prior), originFor(sessions, request))) throw Error('Operation ID conflict');
    return jointOutcome(sessions, id);
  }
  return publishJoint(sessions, await prepareJoint(sessions, { ...request, id }));
}
