// Request identity for retries whose intent file is missing. Read the inputs of
// the settlement that actually mined, including calls inside the native publisher's multicall.
import { cliName } from './cli-name.ts';
import { decodeFunctionData, encodeAbiParameters, keccak256, multicall3Abi, padHex, parseEventLogs, toFunctionSelector, type Hex, type TransactionReceipt } from 'viem';
import { Tx, TxHash } from '@aztec-labs/stdlib/tx';
import { computeCalldataHash } from '@aztec-labs/stdlib/hash';
import type { OuterCall } from './discovery.ts';
import type { AztecSession } from './aztec.ts';
import { bundleABI, ethereum, multicall, settlementABI } from './ethereum.ts';
import { has, read } from './state.ts';
import { deliveryGas, matchesTreeGas, sameGas, type DeliveryGas } from './gas.ts';
import { pack, type Route } from './custom-codec.ts';

export type CustomIdentity = Pick<Route, 'noirApp' | 'evmApp' | 'data' | 'callback'> & {
  fromEthereum: boolean;
  extra: Hex;
  gas?: DeliveryGas;
  isStatic?: boolean;
  sender?: Hex;
};
export type RequestIdentity = OuterCall | CustomIdentity | CustomIdentity[] | { fromEthereum: boolean; failAfterReturn: boolean };
const aggregateABI = multicall3Abi.filter(entry => entry.name === 'aggregate3');

// Callback bytes are executed only on Ethereum-origin routes. On Aztec-origin
// routes this signed field commits to the source-only arguments without publishing them.
export function routeCallback(call: CustomIdentity) {
  if (call.fromEthereum) return call.callback;
  return keccak256(bindAztecSender(call.extra, call.sender));
}

// The sandbox proof already commits to the originating request bytes. Bind a
// nondefault Aztec payer there so cold retries need no historical transaction body.
export function bindAztecSender(data: Hex, sender?: Hex) {
  return sender ? encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes' }], [sender, data]) : data;
}

export function* settlementInputs(target: string | null, data: Hex, settlement: string): Generator<Hex> {
  if (target?.toLowerCase() === settlement.toLowerCase()) yield data;
  if (target?.toLowerCase() === multicall.toLowerCase() && data.startsWith(toFunctionSelector(aggregateABI[0]))) {
    const { args: [calls] } = decodeFunctionData({ abi: aggregateABI, data });
    for (const call of calls) yield* settlementInputs(call.target, call.callData, settlement);
  }
}

function settlementMethod(input: Hex) {
  const method = decodeFunctionData({ abi: settlementABI(), data: input });
  switch (method.functionName) {
    case 'settle':
    case 'settleCustom':
    case 'settleStaticCall':
    case 'settleStaticRead':
    case 'settleBatch':
    case 'settleComposed':
      return method;
  }
}

export function findBundlePost(target: string | null, data: Hex) {
  const poster = read('deployment').bundlePoster;
  if (!poster) return undefined;
  const abi = bundleABI().filter(item => item.type === 'function' && item.name === 'postComposedBundle');
  const selector = toFunctionSelector(abi[0]);
  const methods = Array.from(settlementInputs(target, data, poster))
    .filter(input => input.startsWith(selector))
    .map(data => decodeFunctionData({ abi, data }));
  if (methods.length > 1) throw Error('Expected one user transaction in a sandbox bundle');
  return methods[0];
}

export async function recoverBundleApplication(post: TransactionReceipt, id: Hex) {
  const poster: string | undefined = read('deployment').bundlePoster;
  if (!poster) return {};
  const logs = parseEventLogs({ abi: bundleABI(), eventName: 'BundlePosted',
    logs: post.logs.filter(log => log.address.toLowerCase() === poster.toLowerCase()) }).filter(log => log.args.id === id);
  if (!logs.length) return {};
  if (logs.length !== 1) throw Error('Ambiguous composed bundle receipt');
  const { sender, target, inputHash } = logs[0].args;
  const rpc = ethereum();
  const block = await rpc.getBlock({ blockHash: post.blockHash });
  const hash = block.transactions[post.transactionIndex + 1];
  if (!hash) throw Error('The user transaction is missing from the settlement block');
  const [tx, receipt] = await Promise.all([rpc.getTransaction({ hash }), rpc.getTransactionReceipt({ hash })]);
  if (receipt.blockHash !== post.blockHash || receipt.status !== 'success' ||
      tx.from.toLowerCase() !== sender.toLowerCase() ||
      tx.to?.toLowerCase() !== target.toLowerCase() || keccak256(tx.input) !== inputHash) {
    throw Error('The settlement block does not contain the expected successful user transaction');
  }
  return { applicationTx: hash, applicationSender: sender.toLowerCase() as Hex };
}

// Older Aztec-origin settlements did not publish a commitment to extra.
// The signed router start/start_static calldata includes a 17-field extra buffer
// immediately after the selector, operation ID, pair, remote selector and packed arguments.
async function checkLegacyExtras(az: Pick<AztecSession, 'node'>, id: Hex, aztecTx: Hex, calls: CustomIdentity[]) {
  const hash = TxHash.fromString(aztecTx);
  const raw = has('submitted-' + id) && read('submitted-' + id).raw;
  const tx = raw ? Tx.fromBuffer(Buffer.from(raw, 'hex')) : await az.node.getTxByHash(hash);
  if (!tx || !tx.getTxHash().equals(hash) || !await tx.validateTxHash()) {
    throw Error(`Cannot verify the original Aztec arguments for this older settlement. Recover its receipt with ${cliName} recover ${id}`);
  }
  const starts = tx.getPublicCallRequestsWithCalldata().filter(c => c.calldata.length === 56 && c.calldata[1].toBigInt() === BigInt(id));
  if (starts.length !== calls.length) throw Error('Original Aztec router calls are missing');
  for (const [i, { calldata, request }] of starts.entries()) {
    if (!(await computeCalldataHash(calldata)).equals(request.calldataHash)) {
      throw Error('Invalid original Aztec router calldata');
    }
    if (!pack(calls[i].extra).every((word, j) => word === calldata[22 + j].toBigInt())) {
      throw Error('Operation ID conflict');
    }
  }
}

export async function verifyRequestInput(
  az: Pick<AztecSession, 'node'>, id: Hex, request: RequestIdentity, target: string | null, input: Hex,
) {
  const bundled = findBundlePost(target, input);
  if (bundled) {
    if (bundled.args[0].id !== id || !('to' in request) ||
        padHex(request.to.toLowerCase() as Hex, { size: 32 }) !== bundled.args[2].toLowerCase() ||
        bundled.args[3] !== request.data || !matchesTreeGas(request.gas, bundled.args[4])) throw Error('Operation ID conflict');
    return;
  }
  const methods = Array.from(settlementInputs(target, input, read('deployment').settlement), settlementMethod)
    .filter(m => m !== undefined && m.args[0].id === id);
  const method = methods[0];
  if (!method || methods.length !== 1) throw Error('Missing or ambiguous settlement calldata for ' + id);
  if ('to' in request) {
    if (method.functionName !== 'settleComposed' || method.args[1] !== padHex(request.to.toLowerCase() as Hex, { size: 32 }) ||
        method.args[0].fromEthereum !== (request.to.length === 42) ||
        method.args[2][0]?.route.callback !== request.data) throw Error('Operation ID conflict');
    return;
  }
  if (method.functionName === 'settleComposed') throw Error('Operation ID conflict');
  if ('failAfterReturn' in request) {
    if (method.functionName !== 'settle' || method.args[0].fromEthereum !== request.fromEthereum ||
      method.args[0].failAfterReturn !== request.failAfterReturn) throw Error('Operation ID conflict');
    return;
  }
  if (method.functionName === 'settle' || Array.isArray(request) !== (method.functionName === 'settleBatch')) {
    throw Error('Operation ID conflict');
  }
  const op = method.args[0];
  const fromEthereum = 'fromEthereum' in op ? op.fromEthereum : true;
  const legs = method.functionName === 'settleBatch' ? method.args[1] : [{
    route: method.args[1], isStatic: method.functionName !== 'settleCustom',
  }];
  const calls = Array.isArray(request) ? request : [request];
  if (calls.length !== legs.length) throw Error('Operation ID conflict');
  let legacy = false;
  for (const [i, { route, isStatic }] of legs.entries()) {
    const call = calls[i];
    if (!sameGas(route.gas, deliveryGas(call.gas)) || call.fromEthereum !== fromEthereum || !!call.isStatic !== isStatic || call.data !== route.data ||
      call.noirApp !== route.noirApp || call.evmApp.toLowerCase() !== route.evmApp.toLowerCase()) {
      throw Error('Operation ID conflict');
    }
    if (!fromEthereum && route.callback === '0x') legacy = true;
    else if (routeCallback(call) !== route.callback) throw Error('Operation ID conflict');
  }
  if (legacy && 'aztecTx' in op) await checkLegacyExtras(az, id, op.aztecTx, calls);
}
