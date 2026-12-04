import { recoverStaticRead } from './static-read.ts';
import type { AztecSession } from './aztec.ts';
import type { Hex } from 'viem';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAbiItem, padHex, toHex, parseEventLogs } from 'viem';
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
export async function values(az: AztecSession) {
  const d = read('deployment'),
    rpc = ethereum();
  const [{ result }, value, stored] = await Promise.all([
    az.contract(d.noir).methods.values().simulate({ from: az.user }),
    rpc.readContract({
      address: d.counter,
      abi: artifact('LocalCounter', 'LocalComposer').abi,
      functionName: 'value',
    }),
    rpc.readContract({
      address: d.caller,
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
export async function recover(az: Pick<AztecSession, 'node'>, id: Hex) {
  if (!/^0x[0-9a-f]{64}$/i.test(id))
    throw Error('Expected a 32-byte hex operation ID');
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
    has('custom') ? rpc.getLogs({ ...query, event: getAbiItem({ abi, name: 'CustomSettled' }) }) : [],
    read('network').customProtocolVersion >= 3 ? rpc.getLogs({ ...query, event: getAbiItem({ abi, name: 'BatchSettled' }) }) : [],
  ]);
  const logs = [...counter, ...custom, ...batches];
  if (!logs.length) {
    if (read('network').customProtocolVersion >= 2) return await recoverStaticRead(id);
    return undefined;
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
  const proposals = parseEventLogs({
    abi: RollupAbi,
    eventName: 'CheckpointProposed',
    logs: receipt.logs.filter(
      (l) => l.address.toLowerCase() === d.native.toLowerCase(),
    ),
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
    archive: a.archive,
  };
  save('receipt-' + id, result);
  return result;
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

export async function runOperation(
  az: AztecSession,
  fromEthereum: boolean,
  {
    id = newId(),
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
  if (!/^0x[0-9a-f]{64}$/i.test(id) || BigInt(id) === 0n)
    throw Error('Expected a nonzero 32-byte hex operation ID');
  const rpc = ethereum(),
    d = read('deployment');
  if (has('intent-' + id)) {
    const original = read('intent-' + id);
    if (
      original.route || fromEthereum !== original.fromEthereum ||
      failAfterReturn !== original.failAfterReturn
    )
      throw Error('Operation ID conflict');
    const terminal = await recover(az, id);
    if (terminal || has('failed-' + id))
      return terminal ?? { status: 'reverted', ...read('failed-' + id) };
    if (has('submitted-' + id)) {
      await resumeSubmitted(az, id);
      return await awaitOutcome(az, id);
    }
  }
  const app = az.contract(d.noir);
  let result,
    userSignature: Hex = '0x';
  if (has('intent-' + id)) {
    ({ result, userSignature } = read('intent-' + id));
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
export async function awaitOutcome(az: AztecSession, id: Hex) {
  for (let i = 0; i < 180; i++) {
    const recovered = await recover(az, id);
    if (recovered) return recovered;
    if (has('failed-' + id))
      return { status: 'reverted', ...read('failed-' + id) };
    if (has('submitted-' + id)) {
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
