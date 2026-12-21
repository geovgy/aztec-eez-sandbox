import { cliName } from './cli-name.ts';
import { readFileSync } from 'node:fs';
import { requestArgs } from './cli-args.ts';
import { composeAztec, registerEthereumProxy } from './aztec-discovery.ts';
import { isAddress } from 'viem';
import { aztec } from './aztec.ts';
import { composeFile, readComposeFile } from './compose-file.ts';
import { compose, customCall, enableCustom, registerPair, registerProxy, simulateCustom } from './custom.ts';
import { mergeSenders, senderAddress } from './custom-codec.ts';
import { callFromArgs, outerFromArgs, registerNamedPair } from './named-call.ts';
import { has } from './state.ts';

async function main([action, ...args]: string[]) {
  let input;
  let fileRequest: ReturnType<typeof readComposeFile> | undefined;
  const proxyOnly = action === 'register-proxy' && args.length === 1;
  if (action === 'compose' || action === 'simulate') {
    const request = requestArgs(action, args);
    if (request.file === undefined) {
      input = await outerFromArgs(request);
    } else if (action === 'compose') {
      fileRequest = readComposeFile(request.file, senderAddress(request.sender));
    } else {
      input = JSON.parse(readFileSync(request.file, 'utf8'));
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Preview requires an explicit route or calls array');
      input.sender = mergeSenders(senderAddress(request.sender), input.sender);
    }
  } else if ((action === 'register' || action === 'call') && args.length === 1) {
    input = JSON.parse(readFileSync(args[0], 'utf8'));
    if (action === 'call' && input && typeof input === 'object' && ('to' in input || 'origin' in input)) {
      throw Error(`Use ${cliName} compose --file REQUEST.json for an outer call`);
    }
  } else if (action === 'to-aztec' || action === 'to-ethereum') {
    input = callFromArgs(action, args);
  } else if (!(action === 'up' && args.length === 0) && !(action === 'register' && args.length === 3) && !proxyOnly) {
    throw Error(`See ${cliName} --help for available commands`);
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
    } else if (action === 'compose') {
      result = fileRequest ? await composeFile(az, fileRequest)
        : isAddress(input.to) ? await compose(az, input, input.id, input.sender) : await composeAztec(az, input.to, input.data, input.id, input.sender);
    } else if (action === 'register') {
      if (!has('custom')) throw Error(`Run ${cliName} up on this network first`);
      result = args.length === 3
        ? await registerNamedPair(az, args[0], args[1], args[2])
        : await registerPair(az, input.noirApp, input.evmApp);
    } else {
      result = await customCall(az, input, { registerPairs: action === 'to-ethereum' || action === 'to-aztec' });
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
