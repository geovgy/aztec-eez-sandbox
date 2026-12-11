import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestClient, http, type Hex, type TransactionSerialized } from 'viem';
import { foundry } from 'viem/chains';
import { proxyCalls, type Frame } from './discovery.ts';
import { deployer, ethereum, ethereumAccount, evmWallet, settlementABI } from './ethereum.ts';
import { findBundlePost, recoverBundleApplication } from './settled-request.ts';
import { artifact, has, read, save } from './state.ts';

type Post = NonNullable<ReturnType<typeof findBundlePost>>;
type PublishingAccount = { account: string; nonce: number; gasLimit: bigint };

// The CLI handles static batches and the node process handles checkpoint batches.
// Share an OS lock, released automatically when either process exits.
export async function withL1Lock<T>(run: () => Promise<T>) {
  const port = new URL(read('network').l1).port;
  const handle = await open(join(tmpdir(), `eez-anvil-${port}.lock`), 'a', 0o600);
  try {
    const child = spawn('flock', ['-x', '3'], { stdio: ['ignore', 'ignore', 'inherit', handle.fd] });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw Error('Could not lock the Anvil publisher');
    return await run();
  } finally {
    await handle.close();
  }
}

export async function sendPublisherTransaction(raw: TransactionSerialized, request: { to?: string | null; data?: Hex },
  publisher: PublishingAccount, fallback: () => Promise<Hex>) {
  if (!has('deployment') || !(read('network').customProtocolVersion >= 7)) return fallback();
  const post = request.data && findBundlePost(request.to ?? null, request.data);
  return withL1Lock(async () => {
    if (!post || !post.args[0].fromEthereum) return fallback();
    try {
      return await sendBundle(raw, publisher, post);
    } catch (error) {
      save('bundle-error-' + post.args[0].id, { reason: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  });
}

export async function submitStaticBundle(data: Hex) {
  return withL1Lock(async () => {
    const to = read('deployment').bundlePoster;
    const post = findBundlePost(to, data);
    if (!post) throw Error('Invalid static bundle posting');
    const rpc = ethereum();
    const nonce = await rpc.getTransactionCount({ address: deployer.address, blockTag: 'latest' });
    const gasLimit = 4_000_000n;
    const raw = await deployer.signTransaction(await evmWallet().prepareTransactionRequest({
      type: 'eip1559', to, data, nonce, gas: gasLimit, chainId: foundry.id,
    }));
    return sendBundle(raw as TransactionSerialized, { account: deployer.address, nonce, gasLimit }, post);
  });
}

// Like the EEZ reference's Anvil builder, stage two signed transactions and
// keep the block only after checking inclusion, success and EEZ consumption.
async function sendBundle(raw: TransactionSerialized, publisher: PublishingAccount, post: Post) {
  const rpc = ethereum();
  const test = createTestClient({ mode: 'anvil', chain: foundry, transport: http(read('network').l1) });
  const [op, sender, target, data, tree] = post.args;
  const calls = tree.filter(call => call.parent === 0n);
  const account = ethereumAccount(('0x' + sender.slice(-40)) as Hex);
  const initial = await rpc.getBlock({ blockTag: 'latest' });
  const automine = await test.getAutomine();
  await test.setAutomine(false);
  let snapshot: Hex | undefined;
  let restoreMining = true;
  const staged: Hex[] = [];
  try {
    const pool = await test.getTxpoolStatus();
    if (BigInt(pool.pending) || BigInt(pool.queued)) throw Error('The strict bundle needs an idle Anvil transaction pool');
    snapshot = await test.snapshot();
    const from = account.address;
    const nonce = from.toLowerCase() === publisher.account.toLowerCase()
      ? publisher.nonce + 1 : await rpc.getTransactionCount({ address: from, blockTag: 'latest' });
    const availableGas = initial.gasLimit - publisher.gasLimit;
    if (availableGas < 21_000n) throw Error('No room for the application transaction in the settlement block');
    const maxPriorityFeePerGas = 1_000_000_000n;
    const rawUser = await account.signTransaction({ type: 'eip1559', chainId: foundry.id, nonce,
      to: ('0x' + target.slice(-40)) as Hex, data, gas: availableGas < 2n ** 24n ? availableGas : 2n ** 24n,
      maxPriorityFeePerGas, maxFeePerGas: (initial.baseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas });
    const submit = (serializedTransaction: TransactionSerialized) => rpc.request({ method: 'eth_sendRawTransaction', params: [serializedTransaction] });
    const postingHash = await submit(raw);
    staged.push(postingHash);
    const applicationHash = await submit(rawUser as TransactionSerialized);
    staged.push(applicationHash);
    await test.request({ method: 'evm_mine', params: undefined });
    const posting = await rpc.getTransactionReceipt({ hash: postingHash });
    const application = await rpc.getTransactionReceipt({ hash: applicationHash });
    if (posting.status !== 'success' || application.status !== 'success' ||
        application.blockHash !== posting.blockHash || application.transactionIndex !== posting.transactionIndex + 1) {
      throw Error('A required transaction failed or was not included in order');
    }
    if ((await recoverBundleApplication(posting, op.id)).applicationTx !== applicationHash) {
      throw Error('The posting did not commit to the expected user transaction');
    }
    const { registry, settlement } = read('deployment');
    const trace: Frame = await rpc.transport.request({ method: 'debug_traceTransaction', params: [applicationHash, { tracer: 'callTracer' }] });
    const hits = proxyCalls(trace, new Set([registry.toLowerCase()]));
    const destinations = await Promise.all(hits.map(hit => rpc.readContract({
      address: settlement, abi: settlementABI(), functionName: 'noirForProxy', args: [hit.proxy], blockNumber: posting.blockNumber,
    })));
    if (hits.length !== calls.length || hits.some((hit, index) => hit.reverted || hit.isStatic !== calls[index].isStatic ||
        hit.data !== calls[index].data || hit.source.toLowerCase() !== calls[index].evmApp.toLowerCase() ||
        destinations[index] !== calls[index].noirApp)) throw Error('The user transaction did not execute the discovered EEZ calls');
    const [, root] = await rpc.readContract({ address: registry, abi: artifact('EEZ').abi,
      functionName: 'rollups', args: [1n], blockNumber: posting.blockNumber });
    if (root !== op.archive) throw Error('The user transaction did not consume the prepared Aztec state');
    return postingHash;
  } catch (error) {
    if (snapshot) {
      restoreMining = false;
      await test.revert({ id: snapshot });
      const restored = await rpc.getBlock({ blockTag: 'latest' });
      if (restored.hash !== initial.hash) throw Error('Could not roll back the strict L1 bundle; mining remains paused', { cause: error });
      // On a rejected insertion, remove a transaction left queued by the node.
      for (const hash of staged) await test.dropTransaction({ hash }).catch(() => {});
      const pool = await test.getTxpoolStatus();
      if (BigInt(pool.pending) || BigInt(pool.queued)) throw Error('Unexpected transactions remain after bundle rollback; mining remains paused', { cause: error });
      restoreMining = true;
    }
    throw Error(`Strict L1 bundle rejected: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (restoreMining) await test.setAutomine(automine);
  }
}
