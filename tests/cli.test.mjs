// Run with node --test tests/cli.test.mjs, including before the first bootstrap.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'eez cli ')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, 'checkout');
  const home = join(cwd, 'Aztec home');
  const bin = join(home, 'versions/6.0.0/internal-bin');
  const run = join(cwd, 'run directory');
  const trace = join(cwd, 'trace');
  const env = { ...process.env, AZTEC_HOME: home, EEZ_RUN_DIR: run, TRACE: trace };
  for (const key of ['EEZ_STATE', 'EEZ_ROLLUPS', 'REQUEST', 'SENDER', 'APP', 'FAIL_STEP']) delete env[key];
  for (const dir of ['src', 'scripts', 'noir', 'custom-router', 'discovery-router', 'ethereum-proxy',
    'examples/custom/noir', 'examples/starter/noir', 'tests/call-tree/noir']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const file of ['package.json', 'Makefile', 'eez', 'scripts/make.mjs', 'src/sandbox.ts', 'src/cli-args.ts', 'src/limits.ts']) {
    copyFileSync(join(import.meta.dirname, '..', file), join(root, file));
  }
  // Record each command and working directory without loading the SDK.
  mkdirSync(bin, { recursive: true });
  for (const file of [join(root, 'scripts/bootstrap.sh'), join(root, 'scripts/network.sh'),
    ...['forge', 'aztec', 'node', 'flock'].map(name => join(bin, name))]) {
    writeFileSync(file, `#!/bin/bash
name=$(basename "$0")
printf '%s' "$PWD/$name" >> "$TRACE"
if (( $# )); then printf '\\t%s' "$@" >> "$TRACE"; fi
printf '\\n' >> "$TRACE"
echo "$name"
if [[ "$FAIL_STEP" == "$name" ]]; then exit 17; fi
`, { mode: 0o755 });
  }
  function execute(command, args, status, options = {}) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', ...options });
    if (result.error) throw result.error;
    assert.equal(result.status, status, `${command} ${args.join(' ')}\n${result.stderr}`);
    return result;
  }
  const cli = (args, status = 0) => execute(join(root, 'eez'), args, status);
  const make = (args, status = 0) => execute('make', args, status, { cwd: root });
  const steps = () => existsSync(trace)
    ? readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => line.replace(root + '/', '').split('\t'))
    : [];
  return { root, cwd, run, env, cli, make, steps };
}

test('help, malformed commands and missing state never bootstrap or create state', t => {
  const { cli, steps, root, run } = fixture(t);
  const help = cli([]).stdout;
  assert.equal(cli(['--help']).stdout, help);
  assert.equal(cli(['up', '--help']).stdout, help);
  for (const text of ['deploy [--app', 'register NAME', 'register --file', 'compose --file REQUEST.json',
    'build pricebook', 'demo counter', 'test e2e call-tree routes', 'recover ID']) assert.ok(help.includes(text));
  for (const args of [
    ['compose', '--id', '0x' + 'ff'.repeat(32), 'books', 'f()'], ['compose', 'books', 'f)('],
    ['to-ethereum', '--id', '0x' + '00'.repeat(32), 'books', 'f()'],
    ['to-ethereum', '--extra', '0x' + '01'.repeat(497), 'books', 'f()'],
    ['to-ethereum', '--extra', '0x1', 'books', 'f()'],
    ['unknown', '--help'], ['compose', '--id', 'bad', 'books', 'f()'], ['compose', 'books', 'oops'],
    ['to-aztec', 'books', 'price(uint256)', '7'], ['to-ethereum', 'books', 'f()', '--callback', 'g()'],
    ['to-aztec', '--extra', '0xab', 'books', 'f()', '--callback', 'g()'],
    ['unknown'], ['network'], ['down', 'extra'], ['build', 'bad'], ['demo', 'constructor'],
    ['test', 'e2e', 'unknown'], ['deploy', '--app'], ['deploy', 'pricebook', '--app', 'x'],
    ['register'], ['register', '--file'], ['register', '--file', 'pair', 'extra'], ['recover', 'bad'],
    ['compose', '--file'], ['compose', '--chain', 'aztec'], ['compose', '--file=x', '--chain=aztec'],
    ['simulate', '--file', '--sender', 'address'], ['call'], ['to-ethereum', 'pair', 'f()', '--then'],
  ]) assert.match(cli(args, 2).stderr, /--help/);
  assert.match(cli(['call', 'request.json'], 1).stderr, /\.\/eez up/);
  assert.deepEqual(steps(), []);
  for (const path of [run, join(root, '.state'), join(root, 'node_modules')]) assert.ok(!existsSync(path));
});

test('ordered suites share setup, use the two distinct locks and preserve argument boundaries', t => {
  const { cli, steps, run } = fixture(t);
  const lock = join(run, 'operation.lock');
  cli(['test', 'e2e', 'call-tree', 'routes', 'reference']);
  assert.deepEqual(steps(), [
    ['bootstrap.sh'], ['forge', 'build', '-j', '1', '--skip', 'test', '--skip', 'script'],
    ['node', 'scripts/abis.mjs'], ['noir/aztec', 'compile'], ['network.sh', 'up'],
    ['flock', lock, 'node', 'src/e2e.ts'],
    ['custom-router/aztec', 'compile'], ['discovery-router/aztec', 'compile'], ['ethereum-proxy/aztec', 'compile'],
    ['flock', lock, 'node', 'src/run-nodes.ts', 'src/custom-cli.ts', 'up'],
    ['tests/call-tree/noir/aztec', 'compile'], ['flock', lock, 'node', 'tests/call-tree/test.ts'],
    ['examples/custom/noir/aztec', 'compile'], ['flock', lock, 'node', 'examples/custom/test-routes.ts'],
    ['flock', '.state/reference.lock', 'bash', 'scripts/reference.sh'],
  ]);
});

test('reference alone and shutdown skip the network build, and a failed build stops immediately', t => {
  const { cli, steps, env } = fixture(t);
  cli(['test', 'reference']);
  cli(['down']);
  env.FAIL_STEP = 'forge';
  cli(['deploy', 'pricebook'], 17);
  assert.deepEqual(steps().map(row => row[0]), ['bootstrap.sh', 'flock', 'network.sh', 'bootstrap.sh', 'forge']);
  assert.deepEqual(steps()[2], ['network.sh', 'down']);
});

test('deployment resolves explicit apps from the caller and keeps progress off stdout', t => {
  const { cli, steps, cwd, root } = fixture(t);
  const app = join(cwd, 'my app');
  mkdirSync(app);
  writeFileSync(join(app, 'noir'), '');
  writeFileSync(join(app, 'deploy.ts'), '');
  assert.match(cli(['deploy', '--app', 'my app'], 1).stderr, /noir directory/);
  assert.deepEqual(steps(), []);
  rmSync(join(app, 'noir'));
  mkdirSync(join(app, 'noir'));
  writeFileSync(join(root, 'examples/starter/deploy.ts'), '');
  for (const [args, dir] of [[['--app', 'my app'], app], [[], join(root, 'examples/starter')]]) {
    const { stdout, stderr } = cli(['deploy', ...args]);
    assert.equal(stdout, 'flock\n');
    assert.match(stderr, /bootstrap.sh/);
    assert.equal(steps().at(-1).at(-1), join(dir, 'deploy.ts'));
  }
});

test('Make compatibility preserves default help, usage errors and quoted arguments', t => {
  const { make, steps, run, root } = fixture(t);
  const sender = '0x' + '01'.repeat(20);
  const help = make([]).stdout;
  assert.match(help, /make counter-demo/);
  assert.equal(make(['help']).stdout, help);
  assert.equal(make(['REQUEST=request.json']).stdout, help);
  for (const goal of ['eez-register', 'eez-simulate']) assert.match(make([goal], 2).stderr, /REQUEST=/);
  mkdirSync(join(run, 'active'), { recursive: true });
  for (const name of ['deployment', 'custom']) writeFileSync(join(run, 'active', name + '.json'), '{}');
  make(['eez-simulate', 'REQUEST=my request.json', 'SENDER=' + sender]);
  make(['eez-register', 'REQUEST=my pair.json']);
  assert.deepEqual(steps().map(row => row.slice(4)), [
    ['simulate', '--file', 'my request.json', '--sender', sender],
    ['register', join(root, 'my pair.json')],
  ]);
});

test('Make goals run in order and share the base build, network and router', t => {
  const { make, steps } = fixture(t);
  assert.match(make(['build', 'typo', 'network-down'], 2).stderr, /typo/);
  assert.deepEqual(steps(), []);
  make(['-j', '2', 'build', 'network-up', 'eez-up', 'test-e2e', 'test-call-tree', 'test-routes']);
  const trace = steps();
  for (const program of ['bootstrap.sh', 'forge', 'network.sh', 'custom-router/aztec']) {
    assert.equal(trace.filter(row => row[0] === program).length, 1, program);
  }
  assert.deepEqual(trace.filter(row => row[0] === 'flock').map(row => row[3]),
    ['src/run-nodes.ts', 'src/e2e.ts', 'tests/call-tree/test.ts', 'examples/custom/test-routes.ts']);
});

test('multi-up and isolated suites run their implicit CLI prerequisites', t => {
  const { make, root, steps } = fixture(t);
  writeFileSync(join(root, 'scripts/network.sh'), 'echo "$EEZ_ROLLUPS" >> "$TRACE"\n');
  make(['multi-up']);
  make(['multi-up', 'EEZ_ROLLUPS=3']);
  assert.deepEqual(steps().filter(row => row[0] === '2' || row[0] === '3'), [['2'], ['3']]);
  assert.equal(steps().filter(row => row[3] === 'src/run-nodes.ts').length, 2);
  const start = steps().length;
  make(['test-batch']);
  assert.deepEqual(steps().slice(start).map(row => row[0]), ['bootstrap.sh', 'forge', 'node', 'noir/aztec', 'node']);
  assert.deepEqual(steps().at(-1), ['node', 'tests/batch/test.ts']);
});

test('cold recovery, registration and batched callbacks go to the correct workers', t => {
  const { cli, steps, cwd, env } = fixture(t);
  const state = join(cwd, 'metadata');
  const id = '0x0000' + '01'.repeat(30);
  const evm = '0x' + '02'.repeat(20);
  const noir = '0x' + '03'.repeat(32);
  env.EEZ_STATE = state;
  mkdirSync(state);
  writeFileSync(join(state, 'deployment.json'), '{}');
  cli(['recover', id]);
  cli(['compose', '--id', id, '--chain=ethereum', evm, 'f(int256)', '-1']);
  cli(['compose', '--sender=' + evm, '--file=my calls.json']);
  cli(['register', evm], 1);
  cli(['call', 'my request.json'], 1);
  writeFileSync(join(state, 'custom.json'), '{}');
  cli(['register', evm]);
  cli(['register', 'books', noir, evm]);
  cli(['register', '--file=my pair.json']);
  cli(['call', 'my request.json']);
  const maxExtra = ['to-ethereum', '--extra', '0x' + '01'.repeat(496), 'books', 'f()'];
  cli(maxExtra);
  const batch = ['to-aztec', 'books', 'f()', '--callback', 'g(address)', '@proxy', '--then', '--static', 'books', 'h()'];
  cli(batch);
  const [recovery, ...calls] = steps();
  assert.deepEqual(recovery, ['node', 'src/recover.ts', id]);
  assert.deepEqual(calls.map(row => row.slice(4)), [
    ['compose', '--id', id, '--chain=ethereum', evm, 'f(int256)', '-1'],
    ['compose', '--sender=' + evm, '--file=my calls.json'],
    ['register-proxy', evm],
    ['register', 'books', noir, evm],
    ['register', join(cwd, 'my pair.json')],
    ['call', join(cwd, 'my request.json')],
    maxExtra,
    batch,
  ]);
});
