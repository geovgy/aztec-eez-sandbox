import { cliName } from './cli-name.ts';
import { recoverBundleApplication, verifyRequestInput, type RequestIdentity } from './settled-request.ts';
import { recoverRevertedRead, recoverStaticRead, submitSignedRead } from './static-read.ts';
import { hexBytes, noirAddress } from './custom-codec.ts';
import { matchesTreeGas } from './gas.ts';
import { withL1Lock } from './l1-bundle.ts';
import type { AztecSession } from './aztec.ts';
import type { Address, Hex, TransactionSerialized } from 'viem';
import { randomBytes } from 'node:crypto';
import { publicationWaitMs } from './proof-config.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getAbiItem, padHex, toHex, parseEventLogs, parseTransaction, recoverTransactionAddress } from 'viem';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { BaseWallet } from '@aztec-labs/wallet-sdk/base-wallet';
import { Tx, TxHash } from '@aztec-labs/stdlib/tx';
import {
  ethereum,
  evmWallet,
  user as l1User,
  settlementABI,
  nativeABI,
} from './ethereum.ts';
import { checkpointWait } from './aztec.ts';
import { read, save, has, artifact } from './state.ts';

export const newId = () => padHex(toHex(randomBytes(30)), { size: 32 });
export async function values(
  az: AztecSession, app = az.contract(read('deployment').noir), caller: Address = read('deployment').caller,
) {
  const d = read('deployment'),
    rpc = ethereum();
  const [{ result }, value, stored] = await Promise.all([
    app.methods.values().simulate({ from: az.user }),
    rpc.readContract({
      address: d.counter,
      abi: artifact('LocalCounter', 'LocalComposer').abi,
      functionName: 'value',
    }),
    rpc.readContract({
      address: caller,
      abi: artifact('LocalCaller', 'LocalComposer').abi,
      functionName: 'stored',
    }),
  ]);
  return {
    aztecCounter: Number(result[0]),
    aztecStored: Number(result[1]),
    ethereumCounter: Number(value),
    ethereumStored: Number(stored),
  };
}
export async function recover(az: Pick<AztecSession, 'node'>, id: Hex, { includeMinedFailures = false } = {}) {
  if (!/^0x[0-9a-f]{64}$/i.test(id))
    throw Error('Expected a 32-byte hex operation ID');
  id = id.toLowerCase() as Hex;
  // Never report receipts from Anvil's candidate block while the strict
  // builder is still checking it and may restore its snapshot.
  return read('deployment').bundlePoster
    ? withL1Lock(() => recoverAtHead(az, id, includeMinedFailures))
    : recoverAtHead(az, id, includeMinedFailures);
}

async function recoverAtHead(az: Pick<AztecSession, 'node'>, id: Hex, includeMinedFailures: boolean) {
  const d = read('deployment'),
    rpc = ethereum();
  const query = {
    address: d.settlement,
    args: { id },
    fromBlock: 0n,
    toBlock: 'latest',
    strict: true,
  } as const;
  const abi = settlementABI();
  const [counter, custom, batches] = await Promise.all([
    rpc.getLogs({ ...query, event: getAbiItem({ abi, name: 'Settled' }) }),
    rpc.getLogs({ ...query, event: getAbiItem({ abi, name: 'CustomSettled' }) }),
    read('network').customProtocolVersion >= 3 ? rpc.getLogs({ ...query, address: d.bundlePoster ? [d.settlement, d.bundlePoster] : d.settlement,
      event: getAbiItem({ abi, name: 'BatchSettled' }) }) : [],
  ]);
  const logs = [...counter, ...custom, ...batches];
  if (!logs.length) {
    if (!(read('network').customProtocolVersion >= 2)) return undefined;
    const receipt = await recoverStaticRead(id);
    if (receipt || !includeMinedFailures) return receipt;
    return await recoverRevertedRead(id, true);
  }
  if (logs.length !== 1)
    throw Error('More than one settlement for operation ' + id);
  const log = logs[0],
    a = log.args;
  const [receipt, l2, archive] = await Promise.all([
    rpc.getTransactionReceipt({ hash: log.transactionHash }),
    az.node.getTxReceipt(TxHash.fromString(a.aztecTx)),
    rpc.readContract({
      address: d.native,
      abi: nativeABI,
      functionName: 'archiveAt',
      args: [a.checkpoint],
      blockNumber: log.blockNumber,
    }),
  ]);
  if (receipt.status !== 'success' || archive !== a.archive)
    throw Error('Receipt disagrees with native archive');
  const nativeLogs = receipt.logs.filter(l => l.address.toLowerCase() === d.native.toLowerCase());
  const proposals = parseEventLogs({
    abi: RollupAbi,
    eventName: 'CheckpointProposed',
    logs: nativeLogs,
  });
  if (
    !proposals.some(
      (p) =>
        p.args.checkpointNumber === a.checkpoint &&
        p.args.archive === a.archive,
    )
  )
    throw Error(
      'Native checkpoint and EEZ settlement are missing from the same receipt',
    );
  const epochProof = parseEventLogs({ abi: RollupAbi, eventName: 'L2ProofVerified', logs: nativeLogs })
    .find(event => event.args.checkpointNumber === a.checkpoint);
  const nativeProof = read('network').proofMode === 'native';
  if ((read('network').sameBlockMockProof || nativeProof) && !epochProof)
    throw Error('Missing epoch proof for the settled checkpoint in the same receipt');
  if (!['checkpointed', 'proven', 'finalized'].includes(l2.status))
    return undefined;
  if (!l2.hasExecutionSucceeded())
    throw Error('EEZ settled a reverted Aztec transaction');
  const result = {
    id,
    status: 'settled' as const,
    ...('results' in a ? { results: a.results } : { result: a.result }),
    ethereumTx: log.transactionHash,
    ethereumBlock: log.blockNumber.toString(),
    aztecTx: a.aztecTx,
    aztecBlock: Number(l2.blockNumber),
    checkpoint: a.checkpoint.toString(),
    ...(epochProof && (nativeProof
      ? { nativeProofLogIndex: epochProof.logIndex } : { mockProofLogIndex: epochProof.logIndex })),
    archive: a.archive,
    ...await recoverBundleApplication(receipt, id),
  };
  save('receipt-' + id, result);
  return result;
}

async function reconcileMissingIntent(az: AztecSession, id: Hex, request: RequestIdentity, suppliedId: boolean, sender?: Hex) {
  const rpc = ethereum();
  const completed = await rpc.readContract({
    address: read('deployment').settlement, abi: settlementABI(), functionName: 'completed', args: [id],
  });
  // A completed ID cannot be used again, even while Aztec is indexing its checkpoint.
  // Reverted reads emit no event and leave completed(id) false. An explicit retry
  // must check Anvil history even when it has lost every local file for that ID.
  const searchHistory = suppliedId && read('network').customProtocolVersion >= 2;
  const receipt = completed ? await awaitOutcome(az, id, { settledOnly: true })
    : searchHistory || has('failed-' + id) ? await recoverRevertedRead(id, searchHistory) : undefined;
  if (receipt) {
    const tx = await rpc.getTransaction({ hash: receipt.ethereumTx });
    await verifyRequestInput(az, id, request, tx.to, tx.input);
    if ('applicationSender' in receipt && receipt.applicationSender) {
      if (receipt.applicationSender !== (sender ?? l1User.address).toLowerCase()) throw Error('Operation ID conflict (sender)');
    } else if ('aztecTx' in receipt) {
      if (sender?.length === 42) throw Error('An Ethereum sender cannot pay for a sequencer-published settlement');
    } else if (tx.from.toLowerCase() !== (sender ?? l1User.address).toLowerCase()) {
      throw Error('Operation ID conflict (sender)');
    }
    return receipt;
  }
  if (has('signed-read-' + id)) {
    // A crash may leave the signed Ethereum transaction as the only local record.
    const raw: TransactionSerialized = read('signed-read-' + id).raw;
    const tx = parseTransaction(raw);
    if (!tx.to || tx.to.toLowerCase() !== read('deployment').settlement.toLowerCase() ||
      !tx.data || tx.chainId !== await rpc.getChainId() ||
      (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase() !== (sender ?? l1User.address).toLowerCase()) {
      throw Error('Invalid signed read outbox or operation ID conflict (sender)');
    }
    await verifyRequestInput(az, id, request, tx.to, tx.data);
    return submitSignedRead(id, raw);
  }
  if (has('submitted-' + id) || has('failed-' + id) || has('attempt-' + id)) {
    throw Error(`Original intent missing for an existing operation. Check its outcome with ${cliName} recover ${id}`);
  }
}

export async function resumeSubmitted(az: AztecSession, id: Hex) {
  const outbox = read('submitted-' + id);
  const receipt = await az.node.getTxReceipt(
    TxHash.fromString(outbox.aztecTx),
  );
  if (receipt.status === 'dropped' && outbox.raw) {
    await az.node.sendTx(Tx.fromBuffer(Buffer.from(outbox.raw, 'hex')));
  }
}

function canonicalRequest(request: RequestIdentity) {
  // Older call lists kept mixed-case bytes32 targets inside ABI-encoded
  // data. Compare the same bytes without weakening any other ID binding.
  if (request && 'to' in request && request.to.length === 66) {
    return { ...request, to: noirAddress(request.to), data: hexBytes(request.data, 'Aztec request data') };
  }
  return request;
}

export async function existingOperation(az: AztecSession, id: Hex, request: RequestIdentity, suppliedId: boolean, sender?: Hex) {
  if (!has('intent-' + id)) return { receipt: await reconcileMissingIntent(az, id, request, suppliedId, sender) };
  const intent = read('intent-' + id);
  const original = intent.route || intent.calls || intent.tree ? intent.request : {
    fromEthereum: intent.fromEthereum, failAfterReturn: intent.failAfterReturn,
  };
  if (!isDeepStrictEqual(canonicalRequest(original), canonicalRequest(request))) throw Error('Operation ID conflict');
  if (intent.tree && !matchesTreeGas(intent.request.gas, intent.tree)) throw Error('Operation ID conflict (gas schedule)');
  if (sender?.length === 42 && !intent.readAnchor && !intent.bundleSender) {
    throw Error('An Ethereum sender cannot pay for a sequencer-published settlement');
  }
  const defaultSender = (sender ?? intent.sender)?.length === 66 ? az.user.toString() : l1User.address.toLowerCase();
  if ((intent.sender ?? defaultSender) !== (sender ?? defaultSender)) throw Error('Operation ID conflict (sender)');
  const receipt = await recover(az, id);
  if (receipt) return { receipt };
  if (has('failed-' + id)) return { receipt: { status: 'reverted', ...read('failed-' + id) } };
  if (has('signed-read-' + id)) return { receipt: await submitSignedRead(id, read('signed-read-' + id).raw) };
  if (has('submitted-' + id)) {
    await resumeSubmitted(az, id);
    return { receipt: await awaitOutcome(az, id) };
  }
  return { intent };
}

export async function runOperation(
  az: AztecSession,
  fromEthereum: boolean,
  {
    id: requestedId,
    failAfterReturn = false,
    beforeSubmit = undefined,
    submitOnly = false,
  }: {
    id?: Hex;
    failAfterReturn?: boolean;
    beforeSubmit?: () => Promise<void>;
    submitOnly?: boolean;
  } = {},
) {
  let id = requestedId ?? newId();
  if (!/^0x[0-9a-f]{64}$/i.test(id) || BigInt(id) === 0n)
    throw Error('Expected a nonzero 32-byte hex operation ID');
  id = id.toLowerCase() as Hex;
  const rpc = ethereum(),
    d = read('deployment');
  const prior = await existingOperation(az, id, { fromEthereum, failAfterReturn }, requestedId !== undefined);
  if (prior.receipt) return prior.receipt;
  const app = az.contract(d.noir);
  let result,
    userSignature: Hex = '0x';
  if (prior.intent) {
    ({ result, userSignature } = prior.intent);
  } else if (fromEthereum) {
    result = Number(
      (
        await app.methods
          .increment_from_ethereum(BigInt(id))
          .simulate({ from: az.operator })
      ).result,
    );
    const hash = await rpc.readContract({
      address: d.settlement,
      abi: settlementABI(),
      functionName: 'intentHash',
      args: [id, failAfterReturn],
    });
    userSignature = await l1User.sign({ hash });
  } else {
    const quote = await rpc.simulateContract({
      address: d.counter,
      abi: artifact('LocalCounter', 'LocalComposer').abi,
      functionName: 'increment',
    });
    result = Number(quote.result);
    await app.methods
      .load_table(BigInt(id), result)
      .send({ from: az.operator, wait: checkpointWait });
  }
  save('intent-' + id, {
    id,
    fromEthereum,
    failAfterReturn,
    result,
    userSignature,
  });
  if (beforeSubmit) await beforeSubmit();
  const call = fromEthereum
    ? app.methods.increment_from_ethereum(BigInt(id))
    : app.methods.increment_ethereum_and_store(BigInt(id), failAfterReturn);
  const from = fromEthereum ? az.operator : az.user;
  // For an intentional late AVM revert, bypass the wallet's convenience gas estimator.
  // The base wallet still signs/proves the actual request and submits it to the Aztec node.
  const sent = await az.signAndSubmit(id, async () =>
    !fromEthereum && failAfterReturn
      ? await BaseWallet.prototype.sendTx.call(
          az.wallet,
          await call.request(),
          { from, wait: 'NO_WAIT' },
        )
      : await call.send({ from, wait: 'NO_WAIT' }),
  );
  if (!('txHash' in sent))
    throw Error('Expected an immediate signed transaction hash');
  if (submitOnly)
    return { id, status: 'submitted', aztecTx: sent.txHash.toString() };
  return await awaitOutcome(az, id);
}
export async function awaitOutcome(az: AztecSession, id: Hex, { settledOnly = false } = {}) {
  const deadline = Date.now() + publicationWaitMs();
  while (Date.now() < deadline) {
    const recovered = await recover(az, id);
    if (recovered) return recovered;
    if (!settledOnly && has('failed-' + id))
      return { status: 'reverted', ...read('failed-' + id) };
    if (!settledOnly && has('submitted-' + id)) {
      const { aztecTx } = read('submitted-' + id);
      const r = await az.node.getTxReceipt(TxHash.fromString(aztecTx));
      if (
        ['checkpointed', 'proven', 'finalized'].includes(r.status) &&
        r.executionResult === 'reverted'
      )
        return {
          id,
          status: 'reverted',
          aztecTx,
          reason: r.error ?? 'AVM reverted',
        };
    }
    await sleep(300);
  }
  throw Error('Timed out waiting for operation ' + id);
}
export async function incrementOutsideComposer() {
  const d = read('deployment');
  const hash = await evmWallet().writeContract({
    address: d.counter,
    abi: artifact('LocalCounter', 'LocalComposer').abi,
    functionName: 'increment',
  });
  const receipt = await ethereum().waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw Error('Independent increment failed');
}
