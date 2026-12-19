// Preload only in the simulated standalone test node. A strict aggregate3
// masks the inner revert with "Multicall3: call failed". Replay that exact
// candidate via eth_simulateV1, allowing each leg to report its result.
// No diagnostic request is ever forwarded to the publisher.
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, multicall3Abi } from 'viem';
import { ethereum, multicall, settlementABI, signer } from '../../src/ethereum.ts';
import { artifact, read, save } from '../../src/state.ts';

if (process.argv[1] === fileURLToPath(new URL('../../src/network.ts', import.meta.url)) &&
    process.env.EEZ_PROOF_MODE === 'simulate') {
  await import('../../src/node-hooks.ts');
  const { Multicall3 } = await import('@aztec-labs/ethereum/contracts');
  const simulate = Multicall3.simulateAggregate3;
  Multicall3.simulateAggregate3 = async (requests, tx, options) => {
    const result = await simulate(requests, tx, options);
    if (result.kind !== 'decoded') return result;
    for (const [i, request] of requests.entries()) {
      if (result.entries[i].success || request.to.toLowerCase() !== multicall.toLowerCase()) continue;
      try {
        const bundle = decodeFunctionData({ abi: multicall3Abi, data: request.data });
        if (bundle.functionName !== 'aggregate3') continue;
        const [legs] = bundle.args;
        const d = read('deployment');
        if (legs.length !== 3 || legs[2].target.toLowerCase() !== d.settlement.toLowerCase()) continue;
        const abi = settlementABI();
        const decoded = decodeFunctionData({ abi, data: legs[2].callData });
        if (decoded.functionName !== 'settle') continue;
        const [op, , signature] = decoded.args;
        const replay = async (calls: typeof legs) => {
          const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls] });
          const replayed = await simulate(requests.with(i, { ...request, data }), tx, options);
          if (replayed.kind !== 'decoded') throw Error('No per-call results for the simulation');
          return replayed.entries[i];
        };
        const inspected = await replay(legs.map(leg => ({ ...leg, allowFailure: true })));
        const isolated = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: inspected.returnData });
        let corrected;
        if (!op.fromEthereum) {
          // Positive control. Change only the stale result and its attestation,
          // then put the original strict inner multicall back around all legs.
          const rpc = ethereum();
          const current = await rpc.readContract({ address: d.counter, abi: artifact('LocalCounter', 'LocalComposer').abi,
            functionName: 'value' });
          const next = { ...op, result: current + 1 };
          const hash = await rpc.readContract({ address: d.settlement, abi, functionName: 'proofDigest', args: [next] });
          const callData = encodeFunctionData({ abi, functionName: 'settle', args: [next, await signer.sign({ hash }), signature] });
          const control = await replay(legs.with(2, { ...legs[2], callData }));
          corrected = { current, success: control.success };
        }
        save('preview-' + op.id, { request, failure: result.entries[i], isolated, corrected });
      } catch (error) {
        // Leave the actual sequencer decision untouched even on a test failure.
        console.error('Unable to inspect rejected simulation', error);
      }
    }
    return result;
  };
}
