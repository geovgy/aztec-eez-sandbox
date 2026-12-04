import { readFileSync } from 'node:fs';
import { aztec } from './aztec.ts';
import { customCall, enableCustom, registerPair } from './custom.ts';
import { has } from './state.ts';

const [action, file] = process.argv.slice(2);
if (!['up', 'register', 'call', 'demo'].includes(action) || (action !== 'up' && !file)) {
  throw Error('Usage: node src/custom-cli.ts up | register PAIR.json | call REQUEST.json | demo REQUEST.json');
}
const input = file ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
const az = await aztec();
try {
  if (action === 'register' && !has('custom')) throw Error('Run make custom-up on this network first');
  const result = action === 'up'
    ? { router: await enableCustom(az) }
    : action === 'register'
    ? await registerPair(az, input.noirApp, input.evmApp)
    : await customCall(az, input, { provisionRouter: action === 'demo' });
  console.log(JSON.stringify(result, null, 2));
  if ('status' in result && result.status === 'reverted') process.exitCode = 1;
} finally {
  await az.wallet.stop();
}
