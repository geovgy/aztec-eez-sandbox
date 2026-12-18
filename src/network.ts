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
import { nativeConfig, proofBrokers, proofMode, proofWindow } from './proof-config.ts';
import { CUSTOM_PROTOCOL_VERSION } from './limits.ts';
import { group, nodePath, save } from './state.ts';

// Keep the original peer on account 6 and reserve 7 for the joint posting.
// Every other peer needs a separate funded publisher for same-block nonces.
const wallets = ethereumAccounts();
const sequencers = [wallets[6], ...wallets.slice(8)];
const count = Number(process.env.EEZ_ROLLUPS ?? 1);
if (!Number.isInteger(count) || count < 1 || count > 1 + sequencers.length) {
  throw Error('EEZ_ROLLUPS must fit the local funded sequencer accounts (1–' + (1 + sequencers.length) + ')');
}
const sharedL1 = process.env.EEZ_SHARED_L1;
const slot = sharedL1 ? Number(process.env.EEZ_NODE_SLOT) : 0;
if (sharedL1 && (!Number.isInteger(slot) || slot < 1 || slot >= count)) throw Error('Invalid peer slot');
const accounts = await getInitialTestAccountsData();
const fundedAddresses = accounts.map(a => a.address);
const mode = proofMode();
const windowMs = proofWindow();
const brokers = proofBrokers(mode, count);
const config = {
  realProofs: mode === 'native', automineEnableProveEpoch: false, minTxsPerBlock: 1, maxTxsPerBlock: 1,
  ...(mode === 'native' ? nativeConfig() : {}),
  ...(mode === 'mock' ? {} : { aztecEpochDuration: 1 }),
};
async function peerNetwork(l1RpcUrl: string) {
  if (new URL(l1RpcUrl).hostname !== '127.0.0.1') throw Error('Expected loopback Anvil');
  const { createLocalNetwork } = await import('@aztec-labs/aztec');
  // Separate L1 nonces, genesis archives, native rollup contracts and PXEs.
  const key = ('0x' + Buffer.from(sequencers[slot - 1].getHdKey().privateKey!).toString('hex')) as `0x${string}`;
  const peer = await createLocalNetwork({
    ...config, l1RpcUrls: [l1RpcUrl], testAccounts: false,
    prefundAddresses: fundedAddresses.map(a => a.toString()),
    initialAccountFeeJuice: new Fr(10n ** 23n + BigInt(slot)),
    validatorPrivateKeys: new SecretValue([key]),
    sequencerPublisherPrivateKeys: [new SecretValue(key)],
  }, () => {});
  return { ...peer, l1RpcUrl };
}
const net = sharedL1 ? await peerNetwork(sharedL1) : await setupLocalNetwork({ fundedAddresses, config });
let server: Awaited<ReturnType<typeof startHttpRpcServer>> | undefined;
const peers: ChildProcess[] = [];
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  await Promise.all(peers.map(async peer => {
    if (peer.exitCode !== null || peer.signalCode !== null) return;
    const exited = once(peer, 'exit');
    peer.kill('SIGTERM');
    await exited;
  }));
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
  // Serialize genesis transactions on the shared Anvil, then let the
  // separate sequencers run concurrently.
  for (let i = 1; !sharedL1 && i < count; i++) {
    const peer = fork(new URL(import.meta.url), [], { env: {
      ...process.env, EEZ_GROUP: group, EEZ_STATE: join(group, nodePath(i)), EEZ_SHARED_L1: net.l1RpcUrl,
      EEZ_NODE_SLOT: String(i),
    } });
    peers.push(peer);
    peer.once('exit', () => void stop(1));
    await once(peer, 'message');
  }
  save('network', {
    customProtocolVersion: CUSTOM_PROTOCOL_VERSION,
    highGas: process.env.EEZ_HIGH_GAS === '1',
    sameBlockMockProof: mode !== 'native',
    serialProver: mode !== 'mock' && process.env.EEZ_SERIAL_PROVER === '1',
    proofBrokers: brokers, proofMode: mode, proofWindowMs: windowMs, native, epochVerifier, domain: epochDomain(BigInt(info.l1ChainId), BigInt(info.rollupVersion)),
    peer: !!sharedL1, count, slot,
    l1: net.l1RpcUrl,
    l2: 'http://127.0.0.1:' + server.port,
    pid: process.pid,
  });
  process.send?.('ready');
} catch (error) {
  console.error('Failed to start the Aztec network', error);
  await stop(1);
}
