import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { composeAztec, registerEthereumProxy } from './aztec-discovery.ts';
import { isAddress, type Hex } from 'viem';
import { aztec } from './aztec.ts';
import { composeFile, readComposeFile } from './compose-file.ts';
import { compose, customCall, enableCustom, registerPair, registerProxy, simulateCustom } from './custom.ts';
import { mergeSenders, senderAddress } from './custom-codec.ts';
import { callFromArgs, outerFromArgs, registerNamedPair } from './named-call.ts';
import { has } from './state.ts';

function isFileOption(value?: string) {
  return value === '--file' || value?.startsWith('--file=');
}

function fileOptions(args: string[], action: 'compose' | 'simulate') {
  let file: string | undefined;
  let sender: Hex | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const equals = token.indexOf('=');
    const flag = equals < 0 ? token : token.slice(0, equals);
    if (flag === '--file' || flag === '--sender') {
      const value = equals < 0 ? args[++i] : token.slice(equals + 1);
      if (!value || value.startsWith('--')) throw Error(`Expected a value for ${flag}`);
      if (flag === '--file' && file === undefined) file = value;
      else if (flag === '--sender' && sender === undefined) sender = senderAddress(value);
      else throw Error(`Use ${flag} only once`);
    } else if (action === 'simulate' && !file && !token.startsWith('--')) {
      file = token;
    } else throw Error(`Unexpected ${action} argument: ${flag}`);
  }
  if (!file) throw Error(`Usage: ./eez ${action} --file REQUEST.json [--sender ADDRESS]`);
  return { file: resolve(process.env.EEZ_CLI_CWD ?? process.cwd(), file), sender };
}

async function main([action, ...args]: string[]) {
  let input;
  let fileRequest: ReturnType<typeof readComposeFile> | undefined;
  const proxyOnly = action === 'register-proxy' && args.length === 1;
  if (action === 'compose') {
    if (isFileOption(args[0]) || (args[0] === '--sender' && isFileOption(args[2])) ||
        (args[0]?.startsWith('--sender=') && isFileOption(args[1]))) {
      const { file, sender } = fileOptions(args, action);
      fileRequest = readComposeFile(file, sender);
    } else {
      input = await outerFromArgs(args);
    }
  } else if (action === 'simulate') {
    const { file, sender } = fileOptions(args, action);
    input = JSON.parse(readFileSync(file, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Preview requires an explicit route or calls array');
    input.sender = mergeSenders(sender, input.sender);
  } else if ((action === 'register' || action === 'call') && args.length === 1) {
    input = JSON.parse(readFileSync(args[0], 'utf8'));
    if (action === 'call' && input && typeof input === 'object' && ('to' in input || 'origin' in input)) {
      throw Error('Use ./eez compose --file REQUEST.json for an outer call');
    }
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
    } else if (action === 'compose') {
      result = fileRequest ? await composeFile(az, fileRequest)
        : isAddress(input.to) ? await compose(az, input, input.id, input.sender) : await composeAztec(az, input.to, input.data, input.id, input.sender);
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
