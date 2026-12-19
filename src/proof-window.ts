// All native jobs for a checkpoint share its publication deadline. The
// orchestrator's SerialQueue is started inside this scope, so work waiting
// behind another circuit does not get a fresh time budget.
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock } from './lock.ts';

export type ProofWindow = { start: number; window: number; signal: AbortSignal; remaining: () => number };
type Job = ProofWindow & { workers: Set<ChildProcess> };
const active = new AsyncLocalStorage<Job>();
export const proofSignal = () => active.getStore()?.signal;

export function trackProofWorker(child: ChildProcess) {
  const job = active.getStore();
  if (!job) return;
  job.workers.add(child);
  if (job.signal.aborted) child.kill('SIGKILL');
}

// Only the pinned SDK's native socket and Noir witness processes use this
// hook. A callback from a cancelled job must never start a fresh process.
export function spawnProofWorker(binary: string, args: string[], options: SpawnOptions) {
  proofSignal()?.throwIfAborted();
  const child = spawn(binary, args, options);
  trackProofWorker(child);
  return child;
}

// The socket backend removes all child listeners and resolves destroy()
// immediately after signalling bb. Check actual exit before giving a
// waiting rollup the worker, including when cancellation raced startup.
async function stopWorkers(workers: Set<ChildProcess>) {
  const running = (p: ChildProcess) => !!p.pid && p.exitCode === null && p.signalCode === null;
  const pending = [...workers].filter(running);
  for (const p of pending) if (!p.killed) p.kill('SIGTERM');
  const start = performance.now();
  while (pending.some(running)) {
    const elapsed = performance.now() - start;
    if (elapsed > 5_000) throw Error('Native proof worker failed to exit');
    if (elapsed > 500) for (const p of pending.filter(running)) p.kill('SIGKILL');
    await delay(10);
  }
}

// The v6 queue serializes job submission only. The in-process prover also
// gets direct requests from the Chonk cache outside that queue.
export function serialProofJobs<T extends object>(prover: T) {
  let tail = Promise.resolve();
  return new Proxy(prover, { get(target, key) {
    const method = Reflect.get(target, key);
    if (typeof method !== 'function') return method;
    return (...args: unknown[]) => {
      const proof = tail.then(() => {
        proofSignal()?.throwIfAborted();
        return Reflect.apply(method, target, args);
      });
      tail = proof.then(() => {}, () => {});
      return proof;
    };
  } });
}

export async function withProofWindow<T>(window: number, run: (timing: ProofWindow) => Promise<T>,
  guard?: () => void, workerLock?: string, start = Date.now()) {
  const controller = new AbortController();
  const { signal } = controller;
  const expire = () => controller.abort(Error('Aztec proof missed its publication window'));
  const timer = setTimeout(expire, Math.max(0, start + window - Date.now()));
  // Another publisher can reject the joint request before this rollup
  // finishes. Stop proving promptly, even while waiting for a worker.
  function checkJoint() {
    try { guard?.(); } catch (error) { controller.abort(error); }
  }
  const check = guard && setInterval(checkJoint, 250);
  function remaining() {
    checkJoint();
    const left = start + window - Date.now();
    if (left <= 0) expire();
    signal.throwIfAborted();
    return left;
  }
  async function execute() {
    remaining();
    const job = { start, window, signal, remaining, workers: new Set<ChildProcess>() };
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= stopWorkers(job.workers);
    const interrupt = () => { void stop().catch(() => {}); };
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      return await active.run(job, run, job);
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      signal.removeEventListener('abort', interrupt);
      await stop();
    }
  }
  try {
    remaining();
    const result = workerLock ? await withFileLock(workerLock, execute, signal) : await execute();
    remaining();
    return result;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(check);
    controller.abort();
  }
}

// BBNativeRollupProver v6.0.0 starts a fresh msgpack process for each
// operation. Its disposer shuts down bb and rejects pending socket reads.
// Also deregister the listener on normal disposal between circuits.
export async function proofInstance<T extends AsyncDisposable>(create: () => Promise<T>) {
  const signal = proofSignal();
  if (!signal) return create();
  signal.throwIfAborted();
  const instance = await create();
  let disposed: Promise<void> | undefined;
  const dispose = () => {
    signal.removeEventListener('abort', abort);
    return disposed ??= Promise.resolve(instance[Symbol.asyncDispose]());
  };
  const abort = () => { void dispose().catch(() => {}); };
  if (signal.aborted) {
    await dispose();
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', abort, { once: true });
  return new Proxy(instance, { get: (target, key, receiver) =>
    key === Symbol.asyncDispose ? dispose : Reflect.get(target, key, receiver) });
}
