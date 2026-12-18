import { readFileSync } from 'node:fs';
import { encodeFunctionData, getAddress, isAddress, multicall3Abi, type Hex } from 'viem';
import type { AztecSession } from './aztec.ts';
import { composeAztec, composeAztecBatch } from './aztec-discovery.ts';
import { compose, ethereumProxyForAztec, operationId, requireDiscovery } from './custom.ts';
import { hexBytes, mergeSenders, noirAddress } from './custom-codec.ts';
import { treeGasOptions, type GasSchedule } from './gas.ts';
import { multicall } from './ethereum.ts';

type Chain = 'ethereum' | 'aztec';
type FileCall = { chain: Chain; to: Hex; data: Hex };
type FileRequest = { origin: Chain; id?: Hex; sender?: Hex; gas?: GasSchedule } & ({ call: FileCall } | { calls: FileCall[] });

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function checkKeys(value: Record<string, unknown>, allowed: string[], name: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw Error(`Unexpected ${name} field: ${key}`);
}

function parseChain(value: unknown, name: string): Chain {
  if (value !== 'ethereum' && value !== 'aztec') throw Error(`${name} must be ethereum or aztec`);
  return value;
}

function parseCall(value: Record<string, unknown>, chain: Chain): FileCall {
  if (typeof value.to !== 'string' || typeof value.data !== 'string') {
    throw Error('An outer call file requires to and data for each call');
  }
  if (chain === 'ethereum' && !isAddress(value.to)) throw Error('Expected a native Ethereum address in to');
  return { chain, to: chain === 'ethereum' ? getAddress(value.to) : noirAddress(value.to),
    data: hexBytes(value.data, 'call data') };
}

export function readComposeFile(path: string, flagSender?: Hex): FileRequest {
  const value = object(JSON.parse(readFileSync(path, 'utf8')), 'Compose request');
  const id = value.id === undefined ? undefined : operationId(hexBytes(value.id, 'id'));
  const sender = mergeSenders(flagSender, value.sender);
  if ('calls' in value) {
    checkKeys(value, ['origin', 'calls', 'id', 'sender', 'gas'], 'batch');
    const origin = parseChain(value.origin, 'origin');
    if (!Array.isArray(value.calls) || !value.calls.length || value.calls.length > 5) {
      throw Error('Expected one to five calls in calls');
    }
    const calls = value.calls.map((row, i) => {
      const name = `calls[${i}]`;
      const call = object(row, name);
      checkKeys(call, ['chain', 'to', 'data'], name);
      return parseCall(call, parseChain(call.chain, `${name}.chain`));
    });
    return { origin, calls, id, sender, ...treeGasOptions(value.gas) };
  }
  checkKeys(value, ['origin', 'chain', 'to', 'data', 'id', 'sender', 'gas'], 'outer call');
  const origin = value.origin === undefined && value.chain === undefined
    ? (typeof value.to === 'string' && isAddress(value.to) ? 'ethereum' : 'aztec')
    : parseChain(value.origin, 'origin');
  const chain = value.chain === undefined ? origin : parseChain(value.chain, 'chain');
  return { origin, call: parseCall(value, chain), id, sender, ...treeGasOptions(value.gas) };
}

export async function composeFile(az: AztecSession, request: FileRequest) {
  requireDiscovery();
  const { origin, id, sender, gas } = request;
  if ('call' in request && request.call.chain === origin) {
    const { to, data } = request.call;
    return origin === 'ethereum' ? compose(az, { to, data, gas }, id, sender) : composeAztec(az, to, data, id, sender, gas);
  }
  const calls = 'calls' in request ? request.calls : [request.call];
  if (origin === 'aztec') return composeAztecBatch(az, calls, id, sender, gas);

  const targets = await Promise.all(calls.map(async ({ chain, to, data }) => ({
    target: chain === 'ethereum' ? to : await ethereumProxyForAztec(to),
    callData: data,
    allowFailure: false,
  })));
  return compose(az, { to: multicall, gas, data: encodeFunctionData({
    abi: multicall3Abi, functionName: 'aggregate3', args: [targets],
  }) }, id, sender);
}
