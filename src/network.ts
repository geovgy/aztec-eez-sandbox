import { setupLocalNetwork } from '@aztec-labs/aztec/testing';
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import { registerAztecNodeRpcHandlers } from '@aztec-labs/aztec-node';
import {
  createNamespacedSafeJsonRpcServer,
  startHttpRpcServer,
} from '@aztec-labs/foundation/json-rpc/server';
import { save } from './state.ts';

const accounts = await getInitialTestAccountsData();
const net = await setupLocalNetwork({
  fundedAddresses: accounts.slice(0, 2).map((a) => a.address),
  config: { realProofs: false, automineEnableProveEpoch: false, minTxsPerBlock: 1, maxTxsPerBlock: 1 },
});
const services = {};
registerAztecNodeRpcHandlers(net.node, services);
const server = await startHttpRpcServer(
  createNamespacedSafeJsonRpcServer(services, { http200OnError: false }),
  { host: '127.0.0.1', port: 0 },
);
save('network', {
  customProtocolVersion: 3,
  sameBlockMockProof: true,
  l1: net.l1RpcUrl,
  l2: 'http://127.0.0.1:' + server.port,
  pid: process.pid,
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await net.stop();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
