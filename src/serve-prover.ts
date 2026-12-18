import { BBNativeRollupProver } from '@aztec-labs/bb-prover';
import { TestCircuitProver } from '@aztec-labs/bb-prover/test';
import { getProverEnvVars } from '@aztec-labs/prover-client/config';
import { nativeConfig, proofMode, proofWindow } from './proof-config.ts';
import { startProverService } from './prover-service.ts';

const mode = proofMode();
if (mode === 'mock') throw Error('Use EEZ_PROOF_MODE=native or simulate with make prover-broker');
const count = Number(process.env.EEZ_PROVER_AGENTS ?? 1);
const worker = mode === 'native'
  ? await BBNativeRollupProver.new({ ...getProverEnvVars(), ...nativeConfig(count) })
  : new TestCircuitProver();
const port = Number(process.env.EEZ_PROVER_PORT ?? 8079);
const service = await startProverService(worker, proofWindow(), count, port);
console.log('EEZ prover broker ready', service.url, mode, count, 'agent(s)');
process.send?.(service.url);
await new Promise<void>(resolve => {
  process.once('SIGINT', resolve);
  process.once('SIGTERM', resolve);
  process.once('disconnect', resolve);
});
await service.stop();
