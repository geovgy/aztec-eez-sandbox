// Syntax is shared by the launcher and the locked worker. Keep it independent
// of deployment state, generated artifacts and the Aztec toolchain.
import { cliName } from './cli-name.ts';
import { resolve } from 'node:path';
import { MAX_PAYLOAD_BYTES, PEER_PUBLISHERS } from './limits.ts';

export class UsageError extends Error {}

export function idArg(value?: string) {
  if (!value || !/^0x[0-9a-f]{64}$/i.test(value)) throw new UsageError('Expected a 32-byte hex operation ID');
  return value;
}

function submissionId(value?: string) {
  const id = idArg(value);
  if (BigInt(id) === 0n || BigInt(id) >= 1n << 240n) {
    throw new UsageError('Expected a nonzero operation ID of at most 240 bits, left padded to 32 bytes');
  }
  return id;
}

export function addressArg(value: string, bytes?: 20 | 32) {
  if (!/^0x(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) || (bytes && value.length !== 2 + 2 * bytes)) {
    throw new UsageError(bytes ? `Expected a ${bytes}-byte hex address` : 'Expected an Ethereum or Aztec address');
  }
  return value;
}

function isSignature(value = '') {
  const open = value.indexOf('(');
  return open > 0 && value.indexOf(')') > open;
}

function valueFor(flag: string, value?: string) {
  if (!value || value.startsWith('--')) throw new UsageError(`Expected a value for ${flag}`);
  return value;
}

function option(args: string[]) {
  const token = args.shift()!;
  const equals = token.indexOf('=');
  const flag = equals < 0 ? token : token.slice(0, equals);
  const value = valueFor(flag, equals < 0 ? args.shift() : token.slice(equals + 1));
  return { flag, value };
}

export function singleOption(args: string[], expected: string, label = 'PATH') {
  const rest = [...args];
  if (rest[0] !== expected && !rest[0]?.startsWith(expected + '=')) {
    throw new UsageError(`Expected ${expected} ${label}`);
  }
  const { value } = option(rest);
  if (rest.length) throw new UsageError(`Expected only ${expected} ${label}`);
  return value;
}

export function rollupCount(args: string[], fallback?: string) {
  const value = args.length ? singleOption(args, '--rollups', 'COUNT') : fallback;
  const max = 1 + PEER_PUBLISHERS.length;
  if (value !== undefined && (!/^[1-9]\d*$/.test(value) || Number(value) > max)) {
    throw new UsageError(`Expected --rollups to be an integer from 1 to ${max}`);
  }
  return value;
}

export const poolSuites = ['native-timing', 'native', 'native-joint', 'multi-sim'];

// Parse the entire list before running even the first prerequisite.
export function testArgs(args: string[], suites: object) {
  const rest = [...args];
  if (!rest.length) throw new UsageError(`Expected ${cliName} test SUITE [SUITE...]`);
  const steps: { name: string; suite?: string }[] = [];
  while (rest.length) {
    const name = rest.shift()!;
    if (!Object.hasOwn(suites, name)) throw new UsageError('Unknown test suite: ' + name);
    if (name === 'prover-pool' && (rest[0] === '--suite' || rest[0]?.startsWith('--suite='))) {
      const { value } = option(rest);
      if (!poolSuites.includes(value)) throw new UsageError('Expected --suite ' + poolSuites.join('|'));
      steps.push({ name, suite: value });
    } else steps.push({ name });
  }
  return steps;
}

export function requestArgs(action: 'compose' | 'simulate', args: string[]) {
  const rest = [...args];
  let file: string | undefined;
  let sender: string | undefined;
  let id: string | undefined;
  let chain: 'ethereum' | 'aztec' | undefined;
  while (rest.length) {
    if (!rest[0].startsWith('--')) {
      if (action === 'compose') break; // Forward all ABI arguments verbatim.
      if (file) throw new UsageError('Expected one simulation file');
      file = rest.shift();
      continue;
    }
    const { flag, value } = option(rest);
    if (flag === '--file' && !file) file = value;
    else if (flag === '--sender' && !sender) sender = addressArg(value);
    else if (action === 'compose' && flag === '--id' && !id) id = submissionId(value);
    else if (action === 'compose' && flag === '--chain' && !chain) {
      if (value !== 'ethereum' && value !== 'aztec') throw new UsageError('--chain expects ethereum or aztec');
      chain = value;
    } else throw new UsageError(`Unexpected or repeated ${action} option: ${flag}`);
  }
  if (file) {
    if (chain || id || rest.length) throw new UsageError('Only --sender can accompany --file');
    return { file: resolve(process.env.EEZ_CLI_CWD ?? process.cwd(), file), sender };
  }
  if (action === 'simulate') throw new UsageError(`Expected ${cliName} simulate --file REQUEST.json [--sender ADDRESS]`);
  const [target, signature, ...values] = rest;
  if (!target || (!isSignature(signature) && !/^0x(?:[0-9a-fA-F]{2})*$/.test(signature))) {
    throw new UsageError(`Expected ${cliName} compose [OPTIONS] TARGET 'fn(types)' [ARGS...] or ${cliName} compose --file REQUEST.json`);
  }
  if (signature.startsWith('0x') && values.length) throw new UsageError('Encoded outer calldata takes no additional arguments');
  return { target, signature, values, chain, id, sender };
}

function namedRow(row: string[], toAztec: boolean, index: number) {
  let isStatic = false;
  let extra: string | undefined;
  while (row[0]?.startsWith('--')) {
    const flag = row.shift()!;
    if (flag === '--static' && !isStatic) isStatic = true;
    else if (flag === '--extra' && !toAztec && !extra) {
      extra = valueFor(flag, row.shift());
      if (extra.length > 2 + 2 * MAX_PAYLOAD_BYTES || !/^0x(?:[0-9a-f]{2})*$/i.test(extra)) {
        throw new UsageError(`Expected --extra HEX of at most ${MAX_PAYLOAD_BYTES} bytes`);
      }
    } else throw new UsageError('Unexpected or repeated call option: ' + flag);
  }
  const name = row.shift();
  const separator = row.indexOf('--callback');
  const remote = separator < 0 ? row : row.slice(0, separator);
  const callback = separator < 0 ? undefined : row.slice(separator + 1);
  if (!name || !isSignature(remote[0])) throw new UsageError('Expected a registered pair name and a function signature');
  if (callback && !toAztec) throw new UsageError('Only to-aztec accepts --callback');
  // A single callback can issue additional proxy calls for later rows.
  if (toAztec && index === 0 && !callback) throw new UsageError('The first to-aztec call requires --callback');
  if (callback && (!isSignature(callback[0]) || callback.includes('--callback'))) {
    throw new UsageError('Expected one --callback followed by a function signature and arguments');
  }
  return { name, isStatic, extra, remote, callback };
}

export function namedArgs(action: 'to-aztec' | 'to-ethereum', args: string[]) {
  let id: string | undefined;
  if (args[0] === '--id') {
    id = submissionId(args[1]);
    args = args.slice(2);
  }
  const rows: string[][] = [[]];
  for (const arg of args) {
    if (arg === '--then') rows.push([]);
    else rows[rows.length - 1].push(arg);
  }
  return { id, rows: rows.map((row, i) => namedRow(row, action === 'to-aztec', i)) };
}

export type NamedRow = ReturnType<typeof namedRow>;
export type OuterArgs = Extract<ReturnType<typeof requestArgs>, { target: string }>;
