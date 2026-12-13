import { execFileSync } from 'node:child_process';
import { getAddress, isAddress, type Hex } from 'viem';
import { noirCalldata } from './aztec-discovery.ts';
import type { AztecSession } from './aztec.ts';
import { operationId, registerPair, type BatchRequest, type CustomRequest } from './custom.ts';
import { hexBytes, noirAddress, senderAddress } from './custom-codec.ts';
import { has, read, save } from './state.ts';

function pairKey(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name)) {
    throw Error('Use letters, numbers, hyphens or underscores for the pair name, starting with a letter or number');
  }
  return 'pair-' + name;
}

export async function registerNamedPair(az: AztecSession, name: string, noir: string, evm: string) {
  const key = pairKey(name);
  const pair = await registerPair(az, noir, evm);
  save(key, pair);
  return pair;
}

function calldata(signature: string | undefined, args: string[]): Hex {
  if (!signature || !signature.includes('(')) throw Error("Expected a function signature such as 'price(uint256)'");
  return execFileSync('cast', ['calldata', '--', signature, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim() as Hex;
}

function namedCall(direction: CustomRequest['direction'], row: string[]): CustomRequest {
  let isStatic = false;
  let extra: Hex | undefined;
  while (row[0]?.startsWith('--')) {
    const option = row.shift();
    if (option === '--static') isStatic = true;
    else if (option === '--extra') extra = hexBytes(row.shift(), 'extra');
    else throw Error('Unknown call option: ' + option);
  }
  const name = row.shift();
  if (!name) throw Error('Expected a registered pair name and a function signature');
  const key = pairKey(name);
  if (!has(key)) throw Error(`Unknown pair "${name}". Run ./eez register ${name} NOIR_ADDRESS EVM_ADDRESS first`);
  const { noirApp, evmApp, proxy } = read(key);
  const separator = row.indexOf('--callback');
  const remote = separator < 0 ? row : row.slice(0, separator);
  const data = calldata(remote[0], remote.slice(1));
  const callback = separator < 0 ? undefined : calldata(
    row[separator + 1], row.slice(separator + 2).map(arg => arg === '@proxy' ? proxy : arg),
  );
  return { direction, noirApp, evmApp, data, isStatic, extra, callback };
}

export function callFromArgs(direction: CustomRequest['direction'], args: string[]): CustomRequest | BatchRequest {
  let id: Hex | undefined;
  if (args[0] === '--id') {
    id = hexBytes(args[1], 'id');
    args = args.slice(2);
  }
  const rows: string[][] = [[]];
  for (const arg of args) {
    if (arg === '--then') rows.push([]);
    else rows[rows.length - 1].push(arg);
  }
  const calls = rows.map(row => namedCall(direction, row));
  return calls.length === 1 ? { ...calls[0], id } : { calls, id };
}

export async function outerFromArgs(args: string[]) {
  let chain: 'ethereum' | 'aztec' | undefined;
  let id: Hex | undefined;
  let sender: Hex | undefined;
  let index = 0;
  while (args[index]?.startsWith('--')) {
    const token = args[index++];
    const equals = token.indexOf('=');
    const flag = equals < 0 ? token : token.slice(0, equals);
    const value = equals < 0 ? args[index++] : token.slice(equals + 1);
    if (flag === '--chain') {
      if (chain) throw Error('Use --chain only once');
      if (value !== 'ethereum' && value !== 'aztec') throw Error('--chain expects ethereum or aztec (the starting chain)');
      chain = value;
    } else if (flag === '--id') {
      if (id) throw Error('Use --id only once');
      id = operationId(hexBytes(value, 'id'));
    } else if (flag === '--sender') {
      if (sender || !value) throw Error('Use --sender ADDRESS once');
      sender = senderAddress(value);
    } else {
      throw Error('Unknown compose option: ' + flag);
    }
  }
  const [target, signature, ...values] = args.slice(index);
  if (!target || !signature) throw Error("Usage: ./eez compose [--chain ethereum|aztec] [--sender ADDRESS] [--id ID] TARGET 'fn(types)' [ARGS...]");
  const addressChain = /^0x[0-9a-f]{64}$/i.test(target) ? 'aztec' : isAddress(target) ? 'ethereum' : undefined;
  if (chain && addressChain && chain !== addressChain) {
    throw Error(`TARGET is an ${addressChain} address, but --chain selects ${chain}`);
  }
  const key = addressChain ? undefined : pairKey(target);
  if (key && !has(key)) throw Error('Unknown application name: ' + target);
  const named = key ? read(key) : undefined;
  const origin = chain ?? addressChain ?? 'ethereum';
  const to = origin === 'aztec' ? noirAddress(named?.noirApp ?? target) : getAddress(named?.evmApp ?? target);
  if (signature.startsWith('0x')) {
    if (values.length) throw Error('Encoded outer calldata takes no additional arguments');
    return { to, data: hexBytes(signature, 'outer calldata'), id, sender };
  }
  const data = origin === 'aztec' ? await noirCalldata(signature, values)
    : calldata(signature, values.map(value => value === '@proxy' && named ? named.proxy : value));
  return { to, data, id, sender };
}
