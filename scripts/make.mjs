// One CLI process per Make invocation keeps shared prerequisites and locks in
// the same order as the user's goals. Values from Make remain separate arguments.
import { run } from '../eez';

const { APP, REQUEST, SENDER } = process.env;
const commands = {
  bootstrap: ['bootstrap'],
  build: ['build'],
  typecheck: ['typecheck'],
  'network-up': ['network', 'up'],
  'network-down': ['down'],
  'eez-up': ['up'],
  'eez-deploy': ['deploy', '--app', APP],
  'eez-simulate': ['simulate', '--file', REQUEST, ...(SENDER ? ['--sender', SENDER] : [])],
  'eez-register': ['register', '--file', REQUEST],
  'pricebook-build': ['build', 'pricebook'],
  'pricebook-deploy': ['deploy', 'pricebook'],
  'counter-demo': ['demo', 'counter'],
  'pricebook-demo': ['demo', 'pricebook'],
  'swap-demo': ['demo', 'swap'],
  'test-e2e': ['test', 'e2e'],
  'test-call-tree': ['test', 'call-tree'],
  'test-routes': ['test', 'routes'],
  'eez-reference': ['test', 'reference'],
};

for (const goal of new Set(process.argv.slice(2))) {
  run(commands[goal]);
  if (process.exitCode) break;
}
