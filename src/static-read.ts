import { decodeFunctionData, encodeFunctionData, getAbiItem, keccak256, type Address, type Hex, TransactionNotFoundError, zeroHash } from 'viem';
import { ethereum, ethereumAccount, ethereumAccounts, evmWallet, nativeABI, settlementABI, signedBatchCalldata, signedBundleCalldata, signer } from './ethereum.ts';
import { submitStaticBundle } from './l1-bundle.ts';
import { CandidateRejected, PublicationUncertain } from './candidate-block.ts';
import { recoverBundleApplication } from './settled-request.ts';
import { has, read, save } from './state.ts';
import type { BatchLeg } from './custom.ts';
import type { TreeCall } from './call-tree.ts';
import type { OuterCall } from './discovery.ts';
import type { Route } from './custom-codec.ts';

export type ReadAnchor = { id: Hex; checkpoint: bigint; archive: Hex };

// A top-level Ethereum-origin read has an L1 receipt and an existing Aztec
// checkpoint. No Aztec transaction is broadcast for a lookup.
export async function recoverStaticRead(id: Hex) {
  const rpc = ethereum(), d = read('deployment');
  const query = {
    address: d.settlement,
    args: { id }, fromBlock: 0n, toBlock: 'latest', strict: true,
  } as const;
  const logs = await rpc.getLogs({ ...query, event: getAbiItem({ abi: settlementABI(), name: 'StaticReadSettled' }) });
  const batchLogs = read('network').customProtocolVersion >= 3
    ? await rpc.getLogs({ ...query, address: d.bundlePoster ? [d.settlement, d.bundlePoster] : d.settlement,
      event: getAbiItem({ abi: settlementABI(), name: 'StaticBatchSettled' }) }) : [];
  const matches = [...logs, ...batchLogs];
  if (!matches.length) return undefined;
  if (matches.length !== 1) throw Error('More than one static read for operation ' + id);
  const [log] = matches;
  const { checkpoint, archive } = log.args;
  const observed = await rpc.readContract({
    address: d.native, abi: nativeABI, functionName: 'archiveAt', args: [checkpoint], blockNumber: log.blockNumber,
  });
  if (archive !== observed) throw Error('Static read disagrees with native archive');
  const receipt = {
    id, status: 'settled' as const, ...('results' in log.args ? { results: log.args.results } : { result: log.args.result }), ethereumTx: log.transactionHash,
    ethereumBlock: log.blockNumber.toString(), checkpoint: checkpoint.toString(), archive,
    ...await recoverBundleApplication(await rpc.getTransactionReceipt({ hash: log.transactionHash }), id),
  };
  save('receipt-' + id, receipt);
  return receipt;
}

export async function submitComposedStaticBundle(anchor: ReadAnchor, calls: TreeCall[], request: OuterCall, sender: Address) {
  const op = { ...anchor, previousEEZRoot: anchor.archive, parentArchive: zeroHash, aztecTx: zeroHash,
    fromEthereum: true, failAfterReturn: false, result: 0 };
  const data = await signedBundleCalldata(op, calls, sender, request.to, request.data);
  try {
    await submitStaticBundle(data);
    const receipt = await recoverStaticRead(anchor.id);
    if (!receipt) throw Error('Missing static bundle settlement');
    return receipt;
  } catch (error) {
    // The block may already be committed when the RPC or receipt read
    // fails. Preserve the intent and journal for locked, same-ID recovery.
    if (!(error instanceof CandidateRejected)) {
      throw new PublicationUncertain('Static publication outcome unknown. Retry with the same operation ID ' + anchor.id,
        { cause: error });
    }
    const failure = { id: anchor.id, reason: error.message };
    save('failed-' + anchor.id, failure);
    return { status: 'reverted' as const, ...failure };
  }
}

function revertedRead(id: Hex, ethereumTx: Hex, block: bigint) {
  return { id, status: 'reverted' as const, ethereumTx, ethereumBlock: block.toString(), reason: 'Static read settlement reverted' };
}

// Failed transactions emit no settlement event. Use the signed outbox or failure
// journal first. An explicit recovery by ID can also search the local Anvil chain.
export async function recoverRevertedRead(id: Hex, searchBlocks = false) {
  const rpc = ethereum(), settlement = read('deployment').settlement.toLowerCase();
  const abi = settlementABI().filter(item => item.type === 'function' &&
    (item.name === 'settleStaticRead' || item.name === 'settleBatch' || item.name === 'settleComposed'));
  type Candidate = { to: string | null; from: string; input: Hex; hash: Hex };
  const localAccounts = new Set(ethereumAccounts().map(account => account.address.toLowerCase()));
  function matches(tx: Candidate) {
    if (tx.to?.toLowerCase() !== settlement || !localAccounts.has(tx.from.toLowerCase())) return false;
    try {
      const { functionName, args } = decodeFunctionData({ abi, data: tx.input });
      if (args[0].id !== id) return false;
      if (functionName === 'settleStaticRead') return true;
      const legs = functionName === 'settleComposed' ? args[2] : args[1];
      return args[0].fromEthereum && args[0].aztecTx === zeroHash && legs.length > 0 && legs.every(leg => leg.isStatic);
    } catch {
      return false; // Other calls to this contract are also present in block history.
    }
  }
  const hash: Hex | undefined = has('signed-read-' + id) ? keccak256(read('signed-read-' + id).raw)
    : has('failed-' + id) ? read('failed-' + id).ethereumTx : undefined;
  if (hash) {
    try {
      const tx = await rpc.getTransaction({ hash });
      if (tx.blockNumber !== null && matches(tx) && (await rpc.getTransactionReceipt({ hash })).status === 'reverted') {
        return revertedRead(id, hash, tx.blockNumber);
      }
    } catch (err) {
      if (!(err instanceof TransactionNotFoundError)) throw err;
    }
  }
  if (!searchBlocks) return undefined;
  for (let height = await rpc.getBlockNumber(); height >= 0n; --height) {
    const block = await rpc.getBlock({ blockNumber: height, includeTransactions: true });
    for (const tx of block.transactions.reverse()) {
      if (matches(tx) && (await rpc.getTransactionReceipt({ hash: tx.hash })).status === 'reverted') {
        return revertedRead(id, tx.hash, height);
      }
    }
  }
}

export async function submitStaticRead(anchor: ReadAnchor, route: Route | BatchLeg[], outer?: Address, sender?: Hex) {
  const rpc = ethereum(), wallet = evmWallet();
  const contract = { address: read('deployment').settlement, abi: settlementABI() } as const;
  const key = 'signed-read-' + anchor.id;
  let raw: Hex;
  if (has(key)) {
    raw = read(key).raw;
  } else {
    const account = ethereumAccount(sender);
    if (sender && !(await rpc.readContract({ ...contract, functionName: 'canSendStatic', args: [account.address] }))) {
      throw Error('This wallet is not authorized for static settlement on this deployment');
    }
    const op = { ...anchor, previousEEZRoot: anchor.archive, parentArchive: zeroHash, aztecTx: zeroHash,
      fromEthereum: true, failAfterReturn: false, result: 0 };
    let data: Hex;
    if (Array.isArray(route)) {
      data = await signedBatchCalldata(op, route, '0x', outer);
    } else {
      const digest = await rpc.readContract({ ...contract, functionName: 'staticReadProofDigest', args: [anchor, route] });
      const proof = await signer.sign({ hash: digest });
      data = encodeFunctionData({ abi: contract.abi, functionName: 'settleStaticRead', args: [anchor, route, proof] });
    }
    // Include callback reverts in mined receipts. Osaka caps a transaction at 2^24 gas.
    const blockGas = (await rpc.getBlock()).gasLimit;
    const tx = await wallet.prepareTransactionRequest({
      type: 'eip1559', account, to: contract.address, data, gas: blockGas < 2n ** 24n ? blockGas : 2n ** 24n,
    });
    raw = await account.signTransaction(tx);
    save(key, { raw });
  }
  return submitSignedRead(anchor.id, raw);
}

export async function submitSignedRead(id: Hex, raw: Hex) {
  const rpc = ethereum();
  const hash = keccak256(raw);
  try {
    await rpc.getTransaction({ hash });
  } catch (err) {
    if (!(err instanceof TransactionNotFoundError)) throw err;
    await evmWallet().sendRawTransaction({ serializedTransaction: raw });
  }
  const mined = await rpc.waitForTransactionReceipt({ hash });
  if (mined.status === 'reverted') {
    const failure = revertedRead(id, hash, mined.blockNumber);
    save('failed-' + id, failure);
    return failure;
  }
  const recovered = await recoverStaticRead(id);
  if (!recovered) throw Error('Mined transaction is missing the static read settlement');
  return recovered;
}
