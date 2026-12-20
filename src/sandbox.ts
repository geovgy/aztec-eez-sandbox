// Keep this module usable before bootstrap, without the SDK or generated ABIs.
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const runDir = resolve(root, process.env.EEZ_RUN_DIR || '.state');
const state = resolve(root, process.env.EEZ_STATE || join(runDir, 'active'));
const home = resolve(root, process.env.AZTEC_HOME || join(homedir(), '.aztec'));
const tools = join(home, 'versions/6.0.0');
const forge = join(tools, 'internal-bin/forge');

const env = {
  ...process.env,
  AZTEC_HOME: home,
  PATH: [join(tools, 'internal-bin'), join(tools, 'bin'), process.env.PATH].join(':'),
  ANVIL_BIN: join(tools, 'internal-bin/anvil'),
  FORGE_BIN: forge,
  EEZ_RUN_DIR: runDir,
  EEZ_CLI_CWD: process.cwd(),
  RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || '1',
  UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '2',
};

function run(command: string, args: string[], { cwd = root, progress = false, quiet = false } = {}) {
  const result = spawnSync(command, args, {
    cwd, env: { ...env, LOG_LEVEL: process.env.LOG_LEVEL || (quiet ? 'silent' : 'warn') },
    stdio: ['inherit', progress ? 2 : 1, 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function compile(directory: string) {
  run('aztec', ['compile'], { cwd: resolve(root, directory), progress: true });
}

function isFile(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile();
}

function operation(script: string, args: string[] = [], options: { progress?: boolean; quiet?: boolean } = {}) {
  run('flock', [join(runDir, 'operation.lock'), 'node', script, ...args], options);
}

// Ordered test suites and Make goals share prerequisites within one process.
function once<Args extends unknown[]>(task: (...args: Args) => void) {
  let done = false;
  return (...args: Args) => {
    if (!done) task(...args);
    done = true;
  };
}

export const bootstrap = once(() => run('bash', ['scripts/bootstrap.sh'], { progress: true }));

export const build = once(() => {
  bootstrap();
  run(forge, ['build', '-j', '1', '--skip', 'test', '--skip', 'script'], { progress: true });
  run('node', ['scripts/abis.mjs'], { progress: true });
  compile('noir');
});

export function typecheck() {
  build();
  run('node_modules/.bin/tsc', []);
}

export const network = once(() => {
  build();
  run('bash', ['scripts/network.sh', 'up'], { progress: true });
});

export function down() {
  run('bash', ['scripts/network.sh', 'down']);
}

export const up = once(({ progress = false } = {}) => {
  network();
  for (const dir of ['custom-router', 'discovery-router', 'ethereum-proxy']) compile(dir);
  operation('src/run-nodes.ts', ['src/custom-cli.ts', 'up'], { progress });
});

export const pricebook = once(() => {
  up({ progress: true });
  compile('examples/custom/noir');
});

export function deploy(directory = join(root, 'examples/starter')) {
  const app = resolve(directory);
  if (!isFile(join(app, 'deploy.ts')) || !statSync(join(app, 'noir'), { throwIfNoEntry: false })?.isDirectory()) {
    throw Error(`Expected deploy.ts and a noir directory in ${app}`);
  }
  up({ progress: true });
  compile(join(app, 'noir'));
  operation(join(app, 'deploy.ts'));
}

export function deployPricebook() {
  pricebook();
  operation('examples/custom/deploy.ts');
}

export const demos = {
  counter() {
    up({ progress: true });
    compile('examples/counter/noir');
    operation('src/demo.ts');
  },
  pricebook() {
    pricebook();
    operation('examples/custom/demo.ts');
  },
  swap() {
    up({ progress: true });
    compile('examples/swap/noir');
    operation('examples/swap/demo.ts');
  },
};

export const suites = {
  e2e() {
    network();
    operation('src/e2e.ts');
  },
  'call-tree'() {
    up({ progress: true });
    compile('tests/call-tree/noir');
    operation('tests/call-tree/test.ts');
  },
  routes() {
    pricebook();
    operation('examples/custom/test-routes.ts');
  },
  reference() {
    bootstrap();
    mkdirSync(join(root, '.state'), { recursive: true });
    run('flock', ['.state/reference.lock', 'bash', 'scripts/reference.sh']);
  },
};

export function call(action: string, args: string[]) {
  const needsRouter = action !== 'compose' && action !== 'recover';
  if (!isFile(join(state, 'deployment.json')) || (needsRouter && !isFile(join(state, 'custom.json')))) {
    throw Error('Start the local EEZ router with ./eez up first.');
  }
  // Recovery takes its own L1 lock and can run inside an already locked test.
  if (action === 'recover') return run('node', ['src/recover.ts', ...args], { quiet: true });
  // A caller may have only an EEZ_STATE metadata copy in this checkout.
  mkdirSync(runDir, { recursive: true });
  operation('src/custom-cli.ts', [action, ...args], { quiet: true });
}
