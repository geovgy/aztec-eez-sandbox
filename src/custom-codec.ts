import { type Address, encodeErrorResult, getAddress, type Hex, isAddress, keccak256, parseAbi, slice } from 'viem';
import { MAX_PAYLOAD_BYTES } from './limits.ts';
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

// Short buffers preserve the two-limb EVM word layout. Above 256 bytes
// use Aztec's 31-byte big-endian packing. Both encodings occupy 17 fields,
// preserve every bit, and have exactly one canonical form per length.
function chunkBytes(size: number) { return size <= 256 ? 16 : 31; }

export function pack(bytes: Hex): bigint[] {
  const size = (bytes.length - 2) / 2;
  if (size > MAX_PAYLOAD_BYTES) throw Error(`EEZ buffer exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  const digits = 2 * chunkBytes(size);
  const padded = hexBytes(bytes, 'EEZ buffer').slice(2).padEnd(16 * digits, '0');
  return [
    BigInt(size),
    ...Array.from({ length: 16 }, (_, i) => BigInt('0x' + padded.slice(digits * i, digits * (i + 1)))),
  ];
}

export function unpack(fields: readonly bigint[]): Hex {
  if (fields.length !== 17 || fields[0] < 0n || fields[0] > MAX_PAYLOAD_BYTES) {
    throw Error('Invalid length in Noir EEZ buffer');
  }
  const size = Number(fields[0]), width = chunkBytes(size);
  const max = 1n << BigInt(8 * width);
  const hex = fields.slice(1).map((word) => {
    if (word < 0n || word >= max) throw Error('Invalid chunk in Noir EEZ buffer');
    return word.toString(16).padStart(width * 2, '0');
  }).join('');
  const end = size * 2;
  if (/[^0]/.test(hex.slice(end))) throw Error('Nonzero padding in Noir EEZ buffer');
  return ('0x' + hex.slice(0, end)) as Hex;
}

// A Noir handler can supply tagged ABI bytes. Otherwise preserve the
// native fields in the same Solidity error for discovery and validation.
export function aztecRevertData(raw: readonly bigint[]) {
  if (raw.length > 18 || raw.some(field => field < 0n || field >= Fr.MODULUS)) throw Error('Invalid AVM revert fields');
  return raw.length === 18 && raw[0] === 0x45455a08n ? unpack(raw.slice(1))
    : encodeErrorResult({ abi: parseAbi(['error AztecRevert(uint256[] data)']), errorName: 'AztecRevert', args: [raw] });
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
