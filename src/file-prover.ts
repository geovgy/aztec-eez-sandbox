// The v6 msgpack CLI resets slow_low_memory to false after reading the
// environment. For machines with less RAM, use the same bb executable's
// prove command and explicit storage option. The SDK still builds all
// witnesses and verifies each result against its own circuit key.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { proofSignal, trackProofWorker } from './proof-window.ts';

const targets = {
  ultra_honk: 'noir-recursive-no-zk',
  ultra_rollup_honk: 'noir-rollup-no-zk',
  ultra_keccak_honk: 'evm-no-zk',
} as const;

export async function fileProof(binary: string, dir: string, bytecode: string,
  verificationKey: Uint8Array, witness: string, flavor: keyof typeof targets, threads?: number) {
  const start = performance.now();
  const signal = proofSignal();
  if (!signal) throw Error('Missing checkpoint deadline');
  signal.throwIfAborted();
  const program = join(dir, 'program.json');
  const vk = join(dir, 'vk');
  await writeFile(program, JSON.stringify({ bytecode }));
  await writeFile(vk, verificationKey);
  // The SDK retains failed witnesses for diagnostics. Keep the large
  // transient arrays separate so repeated timeouts cannot fill the disk.
  const scratch = await mkdtemp(join(dir, 'polynomials-'));
  try {
    signal.throwIfAborted();
    const job = promisify(execFile)(binary, ['prove', '-b', program, '-k', vk, '-w', witness,
      '-o', dir, '-t', targets[flavor], '--slow_low_memory', '--storage_budget', process.env.BB_STORAGE_BUDGET ?? '4g'],
      // The round-parallel allocator in this release can abort on the
      // single-block checkpoint circuit with a small worker count. Use
      // bb's alternate MSM implementation, with identical circuit keys.
      { signal, env: { ...process.env, TMPDIR: scratch,
        HARDWARE_CONCURRENCY: threads?.toString() ?? process.env.HARDWARE_CONCURRENCY,
        BB_MSM_LEGACY: process.env.BB_MSM_LEGACY ?? '1' } });
    trackProofWorker(job.child);
    await job;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const fields = async (file: string) => {
    const bytes = await readFile(join(dir, file));
    if (!bytes.length || bytes.length % 32) throw Error('Invalid bb output in ' + file);
    return Array.from({ length: bytes.length / 32 }, (_, i) => bytes.subarray(i * 32, (i + 1) * 32));
  };
  return { proofFields: await fields('proof'), publicInputFields: await fields('public_inputs'),
    durationMs: performance.now() - start };
}
