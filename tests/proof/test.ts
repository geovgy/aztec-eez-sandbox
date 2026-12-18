import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startAnvil } from '@aztec-labs/ethereum/test';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import {
  concatHex, encodeFunctionData, keccak256, parseEventLogs, slice, toHex, type Abi, type Hex, type TransactionSerialized,
} from 'viem';
import { abis } from '../../out/demo-abis.ts';
import { proveBatch, postBatch, transition } from '../../src/batch.ts';
import { epochDomain, epochEvidence, epochSystem, verifyEpoch, requireHonk } from '../../src/epoch-verifier.ts';
import { deployer, ethereum, evmWallet, signer } from '../../src/ethereum.ts';
import { candidateBlock, withL1Lock } from '../../src/l1-bundle.ts';
import { artifact, has, save } from '../../src/state.ts';

if (!process.env.EEZ_STATE || has('network')) throw Error('Use the isolated make test-proof target');
const net = await startAnvil({ port: 0 });
try {
  save('network', { l1: net.rpcUrl });
  await run();
} finally { await net.stop(); }

async function run() {
  const rpc = ethereum(), wallet = evmWallet(), poster = deployer.address;
  const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
  const fixture = json('.state/aztec-v6-epoch.json');
  const evidence = epochEvidence(Proof.fromString(fixture.proof), RootRollupPublicInputs.fromString(fixture.publicInputs));
  const [currentRoot, newRoot] = evidence.fields;
  assert.notEqual(currentRoot, newRoot);
  async function mined(hash: Hex) {
    const receipt = await rpc.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  async function deploy(name: keyof typeof abis | 'HonkVerifier', args: readonly unknown[] = []) {
    const { abi, bytecode } = name === 'HonkVerifier'
      ? json('node_modules/@aztec-foundation/l1-artifacts/l1-contracts/out/HonkVerifier.sol/HonkVerifier.json')
      : artifact(name);
    const r = await mined(await wallet.deployContract({ abi: abi as Abi, bytecode: bytecode.object, args }));
    assert.ok(r.contractAddress);
    return r.contractAddress;
  }
  const verifier = await deploy('HonkVerifier');
  const registry = await deploy('EEZ', [poster]);
  const attester = await deploy('ECDSAProofSystem', [poster, signer.address]);
  await assert.rejects(requireHonk(attester), /Honk verifier/);
  // The published fixture is from the v6 circuit test domain (0,0).
  // It must never be repurposed as a proof for a locally built checkpoint.
  const domain = epochDomain(0n, 0n);
  await assert.rejects(verifyEpoch(verifier, epochDomain(31337n, 1n), evidence), /domain/);
  const start = performance.now();
  await verifyEpoch(verifier, domain, evidence);
  const verificationMs = performance.now() - start;
  const impl = await deploy('Rollup', [registry]);
  const init = encodeFunctionData({ abi: abis.Rollup, functionName: 'initialize',
    args: [poster, 2n, [attester], [keccak256(concatHex([registry, attester]))]] });
  const manager = await deploy('TransparentUpgradeableProxy', [impl, poster, init]);
  await mined(await wallet.writeContract({ address: registry, abi: abis.EEZ,
    functionName: 'registerRollup', args: [manager, currentRoot] }));
  const id = await rpc.readContract({ address: manager, abi: abis.Rollup, functionName: 'rollupId' });
  // The release vector identifies a circuit domain, not a live rollup.
  // Isolate this registry and use its deployed verifier as the domain label.
  const system = await deploy('AztecEpochProofSystem', [registry, verifier, verifier, poster, id, domain]);
  const key = await rpc.readContract({ address: system, abi: abis.AztecEpochProofSystem, functionName: 'verificationKey' });
  await mined(await wallet.writeContract({ address: manager, abi: abis.Rollup, functionName: 'addProofSystem', args: [system, key] }));
  const build = (witness: typeof evidence, root = newRoot) => proveBatch({
    registry, entries: [transition(id, [{ rollupId: id, currentRoot, newRoot: root, etherDelta: 0n }])],
    sender: poster, callData: keccak256(concatHex([domain, registry, evidence.fields[5]])),
    selections: [{ rollupId: id, systems: [epochSystem(system, witness),
      { address: attester, prove: hash => signer.sign({ hash }) }] }],
  });
  const root = async () => (await rpc.readContract({ address: registry, abi: abis.EEZ,
    functionName: 'rollups', args: [id] }))[1];
  const changed = concatHex([slice(evidence.proof, 0, -1), toHex(Number(BigInt(slice(evidence.proof, -1)) ^ 1n), { size: 1 })]);
  const altered = { ...evidence, proof: changed };
  const anotherDomain = { ...evidence, fields: evidence.fields.with(101, toHex(31337, { size: 32 })) };
  for (const wrong of [await build(altered), await build(anotherDomain), await build(evidence, keccak256(newRoot))]) {
    const r = await rpc.waitForTransactionReceipt({ hash: await wallet.sendTransaction({
      to: registry, data: postBatch(wrong.batch), gas: 10_000_000n,
    }) });
    assert.equal(r.status, 'reverted');
    assert.equal(await root(), currentRoot);
  }
  const { batch, shared } = await build(evidence);
  const receipt = await withL1Lock(() => candidateBlock(async ({ submit, mine, initial }) => {
    const raw = await deployer.signTransaction(await wallet.prepareTransactionRequest({
      type: 'eip1559', to: registry, data: postBatch(batch), gas: 10_000_000n,
    }));
    const hash = await submit(raw as TransactionSerialized);
    await mine();
    const r = await mined(hash);
    assert.equal(r.blockNumber, initial.number + 1n);
    assert.equal(parseEventLogs({ abi: abis.EEZ, eventName: 'BatchPosted', logs: r.logs })[0].args.sharedPublicInput, shared);
    assert.equal(await root(), newRoot);
    return r;
  }));
  console.log('PASS pinned Aztec v6 Honk proof and EEZ attestation advanced the fixture archive once',
    { verificationMs: Math.round(verificationMs), gasUsed: receipt.gasUsed });
  console.log('PASS corrupted proof, wrong domain, altered root and wrong verifier rejected');
}
