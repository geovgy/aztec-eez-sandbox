import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { setupLocalNetwork } from '@aztec-labs/aztec/testing';
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import { registerAztecNodeRpcHandlers } from '@aztec-labs/aztec-node';
import { SecretValue } from '@aztec-labs/foundation/config';
import { Fr } from '@aztec-labs/aztec.js/fields';
import {
  createNamespacedSafeJsonRpcServer,
  startHttpRpcServer,
} from '@aztec-labs/foundation/json-rpc/server';
import { ethereumAccounts } from './ethereum.ts';
import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { createPublicClient, http, keccak256 } from 'viem';
import { epochDomain, honkCodeHash } from './epoch-verifier.ts';
import { nativeConfig, proofMode, proofWindow } from './proof-config.ts';
import { CUSTOM_PROTOCOL_VERSION } from './limits.ts';
import { group, save } from './state.ts';

const count = process.env.EEZ_ROLLUPS ?? '1';
if (count !== '1' && count !== '2') throw Error('EEZ_ROLLUPS must be 1 or 2');
const accounts = await getInitialTestAccountsData();
const fundedAddresses = accounts.map(a => a.address);
const mode = proofMode();
const windowMs = proofWindow();
const config = {
  realProofs: mode === 'native', automineEnableProveEpoch: false, minTxsPerBlock: 1, maxTxsPerBlock: 1,
  ...(mode === 'native' ? nativeConfig() : {}),
  ...(mode === 'mock' ? {} : { aztecEpochDuration: 1 }),
};
const sharedL1 = process.env.EEZ_SHARED_L1;
async function peerNetwork(l1RpcUrl: string) {
  if (new URL(l1RpcUrl).hostname !== '127.0.0.1') throw Error('Expected loopback Anvil');
  const { createLocalNetwork } = await import('@aztec-labs/aztec');
  // Separate L1 nonces, genesis archives, native rollup contracts and PXEs.
  const key = ('0x' + Buffer.from(ethereumAccounts()[6].getHdKey().privateKey!).toString('hex')) as `0x${string}`;
  const peer = await createLocalNetwork({
    ...config, l1RpcUrls: [l1RpcUrl], testAccounts: false,
    prefundAddresses: fundedAddresses.map(a => a.toString()),
    initialAccountFeeJuice: new Fr(10n ** 23n + 1n),
    validatorPrivateKeys: new SecretValue([key]),
    sequencerPublisherPrivateKeys: [new SecretValue(key)],
  }, () => {});
  return { ...peer, l1RpcUrl };
}
const net = sharedL1 ? await peerNetwork(sharedL1) : await setupLocalNetwork({ fundedAddresses, config });
let server: Awaited<ReturnType<typeof startHttpRpcServer>> | undefined;
let peer: ChildProcess | undefined;
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (peer && peer.exitCode === null && peer.signalCode === null) {
    const exited = once(peer, 'exit');
    peer.kill('SIGTERM');
    await exited;
  }
  server?.close();
  await net.stop();
  process.exit(code);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
if (sharedL1) process.on('disconnect', () => void stop());
try {
  const info = await net.node.getNodeInfo();
  const native = info.l1ContractAddresses.rollupAddress.toString();
  const client = createPublicClient({ transport: http(net.l1RpcUrl) });
  const epochVerifier = await client.readContract({ address: native, abi: RollupAbi, functionName: 'getEpochProofVerifier' });
  const code = await client.getCode({ address: epochVerifier });
  if (!code || (mode === 'native' && (!info.realProofs || keccak256(code) !== honkCodeHash))) {
    throw Error(`The native network requires the pinned v6.0.0 Honk verifier and real wallet proofs (code hash ${code && keccak256(code)}, realProofs ${info.realProofs})`);
  }
  const services = {};
  registerAztecNodeRpcHandlers(net.node, services);
  server = await startHttpRpcServer(
    createNamespacedSafeJsonRpcServer(services, { http200OnError: false }),
    { host: '127.0.0.1', port: 0 },
  );
  if (count === '2' && !sharedL1) {
    peer = fork(new URL(import.meta.url), [], { env: {
      ...process.env, EEZ_GROUP: group, EEZ_STATE: join(group, 'peer'), EEZ_SHARED_L1: net.l1RpcUrl,
    } });
    peer.once('exit', () => void stop(1));
    await once(peer, 'message');
  }
  save('network', {
    customProtocolVersion: CUSTOM_PROTOCOL_VERSION,
    highGas: process.env.EEZ_HIGH_GAS === '1',
    sameBlockMockProof: mode !== 'native',
    serialProver: mode !== 'mock' && process.env.EEZ_SERIAL_PROVER === '1',
    proofMode: mode, proofWindowMs: windowMs, native, epochVerifier, domain: epochDomain(BigInt(info.l1ChainId), BigInt(info.rollupVersion)),
    peer: !!sharedL1, count: Number(count),
    l1: net.l1RpcUrl,
    l2: 'http://127.0.0.1:' + server.port,
    pid: process.pid,
  });
  process.send?.('ready');
} catch (error) {
  console.error('Failed to start the Aztec network', error);
  await stop(1);
}
