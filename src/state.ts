import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { abis } from '../out/demo-abis.ts';

export const root = fileURLToPath(new URL('../', import.meta.url));
const home = resolve(
  process.env.EEZ_STATE ?? join(process.env.EEZ_RUN_DIR ?? join(root, '.state'), 'active'),
);
// Publishers are separate processes. The CLI can use several nodes concurrently.
// Each wallet, mapping, outbox and trace belongs to exactly one rollup.
const selected = new AsyncLocalStorage<string>();
export const group = resolve(process.env.EEZ_GROUP ?? home);
export const stateDir = () => selected.getStore() ?? home;

export function shared<T>(fn: () => T): T {
  return selected.run(group, fn);
}
// Slots describe local directories, never assume the registry assigns ID = slot + 1.
export function nodePath(slot: number) {
  if (!Number.isSafeInteger(slot) || slot < 0) throw Error('Invalid Aztec node slot');
  return slot === 0 ? '.' : slot === 1 ? 'peer' : 'peer-' + slot;
}
export function onNode<T>(slot: number, fn: () => T): T {
  return selected.run(join(group, nodePath(slot)), fn);
}
export function onRollup<T>(id: number, fn: () => T): T {
  const row = shared(() => read('rollups'))[id];
  if (!Number.isSafeInteger(id) || id <= 0 || !row || row.path !== nodePath(row.slot)) {
    throw Error('Unknown EEZ rollup ' + id);
  }
  return onNode(row.slot, () => {
    if (rollupId() !== BigInt(id) || read('network').slot !== row.slot) throw Error('EEZ rollup configuration changed');
    return fn();
  });
}
export function rollupId() {
  const id = BigInt(read('deployment').rollupId);
  if (id <= 0n || id > 0xffff_ffff_ffff_ffffn) throw Error('Invalid registered EEZ rollup ID');
  return id;
}
export function read(name: string) {
  return JSON.parse(readFileSync(join(stateDir(), name + '.json'), 'utf8'));
}
export function has(name: string) {
  return existsSync(join(stateDir(), name + '.json'));
}
export function save(name: string, value: unknown) {
  const file = join(stateDir(), name + '.json');
  const temp = file + '.' + process.pid;
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(
    temp,
    JSON.stringify(
      value,
      (_, v) => (typeof v === 'bigint' ? v.toString() : v),
      2,
    ),
    { mode: 0o600, flush: true },
  );
  renameSync(temp, file);
}
export function artifact<N extends keyof typeof abis>(
  name: N,
  source: string = name,
) {
  const compiled = JSON.parse(
    readFileSync(join(root, 'out', source + '.sol', name + '.json'), 'utf8'),
  );
  return { abi: abis[name], bytecode: compiled.bytecode as { object: Hex } };
}
