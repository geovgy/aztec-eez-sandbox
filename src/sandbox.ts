// Keep this module usable before bootstrap, without the SDK or generated ABIs.
import { cliName } from './cli-name.ts';
import { spawn } from 'node:child_process';
import { once as onEvent } from 'node:events';
import { mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '..');
const runDir = resolve(root, process.env.EEZ_RUN_DIR || '.state');
const state = resolve(root, process.env.EEZ_STATE || join(runDir, 'active'));
const home = resolve(root, process.env.AZTEC_HOME || join(homedir(), '.aztec'));
const tools = join(home, 'versions/6.0.0');
export const forge = join(tools, 'internal-bin/forge');

const env = {
  ...process.env,
  AZTEC_HOME: home,
  PATH: [join(tools, 'internal-bin'), join(tools, 'bin'), process.env.PATH].join(':'),
  ANVIL_BIN: join(tools, 'internal-bin/anvil'),
  FORGE_BIN: forge,
  EEZ_RUN_DIR: runDir,
  EEZ_CLI_CWD: process.cwd(),
  EEZ_CLI_NAME: cliName,
  RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || '1',
  UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '2',
};

// Let suite cleanup run before the launcher propagates the child's exit status.
export class CommandFailure extends Error {
  status: number;
  signal: NodeJS.Signals | null;

  constructor(status: number | null, signal: NodeJS.Signals | null) {
    super();
    this.status = status ?? 1;
    this.signal = signal;
  }
}

type Options = { cwd?: string; progress?: boolean; quiet?: boolean; env?: NodeJS.ProcessEnv; interactive?: boolean };

export async function run(command: string, args: string[], options: Options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? root,
    env: { ...env, LOG_LEVEL: process.env.LOG_LEVEL || (options.quiet ? 'silent' : 'warn'), ...options.env },
    stdio: ['inherit', options.progress ? 2 : 1, 'inherit'],
    // Include grandchildren (e.g. the command under flock) when interrupted.
    detached: !options.interactive,
  });
  let interrupted: NodeJS.Signals | undefined;
  function forward(signal: NodeJS.Signals) {
    interrupted = signal;
    if (child.pid) {
      try { process.kill(options.interactive ? child.pid : -child.pid, signal); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; }
    }
  }
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  try {
    const [status, signal] = await onEvent(child, 'exit');
    if (interrupted || status !== 0) throw new CommandFailure(status, interrupted ?? signal);
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
  }
}

const compiled = new Set<string>();
export async function compile(directory: string) {
  const cwd = resolve(root, directory);
  if (compiled.has(cwd)) return;
  await run('aztec', ['compile'], { cwd, progress: true });
  compiled.add(cwd);
}

function isFile(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile();
}

// Ordered test suites and Make goals share prerequisites within one process.
export function once<Args extends unknown[]>(task: (...args: Args) => Promise<void>) {
  let done = false;
  return async (...args: Args) => {
    if (!done) await task(...args);
    done = true;
  };
}

// Keep the controlling terminal for package managers that prompt via sudo.
export const bootstrap = once(() => run('bash', ['scripts/bootstrap.sh'], { progress: true, interactive: true }));

export const build = once(async () => {
  await bootstrap();
  await run(forge, ['build', '-j', '1', '--skip', 'test', '--skip', 'script'], { progress: true });
  await run('node', ['scripts/abis.mjs'], { progress: true });
  await compile('noir');
});

export async function typecheck() {
  await build();
  await run('node_modules/.bin/tsc', []);
}

// Build artifacts are shared. Startup, router deployment and locks belong to
// one network, including when a command mixes disposable and reusable suites.
export function networkCommands(settings: NodeJS.ProcessEnv = {}) {
  const lock = join(settings.EEZ_RUN_DIR ?? runDir, 'operation.lock');
  function operation(script: string, args: string[] = [], options: Pick<Options, 'progress' | 'quiet'> = {}) {
    return run('flock', [lock, 'node', script, ...args], { env: settings, ...options });
  }
  const network = once(async () => {
    await build();
    await run('bash', ['scripts/network.sh', 'up'], { env: settings, progress: true });
  });
  const up = once(async ({ progress = false } = {}) => {
    await network();
    for (const dir of ['custom-router', 'discovery-router', 'ethereum-proxy']) await compile(dir);
    await operation('src/run-nodes.ts', ['src/custom-cli.ts', 'up'], { progress });
  });
  const down = () => run('bash', ['scripts/network.sh', 'down'], { env: settings });
  return { network, up, down, operation };
}

export const active = networkCommands();
export const { network, up, down, operation } = active;

export const pricebook = once(async () => {
  await up({ progress: true });
  await compile('examples/custom/noir');
});

export async function deploy(directory = join(root, 'examples/starter')) {
  const app = resolve(directory);
  if (!isFile(join(app, 'deploy.ts')) || !statSync(join(app, 'noir'), { throwIfNoEntry: false })?.isDirectory()) {
    throw Error(`Expected deploy.ts and a noir directory in ${app}`);
  }
  await up({ progress: true });
  await compile(join(app, 'noir'));
  await operation(join(app, 'deploy.ts'));
}

export async function deployPricebook() {
  await pricebook();
  await operation('examples/custom/deploy.ts');
}

export const demos = {
  async counter() {
    await up({ progress: true });
    await compile('examples/counter/noir');
    await operation('src/demo.ts');
  },
  async pricebook() {
    await pricebook();
    await operation('examples/custom/demo.ts');
  },
  async swap() {
    await up({ progress: true });
    await compile('examples/swap/noir');
    await operation('examples/swap/demo.ts');
  },
};

export function call(action: string, args: string[]) {
  const needsRouter = action !== 'compose' && action !== 'recover';
  if (!isFile(join(state, 'deployment.json')) || (needsRouter && !isFile(join(state, 'custom.json')))) {
    throw Error(`Start the local EEZ router with ${cliName} up first.`);
  }
  // Recovery takes its own L1 lock and can run inside an already locked test.
  if (action === 'recover') return run('node', ['src/recover.ts', ...args], { quiet: true });
  // A caller may have only an EEZ_STATE metadata copy in this checkout.
  mkdirSync(runDir, { recursive: true });
  return operation('src/custom-cli.ts', [action, ...args], { quiet: true });
}
