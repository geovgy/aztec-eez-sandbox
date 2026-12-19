// A loopback-only v6 broker for a dedicated prover host. The sequencer
// gets the four producer RPCs. Workers and their inputs stay private to
// this service. Independent jobs can run on different native processes.
import { once } from 'node:events';
import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec-labs/foundation/json-rpc/server';
import {
  InMemoryBrokerDatabase, InlineProofStore, ProvingAgent, ProvingBroker, ProvingJobProducerSchema,
} from '@aztec-labs/prover-client/broker';
import type { ProvingJobProducer, ServerCircuitProver } from '@aztec-labs/stdlib/interfaces/server';
import { withProofWindow } from './proof-window.ts';

// In a one-transaction epoch these proofs form a chain. Once the early
// parallel work drains, each can use all CPUs until its bb processes exit.
const sequential = new Set<PropertyKey>([
  'getPrivateTxBaseRollupProof', 'getPublicTxBaseRollupProof', 'getBlockRootSingleTxRollupProof',
  'getCheckpointRootSingleBlockRollupProof', 'getRootRollupProof',
] satisfies (keyof ServerCircuitProver)[]);

export async function startProverService(worker: ServerCircuitProver, window: number, count: number, port = 0,
  exclusive?: ServerCircuitProver) {
  if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid EEZ_PROVER_AGENTS');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid EEZ_PROVER_PORT');
  const broker = new ProvingBroker(new InMemoryBrokerDatabase());
  const active = new Map<string, { cancel: () => void; done: Promise<unknown> }>();
  let reserved: Promise<unknown> | undefined;
  const agents = Array.from({ length: count }, () => {
    // The SDK aborts the controller when replacing a job. Explicitly
    // interrupt bb on a cancelled job even if no successor is waiting.
    const tracked = new Proxy(worker, { get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof method !== 'function') return method;
      return (inputs: unknown, signal: AbortSignal, epoch: number) => {
        const status = agent.getStatus();
        if (status.status !== 'proving') throw Error('Missing active Aztec proving job');
        const id = status.jobId;
        const controller = new AbortController();
        const running = AbortSignal.any([signal, controller.signal]);
        const previous = reserved;
        const solo = !active.size && sequential.has(key) ? exclusive : undefined;
        const done = withProofWindow(window, async timing => {
          if (previous) {
            // An overlapping arrival retains its own deadline and cancellation.
            await Promise.race([previous.catch(() => {}), once(timing.signal, 'abort')]);
            timing.remaining();
          }
          return Reflect.apply(solo ? Reflect.get(solo, key) : method, solo ?? target, [inputs, running, epoch]);
        }, () => running.throwIfAborted()).finally(() => {
          if (reserved === done) reserved = undefined;
          if (active.get(id)?.done === done) active.delete(id);
        });
        if (solo) reserved = done;
        active.set(id, { cancel: () => controller.abort(), done });
        return done;
      };
    } });
    const agent = new ProvingAgent(broker, new InlineProofStore(), tracked, undefined, 50);
    return agent;
  });
  const producer: ProvingJobProducer = {
    enqueueProvingJob: job => broker.enqueueProvingJob(job),
    getProvingJobStatus: id => broker.getProvingJobStatus(id),
    getCompletedJobs: ids => broker.getCompletedJobs(ids),
    async cancelProvingJob(id) {
      await broker.cancelProvingJob(id);
      const job = active.get(id);
      job?.cancel();
      await job?.done.catch(() => {});
    },
  };
  await broker.start();
  const rpc = createNamespacedSafeJsonRpcServer({ proverBroker: [producer, ProvingJobProducerSchema] },
    { http200OnError: false, maxBodySizeBytes: '50mb' });
  const server = await startHttpRpcServer(rpc, { host: '127.0.0.1', port }).catch(async error => {
    await broker.stop();
    throw error;
  });
  for (const agent of agents) agent.start();
  return {
    url: 'http://127.0.0.1:' + server.port,
    async stop() {
      const closed = once(server, 'close');
      server.close();
      await Promise.all(agents.map(agent => agent.stop()));
      const jobs = [...active.values()];
      for (const job of jobs) job.cancel();
      await Promise.allSettled(jobs.map(job => job.done));
      await closed;
      await broker.stop();
    },
  };
}
