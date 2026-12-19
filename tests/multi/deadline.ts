import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { ethereum } from '../../src/ethereum.ts';
import { publishJoint, type Sessions } from '../../src/joint.ts';
import { jointConfig, type JointPlan } from '../../src/joint-tree.ts';
import { withFileLock } from '../../src/lock.ts';
import { newId } from '../../src/operations.ts';
import { proofWorkerLock } from '../../src/proof-config.ts';
import { has, onRollup, read, save } from '../../src/state.ts';

// A short wall-clock budget might expire during the first wallet send.
// Instead, hold the second send until the first rollup has signed its
// proposal, then expire the persisted window while the peer owns the prover.
export async function expireStagedJoint(sessions: Sessions, quote: JointPlan) {
  const lock = proofWorkerLock();
  assert.ok(lock && read('network').proofMode === 'simulate');
  const [first, second] = jointConfig().ids;
  const id = newId(), plan = { ...quote, id };
  const staged = (chain: number) => 'joint-tx-' + id + '-' + chain;
  const peer = sessions.get(second)!;
  let deliver: (() => Promise<void>) | undefined;
  const delayed = new Map(sessions);
  delayed.set(second, { ...peer, async signAndSubmit<T>(request: string, submit: () => Promise<T>, from?: AztecAddress) {
    assert.equal(request, id);
    deliver = async () => { await onRollup(second, () => peer.signAndSubmit(id, submit, from)); };
    return undefined as T;
  } });
  const busy = () => {
    const { status } = spawnSync('flock', ['--nonblock', lock, 'true']);
    assert.ok(status === 0 || status === 1, 'Unable to inspect the serial prover lock');
    return status === 1;
  };
  const waitFor = async (ready: () => boolean) => {
    const signal = AbortSignal.timeout(60_000);
    while (!ready()) {
      assert.ok(!has('joint-result-' + id), 'Joint request ended before the proof deadline test');
      await delay(10, undefined, { signal });
    }
  };
  const parent = await ethereum().getBlock();
  const expire = async () => {
    await waitFor(() => !!deliver && has(staged(first)));
    const { anchor } = read(staged(first));
    const proof = onRollup(first, () => read('proof-' + anchor.archive));
    assert.equal(proof.mode, 'simulate');
    assert.equal(proof.archive, anchor.archive);
    await withFileLock(lock, deliver!);
    await waitFor(busy);
    assert.ok(onRollup(second, () => has('submitted-' + id)));
    assert.equal(has(staged(second)), false);
    const file = 'joint-window-' + id;
    assert.ok(read(file).deadline > Date.now());
    save(file, { deadline: Date.now() - 1 });
  };
  const [result] = await Promise.all([publishJoint(delayed, plan), expire()]);
  assert.equal(result.status, 'reverted');
  assert.match(result.reason, /Joint publication deadline expired/);
  assert.equal(onRollup(second, () => read('bundle-error-' + id).reason), result.reason);
  assert.equal(has(staged(second)), false);
  assert.equal(busy(), false);
  assert.equal(has('candidate-block'), false);
  assert.equal((await ethereum().getBlock()).hash, parent.hash);
  assert.deepEqual(await publishJoint(sessions, plan), result);
  console.log('PASS expiry after one signed proposal cancels the active peer prover and preserves the parent block');
}
