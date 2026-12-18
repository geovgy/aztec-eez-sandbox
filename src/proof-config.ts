import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { deployer } from './ethereum.ts';
import { SLOT_MS } from './proof-timing.ts';
import { group, has, read, stateDir } from './state.ts';

export const proverId = EthAddress.fromString(deployer.address);

export function proofMode() {
  const mode = process.env.EEZ_PROOF_MODE ?? 'mock';
  if (mode !== 'mock' && mode !== 'simulate' && mode !== 'native') throw Error('EEZ_PROOF_MODE must be mock, simulate or native');
  return mode;
}

// Proof inputs include unpublished transaction data. A remote worker
// must be reached through a private tunnel terminating on loopback.
export function checkBrokerAddress(url: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || Number(url.split(':')[2]) > 65535) {
    throw Error('EEZ_PROVER_BROKERS only accepts http://127.0.0.1:PORT addresses');
  }
}

// Keep separate brokers per rollup so cancelling a shared parity input
// on one rollup cannot cancel the other rollup's job with the same ID.
export function proofBrokers(mode: ReturnType<typeof proofMode>, count: number, config = process.env.EEZ_PROVER_BROKERS) {
  if (config === undefined) return [];
  const urls = config.split(',');
  urls.forEach(checkBrokerAddress);
  if (mode === 'mock' || urls.length !== count || new Set(urls).size !== count) {
    throw Error('EEZ_PROVER_BROKERS requires one distinct http://127.0.0.1:PORT per rollup in simulate or native mode');
  }
  return urls;
}

export function proofWindow() {
  const window = Number(process.env.EEZ_PROOF_WINDOW_MS ?? SLOT_MS);
  if (!Number.isSafeInteger(window) || window < 1 || window > 2_147_483_647) throw Error('Invalid EEZ_PROOF_WINDOW_MS');
  return window;
}

// Clients may run in a different process without the publisher's env vars.
export function publicationWaitMs() {
  const network = has('network') && read('network');
  return network && network.proofMode !== 'mock'
    ? Math.max(80_000, (network.proofWindowMs ?? 0) + 30_000)
    : 80_000;
}

// Both wallet clients and publishers use the running network's policy.
export function proofWorkerLock() {
  return read('network').serialProver ? join(group, 'prover.lock') : undefined;
}

// The v6 socket backend defaults to at most 16 CPUs per instance. Pass
// the agent's CPU allocation explicitly to both socket and file provers.
export function proverThreads(agents: number, cpus: number, setting?: string) {
  if (!Number.isSafeInteger(agents) || agents < 1) throw Error('Invalid EEZ_PROVER_AGENTS');
  const threads = setting === undefined ? Math.max(1, Math.floor(cpus / agents)) : Number(setting);
  if (!Number.isSafeInteger(threads) || threads < 1 || threads > cpus) {
    throw Error('EEZ_PROVER_THREADS must be between 1 and ' + cpus);
  }
  return threads;
}

export function nativeThreads(agents: number) {
  return proverThreads(agents, availableParallelism(), process.env.EEZ_PROVER_THREADS ?? process.env.HARDWARE_CONCURRENCY);
}

export function nativeConfig(agents = 1) {
  const path = (key: string) => {
    const file = process.env[key];
    if (!file) throw Error('The native Aztec prover requires ' + key + ' from the pinned v6.0.0 release');
    accessSync(file, constants.X_OK);
    return file;
  };
  const bbBinaryPath = path('BB_BINARY_PATH');
  const noirExecuteBinaryPath = path('NOIR_EXECUTE_BINARY_PATH');
  const output = (binary: string, arg: string) =>
    execFileSync(binary, [arg], { encoding: 'utf8', timeout: 10_000 }).trim();
  if (output(bbBinaryPath, '--version') !== '6.0.0' ||
      !output(bbBinaryPath, '--help').includes('Aztec Virtual Machine (AVM): enabled') ||
      output(noirExecuteBinaryPath, '--version') !== 'noir-execute version = 1.0.0-rc.3') {
    throw Error('Native proving requires bb-avm 6.0.0 and noir-execute 1.0.0-rc.3');
  }
  return {
    bbBinaryPath, noirExecuteBinaryPath,
    eezProverThreads: nativeThreads(agents),
    bbWorkingDirectory: join(stateDir(), 'bb'),
    noirExecuteWorkingDirectory: join(stateDir(), 'noir-execute'),
  };
}
