// A private Anvil block remains tentative until the builder has checked
// every receipt and trace. The next lock holder can finish an interrupted
// commit or revert an unconfirmed candidate even after a process exit.
import { withFileLock } from './lock.ts';
import { tmpdir } from 'node:os';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createTestClient, http, keccak256, parseTransaction, serializeTransaction,
  type Hex, type TransactionSerialized } from 'viem';
import { foundry } from 'viem/chains';
import { ethereum } from './ethereum.ts';
import type { PublicationTiming } from './proof-timing.ts';
import { group, has, read, save, shared } from './state.ts';

const journal = 'candidate-block';
type Candidate = {
  l1: string;
  automine: boolean;
  initial: Hex;
  snapshot?: Hex;
  accepted?: { hash: Hex; number: string; timing?: PublicationTiming };
  staged: Hex[];
};
const record = (c: Candidate) => shared(() => save(journal, c));
const anvil = () => createTestClient({ mode: 'anvil', chain: foundry, transport: http(read('network').l1) });

// On a lost RPC response the transaction may already be queued. Record
// its hash before sending. EIP-4844 sidecars are outside the signed hash.
function signedHash(raw: TransactionSerialized) {
  if (!raw.startsWith('0x03')) return keccak256(raw);
  const tx = parseTransaction(raw);
  if (tx.type !== 'eip4844') throw Error('Unexpected blob transaction');
  return keccak256(serializeTransaction({ ...tx, sidecars: false }));
}

// The CLI handles static batches and the node process handles checkpoint batches.
// Share an OS lock, released automatically when either process exits.
export async function withL1Lock<T>(run: () => Promise<T>) {
  const port = new URL(read('network').l1).port;
  return withFileLock(join(tmpdir(), `eez-anvil-${port}.lock`), async () => {
    await recoverCandidate();
    return run();
  });
}

export async function readCommittedHead<T>(readHead: () => Promise<T>) {
  return has('network') ? withL1Lock(readHead) : readHead();
}

export class PublicationUncertain extends Error {}
// Only escapes candidateBlock when the finally clause has successfully
// reconciled the journal. A failed reconciliation throws PublicationUncertain.
export class CandidateRejected extends Error {}

export async function recoverCandidate() {
  const c: Candidate | undefined = shared(() => has(journal) ? read(journal) : undefined);
  if (!c) return;
  try {
    if (c.l1 !== read('network').l1) throw Error('L1 endpoint changed');
    const test = anvil();
    if (c.accepted) {
      const canonical = await ethereum().getBlock({ blockNumber: BigInt(c.accepted.number) });
      if (canonical.hash !== c.accepted.hash || canonical.parentHash !== c.initial ||
          canonical.transactions.length !== c.staged.length ||
          c.staged.some((hash, i) => hash !== canonical.transactions[i])) {
        throw Error('The accepted L1 block is no longer canonical');
      }
      // The timing belongs to the confirmed block. Recovery after a
      // crash saves the original decision time, not the recovery time.
      const { timing } = c.accepted;
      if (timing) shared(() => save('publication-' + canonical.hash, {
        ...timing, block: String(canonical.number), hash: canonical.hash, transactions: c.staged,
      }));
    } else if (c.snapshot) {
      // A previous process may already have reverted the snapshot. Check
      // the actual head and pool instead of relying on the RPC result.
      await test.revert({ id: c.snapshot });
      const head = await ethereum().getBlock({ blockTag: 'latest' });
      if (head.hash !== c.initial) throw Error('Candidate parent was not restored');
      for (const hash of c.staged) await test.dropTransaction({ hash }).catch(() => {});
      const pool = await test.getTxpoolStatus();
      if (BigInt(pool.pending) || BigInt(pool.queued)) throw Error('Transaction pool still contains pending work');
    }
    await test.setAutomine(c.automine);
    unlinkSync(join(group, journal + '.json'));
  } catch (cause) {
    // Keep the journal. A caller must not cache "reverted" while the chain
    // is unreachable or the accepted block may already have been mined.
    throw new PublicationUncertain('L1 publication outcome unknown. Reconcile the candidate before retrying', { cause });
  }
}

// The caller holds the chain-wide lock for this whole function.
export async function candidateBlock<T>(run: (block: {
  initial: { gasLimit: bigint; baseFeePerGas: bigint | null; hash: Hex; timestamp: bigint; number: bigint };
  submit: (raw: TransactionSerialized) => Promise<Hex>;
  mine: () => Promise<void>;
}) => Promise<T>, checkWindow: () => PublicationTiming | void = () => {}) {
  const preparation = checkWindow();
  const rpc = ethereum(), test = anvil();
  const initial = await rpc.getBlock({ blockTag: 'latest' });
  if (preparation && preparation.parentBlock !== initial.hash) throw new CandidateRejected('Prepared proof has a stale L1 parent');
  const c: Candidate = { l1: read('network').l1, automine: await test.getAutomine(), initial: initial.hash, staged: [] };
  if (shared(() => has(journal))) throw Error('Unreconciled Anvil candidate');
  record(c);
  try {
    await test.setAutomine(false);
    const pool = await test.getTxpoolStatus();
    if (BigInt(pool.pending) || BigInt(pool.queued)) throw Error('The strict bundle needs an idle Anvil transaction pool');
    c.snapshot = await test.snapshot();
    record(c);
    const submit = async (raw: TransactionSerialized) => {
      checkWindow();
      const expected = signedHash(raw);
      c.staged.push(expected);
      record(c);
      const hash = await rpc.request({ method: 'eth_sendRawTransaction', params: [raw] });
      if (hash !== expected) throw Error('Signed transaction hash mismatch');
      return hash;
    };
    const mine = async () => {
      checkWindow();
      await test.request({ method: 'evm_mine', params: undefined });
      checkWindow();
    };
    const result = await run({ initial, submit, mine });
    const head = await rpc.getBlock({ blockTag: 'latest' });
    if (head.parentHash !== c.initial || !c.staged.length || head.transactions.length !== c.staged.length ||
        c.staged.some((hash, i) => head.transactions[i] !== hash)) throw Error('Candidate inclusion or order mismatch');
    const timing = checkWindow();
    c.accepted = { hash: head.hash, number: String(head.number), ...(timing && { timing }) };
    record(c);
    return result;
  } catch (error) {
    throw new CandidateRejected(`Strict L1 bundle rejected: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    await recoverCandidate();
  }
}
