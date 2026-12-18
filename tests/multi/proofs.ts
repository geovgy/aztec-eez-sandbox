import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import {
  concatHex, createPublicClient, createTestClient, decodeAbiParameters, decodeFunctionData, encodeAbiParameters,
  encodeFunctionData, getAbiItem, http, keccak256, parseAbi, parseTransaction,
  slice, toHex, zeroAddress, zeroHash, type Address, type Hex, type TransactionSerialized,
} from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { epochEnvelope as envelope, honkCodeHash, requireHonk, verifierABI } from '../../src/epoch-verifier.ts';
import { ethereum, ethereumAccount } from '../../src/ethereum.ts';
import { candidateBlock, verifyEpochInclusion, withL1Lock } from '../../src/l1-bundle.ts';
import { verifyTiming } from '../proof/measure.ts';
import { has, onRollup, read, root, stateDir } from '../../src/state.ts';
import { ETHEREUM, jointLookup, jointPlan, participantIds } from '../../src/joint-tree.ts';

const verify = parseAbi(['function verify(bytes proof,bytes32 input) view returns (bool)']);
type Call = { to?: string; input: Hex; output?: Hex; error?: string; calls?: Call[] };
function verification(frame: Call, system: Address): Call | undefined {
  if (frame.to?.toLowerCase() === system.toLowerCase()) return frame;
  for (const child of frame.calls ?? []) {
    const found = verification(child, system);
    if (found) return found;
  }
}

function changeFirstByte(proof: Hex): Hex {
  return concatHex([toHex(Number(BigInt(slice(proof, 0, 1)) ^ 1n), { size: 1 }), slice(proof, 1)]);
}

// A stored proof or a successful outer receipt alone would not establish
// which verifiers accepted the posting on the original chain.
type MinedJoint = { l1: string; joint: Address; id: Hex; hashes: Hex[] };
export async function verifyMinedJoint(input: MinedJoint) {
  assert.equal(new URL(input.l1).hostname, '127.0.0.1');
  const rpc = createPublicClient({ transport: http(input.l1, { timeout: 60_000 }) });
  const plan = jointPlan(input.id);
  const ethereumOrigin = plan.origin === ETHEREUM;
  const lookup = jointLookup(plan);
  const hash = input.hashes.at(ethereumOrigin ? -3 : -1)!;
  const posting = await rpc.getTransaction({ hash });
  assert.equal(posting.to?.toLowerCase(), input.joint.toLowerCase());
  const blockNumber = posting.blockNumber;
  assert.ok(blockNumber);
  const block = await rpc.getBlock({ blockNumber });
  assert.deepEqual(block.transactions, input.hashes);
  const joint = { address: input.joint, abi: abis.JointSettlement, blockNumber };
  const registry = await rpc.readContract({ ...joint, functionName: 'registry' });
  const posted = decodeFunctionData({ abi: abis.JointSettlement, data: posting.input });
  assert.ok(posted.functionName === 'enqueue' || posted.functionName === 'settle');
  assert.equal(posted.functionName, ethereumOrigin ? 'enqueue' : 'settle');
  const [id, anchors, , batch] = posted.args;
  assert.equal(input.hashes.length, (lookup ? 0 : anchors.length) + (ethereumOrigin ? 3 : 1));
  assert.equal(id, input.id);
  if (!lookup && read('network').proofMode !== 'mock') {
    verifyTiming(block, anchors.map(a => onRollup(Number(a.rollupId), () => read('proof-' + a.archive))));
  } else assert.equal(has('publication-' + block.hash), false);
  const trace: Call = await rpc.transport.request({ method: 'debug_traceTransaction',
    params: [hash, { tracer: 'callTracer' }] });
  assert.equal(trace.error, undefined);
  const accepted = (frame: Call, address: Address) => {
    const call = verification(frame, address);
    assert.ok(call, 'No verifier call to ' + address);
    assert.equal(call.error, undefined);
    assert.equal(call.output, toHex(1n, { size: 32 }));
    return call;
  };
  const checks = batch.proofSystems.map((system, i) => {
    const call = accepted(trace, system);
    assert.equal(decodeFunctionData({ abi: verify, data: call.input }).args[0], batch.proofs[i]);
    return call;
  });
  for (const anchor of anchors) {
    const args = [anchor.rollupId] as const;
    const native = await rpc.readContract({ ...joint, functionName: 'native', args });
    const rollup = { address: native, abi: RollupAbi };
    const registration = await rpc.getLogs({ address: registry, fromBlock: 0n, toBlock: blockNumber, strict: true,
      event: getAbiItem({ abi: abis.EEZ, name: 'RollupCreated' }),
      args: { rollupId: anchor.rollupId } });
    assert.equal(registration.length, 1);
    const created = registration[0];
    const registered = created.blockNumber;
    const roots = (at: bigint) => rpc.readContract({ address: registry, abi: abis.EEZ,
      functionName: 'rollups', args, blockNumber: at });
    const [manager, initial] = await roots(registered);
    assert.equal(manager, created.args.rollupContract);
    assert.equal(initial, created.args.initialRoot);
    const first = await rpc.readContract({ ...rollup, functionName: 'getProvenCheckpointNumber', blockNumber: registered });
    assert.equal(await rpc.readContract({ ...rollup, functionName: 'archiveAt', args: [first], blockNumber: registered }), initial);
    assert.equal((await roots(blockNumber - 1n))[1], anchor.previous);
    assert.equal((await roots(blockNumber))[1], anchor.archive);
    const adapter = await rpc.readContract({ ...joint, functionName: 'epochSystem', args });
    assert.equal(adapter !== zeroAddress, read('network').proofMode === 'native');
    if (lookup) {
      assert.equal(anchor.previous, anchor.archive);
      assert.equal(anchor.aztecTx, zeroHash);
      assert.ok(!batch.proofSystems.includes(adapter));
      continue;
    }
    if (adapter === zeroAddress) continue;
    const index = batch.proofSystems.indexOf(adapter);
    assert.ok(index >= 0);
    const [, , , fields, proof] = decodeAbiParameters(envelope, batch.proofs[index]);
    const honk = await rpc.readContract({ ...rollup, functionName: 'getEpochProofVerifier', blockNumber });
    assert.equal(keccak256((await rpc.getCode({ address: honk, blockNumber }))!), honkCodeHash);
    const call = accepted(checks[index], honk);
    assert.deepEqual(decodeFunctionData({ abi: verifierABI, data: call.input }).args, [proof, fields]);
  }
  console.log('PASS historical registration and joint roots, and', checks.length, 'successful EEZ verifier calls');
}

export async function replayMinedJoint(mined: MinedJoint, blockHash: Hex, commitment: Hex) {
  const rpc = ethereum();
  const head = await rpc.getBlock({ blockHash });
  const state = mkdtempSync(join(stateDir(), 'replay-'));
  const posting: Hex = await rpc.transport.request({ method: 'eth_getRawTransactionByHash', params: [mined.hashes.at(-1)!] });
  const ids = participantIds(jointPlan(mined.id));
  const raw = [...ids.map(chain => read('joint-tx-' + mined.id + '-' + chain).raw), posting];
  const clocks = read('network').proofMode === 'mock' ? [] : ids.map(chain => {
    const { anchor } = read('joint-tx-' + mined.id + '-' + chain);
    return onRollup(chain, () => {
      const { mode, archive, parentBlock, start, window, elapsedMs } = read('proof-' + anchor.archive);
      return { mode, archive, parentBlock, start, window, elapsedMs };
    });
  });
  const input = JSON.stringify({ ...mined, clocks, parent: String(head.number - 1n), parentHash: head.parentHash,
    timestamp: String(head.timestamp), commitment, raw });
  const output = execFileSync(process.execPath, ['--import', join(root, 'src/node-hooks.ts'),
    join(root, 'tests/multi/replay.ts')], {
    env: { ...process.env, EEZ_GROUP: state, EEZ_STATE: state }, input, encoding: 'utf8', timeout: 300_000,
  });
  assert.match(output, /PASS two crashed builders/);
  console.log(output.trim());
}

// On an isolated fork only, deliver the original native transactions and
// change one proof in the joint batch. The actual publisher re-signs the
// calldata so neither envelope authentication nor the L1 nonce can mask a
// proof verification failure.
export async function rejectChangedProof(input: {
  parentHash: Hex; timestamp: string; id: Hex; joint: Address; hashes: Hex[]; raw: Hex[];
}) {
  const rpc = ethereum();
  const test = createTestClient({ mode: 'anvil', transport: http(read('network').l1) });
  const joint = { address: input.joint, abi: abis.JointSettlement };
  const registry = await rpc.readContract({ ...joint, functionName: 'registry' });
  const publisher = ethereumAccount(await rpc.readContract({ ...joint, functionName: 'publisher' }));
  const tx = parseTransaction(input.raw.at(-1)! as TransactionSerialized);
  assert.equal(tx.type, 'eip1559');
  assert.equal(keccak256(input.raw.at(-1)!), input.hashes.at(-1)!);
  assert.equal(tx.to?.toLowerCase(), input.joint.toLowerCase());
  const decoded = decodeFunctionData({ abi: abis.JointSettlement, data: tx.data! });
  assert.equal(decoded.functionName, 'settle');
  const [id, anchors, commitment, batch] = decoded.args;
  assert.equal(id, input.id);
  const natives = await Promise.all(anchors.map(a =>
    rpc.readContract({ ...joint, functionName: 'native', args: [a.rollupId] })));
  const epoch = await rpc.readContract({ address: input.joint, abi: abis.JointSettlement,
    functionName: 'epochSystem', args: [anchors.at(-1)!.rollupId] });
  const native = epoch !== zeroAddress;
  const index = native ? batch.proofSystems.indexOf(epoch) : 0;
  assert.ok(index >= 0);
  const proof = batch.proofs[index];
  // Change only a proof byte. Keep the epoch public inputs and entry intact.
  const original = native ? decodeAbiParameters(envelope, proof) : undefined;
  const changed = original ? encodeAbiParameters(envelope,
    [original[0], original[1], original[2], original[3], changeFirstByte(original[4])]) : changeFirstByte(proof);
  assert.equal(changed.length, proof.length);
  assert.notEqual(changed, proof);
  const data = encodeFunctionData({ abi: abis.JointSettlement, functionName: 'settle',
    args: [id, anchors, commitment, { ...batch, proofs: batch.proofs.with(index, changed) }] });
  const raw = await publisher.signTransaction({
    type: 'eip1559', chainId: tx.chainId, to: input.joint, data, nonce: tx.nonce, gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  });
  async function checkRoots(proposed: boolean) {
    for (const [i, a] of anchors.entries()) {
      const contract = { abi: RollupAbi, address: natives[i] };
      const n = proposed ? a.checkpoint : a.checkpoint - 1n;
      assert.equal(await rpc.readContract({ ...contract, functionName: 'getPendingCheckpointNumber' }), n);
      assert.equal(await rpc.readContract({ ...contract, functionName: 'getProvenCheckpointNumber' }), n);
      assert.equal(await rpc.readContract({ ...contract, functionName: 'archiveAt', args: [n] }),
        proposed ? a.archive : a.previous);
      const [, root] = await rpc.readContract({ address: registry, abi: abis.EEZ,
        functionName: 'rollups', args: [a.rollupId] });
      assert.equal(root, a.previous);
    }
  }
  await checkRoots(false);
  await assert.rejects(withL1Lock(async () => {
    await test.setNextBlockTimestamp({ timestamp: BigInt(input.timestamp) });
    await candidateBlock(async ({ initial, submit, mine }) => {
      assert.equal(initial.hash, input.parentHash);
      for (const i of anchors.keys()) assert.equal(await submit(input.raw[i] as TransactionSerialized), input.hashes[i]);
      const hash = await submit(raw as TransactionSerialized);
      await mine();
      const receipt = await rpc.getTransactionReceipt({ hash });
      assert.equal(receipt.transactionIndex, anchors.length);
      assert.equal(receipt.status, 'reverted');
      for (const [i, a] of anchors.entries()) {
        const proposal = await rpc.getTransactionReceipt({ hash: input.hashes[i] });
        assert.equal(proposal.blockHash, receipt.blockHash);
        assert.equal(proposal.transactionIndex, i);
        verifyEpochInclusion(proposal, natives[i], a.checkpoint, a.archive);
      }
      await checkRoots(true);
      const trace: Call = await rpc.transport.request({ method: 'debug_traceTransaction',
        params: [hash, { tracer: 'callTracer' }] });
      const failed = verification(trace, batch.proofSystems[index]);
      assert.ok(failed, 'The changed proof did not reach the selected verifier');
      assert.equal(decodeFunctionData({ abi: verify, data: failed.input }).args[0], changed);
      assert.ok(failed.error || failed.output === zeroHash);
      if (original) {
        const honk = await rpc.readContract({ address: natives.at(-1)!, abi: RollupAbi, functionName: 'getEpochProofVerifier' });
        await requireHonk(honk);
        const nested = verification(failed, honk);
        assert.ok(nested, 'The changed epoch proof did not reach the pinned Honk verifier');
        assert.deepEqual(decodeFunctionData({ abi: verifierABI, data: nested.input }).args,
          [changeFirstByte(original[4]), original[3]]);
        assert.ok(nested.error || nested.output === zeroHash);
      }
      throw Error('Joint proof verification failed');
    });
  }), /Strict L1 bundle rejected: Joint proof verification failed/);
  assert.equal((await rpc.getBlock({ blockTag: 'latest' })).hash, input.parentHash);
  assert.equal(has('candidate-block'), false);
  await checkRoots(false);
  console.log('PASS corrupted', native ? 'Honk proof' : 'attestation',
    'rejected the signed joint posting and rolled back all verified native proposals');
}
