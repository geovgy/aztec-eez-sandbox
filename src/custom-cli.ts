import { readFileSync } from 'node:fs';
import { composeAztec, registerEthereumProxy } from './aztec-discovery.ts';
import { isAddress } from 'viem';
import { aztec } from './aztec.ts';
import { compose, customCall, enableCustom, registerPair, registerProxy, simulateCustom } from './custom.ts';
import { callFromArgs, outerFromArgs, registerNamedPair } from './named-call.ts';
import { has } from './state.ts';

async function main([action, ...args]: string[]) {
  let input;
  const proxyOnly = action === 'register-proxy' && args.length === 1;
  if (action === 'compose') {
    input = await outerFromArgs(args);
  } else if ((action === 'register' || action === 'call' || action === 'simulate') && args.length === 1) {
    input = JSON.parse(readFileSync(args[0], 'utf8'));
  } else if (action === 'to-aztec' || action === 'to-ethereum') {
    input = callFromArgs(action === 'to-aztec' ? 'ethereum-to-aztec' : 'aztec-to-ethereum', args);
  } else if (!(action === 'up' && args.length === 0) && !(action === 'register' && args.length === 3) && !proxyOnly) {
    throw Error('See ./eez --help or use node src/custom-cli.ts up | register PAIR.json | call REQUEST.json | simulate REQUEST.json');
  }

  const az = await aztec();
  try {
    let result;
    if (action === 'up') {
      result = { router: await enableCustom(az) };
    } else if (action === 'simulate') {
      if (input && 'to' in input) throw Error('Preview requires an explicit route or calls array');
      result = await simulateCustom(az, input);
    } else if (proxyOnly) {
      result = isAddress(args[0]) ? await registerEthereumProxy(az, args[0]) : await registerProxy(az, args[0]);
    } else if (action === 'compose' || (action === 'call' && input && 'to' in input)) {
      if (Object.keys(input).some(key => !['to', 'data', 'id'].includes(key))) {
        throw Error('An outer call accepts only to, data and an optional id');
      }
      result = isAddress(input.to) ? await compose(az, input, input.id) : await composeAztec(az, input.to, input.data, input.id);
    } else if (action === 'register') {
      if (!has('custom')) throw Error('Run make eez-up on this network first');
      result = args.length === 3
        ? await registerNamedPair(az, args[0], args[1], args[2])
        : await registerPair(az, input.noirApp, input.evmApp);
    } else {
      // Explicit named calls use the legacy pair registry. A discovery-only
      // deployment can also use these commands without a second setup step.
      if (action === 'to-ethereum' || action === 'to-aztec') {
        const rows = 'calls' in input ? input.calls : [input];
        for (const row of rows) await registerPair(az, row.noirApp, row.evmApp);
      }
      result = await customCall(az, input);
    }
    console.log(JSON.stringify(result, (_, value) => typeof value === 'bigint' ? value.toString() : value, 2));
    if ('status' in result && result.status === 'reverted') process.exitCode = 1;
  } finally {
    await az.wallet.stop();
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
