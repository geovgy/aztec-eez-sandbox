// Replay an Ethereum application on a private fork. Only proxy calls observed in
// an actual execution become EEZ legs. Each pass supplies one more remote result.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startAnvil } from '@aztec-labs/ethereum/test';
import { APP_MAX_CALLS } from '@aztec-labs/entrypoints/encoding';
import {
  type Address, type Hex, createTestClient, decodeFunctionData, encodeAbiParameters, encodeDeployData,
  getAddress, http, parseAbi, parseAbiParameters, publicActions, toFunctionSelector, zeroHash,
} from 'viem';
import { foundry } from 'viem/chains';
import { ethereum, settlementABI } from './ethereum.ts';
import { read, root } from './state.ts';
import type { BatchLeg } from './custom.ts';

export type OuterCall = { to: Address; data: Hex };
type Frame = { from: Address; to?: Address; type: string; input: Hex; value?: Hex; calls?: Frame[]; error?: string; revertReason?: string };
const functions = parseAbi([
  'function executeCrossChainCall(address source, bytes data) returns (bytes)',
  'function staticCrossChainCall(address source, bytes data) view returns (bytes)',
]);
const selectors = functions.map(fn => toFunctionSelector(fn));
const tableType = parseAbiParameters('(address proxy,address source,bytes data,bool isStatic,bytes result)[]');
type Step = Omit<BatchLeg['route'], 'result' | 'callback'> & { isStatic: boolean };
type Hit = { proxy: Address; source: Address; data: Hex; isStatic: boolean; reverted: boolean };

// Read the original caller and static mode from the real proxy's manager call.
// A failed ancestor also rolls back any remote effects inside that frame.
function proxyCalls(frame: Frame, managers: Set<string>, parent?: Frame, reverted = false): Hit[] {
  const failed = reverted || !!frame.error;
  if (frame.to && managers.has(frame.to.toLowerCase()) && selectors.some(s => frame.input.startsWith(s))) {
    const { functionName, args: [source, data] } = decodeFunctionData({ abi: functions, data: frame.input });
    if (!parent?.to || frame.from.toLowerCase() !== parent.to.toLowerCase() ||
        source.toLowerCase() !== parent.from.toLowerCase() || data !== parent.input ||
        !['CALL', 'STATICCALL'].includes(parent.type)) throw Error('Expected an ordinary call through an EEZ proxy');
    if (BigInt(parent.value ?? '0x0')) throw Error('The local EEZ router supports zero-value calls');
    return [{ proxy: getAddress(frame.from), source: getAddress(source), data, isStatic: functionName === 'staticCrossChainCall', reverted: failed }];
  }
  return (frame.calls ?? []).flatMap(child => proxyCalls(child, managers, frame, failed));
}

function compiled(name: string) {
  return JSON.parse(readFileSync(join(root, 'out', name + '.sol', name + '.json'), 'utf8'));
}

export async function discover(outer: OuterCall, quote: (steps: Step[]) => Promise<Hex[]>): Promise<BatchLeg[]> {
  const rpc = ethereum();
  const d = read('deployment');
  const block = await rpc.getBlock();
  const local = await startAnvil({ port: 0 });
  try {
    const fork = createTestClient({ mode: 'anvil', chain: foundry, transport: http(local.rpcUrl) }).extend(publicActions);
    await fork.reset({ jsonRpcUrl: read('network').l1, blockNumber: block.number });
    const manager = getAddress('0x' + randomBytes(20).toString('hex'));
    const table = getAddress('0x' + randomBytes(20).toString('hex'));
    // Construct the pinned proxy runtime with the replay manager as its immutable EEZ.
    const proxyCode = (await fork.call({ account: manager, data: compiled('CrossChainProxy').bytecode.object })).data;
    const shim = compiled('LocalDiscovery');
    const managerCode = (await fork.call({ data: encodeDeployData({
      abi: shim.abi, bytecode: shim.bytecode.object, args: [table, d.registry],
    }) })).data;
    if (!proxyCode || !managerCode) throw Error('Could not initialize EEZ discovery fork');
    await fork.setCode({ address: manager, bytecode: managerCode });
    const managers = new Set([manager.toLowerCase(), d.registry.toLowerCase()]);
    const answers: (Omit<Hit, 'reverted'> & { result: Hex })[] = [];
    const steps: Step[] = [];
    for (;;) {
      await fork.setCode({ address: table, bytecode: encodeAbiParameters(tableType, [answers]) });
      const trace: Frame = await fork.transport.request({ method: 'debug_traceCall', params: [
        { from: d.settlement, to: outer.to, data: outer.data }, 'latest', { tracer: 'callTracer' },
      ] });
      const hits = proxyCalls(trace, managers);
      if (answers.some((a, i) => !hits[i] || a.proxy !== hits[i].proxy || a.source !== hits[i].source ||
          a.isStatic !== hits[i].isStatic || a.data !== hits[i].data)) throw Error('Proxy call order changed during replay');
      const next = hits[answers.length];
      if (!next) {
        if (trace.error) throw Error('Outer call reverted in discovery: ' + (trace.revertReason ?? trace.error));
        if (!steps.length) throw Error('The transaction made no EEZ proxy calls. Use the local Ethereum RPC for this call');
        if (hits.some(h => h.reverted)) throw Error('The sandbox cannot settle a proxy call inside a reverted frame');
        return steps.map(({ isStatic, ...route }, i) => ({
          isStatic, route: { ...route, callback: i === 0 ? outer.data : '0x', result: answers[i].result },
        }));
      }
      if (steps.length >= APP_MAX_CALLS) throw Error(`The local Aztec account supports at most ${APP_MAX_CALLS} proxy calls`);
      const noirApp = await fork.readContract({ address: d.settlement, abi: settlementABI(), functionName: 'noirForProxy', args: [next.proxy] });
      if (noirApp === zeroHash) throw Error('Unknown Aztec target for ' + next.proxy + '. Register its Noir address first');
      steps.push({ noirApp, evmApp: next.source, data: next.data, isStatic: next.isStatic });
      const results = await quote(steps);
      if (answers.some((a, i) => a.result !== results[i])) throw Error('Aztec results changed during discovery');
      answers.push({ ...next, result: results[steps.length - 1] });
      await fork.setCode({ address: next.proxy, bytecode: proxyCode });
    }
  } finally {
    await local.stop();
  }
}
