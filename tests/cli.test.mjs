// Run with node --test tests/cli.test.mjs, including before the first bootstrap.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const recorded = [
  'EEZ_RUN_DIR', 'EEZ_STATE', 'EEZ_GROUP', 'EEZ_ROLLUPS', 'EEZ_HIGH_GAS', 'EEZ_PROOF_MODE',
  'EEZ_SERIAL_PROVER', 'EEZ_PROOF_WINDOW_MS', 'EEZ_PROVER_BROKERS', 'BB_BINARY_PATH', 'NOIR_EXECUTE_BINARY_PATH',
];

function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'aztec-eez cli ')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, 'checkout');
  const home = join(cwd, 'Aztec home');
  const bin = join(home, 'versions/6.0.0/internal-bin');
  const run = join(cwd, 'run directory');
  const trace = join(cwd, 'trace');
  const env = { ...process.env, AZTEC_HOME: home, TRACE: trace };
  for (const key of [...recorded, 'REQUEST', 'SENDER', 'APP', 'SUITE', 'FAIL_STEP']) delete env[key];
  env.EEZ_RUN_DIR = run;
  for (const dir of ['src', 'scripts', 'noir', 'custom-router', 'discovery-router', 'ethereum-proxy',
    'examples/custom/noir', 'examples/starter/noir', 'tests/call-tree/noir', 'tests/multi/noir', 'tests/parity/noir']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const file of ['package.json', 'Makefile', 'aztec-eez', 'scripts/make.mjs',
    'src/cli-name.ts', 'src/sandbox.ts', 'src/cli-suites.ts', 'src/cli-args.ts', 'src/limits.ts']) {
    copyFileSync(join(import.meta.dirname, '..', file), join(root, file));
  }
  // Record each command and working directory without loading the SDK.
  mkdirSync(bin, { recursive: true });
  for (const file of [join(root, 'scripts/bootstrap.sh'), join(root, 'scripts/network.sh'),
    join(root, 'scripts/epoch-fixture.sh'), join(root, 'scripts/test-circuits.sh'),
    join(root, 'scripts/prover-tools.sh'), join(root, 'tests/multi/deployment.sh'),
    ...['forge', 'aztec', 'node', 'flock'].map(name => join(bin, name))]) {
    writeFileSync(file, `#!/bin/bash
name=$(basename "$0")
printf '%s\\t' ${recorded.map(key => '"$' + key + '"').join(' ')} >> "$TRACE"
printf '%s' "$PWD/$name" >> "$TRACE"
if (( $# )); then printf '\\t%s' "$@" >> "$TRACE"; fi
printf '\\n' >> "$TRACE"
echo "$name"
if [[ -n "$FAIL_STEP" && ( "$FAIL_STEP" == "$name" || " $* " == *" $FAIL_STEP "* ) ]]; then exit 17; fi
`, { mode: 0o755 });
  }
  function execute(command, args, status, options = {}) {
    const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', ...options });
    if (result.error) throw result.error;
    assert.equal(result.status, status, `${command} ${args.join(' ')}\n${result.stderr}`);
    return result;
  }
  const cli = (args, status = 0) => execute(join(root, 'aztec-eez'), args, status);
  const make = (args, status = 0) => execute('make', args, status, { cwd: root });
  function records() {
    if (!existsSync(trace)) return [];
    return readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => {
      const fields = line.split('\t');
      const settings = Object.fromEntries(recorded.map(key => [key, fields.shift()]));
      fields[0] = fields[0].replace(root + '/', '');
      return { ...settings, args: fields };
    });
  }
  const steps = () => records().map(row => row.args);
  return { root, bin, cwd, run, env, cli, make, records, steps };
}

test('help, malformed commands and missing state never bootstrap or create state', t => {
  const { cli, steps, root, run } = fixture(t);
  const help = cli([]).stdout;
  assert.equal(cli(['--help']).stdout, help);
  assert.equal(cli(['up', '--help']).stdout, help);
  for (const text of ['deploy [--app', 'register NAME', 'register --file', 'compose --file REQUEST.json',
    'build pricebook', 'demo counter', 'test e2e call-tree routes', 'recover ID',
    'up [--rollups N]', 'multi-up', 'prover-broker', 'test prover-pool [--suite NAME]',
    'test native-joint', 'test multi-many', 'test parity']) assert.ok(help.includes(text));
  for (const args of [
    ['compose', '--id', '0x' + 'ff'.repeat(32), 'books', 'f()'], ['compose', 'books', 'f)('],
    ['to-ethereum', '--id', '0x' + '00'.repeat(32), 'books', 'f()'],
    ['to-ethereum', '--extra', '0x' + '01'.repeat(497), 'books', 'f()'],
    ['to-ethereum', '--extra', '0x1', 'books', 'f()'],
    ['unknown', '--help'], ['compose', '--id', 'bad', 'books', 'f()'], ['compose', 'books', 'oops'],
    ['to-aztec', 'books', 'price(uint256)', '7'], ['to-ethereum', 'books', 'f()', '--callback', 'g()'],
    ['to-aztec', '--extra', '0xab', 'books', 'f()', '--callback', 'g()'],
    ['unknown'], ['network'], ['down', 'extra'], ['build', 'bad'], ['demo', 'constructor'],
    ['up', '--rollups', '0'], ['up', '--rollups=15'], ['network', 'up', '--rollups', '2.5'],
    ['multi-up', '--rollups'], ['multi-up', '--rollups', '2', 'extra'], ['prover-broker', '--bad'],
    ['test', 'prover-pool', '--suite'], ['test', 'batch', 'prover-pool', '--suite=parity'],
    ['test', 'multi', '--suite', 'native'], ['test', 'prover-pool', '--suite', 'native', '--suite', 'native'],
    ['test', 'e2e', 'unknown'], ['deploy', '--app'], ['deploy', 'pricebook', '--app', 'x'],
    ['register'], ['register', '--file'], ['register', '--file', 'pair', 'extra'], ['recover', 'bad'],
    ['compose', '--file'], ['compose', '--chain', 'aztec'], ['compose', '--file=x', '--chain=aztec'],
    ['simulate', '--file', '--sender', 'address'], ['call'], ['to-ethereum', 'pair', 'f()', '--then'],
  ]) assert.match(cli(args, 2).stderr, /--help/);
  assert.match(cli(['call', 'request.json'], 1).stderr, /\.\/aztec-eez up/);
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

test('startup honors the rollup flag, multi-up defaults, and Make overrides', t => {
  const { make, cli, records, env } = fixture(t);
  cli(['multi-up']);
  make(['multi-up']);
  make(['multi-up', 'EEZ_ROLLUPS=3']);
  env.EEZ_ROLLUPS = '4';
  cli(['multi-up']);
  cli(['up', '--rollups=5']);
  cli(['network', 'up', '--rollups', '14']);
  const rows = records();
  assert.deepEqual(rows.filter(r => r.args[0] === 'network.sh').map(r => r.EEZ_ROLLUPS), ['2', '2', '3', '4', '5', '14']);
  assert.deepEqual(rows.filter(r => r.args[3] === 'src/run-nodes.ts').map(r => r.EEZ_ROLLUPS), ['2', '2', '3', '4', '5']);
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

test('all integration Make targets dispatch the same ordered CLI workflows with one build', t => {
  const { make, cli, steps, root } = fixture(t);
  const suites = ['parity', 'multi', 'multi-many', 'multi-sim', 'batch', 'proof', 'circuits',
    'native-workers', 'native-timing', 'native', 'native-joint', 'prover-broker', 'prover-pool'];
  cli(['test', ...suites, '--suite', 'multi-sim']);
  const commands = steps();
  assert.equal(commands.filter(row => row[0] === 'bootstrap.sh').length, 1);
  assert.equal(commands.filter(row => row[1] === 'scripts/abis.mjs').length, 1);
  assert.equal(commands.filter(row => row[0] === 'tests/multi/noir/aztec').length, 1);
  assert.deepEqual(commands.filter(row => row[0] === 'forge').slice(1), [
    ['forge', 'build', '-j', '1', 'test/ReferenceChecks.sol'],
    ['forge', 'test', '-j', '1', '--match-path', 'test/Gas.t.sol'],
    ['forge', 'test', '-j', '1', '--match-path', 'test/ProofPolicy.t.sol'],
  ]);
  assert.deepEqual(commands.filter(row => row[0] === 'node').map(row => row.slice(1)), [
    ['scripts/abis.mjs'], ['tests/parity/bounds.ts'],
    ['tests/multi/deployment.ts'], ['tests/multi/deployment.ts', '--after-settlement'],
    ['tests/multi/deployment.ts', '--after-settlement'],
    ['tests/batch/test.ts'], ['tests/proof/deadline.ts'], ['tests/proof/test.ts'],
    ['--import', './src/node-hooks.ts', 'tests/proof/worker.ts'],
    ['tests/proof/native-timing.ts'], ['src/e2e.ts'],
    ['tests/proof/broker.ts'], ['tests/proof/broker-settlement.ts'], ['tests/proof/pool.ts', 'multi-sim'],
  ]);
  assert.deepEqual(commands.filter(row => row[0] === 'flock' && row[3] !== 'src/run-nodes.ts').map(row => row.slice(3)), [
    ['tests/parity/test.ts'], ['tests/multi/test.ts'], ['tests/multi/ethereum.ts'], ['tests/multi/rollback.ts'],
    ['tests/multi/many.ts'], ['tests/multi/test.ts'], ['tests/multi/ethereum.ts'], ['tests/multi/rollback.ts'],
    ['tests/multi/test.ts', '--one-settlement'],
  ]);
  for (const name of ['deployment.sh', 'epoch-fixture.sh', 'test-circuits.sh', 'prover-tools.sh']) {
    assert.equal(commands.filter(row => row[0] === name).length, 1, name);
  }
  make(['-j', '4', ...suites.map(s => 'test-' + s), 'SUITE=test-multi-sim']);
  const normalize = rows => rows.map(row => row.map(arg => arg.replace(root, '').replace(/-[\w]{6}\/operation.lock$/, '/operation.lock')));
  assert.deepEqual(normalize(steps().slice(commands.length)), normalize(commands));
});

test('disposable networks isolate state and flags from one another and the active sandbox', t => {
  const { cli, env, root, records, run } = fixture(t);
  env.EEZ_STATE = env.EEZ_GROUP = join(run, 'existing metadata');
  cli(['test', 'e2e', 'parity', 'multi-sim', 'multi-many', 'prover-broker', 'routes']);
  const rows = records();
  const starts = rows.filter(row => row.args[0] === 'network.sh' && row.args[1] === 'up');
  const stops = rows.filter(row => row.args[0] === 'network.sh' && row.args[1] === 'down');
  assert.deepEqual(starts.map(row => [row.EEZ_HIGH_GAS, row.EEZ_ROLLUPS, row.EEZ_PROOF_MODE, row.EEZ_SERIAL_PROVER, row.EEZ_PROOF_WINDOW_MS]), [
    ['', '', '', '', ''], ['1', '1', '', '', ''], ['', '2', 'simulate', '1', '180000'], ['', '3', '', '', ''],
  ]);
  const broker = rows.find(row => row.args[1] === 'tests/proof/broker-settlement.ts');
  assert.deepEqual([broker.EEZ_ROLLUPS, broker.EEZ_PROOF_MODE, broker.EEZ_PROOF_WINDOW_MS], ['1', 'simulate', '72000']);
  const disposable = [...starts.slice(1), broker].map(row => row.EEZ_RUN_DIR);
  assert.equal(new Set(disposable).size, 4);
  assert.ok(disposable.every(dir => dir.startsWith(join(root, '.state') + '/')));
  assert.deepEqual(stops.map(row => row.EEZ_RUN_DIR), disposable);
  for (const row of rows.filter(row => row.args[0] === 'flock')) {
    assert.equal(row.args[1], join(row.EEZ_RUN_DIR, 'operation.lock'));
    assert.equal(row.EEZ_STATE, row.EEZ_RUN_DIR === run ? env.EEZ_STATE : '');
    assert.equal(row.EEZ_GROUP, row.EEZ_RUN_DIR === run ? env.EEZ_GROUP : '');
  }
  assert.equal(rows.at(-1).EEZ_RUN_DIR, run);
});

test('worker checks share tool setup, remove temporary files, and leave caller settings intact', t => {
  const { cli, records, env, root } = fixture(t);
  env.EEZ_PROOF_WINDOW_MS = '123456';
  env.BB_BINARY_PATH = '/custom tools/bb';
  cli(['test', 'native-joint', 'native-timing', 'batch', 'proof']);
  const rows = records();
  const worker = rows.find(row => row.args.includes('tests/proof/worker.ts'));
  assert.equal(worker.EEZ_PROOF_MODE, 'native');
  assert.equal(worker.BB_BINARY_PATH, env.BB_BINARY_PATH);
  assert.equal(worker.NOIR_EXECUTE_BINARY_PATH, join(root, '.state/prover-bin/noir-execute'));
  assert.ok(worker.EEZ_STATE.startsWith(join(root, '.state/worker-test-')));
  assert.ok(!existsSync(worker.EEZ_STATE));
  const starts = rows.filter(r => r.args[0] === 'network.sh' && r.args[1] === 'up');
  assert.deepEqual(starts.map(r => [r.EEZ_PROOF_MODE, r.EEZ_PROOF_WINDOW_MS, r.EEZ_ROLLUPS]),
    [['native', '123456', '2'], ['native', '123456', '1']]);
  const batch = rows.find(r => r.args[1] === 'tests/batch/test.ts');
  assert.equal(batch.EEZ_PROOF_MODE, '');
  assert.ok(batch.EEZ_STATE.startsWith(join(root, '.state/batch-')));
  assert.ok(rows.at(-1).EEZ_STATE.startsWith(join(root, '.state/proof-')));
});

test('broker modes and the default pool suite are available through CLI and Make', t => {
  const { cli, make, env, records } = fixture(t);
  cli(['prover-broker']);
  env.EEZ_PROOF_MODE = 'simulate';
  make(['prover-broker']);
  cli(['test', 'prover-pool']);
  make(['test-prover-pool', 'SUITE=test-native-joint']);
  const rows = records();
  const brokers = rows.filter(r => r.args.includes('src/serve-prover.ts'));
  assert.deepEqual(brokers.map(r => r.EEZ_PROOF_MODE), ['native', 'simulate']);
  assert.ok(brokers.every(r => r.args[1] === '--import' && r.EEZ_STATE.includes('/.state/broker-')));
  assert.equal(rows.filter(r => r.args[0] === 'prover-tools.sh').length, 1);
  assert.deepEqual(rows.filter(r => r.args[1] === 'tests/proof/pool.ts').map(r => r.args[2]), ['native-timing', 'native-joint']);
});

test('the pool runs its selected CLI suite with both brokers even when Make is unavailable', t => {
  const { root, bin, env, records } = fixture(t);
  mkdirSync(join(root, 'tests/proof'));
  const pool = 'tests/proof/pool.ts';
  copyFileSync(join(import.meta.dirname, '..', pool), join(root, pool));
  // Use the real pool driver and CLI with small IPC peers in place of the SDK.
  writeFileSync(join(root, 'src/node-hooks.ts'), '');
  writeFileSync(join(root, 'src/proof-config.ts'), 'export function checkBrokerAddress() {}\n');
  writeFileSync(join(root, 'src/serve-prover.ts'), `
    process.on('disconnect', () => process.exit(0));
    process.send('http://127.0.0.1:' + (10000 + process.pid % 50000));
  `);
  writeFileSync(join(bin, 'make'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  const result = spawnSync(process.execPath, [pool, 'multi-sim'], {
    cwd: root, env: { ...env, PATH: bin + ':' + env.PATH }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const test = records().find(row => row.args[3] === 'tests/multi/test.ts');
  assert.equal(test.EEZ_PROOF_MODE, 'simulate');
  assert.equal(new Set(test.EEZ_PROVER_BROKERS.split(',')).size, 2);
});

test('a failed suite shuts down only its network, preserves status and skips later suites', t => {
  const { cli, env, run, records } = fixture(t);
  env.FAIL_STEP = 'tests/multi/test.ts';
  cli(['test', 'multi-sim', 'batch'], 17);
  const rows = records();
  const last = rows.at(-1);
  assert.deepEqual(last.args, ['network.sh', 'down']);
  assert.notEqual(last.EEZ_RUN_DIR, run);
  assert.equal(last.EEZ_RUN_DIR, rows.at(-2).EEZ_RUN_DIR);
  assert.ok(rows.at(-2).args.includes(env.FAIL_STEP));
  env.FAIL_STEP = 'tests/proof/worker.ts';
  cli(['test', 'native'], 17);
  const worker = records().at(-1);
  assert.ok(worker.args.includes(env.FAIL_STEP));
  assert.ok(!existsSync(worker.EEZ_STATE));
});

test('shutdown failure fails a passing suite and preserves an earlier failure', t => {
  const { cli, root, env } = fixture(t);
  const script = join(root, 'scripts/network.sh');
  writeFileSync(script, readFileSync(script, 'utf8') + '\nif [[ $1 == down ]]; then exit 19; fi\n');
  assert.match(cli(['test', 'multi-sim'], 19).stderr, /Could not stop the test network/);
  env.FAIL_STEP = 'tests/multi/test.ts';
  assert.match(cli(['test', 'multi-sim'], 17).stderr, /Could not stop the test network/);
});

test('interrupting a suite forwards the signal and runs network cleanup', { timeout: 10000 }, async t => {
  const { root, cwd, env, records } = fixture(t);
  writeFileSync(join(root, 'tests/multi/deployment.sh'), 'echo ready\nexec sleep 30\n');
  const child = spawn(join(root, 'aztec-eez'), ['test', 'multi'], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); });
  const exited = once(child, 'exit');
  const [message] = await once(child.stdout, 'data');
  assert.match(message.toString(), /ready/);
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [null, 'SIGTERM']);
  assert.deepEqual(records().at(-1).args, ['network.sh', 'down']);
});

test('native timing diagnoses a missed deployment window before shutdown and keeps the failure', t => {
  const { cli, root, steps } = fixture(t);
  const script = join(root, 'scripts/network.sh');
  writeFileSync(script, readFileSync(script, 'utf8') + `
if [[ $1 == up ]]; then
  mkdir -p "$EEZ_RUN_DIR/active"
  echo '{"reason":"Aztec proof missed its publication window"}' > "$EEZ_RUN_DIR/active/rejected-deploy.json"
  exit 23
fi
`);
  const result = cli(['test', 'native-timing', 'native'], 23);
  assert.match(result.stderr, /Aztec proof missed its publication window/);
  assert.deepEqual(steps().slice(-3), [
    ['network.sh', 'up'], ['node', 'tests/proof/timeout.ts', '--native'], ['network.sh', 'down'],
  ]);
});
