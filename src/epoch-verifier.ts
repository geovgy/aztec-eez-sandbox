import { getVKTreeRoot } from '@aztec-labs/noir-protocol-circuits-types/vk-tree';
import { protocolContractsHash } from '@aztec-labs/protocol-contracts';
import { Proof } from '@aztec-labs/stdlib/proofs';
import { RootRollupPublicInputs } from '@aztec-labs/stdlib/rollup';
import {
  encodeAbiParameters, keccak256, parseAbi, parseAbiParameters, toHex, type Address, type Hex,
} from 'viem';
import { entryListWire, staticListWire, type ProofSystem } from './batch.ts';
import { ethereum } from './ethereum.ts';
import { read } from './state.ts';

export const honkCodeHash = '0xf02532541c25f9b058c375e5cf39d0532fa136a3c879393a622b3e1d4f219b59';
export const verifierABI = parseAbi(['function verify(bytes proof, bytes32[] inputs) view returns (bool)']);
export type Evidence = { proof: Hex; fields: Hex[] };

export function epochDomain(chainId: bigint, version: bigint) {
  return keccak256(encodeAbiParameters(parseAbiParameters('uint256,uint256,bytes32,bytes32'),
    [chainId, version, getVKTreeRoot().toString(), protocolContractsHash.toString()]));
}

export function epochEvidence(proof: Proof, inputs: RootRollupPublicInputs): Evidence {
  if (proof.isEmpty() || proof.numPublicInputs !== 121) throw Error('Expected an Aztec v6 epoch proof');
  const fields = inputs.toFields().map(f => f.toString());
  if (fields.length !== 113 || proof.extractPublicInputs().some((f, i) => f.toString() !== fields[i])) {
    throw Error('Aztec proof does not commit to the provided root-rollup inputs');
  }
  return { fields, proof: toHex(proof.withoutPublicInputs()) };
}

export function checkpointEvidence(checkpoint: bigint, previous: Hex, archive: Hex) {
  const network = read('network');
  if (network.proofMode === 'mock') return;
  const record = read('proof-' + archive) as {
    mode: string; archive: Hex; previous: Hex; checkpoint: number;
    start: number; elapsedMs: number; window: number; evidence?: Evidence;
  };
  if (record.mode !== network.proofMode || record.archive !== archive || record.previous !== previous ||
      BigInt(record.checkpoint) !== checkpoint || !!record.evidence !== (record.mode === 'native') ||
      record.window !== network.proofWindowMs || !Number.isSafeInteger(record.start) ||
      record.start > Date.now() || record.elapsedMs >= record.window || !Number.isSafeInteger(record.elapsedMs)) {
    throw Error('Missing or mismatched epoch evidence for checkpoint ' + checkpoint);
  }
  if (Date.now() >= record.start + record.window) throw Error('Aztec proof missed its publication window');
  return record;
}

export async function requireHonk(address: Address) {
  const code = await ethereum().getCode({ address });
  if (!code || keccak256(code) !== honkCodeHash) throw Error('Expected the pinned v6.0.0 Aztec Honk verifier');
}

export async function verifyEpoch(address: Address, domain: Hex, evidence: Evidence) {
  await requireHonk(address);
  const { fields, proof } = evidence;
  if (fields.length !== 113 || proof === '0x' ||
      keccak256(encodeAbiParameters(parseAbiParameters('bytes32,bytes32,bytes32,bytes32'),
        [fields[101], fields[102], fields[103], fields[104]])) !== domain) throw Error('Unexpected Aztec proof domain');
  const valid = await ethereum().readContract({ address, abi: verifierABI, functionName: 'verify', args: [proof, fields] });
  if (!valid) throw Error('Invalid Aztec epoch proof');
}

export const epochEnvelope = [entryListWire, staticListWire,
  { type: 'bytes' }, { type: 'bytes32[]' }, { type: 'bytes' }] as const;

// The verifier reconstructs the registry's public input from the batch
// preimage, checks the selected rollup's roots and verifies the epoch proof.
export function epochSystem(address: Address, evidence: Evidence): ProofSystem {
  return { address, async prove(_, batch) {
    if (!batch.entries.length || batch.blobIndices.length || batch.blockNumber || !batch.bindMsgSenderInPublicInput ||
        batch.immediateStaticEntryCount || (batch.immediateEntryCount && (batch.immediateEntryCount !== 1n ||
          batch.entries.length !== 1 || batch.staticEntries.length))) throw Error('Unsupported Aztec proof envelope');
    return encodeAbiParameters(epochEnvelope,
      [batch.entries, batch.staticEntries, batch.callData, evidence.fields, evidence.proof]);
  } };
}
