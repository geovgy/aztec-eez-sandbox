import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import type { Address } from 'viem';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { GasFees } from '@aztec-labs/stdlib/gas';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { AccountFeePaymentMethodOptions } from '@aztec-labs/entrypoints/account';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { ContractInstancePublishedEvent } from '@aztec-labs/protocol-contracts/instance-registry';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { createAztecNodeClient, waitForTx } from '@aztec-labs/aztec.js/node';
import type { ExecutionPayload, PublicSimulationOutput, Tx } from '@aztec-labs/stdlib/tx';
import { TxHash, TxStatus } from '@aztec-labs/stdlib/tx';
import { ethereum } from './ethereum.ts';
import { publicationWaitMs } from './proof-config.ts';
import { stateDir, root, read, save, has } from './state.ts';

// Same margin as TEST_FEE_PADDING in the pinned v6 local network.
export const walletFeePadding = 30;
export const checkpointWait = {
  waitForStatus: TxStatus.CHECKPOINTED,
  get timeout() { return Math.ceil(publicationWaitMs() / 1_000); },
  interval: 0.2,
};

// An idle peer's v6 estimator can project several wall-clock slots ahead
// while Anvil waits for a proof. Also price the slot that the automine
// sequencer will build, using the pending L1 timestamp and last proposal.
async function automineFee(rpc: ReturnType<typeof ethereum>, address: Address) {
  const pending = await rpc.getBlock({ blockTag: 'pending' });
  if (pending.number == null) throw Error('Missing Anvil pending block number');
  const rollup = { address, abi: RollupAbi, blockNumber: pending.number - 1n } as const;
  const [tip, slot] = await Promise.all([
    rpc.readContract({ ...rollup, functionName: 'getPendingCheckpointNumber' }),
    rpc.readContract({ ...rollup, functionName: 'getSlotAt', args: [pending.timestamp] }),
  ]);
  let target = slot;
  if (tip > 0n) {
    const last = await rpc.readContract({ ...rollup, functionName: 'getCheckpoint', args: [tip] });
    if (last.slotNumber >= target) target = last.slotNumber + 1n;
  }
  const timestamp = await rpc.readContract({ ...rollup, functionName: 'getTimestampForSlot', args: [target] });
  const price = await rpc.readContract({ ...rollup, functionName: 'getManaMinFeeAt', args: [timestamp, true] });
  return new GasFees(0, price);
}

export async function aztec() {
  const network = read('network');
  const node = createAztecNodeClient(network.l2);
  const rpc = ethereum();
  const signing = new AsyncLocalStorage<{ id: string; feePayer?: AztecAddress }>();
  const simulations = new Set<(output: PublicSimulationOutput) => void>();
  const walletNode = new Proxy(node, {
    get(target, key, receiver) {
      if (key === 'getPredictedMinFees') {
        return async (...args: Parameters<typeof node.getPredictedMinFees>) => {
          const [quotes, pending] = await Promise.all([
            target.getPredictedMinFees(...args), automineFee(rpc, network.native),
          ]);
          return [...quotes, pending];
        };
      }
      if (key === 'simulatePublicCalls') {
        return async (...args: Parameters<typeof node.simulatePublicCalls>) => {
          const output = await target.simulatePublicCalls(...args);
          for (const observe of simulations) observe(output);
          return output;
        };
      }
      if (key !== 'sendTx') return Reflect.get(target, key, receiver);
      return async (tx: Tx) => {
        const submission = signing.getStore();
        if (submission) {
          if (submission.feePayer && !submission.feePayer.equals(tx.data.feePayer)) {
            throw Error('The signed Aztec fee payer does not match sender');
          }
          const aztecTx = tx.getTxHash().toString();
          save('submitted-' + submission.id, {
            aztecTx,
            raw: tx.toBuffer().toString('hex'),
          });
          if (has('intent-' + submission.id)) {
            const intent = read('intent-' + submission.id);
            if (intent.directAztecSender) save('direct-aztec-' + aztecTx, { id: submission.id });
            if (intent.bundleSender) save('composed-inbound-' + aztecTx, { id: submission.id });
          }
        }
        return target.sendTx(tx);
      };
    },
  });
  const wallet = await EmbeddedWallet.create(walletNode, {
    pxeConfig: { dataDirectory: join(stateDir(), 'wallet'), proverEnabled: network.proofMode === 'native' },
  });
  wallet.setMinFeePadding(walletFeePadding);
  const accounts = await getInitialTestAccountsData();
  const [operator, user, alternate] = accounts;
  const managers = new Map<string, Awaited<ReturnType<EmbeddedWallet['createSchnorrInitializerlessAccount']>>>();
  for (const a of accounts) {
    managers.set(a.address.toString(), await wallet.createSchnorrInitializerlessAccount(
      a.secret,
      a.salt,
      a.signingKey,
    ));
  }
  const artifact = loadContractArtifact(
    JSON.parse(
      readFileSync(join(root, 'noir/target/eez_local-LocalEEZ.json'), 'utf8'),
    ),
  );
  return {
    node,
    wallet,
    operator: operator.address,
    user: user.address,
    alternate: alternate.address,
    account(sender?: string) {
      if (sender === undefined) return user.address;
      const account = accounts.find(a => a.address.toString() === sender.toLowerCase());
      if (!account) throw Error('sender must be a funded Aztec wallet known to this sandbox');
      return account.address;
    },
    artifact,
    async wrapAccountCalls(from: AztecAddress, payload: ExecutionPayload) {
      const manager = managers.get(from.toString());
      if (!manager) throw Error('No sandbox signer for Aztec call list');
      const account = await manager.getAccount();
      const wrapped: ExecutionPayload = await account.wrapExecutionPayload(payload, await wallet.getChainInfo(), {
        txNonce: Fr.random(), cancellable: false, feePaymentMethodOptions: AccountFeePaymentMethodOptions.EXTERNAL,
      });
      wrapped.feePayer = undefined; // The outer entrypoint still pays with the selected wallet.
      return wrapped;
    },
    signAndSubmit<T>(id: string, submit: () => Promise<T>, feePayer?: AztecAddress) {
      return signing.run({ id, feePayer }, submit);
    },
    async withPublicSimulation<T>(observe: (output: PublicSimulationOutput) => void, run: () => Promise<T>) {
      simulations.add(observe);
      try {
        return await run();
      } finally {
        simulations.delete(observe);
      }
    },
    contract(address: string) {
      return Contract.at(
        AztecAddress.fromBigIntUnsafe(BigInt(address)),
        artifact,
        wallet,
      );
    },
  };
}
export type AztecSession = Awaited<ReturnType<typeof aztec>>;

export async function setupBlock(az: AztecSession, number: number) {
  const block = await az.node.getBlock(BlockNumber(number), { includeTransactions: true, includeL1PublishInfo: true });
  if (!block?.l1.published) throw Error('Setup checkpoint is not yet published');
  const instances = ContractInstancePublishedEvent.extractContractInstanceEvents(block.body.txEffects.flatMap(tx => tx.privateLogs));
  return { instances, l1: block.l1.blockNumber, root: block.archive.root.toString() };
}

// A deterministic address can be visible at a proposed block before the
// checkpoint is safe to use. Resume the outstanding wallet transaction
// before deciding whether a setup call needs another submission.
export async function ensureSetup(az: AztecSession, name: string, installed: () => Promise<boolean>, send: () => Promise<unknown>) {
  const id = 'setup-' + name;
  if (has('submitted-' + id)) {
    const hash = TxHash.fromString(read('submitted-' + id).aztecTx);
    const receipt = await az.node.getTxReceipt(hash);
    if (!receipt.isDropped() && (receipt.isPending() || receipt.hasExecutionSucceeded())) {
      await waitForTx(az.node, hash, checkpointWait);
    }
  }
  if (!await installed()) await az.signAndSubmit(id, send, az.operator);
}
