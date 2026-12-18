import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { checkpointEvidence } from './epoch-verifier.ts';
import { decodeFunctionData, getAbiItem, parseEventLogs, toFunctionSelector, type Hex, type TransactionReceipt, type TransactionSerialized } from 'viem';
import { foundry } from 'viem/chains';
import { candidateBlock, withL1Lock } from './candidate-block.ts';
export { candidateBlock, readCommittedHead, withL1Lock } from './candidate-block.ts';
import type { Frame } from './discovery.ts';
import { traceFrame, verifyEthereumTrace } from './evm-trace.ts';
import { bundleABI, deployer, ethereum, ethereumAccount, evmWallet } from './ethereum.ts';
import { findBundlePost, recoverBundleApplication, settlementInputs } from './settled-request.ts';
import { artifact, has, read, save, rollupId } from './state.ts';

type Post = NonNullable<ReturnType<typeof findBundlePost>>;
type PublishingAccount = { account: string; nonce: number; gasLimit: bigint };

// An SDK multicall can succeed even if a nested proposal was skipped.
// Check each native receipt before committing a single or joint candidate.
export function verifyEpochInclusion(receipt: TransactionReceipt, native: string, checkpoint: bigint, archive: Hex) {
  const logs = receipt.logs.filter(l => l.address.toLowerCase() === native.toLowerCase());
  const proposals = parseEventLogs({ abi: RollupAbi, eventName: 'CheckpointProposed', logs });
  const proofs = parseEventLogs({ abi: RollupAbi, eventName: 'L2ProofVerified', logs });
  if (receipt.status !== 'success' || proposals.length !== 1 || proofs.length !== 1 ||
      proposals[0].args.checkpointNumber !== checkpoint || proposals[0].args.archive !== archive ||
      proofs[0].args.checkpointNumber !== checkpoint || proofs[0].logIndex <= proposals[0].logIndex) {
    throw Error('Missing native proposal or verified proof in the candidate block');
  }
}

// Proving and publication share the same window, including time spent
// waiting for the L1 lock. A retry may arrive after the first attempt.
function checkEpochSubmission(to: string | null, data?: Hex) {
  if (!data || !has('network')) return;
  const { native, proofMode } = read('network');
  if (proofMode === 'mock' || !native) return;
  const propose = getAbiItem({ abi: RollupAbi, name: 'propose' });
  const submit = getAbiItem({ abi: RollupAbi, name: 'submitEpochRootProof' });
  const calls = [...settlementInputs(to, data, native)].filter(c =>
    c.startsWith(toFunctionSelector(propose)) || c.startsWith(toFunctionSelector(submit)));
  if (!calls.length) return;
  if (calls.length !== 2 || !calls[0].startsWith(toFunctionSelector(propose)) ||
      !calls[1].startsWith(toFunctionSelector(submit))) throw Error('Expected one native proposal followed by its epoch proof');
  const { args: [proposal] } = decodeFunctionData({ abi: [propose], data: calls[0] });
  const { args: [epoch] } = decodeFunctionData({ abi: [submit], data: calls[1] });
  const record = checkpointEvidence(epoch.end, epoch.args.previousArchive, epoch.args.endArchive);
  if (!record || epoch.start !== epoch.end || proposal.archive !== record.archive ||
      epoch.proof !== (record.evidence?.proof ?? '0x')) throw Error('Epoch publication differs from the sealed proof');
  return {
    checkWindow() {
      if (Date.now() >= record.start + record.window) throw Error('Aztec proof missed its publication window');
    },
    verify(receipt: TransactionReceipt) {
      verifyEpochInclusion(receipt, native, epoch.end, record.archive);
    },
  };
}

export async function sendPublisherTransaction(raw: TransactionSerialized, request: { to?: string | null; data?: Hex },
  publisher: PublishingAccount, fallback: () => Promise<Hex>) {
  if (!has('network')) return fallback();
  const deployed = has('deployment') && read('network').customProtocolVersion >= 7;
  const epoch = checkEpochSubmission(request.to ?? null, request.data);
  if (deployed && read('network').count === 2 && request.data) {
    const { jointPosting } = await import('./joint-publisher.ts');
    const sent = jointPosting(raw, request.to ?? null, request.data);
    if (sent) return sent;
  }
  const post = deployed && request.data && findBundlePost(request.to ?? null, request.data);
  return withL1Lock(async () => {
    try {
      if (post) return await sendBundle(raw, publisher, post, epoch);
      if (!epoch) return await fallback();
      // Even the first deployment and an ordinary sync need reversible
      // inclusion if a candidate can expire in flight.
      return await candidateBlock(async ({ submit, mine }) => {
        const hash = await submit(raw);
        await mine();
        const receipt = await ethereum().getTransactionReceipt({ hash });
        epoch.verify(receipt);
        return hash;
      }, epoch.checkWindow);
    } catch (error) {
      if (post) save('bundle-error-' + post.args[0].id, { reason: error instanceof Error ? error.message : String(error) });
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
async function sendBundle(raw: TransactionSerialized, publisher: PublishingAccount, post: Post, epoch?: ReturnType<typeof checkEpochSubmission>) {
  const rpc = ethereum();
  const [op, sender, target, data, tree] = post.args;
  return candidateBlock(async ({ initial, submit, mine }) => {
    const postingHash = await submit(raw);
    let applicationHash: Hex | undefined;
    if (op.fromEthereum) {
      const account = ethereumAccount(('0x' + sender.slice(-40)) as Hex);
      const from = account.address;
      const nonce = from.toLowerCase() === publisher.account.toLowerCase()
        ? publisher.nonce + 1 : await rpc.getTransactionCount({ address: from, blockTag: 'latest' });
      // Unused publisher gas is refunded before the following transaction
      // is admitted. Validate actual inclusion in the candidate block below.
      const availableGas = initial.gasLimit;
      if (availableGas < 21_000n) throw Error('No room for the application transaction in the settlement block');
      const maxPriorityFeePerGas = 1_000_000_000n;
      const rawUser = await account.signTransaction({ type: 'eip1559', chainId: foundry.id, nonce,
        to: ('0x' + target.slice(-40)) as Hex, data, gas: availableGas < 2n ** 24n ? availableGas : 2n ** 24n,
        maxPriorityFeePerGas, maxFeePerGas: (initial.baseFeePerGas ?? 0n) * 2n + maxPriorityFeePerGas });
      applicationHash = await submit(rawUser as TransactionSerialized);
    }
    await mine();
    const posting = await rpc.getTransactionReceipt({ hash: postingHash });
    if (posting.status !== 'success') throw Error('EEZ publication reverted');
    epoch?.verify(posting);
    if (applicationHash) {
      const application = await rpc.getTransactionReceipt({ hash: applicationHash });
      if (application.status !== 'success' || application.blockHash !== posting.blockHash ||
          application.transactionIndex !== posting.transactionIndex + 1) {
        throw Error('The user transaction failed or was not included in order');
      }
      if ((await recoverBundleApplication(posting, op.id)).applicationTx !== applicationHash) {
        throw Error('The posting did not commit to the expected user transaction');
      }
    }
    const { registry, bundlePoster } = read('deployment');
    const trace: Frame = await rpc.transport.request({ method: 'debug_traceTransaction',
      params: [applicationHash ?? postingHash, { tracer: 'callTracer' }] });
    const postSelector = toFunctionSelector(bundleABI().find(item => item.type === 'function' && item.name === 'postComposedBundle')!);
    const actual = applicationHash ? trace : traceFrame(trace, frame =>
      frame.to?.toLowerCase() === bundlePoster.toLowerCase() && frame.input.startsWith(postSelector));
    if (!actual) throw Error('Missing composed Ethereum settlement trace');
    await verifyEthereumTrace(actual, tree, registry, op.fromEthereum, posting.blockNumber);
    const [, root] = await rpc.readContract({ address: registry, abi: artifact('EEZ').abi,
      functionName: 'rollups', args: [rollupId()], blockNumber: posting.blockNumber });
    if (root !== op.archive) throw Error('The user transaction did not consume the prepared Aztec state');
    return postingHash;
  }, epoch?.checkWindow);
}
