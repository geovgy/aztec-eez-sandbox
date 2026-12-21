// Exercise the unmodified native or simulated suites with fresh, separate
// broker processes. Use IPC for readiness, including ephemeral port selection.
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { poolSuites } from '../../src/cli-args.ts';
import { checkBrokerAddress } from '../../src/proof-config.ts';

const suite = process.argv[2]?.replace(/^test-/, '');
assert.ok(poolSuites.includes(suite), 'Choose a native suite or multi-sim');
const sim = suite === 'multi-sim';
const count = sim || suite === 'native-joint' ? 2 : 1;
const env: NodeJS.ProcessEnv = { ...process.env, EEZ_ROLLUPS: String(count), EEZ_PROOF_MODE: sim ? 'simulate' : 'native' };
mkdirSync('.state', { recursive: true });
if (sim) env.EEZ_PROOF_WINDOW_MS = '180000';
else {
  execFileSync('bash', ['scripts/prover-tools.sh'], { stdio: 'inherit' });
  env.BB_BINARY_PATH ||= resolve('.state/prover-bin/bb-avm');
  env.NOIR_EXECUTE_BINARY_PATH ||= resolve('.state/prover-bin/noir-execute');
}

const services: ChildProcess[] = [];
const brokers: string[] = [];
try {
  for (let i = 0; i < count; i++) {
    const dir = mkdtempSync(resolve('.state/broker-'));
    const child = fork(resolve('src/serve-prover.ts'), [], {
      execArgv: ['--import', './src/node-hooks.ts'],
      env: { ...env, EEZ_STATE: dir, EEZ_PROVER_PORT: '0' },
    });
    services.push(child);
    const signal = AbortSignal.timeout(30_000);
    const [url] = await Promise.race([
      once(child, 'message', { signal }),
      once(child, 'exit', { signal }).then(([code]) => { throw Error('Broker exited before startup ' + code); }),
    ]);
    assert.equal(typeof url, 'string');
    checkBrokerAddress(url);
    brokers.push(url);
  }
  const test = spawn(process.execPath, ['aztec-eez', 'test', suite], {
    stdio: 'inherit', env: { ...env, EEZ_PROVER_BROKERS: brokers.join(',') },
  });
  const [exit] = await once(test, 'exit');
  if (exit !== 0) process.exitCode = exit ?? 1;
  else assert.ok(services.every(child => child.connected));
} finally {
  await Promise.all(services.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'exit');
    if (child.connected) child.disconnect();
    const [code] = await closed;
    assert.equal(code, 0, 'Prover failed to shut down cleanly');
  }));
}
if (!process.exitCode) console.log('PASS', suite, 'with', count, count === 1 ? 'dedicated prover broker' : 'dedicated prover brokers');
