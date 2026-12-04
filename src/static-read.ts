import { encodeFunctionData, getAbiItem, keccak256, type Hex, TransactionNotFoundError } from 'viem';
import { ethereum, evmWallet, nativeABI, settlementABI, signer, user } from './ethereum.ts';
import { has, read, save } from './state.ts';
import type { Route } from './custom-codec.ts';

export type ReadAnchor = { id: Hex; checkpoint: bigint; archive: Hex };

// A top-level Ethereum-origin read has an L1 receipt and an existing Aztec
// checkpoint. No Aztec transaction is broadcast for a lookup.
export async function recoverStaticRead(id: Hex) {
  const rpc = ethereum(), d = read('deployment');
  const logs = await rpc.getLogs({
    address: d.settlement, event: getAbiItem({ abi: settlementABI(), name: 'StaticReadSettled' }),
    args: { id }, fromBlock: 0n, toBlock: 'latest', strict: true,
  });
  if (!logs.length) return undefined;
  if (logs.length !== 1) throw Error('More than one static read for operation ' + id);
  const [log] = logs;
  const { checkpoint, archive, result } = log.args;
  const observed = await rpc.readContract({
    address: d.native, abi: nativeABI, functionName: 'archiveAt', args: [checkpoint], blockNumber: log.blockNumber,
  });
  if (archive !== observed) throw Error('Static read disagrees with native archive');
  const receipt = {
    id, status: 'settled' as const, result, ethereumTx: log.transactionHash,
    ethereumBlock: log.blockNumber.toString(), checkpoint: checkpoint.toString(), archive,
  };
  save('receipt-' + id, receipt);
  return receipt;
}

export async function submitStaticRead(anchor: ReadAnchor, route: Route) {
  const rpc = ethereum(), wallet = evmWallet();
  const contract = { address: read('deployment').settlement, abi: settlementABI() } as const;
  const key = 'signed-read-' + anchor.id;
  let raw: Hex;
  if (has(key)) {
    raw = read(key).raw;
  } else {
    const digest = await rpc.readContract({ ...contract, functionName: 'staticReadProofDigest', args: [anchor, route] });
    const proof = await signer.sign({ hash: digest });
    const data = encodeFunctionData({ abi: contract.abi, functionName: 'settleStaticRead', args: [anchor, route, proof] });
    // Include callback reverts in mined receipts. Osaka caps a transaction at 2^24 gas.
    const blockGas = (await rpc.getBlock()).gasLimit;
    const tx = await wallet.prepareTransactionRequest({
      type: 'eip1559', account: user, to: contract.address, data, gas: blockGas < 2n ** 24n ? blockGas : 2n ** 24n,
    });
    raw = await user.signTransaction(tx);
    save(key, { raw });
  }
  const hash = keccak256(raw);
  try {
    await rpc.getTransaction({ hash });
  } catch (err) {
    if (!(err instanceof TransactionNotFoundError)) throw err;
    await wallet.sendRawTransaction({ serializedTransaction: raw });
  }
  const mined = await rpc.waitForTransactionReceipt({ hash });
  if (mined.status === 'reverted') {
    const failure = { id: anchor.id, status: 'reverted' as const, ethereumTx: hash, reason: 'Static read settlement reverted' };
    save('failed-' + anchor.id, failure);
    return failure;
  }
  const recovered = await recoverStaticRead(anchor.id);
  if (!recovered) throw Error('Mined transaction is missing the static read settlement');
  return recovered;
}
