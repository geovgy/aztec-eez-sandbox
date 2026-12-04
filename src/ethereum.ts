import { createPublicClient, createWalletClient, http } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { read, artifact } from './state.ts';

export const multicall = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mnemonic = 'test test test test test test test test test test test junk';
export const deployer = mnemonicToAccount(mnemonic);
export const signer = mnemonicToAccount(mnemonic, { addressIndex: 4 });
export const user = mnemonicToAccount(mnemonic, { addressIndex: 3 });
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
