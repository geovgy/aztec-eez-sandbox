// Run CLI goals in order and share setup within this process. Values from Make
// remain separate arguments.
import { run } from '../aztec-eez';

const { APP, REQUEST, SENDER, SUITE } = process.env;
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
  'multi-up': ['multi-up'],
  'prover-broker': ['prover-broker'],
  'test-prover-pool': ['test', 'prover-pool', ...(SUITE ? ['--suite', SUITE.replace(/^test-/, '')] : [])],
  'eez-reference': ['test', 'reference'],
};

for (const goal of new Set(process.argv.slice(2))) {
  // Test targets are named test-<suite> on the Make side.
  const command = commands[goal] ?? (goal.startsWith('test-') && ['test', goal.slice(5)]);
  if (!command) throw Error('Unknown Make target ' + goal);
  await run(command);
  if (process.exitCode) break;
}
