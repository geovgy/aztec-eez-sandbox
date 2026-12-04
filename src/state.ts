import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { abis } from '../out/demo-abis.ts';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const state = resolve(
  process.env.EEZ_STATE ?? join(process.env.EEZ_RUN_DIR ?? join(root, '.state'), 'active'),
);
export function read(name: string) {
  return JSON.parse(readFileSync(join(state, name + '.json'), 'utf8'));
}
export function has(name: string) {
  return existsSync(join(state, name + '.json'));
}
export function save(name: string, value: unknown) {
  const file = join(state, name + '.json');
  const temp = file + '.' + process.pid;
  mkdirSync(state, { recursive: true });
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
