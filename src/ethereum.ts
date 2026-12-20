import { type Address, type ContractFunctionArgs, type Hex, createPublicClient, createWalletClient, encodeFunctionData, http, padHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { read, artifact } from './state.ts';
import type { BatchLeg } from './custom.ts';
import { deliveryGas } from './gas.ts';
import { FUNDED_ACCOUNTS } from './limits.ts';
import type { TreeCall } from './call-tree.ts';

export const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mnemonic = 'test test test test test test test test test test test junk';
// The local verifier keys do not need ETH. Additional rollups can use
// signing-only accounts beyond the 20 prefunded Anvil addresses.
export const sandboxSigner = (addressIndex: number) => mnemonicToAccount(mnemonic, { addressIndex });
export const deployer = sandboxSigner(0);
export const signer = sandboxSigner(4);
export const user = deployer;
// setupLocalNetwork starts Anvil with its 20 funded development accounts.
let sandboxAccounts: ReturnType<typeof mnemonicToAccount>[] | undefined;
export function ethereumAccounts() {
  return sandboxAccounts ??= Array.from({ length: FUNDED_ACCOUNTS }, (_, addressIndex) => sandboxSigner(addressIndex));
}

export function ethereumAccount(sender: string = user.address) {
  if (user.address.toLowerCase() === sender.toLowerCase()) return user;
  const account = ethereumAccounts().find(account => account.address.toLowerCase() === sender.toLowerCase());
  if (!account) throw Error('sender must be a funded Ethereum wallet known to this sandbox');
  return account;
}
export const nativeABI = [
  {
    type: 'function',
    name: 'getPendingCheckpointNumber',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'archiveAt',
    stateMutability: 'view',
    inputs: [{ type: 'uint256' }],
    outputs: [{ type: 'bytes32' }],
  },
] as const;
export function ethereum() {
  const url = new URL(read('network').l1);
  if (url.hostname !== '127.0.0.1')
    throw Error('Local demo requires loopback Anvil');
  const transport = http(url.href);
  return createPublicClient({
    chain: foundry,
    transport,
    pollingInterval: 100,
  });
}
export function evmWallet() {
  return createWalletClient({
    chain: foundry,
    account: deployer,
    transport: http(read('network').l1),
  });
}
export const settlementABI = () => artifact('LocalComposer').abi;
export const bundleABI = () => artifact('LocalBundlePoster').abi;

type BatchArgs = ContractFunctionArgs<ReturnType<typeof settlementABI>, 'view', 'batchProofDigest'>;

export async function signedBundleCalldata(op: BatchArgs[0], calls: readonly TreeCall[], sender: Hex, target: Hex, outerData: Hex) {
  const contract = { address: read('deployment').bundlePoster, abi: bundleABI() } as const;
  const args = [op, padHex(sender, { size: 32 }), padHex(target, { size: 32 }), outerData,
    calls.map(call => ({ ...call, gas: deliveryGas(call.gas), parent: BigInt(call.parent), callGas: BigInt(call.callGas ?? 0) }))] as const;
  const digest = await ethereum().readContract({ ...contract, functionName: 'composedBundleDigest', args });
  const proof = await signer.sign({ hash: digest });
  return encodeFunctionData({ abi: contract.abi, functionName: 'postComposedBundle', args: [...args, proof] });
}

export async function signedBatchCalldata(op: BatchArgs[0], calls: readonly BatchLeg[], userSignature: Hex, outer?: Hex) {
  const contract = { address: read('deployment').settlement, abi: settlementABI() } as const;
  const rpc = ethereum();
  const legs = calls.map(({ route, isStatic }) => ({ route, isStatic }));
  const digest = outer
    ? await rpc.readContract({ ...contract, functionName: 'composedProofDigest', args: [op, padHex(outer, { size: 32 }), legs] })
    : await rpc.readContract({ ...contract, functionName: 'batchProofDigest', args: [op, legs] });
  const proof = await signer.sign({ hash: digest });
  return outer
    ? encodeFunctionData({ abi: contract.abi, functionName: 'settleComposed', args: [op, padHex(outer, { size: 32 }), legs, proof, userSignature] })
    : encodeFunctionData({ abi: contract.abi, functionName: 'settleBatch', args: [op, legs, proof, userSignature] });
}
