import assert from 'node:assert/strict';
import { type Address } from 'viem';
import type { AztecSession } from '../../src/aztec.ts';
import { PublicationUncertain } from '../../src/candidate-block.ts';
import { compose } from '../../src/custom.ts';
import type { OuterCall } from '../../src/discovery.ts';
import { ethereum } from '../../src/ethereum.ts';
import { newId, recover } from '../../src/operations.ts';
import { has, read } from '../../src/state.ts';

export async function staticRecovery(az: AztecSession, call: OuterCall, sender: Address) {
  const rpc = ethereum();
  const endpoint = new URL(read('network').l1).origin;
  const latest = () => rpc.getBlock({ blockTag: 'latest' });
  const nonce = () => rpc.getTransactionCount({ address: sender, blockTag: 'latest' });
  const checkpoint = await az.node.getCheckpointNumber();
  for (const phase of ['cleanup', 'receipt', 'validation']) {
    const accepted = phase !== 'validation';
    const id = newId();
    const submit = () => compose(az, call, id, sender);
    const before = await latest(), start = await nonce();
    // Drop the RPC response in this client only. The real builder still
    // mines both signed transactions and runs its normal validation.
    const original = globalThis.fetch;
    let interrupted = false;
    let acceptedHash: string | undefined;
    globalThis.fetch = async (url, init) => {
      const response = await original(url, init);
      if (String(url).replace(/\/$/, '') === endpoint && typeof init?.body === 'string') {
        const { method } = JSON.parse(init.body);
        if (method === 'evm_setAutomine' && has('candidate-block')) {
          acceptedHash = read('candidate-block').accepted?.hash;
        }
        if ((phase === 'cleanup' && acceptedHash && method === 'evm_setAutomine') ||
            (phase === 'receipt' && acceptedHash && method === 'eth_getLogs') ||
            (phase === 'validation' && method === 'debug_traceTransaction' &&
              has('candidate-block') && read('candidate-block').staged.length === 2)) {
          await response.arrayBuffer();
          interrupted = true;
          throw Error('Lost local Anvil response');
        }
      }
      return response;
    };
    try {
      if (accepted) {
        await assert.rejects(submit(), (error: unknown) => error instanceof PublicationUncertain && error.message.includes(id));
      } else {
        const rejected = await submit();
        assert.equal(rejected.status, 'reverted');
        assert.match(rejected.reason, /Strict L1 bundle rejected/);
      }
    } finally {
      globalThis.fetch = original;
    }
    assert.ok(interrupted);
    assert.equal(has('failed-' + id), !accepted);
    const head = await latest();
    if (accepted) {
      // Another lock holder may already have reconciled the journal.
      assert.equal(head.hash, acceptedHash);
      assert.equal(head.parentHash, before.hash);
      assert.equal(head.transactions.length, 2);
      const result = await submit();
      assert.equal(result.status, 'settled');
      assert.deepEqual([result.ethereumTx, result.applicationTx], head.transactions);
      assert.equal(result.applicationSender, sender.toLowerCase());
      assert.equal(result.aztecTx, undefined);
      assert.deepEqual(await recover(az, id), result);
      assert.equal(has('failed-' + id), false);
    } else {
      assert.equal(head.hash, before.hash);
      assert.equal((await submit()).status, 'reverted');
    }
    assert.equal(has('candidate-block'), false);
    assert.equal((await latest()).hash, head.hash);
    assert.equal(await nonce(), start + Number(accepted));
    assert.equal(await az.node.getCheckpointNumber(), checkpoint);
    console.log('PASS static bundle after RPC loss during', phase, id, accepted ? 'recovered once' : 'rolled back', head.hash);
  }
}
