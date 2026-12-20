import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { getAddress, type Address } from 'viem';
import { aztec, checkpointWait } from './aztec.ts';
import { registerPair, type CustomRequest } from './custom.ts';
import { deployer, ethereum } from './ethereum.ts';
import { read, root, stateDir } from './state.ts';

type RequestFields = Omit<CustomRequest, 'noirApp' | 'evmApp' | 'direction' | 'id'>;

type PairDeployment = {
  forgeScript: string;
  forgeSignature: string;
  forgeArgs: string[];
  noirArtifact: string;
  noirArgs: (evmApp: Address) => unknown[];
  requests: (proxy: Address) => Partial<Record<CustomRequest['direction'], RequestFields>>;
};

export async function deployPair(config: PairDeployment) {
  const noir = loadContractArtifact(JSON.parse(readFileSync(config.noirArtifact, 'utf8')));
  const rpc = ethereum(); // Verifies the sandbox's loopback RPC.
  const chain = await rpc.getChainId();
  if (chain !== 31337) throw Error('Pair deployment requires the local Anvil chain');

  const dir = mkdtempSync(join(realpathSync(stateDir()), 'pair-'));
  const broadcast = join(dir, 'broadcast');
  execFileSync(process.env.FORGE_BIN ?? 'forge', [
    'script', config.forgeScript, '--sig', config.forgeSignature, ...config.forgeArgs,
    '--rpc-url', read('network').l1, '--sender', deployer.address, '--unlocked', '--broadcast',
  ], { cwd: root, env: { ...process.env, FOUNDRY_BROADCAST: broadcast }, stdio: ['inherit', 2, 'inherit'] });
  const run = JSON.parse(readFileSync(join(broadcast, basename(config.forgeScript), String(chain), 'run-latest.json'), 'utf8'));
  if (run.returns?.evmApp?.internal_type !== 'address' || !run.returns.evmApp.value) {
    throw Error('The Forge script must return the deployed address as evmApp');
  }
  const evmApp = getAddress(run.returns.evmApp.value);
  if (!await rpc.getCode({ address: evmApp })) throw Error('Forge returned an address without deployed bytecode');

  const az = await aztec();
  try {
    const { contract } = await Contract.deploy(az.wallet, noir, config.noirArgs(evmApp))
      .send({ from: az.operator, wait: checkpointWait });
    const noirApp = contract.address.toString();
    const { proxy } = await registerPair(az, noirApp, evmApp);
    function write(name: string, value: unknown) {
      const path = join(dir, name + '.json');
      writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
      return path;
    }
    write('pair', { noirApp, evmApp });
    const requests = config.requests(proxy);
    const requestFiles: string[] = [];
    for (const direction of ['ethereum-to-aztec', 'aztec-to-ethereum'] as const) {
      if (requests[direction]) {
        const name = direction === 'ethereum-to-aztec' ? 'to-aztec' : 'to-ethereum';
        requestFiles.push(write(name, { direction, noirApp, evmApp, ...requests[direction] }));
      }
    }
    // Publish the complete set together. Earlier deployments keep their own requests.
    const link = join(dir, 'latest');
    symlinkSync(basename(dir), link);
    renameSync(link, join(stateDir(), 'latest-pair'));
    console.log(JSON.stringify({ noirApp, evmApp, proxy, directory: dir, requests: requestFiles }, null, 2));
  } finally {
    await az.wallet.stop();
  }
}
