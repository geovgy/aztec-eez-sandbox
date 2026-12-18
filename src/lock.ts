import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';

// The parent retains the open file description acquired by flock. A
// closing handle or process exit releases it, including on cancellation.
export async function withFileLock<T>(path: string, run: () => Promise<T>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const handle = await open(path, 'a', 0o600);
  try {
    const child = spawn('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'inherit', handle.fd], signal });
    const [code] = await once(child, 'exit');
    signal?.throwIfAborted();
    if (code !== 0) throw Error('Could not lock ' + path);
    return await run();
  } finally {
    await handle.close();
  }
}
