import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_PUBLIC_DATA_UPDATE_REQUESTS_PER_TX } from '@aztec-labs/constants';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { Gas } from '@aztec-labs/stdlib/gas';
import { SimulationError } from '@aztec-labs/stdlib/errors';
import { mergeExecutionPayloads, type ExecutionPayload, type PublicSimulationOutput } from '@aztec-labs/stdlib/tx';
import { type Hex, concatHex, encodeErrorResult, getAddress, parseAbi, toHex } from 'viem';
import { checkpointWait, ensureSetup, type AztecSession } from './aztec.ts';
import { children, discardsAztecLogs, MAX_CROSSINGS, rollbackMasks, staticReplyWindows, staticRoot, subtreeEnd, type Inspect, type TreeCall, type UnquotedCall } from './call-tree.ts';
import { deliveryGas, type GasSchedule } from './gas.ts';
import { callFields, pack, unpack } from './custom-codec.ts';
import { has, read, root, save } from './state.ts';
import { avmFrames, avmScope, aztecStaticField, matchesAztecCall, verifyAztecTrace, type AvmFrame } from './avm-trace.ts';

export function loadArtifact(path: string) {
  return loadContractArtifact(JSON.parse(readFileSync(join(root, path), 'utf8')));
}

export async function sourceRouter(az: AztecSession, create = false) {
  const artifact = loadArtifact('discovery-router/target/eez_discovery-SourceRouter.json');
  const inbound = AztecAddress.fromStringUnsafe(read('deployment').inboundRouter);
  const deploy = Contract.deploy(az.wallet, artifact, [az.operator, az.user, az.alternate, inbound], 'constructor', {
    deployer: az.operator, salt: Fr.ZERO,
  });
  const known = has('source-router') ? read('source-router').router : undefined;
  const address = known ? AztecAddress.fromStringUnsafe(known) : (await deploy.getInstance()).address;
  if (!create && !known && !await az.node.getContract(address)) {
    throw Error('Run make eez-up to deploy the Aztec EEZ router');
  }
  if (create && !known) {
    await ensureSetup(az, 'source', async () => !!await az.node.getContract(address),
      () => deploy.send({ from: az.operator, wait: checkpointWait }));
    const router = Contract.at(inbound, loadArtifact('custom-router/target/eez_router-EEZRouter.json'), az.wallet);
    await ensureSetup(az, 'binding', async () => {
      const { result: bound }: { result: AztecAddress } = await router.methods.tree_source().simulate({ from: az.operator });
      if (BigInt(bound.toString()) === 0n) return false;
      if (!bound.equals(address)) throw Error('Inbound router is connected to a different EEZ source router');
      return true;
    }, () => router.methods.bind_tree_source(address).send({ from: az.operator, wait: checkpointWait }));
    save('source-router', { router: address.toString() });
  }
  return Contract.at(address, artifact, az.wallet);
}

async function rowHashes(call: UnquotedCall) {
  const { selector, args } = callFields(call.data);
  const result = pack(call.result ?? '0x');
  const callGas = BigInt(call.callGas ?? 0);
  if (callGas < 0n || callGas >= 1n << 64n || (call.fromEthereum && callGas)) throw Error('Invalid outgoing callGas');
  const modeAndGas = BigInt(call.isStatic) + 2n * callGas;
  const identity = await poseidon2Hash([modeAndGas, BigInt(call.noirApp), BigInt(call.evmApp), selector, ...args]);
  const raw = call.aztecRevert ? call.aztecRevert.map(value => BigInt(value)) : result;
  const outcome = [call.success === false ? 0n : 1n, BigInt(raw.length), ...raw, ...Array<bigint>(18 - raw.length).fill(0n)];
  return { identity, resultHash: await poseidon2Hash(outcome), selector, args, result };
}

export async function program(calls: readonly UnquotedCall[], settle: boolean) {
  if (calls.length > MAX_CROSSINGS) throw Error('EEZ tree exceeds the router row count');
  const defaults = deliveryGas(calls[0]?.gas);
  const windows = staticReplyWindows(calls);
  const search = (id: number) => {
    const candidates = windows.get(id)?.candidates ?? [];
    // An enclosing revert can restore the cursor even after a successful
    // read. Recheck a quoted row against live callbacks during discovery.
    // An unquoted occurrence still needs its own focused simulation.
    return settle ? candidates.length > 1 : candidates.length > 0 && calls[id - 1].result !== undefined;
  };
  const rows = await Promise.all(calls.map(async (call, i) => {
    const { identity, resultHash, selector, args, result } = await rowHashes(call);
    const pinOutcome = call.result !== undefined && (call.success === false || discardsAztecLogs(calls, i) ||
      (call.isStatic && search(staticRoot(calls, i + 1))));
    const key = call.fromEthereum ? (pinOutcome ? resultHash : 0n) : identity;
    const gas = deliveryGas(call.gas);
    const override = call.fromEthereum && (gas.aztecL2 !== defaults.aztecL2 || gas.aztecDa !== defaults.aztecDa)
      ? (1n << 103n) | (BigInt(gas.aztecDa) << 71n) | (BigInt(gas.aztecL2) << 39n) : 0n;
    const flags = override | BigInt(call.rollback) | (call.replayOf === undefined ? 0n : 1n << 31n) |
      (BigInt(windows.get(i + 1)?.afterWrite ?? 0) << 32n) | (search(i + 1) ? 1n << 37n : 0n) |
      (!settle ? 1n << 38n : 0n);
    return [BigInt(call.parent), BigInt(subtreeEnd(calls, i + 1)), call.fromEthereum ? 1n : 0n,
      call.isStatic ? 1n : 0n, call.result !== undefined ? 1n : 0n,
      BigInt(call.noirApp), BigInt(call.evmApp), selector, key, call.success === false ? 0n : 1n,
      ...(call.fromEthereum ? args : result), flags];
  }));
  // begin packs AVM limits into each inbound sender slot. Account for
  // the nine controls plus exactly the slots written by the sparse encoder.
  const slots = rows.reduce((n, row) => n + 2 + Number(row[2]) + Number(row[2] && row[8] !== 0n) +
    row.slice(11, 27).filter(Boolean).length, 9);
  if (slots > MAX_PUBLIC_DATA_UPDATE_REQUESTS_PER_TX) {
    throw Error(`EEZ table needs ${slots} public writes, exceeding the AVM limit of ${MAX_PUBLIC_DATA_UPDATE_REQUESTS_PER_TX}`);
  }
  return [...rows, ...Array(MAX_CROSSINGS - rows.length).fill(Array(28).fill(0n))];
}

export async function aztecTree(az: AztecSession, id: Hex, from?: AztecAddress, apps: ExecutionPayload[] = [],
  identity?: GasSchedule['identity']) {
  const router = await sourceRouter(az);
  const finish = await router.methods.finish(BigInt(id)).request();
  const origin = from ?? az.operator;
  const incoming = from ? [] : [await router.methods.execute_inbound().request()];
  const inbound = BigInt(read('deployment').inboundRouter);
  const address = BigInt(router.address.toString());
  const build = async (calls: readonly UnquotedCall[], focus = 0, settle = true) => {
    const gas = deliveryGas(calls[0]?.gas);
    const observed = calls.some(call => BigInt(call.callGas ?? 0) > 0n);
    const open = await router.methods.begin(BigInt(id), !from, focus + (observed ? 2 ** 31 : 0), calls.length, gas.aztecL2, gas.aztecDa,
      await program(calls, settle)).request();
    return mergeExecutionPayloads([open, ...incoming, ...apps, finish]);
  };
  // A wallet normally estimates with a high ceiling, then signs with a
  // smaller one. Use the very same entrypoint limits in both executions.
  const fee = async (calls: readonly UnquotedCall[]) => {
    if (!calls.some(call => BigInt(call.callGas ?? 0) > 0n)) return undefined;
    const { txsLimits } = await az.node.getNodeInfo();
    return { gasSettings: { gasLimits: Gas.from(txsLimits.gas), teardownGasLimits: Gas.empty() } };
  };
  // Staging a longer table changes gas consumed by begin. Recompute keys
  // for each discovery probe, and again on the complete settlement program.
  // Accept only the prefix through the first changed sample. A miss after
  // that point can change control flow or be caught by the application.
  const simulate = async (calls: UnquotedCall[], focus: number, settle: boolean,
    observe: (output: PublicSimulationOutput) => void, measure: boolean) => {
    if (measure) {
      // Distinguish every occurrence while learning its key. Only a full
      // replay using actual AVM samples can be accepted for signing.
      calls.forEach((c, i) => { if (!c.fromEthereum) c.callGas = toHex(i + 1); });
    }
    const limits = await fee(calls);
    for (let pass = 0; pass <= MAX_CROSSINGS * 2; ++pass) {
      const tx = await build(calls, focus, settle);
      let changed = false;
      try {
        await az.withPublicSimulation(output => {
          if (measure) {
            // A focused probe can skip earlier static subtrees. Count
            // occurrences within their real parent, not globally.
            const positions = new Map<number, number>();
            for (const log of output.debugLogs) {
              if (!log.contractAddress.equals(router.address) || !log.message.endsWith('EEZ gas {}') ||
                  log.fields.length !== 3 || log.fields[0].toBigInt() !== BigInt(id)) continue;
              const parent = Number(log.fields[1].toBigInt());
              const pos = positions.get(parent) ?? 0;
              positions.set(parent, pos + 1);
              const row = children(calls, parent)[pos]?.call;
              if (!row || row.fromEthereum) continue;
              const sample = log.fields[2].toBigInt();
              if (sample === BigInt(row.callGas!)) continue;
              row.callGas = toHex(sample);
              changed = true;
              return;
            }
          }
          observe(output);
        }, () => az.wallet.simulateTx(tx, { from: origin, ...(limits && {
          fee: limits, skipFeeEnforcement: false, skipTxValidation: true,
        }) }));
      } catch (error) {
        if (!changed) throw error;
      }
      if (!changed) return;
    }
    throw Error('Observed EEZ gas did not stabilize for the complete replay');
  };
  // Read-only settlements have no later block candidate. On recovery
  // replay the recorded keys unchanged before asking the publisher to sign.
  const verifyObserved = async (calls: TreeCall[], measure = false) => {
    if (!calls.some(c => !c.fromEthereum)) throw Error('Observed gas requires an outgoing Aztec proxy call');
    let trace: AvmFrame[] = [];
    await simulate(calls, 0, true, output => { trace = avmFrames(output.debugLogs); }, measure);
    verifyAztecTrace(calls, !from, trace, true);
  };
  const observeGas = (calls: TreeCall[]) => verifyObserved(calls, true);
  const inspect: Inspect = async (plan, focus) => {
    const calls = plan.map(call => ({ ...call }));
    const matchesProbe = (fields: bigint[]) => fields[1] === BigInt(id) &&
      ((fields[0] === 0x45455a06n && fields.length === 24) || (fields[0] === 0x45455a07n && fields.length === 23));
    const probes: bigint[][] = [];
    let trace: AvmFrame[] = [];
    let failure: unknown;
    try {
      // Discover individual occurrences first. Candidate selection on a
      // complete table must not hide a callback we have not quoted yet.
      await simulate(calls, focus, false, output => {
        trace = avmFrames(output.debugLogs);
        // The node's reported error is the deepest failed call, but the
        // enclosing enqueued call's raw output can retain the probe.
        const results = output.publicReturnValues.map(call => (call.values ?? []).slice(1).map(field => field.toBigInt()));
        const logs = output.debugLogs.filter(log => log.contractAddress.equals(router.address) && log.message.endsWith('EEZ discovery {}'))
          .map(log => log.fields.map(field => field.toBigInt()));
        probes.push(...[...logs, ...results].filter(matchesProbe));
        // Don't ask the SDK to ABI-decode an expected raw receiver revert
        // as a Noir assertion after recording the authenticated probe.
        if (output.revertReason && logs.some(fields => matchesProbe(fields) && fields[2] === BigInt(focus))) {
          output.revertReason.revertData = [];
        }
      }, identity === 'observed');
    } catch (error) {
      failure = error;
      if (process.env.EEZ_DEBUG_TREE && error instanceof SimulationError) {
        console.error('Aztec discovery probe', focus, calls.length, error.message.split('\n')[0], error.revertData.length);
      }
    }
    const recorded = probes.find(fields => fields[1] === BigInt(id) && fields[2] === BigInt(focus));
    if (!recorded && failure && (!(failure instanceof SimulationError) ||
        !failure.getCallStack().some(frame => frame.contractAddress.equals(router.address)))) throw failure;
    const fields = recorded ?? (failure instanceof SimulationError ? failure.revertData.slice(1).map(f => f.toBigInt()) : []);
    const seen = children(calls, focus);
    const inspected = from || focus ? avmScope(trace, focus, address, inbound) : undefined;
    if ((from || focus) && !inspected) throw failure ?? Error('Missing Aztec execution trace for the EEZ call');
    let rollbacks: number[] | undefined;
    if (inspected) {
      if (seen.some(({ call }, i) => !matchesAztecCall(call, inspected[i]?.data))) {
        if (process.env.EEZ_DEBUG_TREE) console.error('Aztec EEZ discovery scope changed', focus,
          seen.map(({ id, call }) => [id, call.data.slice(0, 10), call.replayOf]),
          inspected.map(hit => [hit.data[3]?.toString(16), hit.output?.[18]?.toString(), hit.reverted]));
        throw Error('Aztec proxy call order changed during discovery', { cause: failure });
      }
      const prefix = inspected.slice(0, seen.length + 1);
      rollbacks = rollbackMasks(prefix.map(hit => hit.path), prefix.map(hit => hit.data[aztecStaticField] === 0n));
    }
    const extra = inspected?.[seen.length];
    const selected = Number(extra?.output?.[18] ?? 0n);
    const quoted = calls[selected - 1];
    const previous = seen.findIndex(({ id }) => id === selected);
    const earlier = rollbacks?.[previous] ?? 0;
    const leftFrame = earlier & ~(rollbacks?.[seen.length] ?? 0);
    // A static lookup can select an earlier quote from the same window. The
    // selected row identifies the quote, independently of this read's frame.
    if (previous >= 0 && quoted?.parent === focus && quoted.result !== undefined &&
        extra && !extra.reverted && matchesAztecCall(quoted, extra.data) &&
        (quoted.isStatic || quoted.success === false || leftFrame !== 0)) {
      // Record another logical occurrence of the quoted subtree. Settlement
      // independently checks both actual executions.
      return { retry: selected, rollbacks };
    }
    if (fields.length) {
      const [tag, operation, parent, isStatic, source, target, selector, ...args] = fields;
      if (operation !== BigInt(id) || parent !== BigInt(focus)) throw failure ?? Error('Unmatched Aztec EEZ discovery probe');
      const fromRouter = recorded || (failure instanceof SimulationError && failure.getCallStack().at(-1)?.contractAddress.equals(router.address));
      if (tag === 0x45455a07n && fields.length === 23 && fromRouter) {
        if (inspected?.length !== seen.length) throw Error('Aztec delivery returned before its quoted callbacks matched');
        const length = Number(fields[4]);
        if (length > 18) throw Error('Invalid Aztec EEZ outcome length');
        const raw = fields.slice(5, 5 + length);
        if (fields[3] === 1n) return { success: true, result: unpack(raw), rollbacks };
        // An Aztec handler may supply exact ABI revert bytes. Otherwise keep
        // the original AVM fields in a Solidity-decodable custom error.
        const result = raw.length === 18 && raw[0] === 0x45455a08n ? unpack(raw.slice(1))
          : encodeErrorResult({ abi: parseAbi(['error AztecRevert(uint256[] data)']), errorName: 'AztecRevert', args: [raw] });
        return { success: false, result, aztecRevert: raw.map(value => toHex(value)), rollbacks };
      }
      if (tag !== 0x45455a06n || fields.length !== 24 || !fromRouter) throw failure ?? Error('Invalid Aztec EEZ discovery probe');
      return { missing: { fromEthereum: false, isStatic: isStatic === 1n, noirApp: toHex(source, { size: 32 }),
        evmApp: getAddress(toHex(target, { size: 20 })), data: concatHex([toHex(selector, { size: 4 }), unpack(args)]) }, rollbacks };
    }
    if (failure) throw failure;
    if (inspected && inspected.length !== seen.length) throw Error('Unquoted Aztec proxy call in the composed transaction');
    if (!from && focus === 0) verifyAztecTrace(calls as readonly TreeCall[], true, trace);
    return { done: true, rollbacks };
  };
  return { build, inspect, fee, observeGas, verifyObserved };
}
