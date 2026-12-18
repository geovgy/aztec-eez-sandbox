import { type Address, getAddress, type Hex, isAddress, keccak256, slice } from 'viem';
import type { DeliveryGas } from './gas.ts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';

export type Route = {
  noirApp: Hex;
  evmApp: Address;
  data: Hex;
  result: Hex;
  callback: Hex;
  gas: DeliveryGas;
};

// The EEZ L1 registry represents the full Noir address by its hashed 20-byte alias.
export function virtualAddress(noirApp: Hex) {
  return slice(keccak256(noirApp), 12);
}

export function hexBytes(value: unknown, name: string): Hex {
  if (typeof value !== 'string' || !/^0x(?:[a-f0-9]{2})*$/i.test(value)) {
    throw Error(name + ' must be 0x-prefixed whole bytes');
  }
  return value.toLowerCase() as Hex;
}

export function senderAddress(value: unknown): Hex | undefined {
  if (value === undefined) return;
  const address = hexBytes(value, 'sender');
  if (address.length !== 42 && address.length !== 66) throw Error('Expected an Ethereum or Aztec sender address');
  return address;
}

export function mergeSenders(flag: Hex | undefined, file: unknown) {
  const selected = senderAddress(flag);
  const sender = senderAddress(file);
  if (selected && sender && selected !== sender) throw Error('--sender and the request file specify different senders');
  return selected ?? sender;
}

export function noirAddress(noir: unknown) {
  const noirApp = hexBytes(noir, 'noirApp');
  if (noirApp.length !== 66 || BigInt(noirApp) === 0n || BigInt(noirApp) >= Fr.MODULUS) {
    throw Error('Expected a nonzero canonical Aztec address');
  }
  return noirApp;
}

export function pair(noir: unknown, evm: unknown) {
  const noirApp = noirAddress(noir);
  if (typeof evm !== 'string' || !isAddress(evm)) {
    throw Error('Expected an Ethereum address');
  }
  return { noirApp, evmApp: getAddress(evm) };
}

// The fixed-size Noir ABI buffer represents up to 256 bytes without converting
// EVM words to field elements modulo Fr. The final chunk is right-padded.
export function pack(bytes: Hex): bigint[] {
  const size = (bytes.length - 2) / 2;
  if (size > 256) throw Error('EEZ buffer exceeds 256 bytes');
  const padded = bytes.slice(2).padEnd(512, '0');
  return [
    BigInt(size),
    ...Array.from({ length: 16 }, (_, i) => BigInt('0x' + padded.slice(32 * i, 32 * (i + 1)))),
  ];
}

export function unpack(fields: readonly bigint[]): Hex {
  if (fields.length !== 17 || fields[0] < 0n || fields[0] > 256n) {
    throw Error('Invalid length in Noir EEZ buffer');
  }
  const hex = fields.slice(1).map((word) => {
    if (word < 0n || word >= 1n << 128n) throw Error('Invalid chunk in Noir EEZ buffer');
    return word.toString(16).padStart(32, '0');
  }).join('');
  const end = Number(fields[0]) * 2;
  if (/[^0]/.test(hex.slice(end))) throw Error('Nonzero padding in Noir EEZ buffer');
  return ('0x' + hex.slice(0, end)) as Hex;
}

export function callFields(data: Hex) {
  if (data.length < 10) throw Error('Expected a four-byte function selector in data');
  return { selector: BigInt(data.slice(0, 10)), args: pack(('0x' + data.slice(10)) as Hex) };
}

export function matchesRouterLog(fields: bigint[], route: Omit<Route, 'callback'>, inbound: boolean) {
  const { selector, args } = callFields(route.data);
  const expected = [
    BigInt(route.noirApp),
    BigInt(route.evmApp),
    selector,
    ...args,
    ...pack(route.result),
    ...(inbound ? [BigInt(route.gas.aztecL2), BigInt(route.gas.aztecDa)] : []),
  ];
  return fields.length === expected.length && fields.every((value, i) => value === expected[i]);
}
