// The v6 circuit orchestrators and the final proof verification stay on
// the sequencer. Only the individual proving jobs can leave the process.
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { BrokerCircuitProverFacade, createProvingJobBrokerClient } from '@aztec-labs/prover-client/broker';
import type { ProvingJobId, ProvingJobProducer } from '@aztec-labs/stdlib/interfaces/server';
import { checkBrokerAddress } from './proof-config.ts';

// The SDK's ordinary broker retries indefinitely. A sealed EEZ checkpoint
// has a fixed deadline, including transfer and queueing on remote workers.
function brokerClient(url: string, signal?: AbortSignal) {
  return createProvingJobBrokerClient(url, {}, async (host, body, headers) => {
    const timeout = AbortSignal.timeout(signal ? 10_000 : 2_000);
    const res = await fetch(host, {
      method: 'POST', redirect: 'error', headers: { ...headers, 'content-type': 'application/json' },
      body: jsonStringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw Error('Aztec prover broker HTTP error ' + res.status);
    return { response: await res.json(), headers: res.headers };
  });
}

export function connectProver(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  checkBrokerAddress(url);
  const closed = new AbortController();
  const active = AbortSignal.any([signal, closed.signal]);
  const client = brokerClient(url, active);
  // Cancellation must still be sent after an expiry or a peer rejection.
  const cleanup = brokerClient(url);
  const pending = new Set<ProvingJobId>();
  const cancellations = new Map<ProvingJobId, Promise<void>>();
  const producer: ProvingJobProducer = {
    async enqueueProvingJob(job) {
      active.throwIfAborted();
      pending.add(job.id);
      return client.enqueueProvingJob(job);
    },
    cancelProvingJob(id) {
      let request = cancellations.get(id);
      if (!request) {
        request = cleanup.cancelProvingJob(id);
        cancellations.set(id, request);
      }
      return request;
    },
    // Fetch a snapshot for this small checkpoint on each poll. Broker
    // notifications lost during an RPC retry need not wait 30 seconds.
    async getCompletedJobs() {
      return pending.size ? client.getCompletedJobs([...pending]) : [];
    },
    async getProvingJobStatus(id) {
      const result = await client.getProvingJobStatus(id);
      if (['aborted', 'rejected', 'fulfilled'].includes(result.status)) pending.delete(id);
      return result;
    },
  };
  const prover = new BrokerCircuitProverFacade(producer, undefined, undefined, 50);
  prover.start();
  let stopping: Promise<void> | undefined;
  async function disconnect() {
    signal.removeEventListener('abort', abort);
    closed.abort();
    const cancelled = Promise.allSettled([...pending].map(id => producer.cancelProvingJob(id)));
    await prover.stop();
    for (const result of await cancelled) {
      if (result.status === 'rejected') console.warn('Could not confirm broker cancellation', String(result.reason));
    }
  }
  const stop = () => stopping ??= disconnect();
  // Stop the SDK polling loop too. Aborting HTTP alone does not settle
  // jobs which the broker has already acknowledged.
  function abort() { void stop().catch(() => {}); }
  signal.addEventListener('abort', abort, { once: true });
  return { prover, stop };
}
