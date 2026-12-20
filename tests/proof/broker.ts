import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promiseWithResolvers } from '@aztec-labs/foundation/promise';
import { setTimeout as delay } from 'node:timers/promises';
import { TestCircuitProver } from '@aztec-labs/bb-prover/test';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { InboxParityPrivateInputs } from '@aztec-labs/stdlib/parity';
import { proofBrokers, proverId } from '../../src/proof-config.ts';
import { proofSignal } from '../../src/proof-window.ts';
import { connectProver } from '../../src/prover-broker.ts';
import { startProverService } from '../../src/prover-service.ts';

const url = 'http://127.0.0.1:8080';
const other = 'http://127.0.0.1:8081';
assert.deepEqual(proofBrokers('native', 2, [url, other].join(',')), [url, other]);
for (const invalid of ['', url + '/', url + '/test', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
  'http://example.com:8080', 'http://user@127.0.0.1:8080']) {
  assert.throws(() => proofBrokers('native', 1, invalid), /EEZ_PROVER_BROKERS/);
}
assert.throws(() => proofBrokers('native', 2, url), /EEZ_PROVER_BROKERS/);
assert.throws(() => proofBrokers('simulate', 2, [url, url].join(',')), /EEZ_PROVER_BROKERS/);
assert.throws(() => proofBrokers('mock', 1, url), /EEZ_PROVER_BROKERS/);
console.log('PASS one loopback broker per rollup with explicit circuit mode');

const input = InboxParityPrivateInputs.fromMessages([Fr.ONE], Fr.ZERO, proverId.toField());
const worker = new TestCircuitProver();
const prove = worker.getInboxParityProof.bind(worker);
const started = promiseWithResolvers<void>();
let cancelled = false, calls = 0;
worker.getInboxParityProof = async (...args) => {
  if (++calls === 1) {
    const signal = proofSignal();
    assert.ok(signal);
    started.resolve();
    try {
      await delay(15_000, undefined, { signal });
    } finally {
      cancelled = signal.aborted;
    }
    throw Error('Job did not receive cancellation');
  }
  return prove(...args);
};
const service = await startProverService(worker, 20_000, 1);
try {
  const abort = new AbortController();
  const first = connectProver(service.url, abort.signal);
  try {
    const result = first.prover.getInboxParityProof(input);
    const rejected = assert.rejects(result, /stopped|[Aa]borted/);
    await Promise.race([started.promise, once(AbortSignal.timeout(5_000), 'abort').then(() => {
      throw Error('Worker did not start');
    })]);
    const queued = first.prover.getInboxParityProof(InboxParityPrivateInputs.fromMessages(
      [new Fr(4)], Fr.ZERO, proverId.toField()));
    const queuedRejection = assert.rejects(queued, /stopped|[Aa]borted/);
    await delay(100);
    abort.abort();
    await Promise.all([rejected, queuedRejection]);
    await first.stop();
    assert.equal(cancelled, true);
    assert.equal(calls, 1);
    console.log('PASS checkpoint cancellation stopped the active broker worker and dropped the queued job');
  } finally {
    if (!abort.signal.aborted) await first.stop();
  }
  const retry = connectProver(service.url, AbortSignal.timeout(10_000));
  try {
    const proof = await retry.prover.getInboxParityProof(input);
    assert.equal(calls, 2);
    assert.equal(proof.inputs.proverId.toString(), proverId.toField().toString());
    assert.deepEqual((await prove(input)).inputs.toBuffer(), proof.inputs.toBuffer());
    console.log('PASS the broker revived and evaluated the exact cancelled job');
  } finally {
    await retry.stop();
  }
} finally {
  await service.stop();
}

// Ensure the broker actually overlaps independent work. Release the
// barrier only after all three agents enter their circuit evaluations.
const barrier = promiseWithResolvers<void>();
const parallel = new TestCircuitProver();
let entered = 0;
parallel.getInboxParityProof = async (...args) => {
  if (++entered === 3) barrier.resolve();
  await Promise.race([barrier.promise, once(AbortSignal.timeout(3_000), 'abort').then(() => {
    throw Error('Broker serialized independent circuit jobs');
  })]);
  return prove(...args);
};
const pool = await startProverService(parallel, 10_000, 3);
const concurrent = connectProver(pool.url, AbortSignal.timeout(10_000));
try {
  const inputs = [1, 2, 3].map(n => InboxParityPrivateInputs.fromMessages([new Fr(n)], Fr.ZERO, proverId.toField()));
  const results = await Promise.all(inputs.map(row => concurrent.prover.getInboxParityProof(row)));
  assert.equal(entered, 3);
  for (let i = 0; i < inputs.length; i++) {
    assert.deepEqual(results[i].inputs.toBuffer(), (await prove(inputs[i])).inputs.toBuffer());
  }
  console.log('PASS three concurrent circuit jobs returned to the correct requests');
} finally {
  await concurrent.stop();
  await pool.stop();
}

let forwarded = 0;
const redirect = createServer((request, res) => {
  if (request.url === '/forwarded') {
    forwarded++;
    res.writeHead(400).end();
    return;
  }
  res.writeHead(307, { location: '/forwarded' }).end();
});
redirect.listen(0, '127.0.0.1');
await once(redirect, 'listening');
try {
  const addr = redirect.address();
  assert.ok(addr && typeof addr === 'object');
  for (const target of [service.url, 'http://127.0.0.1:' + addr.port]) {
    const client = connectProver(target, AbortSignal.timeout(3_000));
    try {
      await assert.rejects(client.prover.getInboxParityProof(input), /fetch failed/);
    } finally {
      await client.stop();
    }
  }
  assert.equal(forwarded, 0);
  console.log('PASS disconnected and redirecting brokers fail without forwarding inputs or using a fallback prover');
} finally {
  redirect.close();
}
