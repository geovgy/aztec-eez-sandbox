// Test orchestration must also load before bootstrap, without the Aztec SDK.
import { cliName } from './cli-name.ts';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  bootstrap, build, compile, forge, network, networkCommands, once, operation, pricebook, root, run, up,
} from './sandbox.ts';

const state = join(root, '.state');
function temporary(prefix: string) {
  mkdirSync(state, { recursive: true });
  return mkdtempSync(join(state, prefix + '-'));
}

// A caller may be using saved metadata or a peer on a reusable network.
const isolated = {
  EEZ_RUN_DIR: undefined, EEZ_STATE: undefined, EEZ_GROUP: undefined,
  EEZ_SHARED_L1: undefined, EEZ_NODE_SLOT: undefined,
};
type Network = ReturnType<typeof networkCommands>;
type NetworkEnv = NodeJS.ProcessEnv & { EEZ_RUN_DIR: string };

async function withNetwork(
  prefix: string,
  settings: NodeJS.ProcessEnv,
  task: (net: Network, env: NetworkEnv) => Promise<void>,
) {
  const env = { ...isolated, ...settings, EEZ_RUN_DIR: temporary(prefix) };
  const net = networkCommands(env);
  let completed = false;
  try {
    await task(net, env);
    completed = true;
  } finally {
    // Keep the journal and timing records for inspection, even on failure.
    try {
      await net.down();
    } catch (error) {
      console.error('Could not stop the test network in', env.EEZ_RUN_DIR);
      if (completed) throw error; // Preserve the original suite failure otherwise.
    }
  }
}

async function parity() {
  await build();
  await run(forge, ['build', '-j', '1', 'test/ReferenceChecks.sol']);
  await run(forge, ['test', '-j', '1', '--match-path', 'test/Gas.t.sol']);
  await run('node', ['tests/parity/bounds.ts'], { env: isolated });
  await compile('tests/call-tree/noir');
  await compile('tests/parity/noir');
  await withNetwork('parity', { EEZ_HIGH_GAS: '1', EEZ_ROLLUPS: '1' }, async net => {
    await net.up({ progress: true });
    await net.operation('tests/parity/test.ts');
  });
}

async function multi(settings: NodeJS.ProcessEnv = {}, oneSettlement = false) {
  await build();
  await compile('tests/multi/noir');
  const mode = settings.EEZ_PROOF_MODE ?? process.env.EEZ_PROOF_MODE ?? 'mock';
  await withNetwork('multi', { EEZ_ROLLUPS: '2', ...settings }, async (net, env) => {
    if (mode === 'mock') await run('bash', ['tests/multi/deployment.sh'], { env });
    await net.up({ progress: true });
    if (mode === 'mock') await run('node', ['tests/multi/deployment.ts'], { env });
    await net.operation('tests/multi/test.ts', oneSettlement ? ['--one-settlement'] : []);
    if (mode !== 'native') {
      await net.operation('tests/multi/ethereum.ts');
      await net.operation('tests/multi/rollback.ts');
    }
    if (mode === 'mock') await run('node', ['tests/multi/deployment.ts', '--after-settlement'], { env });
  });
}

async function many() {
  await build();
  await compile('tests/multi/noir');
  await withNetwork('many', { EEZ_ROLLUPS: process.env.EEZ_ROLLUPS ?? '3' }, async (net, env) => {
    await net.up({ progress: true });
    await net.operation('tests/multi/many.ts');
    await run('node', ['tests/multi/deployment.ts', '--after-settlement'], { env });
  });
}

async function brokerTest() {
  await build();
  await run('node', ['tests/proof/broker.ts'], { env: isolated });
  const mode = process.env.EEZ_PROOF_MODE === 'native' ? 'native' : 'simulate';
  await withNetwork('broker-test', {
    EEZ_ROLLUPS: '1', EEZ_PROOF_WINDOW_MS: '72000', EEZ_PROOF_MODE: mode,
  }, async (_, env) => {
    // The driver starts the network after its test broker is listening.
    await run('node', ['tests/proof/broker-settlement.ts'], { env });
  });
}

const native = {
  EEZ_PROOF_MODE: 'native',
  BB_BINARY_PATH: process.env.BB_BINARY_PATH || join(state, 'prover-bin/bb-avm'),
  NOIR_EXECUTE_BINARY_PATH: process.env.NOIR_EXECUTE_BINARY_PATH || join(state, 'prover-bin/noir-execute'),
};
const proverTools = once(async () => {
  if (!process.env.BB_BINARY_PATH || !process.env.NOIR_EXECUTE_BINARY_PATH) {
    await run('bash', ['scripts/prover-tools.sh']);
  }
});

export async function proverBroker() {
  const mode = process.env.EEZ_PROOF_MODE ?? 'native';
  if (mode !== 'native' && mode !== 'simulate') throw Error(`Set EEZ_PROOF_MODE to native or simulate for ${cliName} prover-broker`);
  await build();
  if (mode === 'native') await proverTools();
  const env = { ...isolated, ...(mode === 'native' ? native : {}), EEZ_STATE: temporary('broker') };
  await run('node', ['--import', './src/node-hooks.ts', 'src/serve-prover.ts'], { env });
}

const workers = once(async () => {
  await build();
  await proverTools();
  const dir = temporary('worker-test');
  try {
    await run('node', ['--import', './src/node-hooks.ts', 'tests/proof/worker.ts'], {
      env: { ...isolated, ...native, EEZ_STATE: dir },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function nativeTest(timing: boolean) {
  await workers();
  await withNetwork('native', { ...native, EEZ_ROLLUPS: '1' }, async (net, env) => {
    console.log('Native run directory', env.EEZ_RUN_DIR);
    try {
      await net.network();
    } catch (error) {
      const active = join(env.EEZ_RUN_DIR, 'active');
      for (const name of existsSync(active) ? readdirSync(active) : []) {
        if (!/^rejected-.*\.json$/.test(name)) continue;
        const record = readFileSync(join(active, name), 'utf8');
        console.error(record);
        if (timing && record.includes('Aztec proof missed its publication window')) {
          await run('node', ['tests/proof/timeout.ts', '--native'], { env });
        }
      }
      throw error;
    }
    await run('node', [timing ? 'tests/proof/native-timing.ts' : 'src/e2e.ts'], { env });
  });
}

export const suites = {
  async e2e() {
    await network();
    await operation('src/e2e.ts');
  },
  async 'call-tree'() {
    await up({ progress: true });
    await compile('tests/call-tree/noir');
    await operation('tests/call-tree/test.ts');
  },
  async routes() {
    await pricebook();
    await operation('examples/custom/test-routes.ts');
  },
  async reference() {
    await bootstrap();
    mkdirSync(state, { recursive: true });
    await run('flock', ['.state/reference.lock', 'bash', 'scripts/reference.sh']);
  },
  parity,
  multi: () => multi(),
  'multi-many': many,
  'multi-sim': () => multi({ EEZ_PROOF_MODE: 'simulate', EEZ_SERIAL_PROVER: '1', EEZ_PROOF_WINDOW_MS: '180000' }),
  async batch() {
    await build();
    await run('node', ['tests/batch/test.ts'], { env: { ...isolated, EEZ_STATE: temporary('batch') } });
  },
  async proof() {
    await build();
    await run(forge, ['test', '-j', '1', '--match-path', 'test/ProofPolicy.t.sol']);
    await run('node', ['tests/proof/deadline.ts'], { env: isolated });
    await run('bash', ['scripts/epoch-fixture.sh']);
    await run('node', ['tests/proof/test.ts'], { env: { ...isolated, EEZ_STATE: temporary('proof') } });
  },
  async circuits() {
    await build();
    mkdirSync(state, { recursive: true });
    await run('bash', ['scripts/test-circuits.sh'], { env: isolated });
  },
  'prover-broker': brokerTest,
  async 'prover-pool'(suite = 'native-timing') {
    await build();
    await run('node', ['tests/proof/pool.ts', suite], { env: isolated });
  },
  'native-workers': workers,
  'native-timing': () => nativeTest(true),
  native: () => nativeTest(false),
  async 'native-joint'() {
    await workers();
    await multi(native, true);
  },
};
