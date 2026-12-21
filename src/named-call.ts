import { cliName } from './cli-name.ts';
import { execFileSync } from 'node:child_process';
import { getAddress, isAddress, type Hex } from 'viem';
import { noirCalldata } from './aztec-discovery.ts';
import type { AztecSession } from './aztec.ts';
import { operationId, registerPair, type BatchRequest, type CustomRequest } from './custom.ts';
import { hexBytes, noirAddress, senderAddress } from './custom-codec.ts';
import { namedArgs, type NamedRow, type OuterArgs } from './cli-args.ts';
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

function namedCall(direction: CustomRequest['direction'], row: NamedRow): CustomRequest {
  const { name, remote, isStatic } = row;
  const extra = row.extra === undefined ? undefined : hexBytes(row.extra, 'extra');
  const key = pairKey(name);
  if (!has(key)) throw Error(`Unknown pair "${name}". Run ${cliName} register ${name} NOIR_ADDRESS EVM_ADDRESS first`);
  const { noirApp, evmApp, proxy } = read(key);
  const data = calldata(remote[0], remote.slice(1));
  const callback = row.callback && calldata(
    row.callback[0], row.callback.slice(1).map(arg => arg === '@proxy' ? proxy : arg),
  );
  return { direction, noirApp, evmApp, data, isStatic, extra, callback };
}

export function callFromArgs(action: 'to-aztec' | 'to-ethereum', args: string[]): CustomRequest | BatchRequest {
  const parsed = namedArgs(action, args);
  const direction = action === 'to-aztec' ? 'ethereum-to-aztec' : 'aztec-to-ethereum';
  const id = parsed.id === undefined ? undefined : hexBytes(parsed.id, 'id');
  const calls = parsed.rows.map(row => namedCall(direction, row));
  return calls.length === 1 ? { ...calls[0], id } : { calls, id };
}

export async function outerFromArgs(args: OuterArgs) {
  const { target, signature, values, chain } = args;
  const id = args.id === undefined ? undefined : operationId(hexBytes(args.id, 'id'));
  const sender = senderAddress(args.sender);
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
    return { to, data: hexBytes(signature, 'outer calldata'), id, sender };
  }
  const data = origin === 'aztec' ? await noirCalldata(signature, values)
    : calldata(signature, values.map(value => value === '@proxy' && named ? named.proxy : value));
  return { to, data, id, sender };
}
