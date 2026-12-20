import { Fr } from '@aztec-labs/foundation/curves/bn254';
import {
  encodeDeployData, keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, TransactionNotFoundError,
  type Abi, type Address, type Hex, type TransactionSerialized,
} from 'viem';
import type { abis } from '../out/demo-abis.ts';
import { setupBlock, type AztecSession } from './aztec.ts';
import { deployer, ethereum, evmWallet } from './ethereum.ts';
import { artifact, has, read, save } from './state.ts';

type Progress = {
  native: Address;
  l1: string;
  salt: Hex;
  initial?: Hex;
  legacy?: { noir: Hex; after: string; through: string };
  signed: Record<string, TransactionSerialized>;
};

// Before deployment journals, setup always published the base contract in
// the first Aztec block. Its checkpoint identifies the exact L1 boundary
// between this rollup's setup and the preceding rollup's transactions.
async function start(az: AztecSession): Promise<Progress> {
  const { native, l1 } = read('network');
  if (await az.node.getBlockNumber() === 0) return { native, l1, salt: Fr.random().toString(), signed: {} };
  const { instances, l1: after, root } = await setupBlock(az, 1);
  if (instances.length !== 1 || !instances[0].deployer.equals(az.operator)) throw Error('Expected the original Aztec base deployment');
  const base = instances[0];
  return { native, l1, signed: {}, salt: base.salt.toString(), initial: root,
    legacy: { noir: base.address.toString(), after: String(after), through: String(await ethereum().getBlockNumber()) } };
}

// Import the successful deployment prefix in order. Anvil mines the setup
// transactions individually. The caller checks the signed inputs for every
// step before recording it. Once the prefix ends, only missing steps run.
async function original(legacy: NonNullable<Progress['legacy']>) {
  const rpc = ethereum();
  for (let n = BigInt(legacy.after) + 1n; n <= BigInt(legacy.through); ++n) {
    const block = await rpc.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of block.transactions) {
      if (tx.from.toLowerCase() !== deployer.address.toLowerCase()) continue;
      if ((await rpc.getTransactionReceipt({ hash: tx.hash })).status !== 'success') continue;
      if (tx.type !== 'eip1559') throw Error('Unexpected transaction during legacy setup');
      const raw = serializeTransaction({ ...tx, data: tx.input }, tx);
      if (keccak256(raw) !== tx.hash) throw Error('Original deployment hash mismatch');
      legacy.after = String(n);
      return raw;
    }
  }
  legacy.after = legacy.through;
}

// A process can die between sending a transaction and saving its receipt.
// Persist the signed bytes first. Restarting either finds that exact
// transaction or sends it again with the same nonce, even for CREATE.
export async function deploymentJournal(az: AztecSession) {
  const { native, l1 } = read('network');
  const key = 'deployment-progress';
  const progress: Progress = has(key) ? read(key) : await start(az);
  if (progress.native !== native || progress.l1 !== l1) throw Error('Deployment journal belongs to another network');
  const persist = () => save(key, progress);
  if (!has(key)) persist();
  const rpc = ethereum();
  const wallet = evmWallet();
  async function submit(step: string, data: Hex, to?: Address) {
    const raw = progress.signed[step] ?? (progress.legacy && await original(progress.legacy)) ??
      await deployer.signTransaction(await wallet.prepareTransactionRequest({
        type: 'eip1559', to, data, chainId: 31337,
      })) as TransactionSerialized;
    const tx = parseTransaction(raw);
    if (tx.chainId !== 31337 || tx.data?.toLowerCase() !== data.toLowerCase() ||
        tx.to?.toLowerCase() !== to?.toLowerCase() ||
        await recoverTransactionAddress({ serializedTransaction: raw }) !== deployer.address) {
      throw Error('Deployment inputs changed at ' + step);
    }
    if (!progress.signed[step]) {
      progress.signed[step] = raw;
      persist();
    }
    const hash = keccak256(raw);
    try {
      await rpc.getTransaction({ hash });
    } catch (error) {
      if (!(error instanceof TransactionNotFoundError)) throw error;
      if (await wallet.sendRawTransaction({ serializedTransaction: raw }) !== hash) throw Error('Deployment hash mismatch');
    }
    const receipt = await rpc.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') {
      // A confirmed revert spent the nonce without applying this step.
      delete progress.signed[step];
      persist();
      throw Error('Deployment transaction reverted: ' + hash);
    }
    return receipt;
  }
  async function deploy(name: keyof typeof abis, args: readonly unknown[], step: string = name) {
    const a = artifact(name);
    const data = encodeDeployData({ abi: a.abi as Abi, bytecode: a.bytecode.object, args });
    const { contractAddress } = await submit(step, data);
    if (!contractAddress) throw Error('Missing contract address for ' + name);
    return contractAddress;
  }
  return { progress, deploy, submit, persist };
}
