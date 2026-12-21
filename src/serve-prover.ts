import { cliName } from './cli-name.ts';
import { BBNativeRollupProver } from '@aztec-labs/bb-prover';
import { TestCircuitProver } from '@aztec-labs/bb-prover/test';
import { getProverEnvVars } from '@aztec-labs/prover-client/config';
import { nativeConfig, nativeThreads, proofMode, proofWindow } from './proof-config.ts';
import { startProverService } from './prover-service.ts';

const mode = proofMode();
if (mode === 'mock') throw Error(`Use EEZ_PROOF_MODE=native or simulate with ${cliName} prover-broker`);
const count = Number(process.env.EEZ_PROVER_AGENTS ?? 1);
async function nativeWorkers() {
  const config = { ...getProverEnvVars(), ...nativeConfig(count) };
  const shared = await BBNativeRollupProver.new(config);
  const threads = nativeThreads(1);
  console.log('Native prover threads per concurrent job', config.eezProverThreads, 'per exclusive job', threads);
  if (threads === config.eezProverThreads) return { shared };
  // Each SDK operation starts its own bb process. The second factory
  // only changes thread allocation, including for file-backed proofs.
  const exclusiveConfig = { ...config, eezProverThreads: threads };
  const exclusive = await BBNativeRollupProver.new(exclusiveConfig);
  return { shared, exclusive };
}
const { shared, exclusive } = mode === 'native' ? await nativeWorkers() : { shared: new TestCircuitProver(), exclusive: undefined };
const port = Number(process.env.EEZ_PROVER_PORT ?? 8079);
const service = await startProverService(shared, proofWindow(), count, port, exclusive);
console.log('EEZ prover broker ready', service.url, mode, count, 'agent(s)');
if (process.connected) process.send?.(service.url);
await new Promise<void>(resolve => {
  if (process.send && !process.connected) return resolve();
  process.once('SIGINT', resolve);
  process.once('SIGTERM', resolve);
  process.once('disconnect', resolve);
});
await service.stop();
