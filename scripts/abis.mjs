// Emit literal ABI types from the same Foundry artifacts used for deployment.
import { readFileSync, writeFileSync } from 'node:fs';
const contracts = {
  EEZ: ['registerRollup', 'rollups', 'computeCrossChainProxyAddress'],
  Rollup: ['initialize'],
  ECDSAProofSystem: [],
  TransparentUpgradeableProxy: [],
  LocalComposer: [
    'proofDigest',
    'customProofDigest', 'registerPair', 'registered', 'customIntentHash', 'settleCustom', 'CustomSettled',
    'intentHash',
    'settle',
    'Settled',
    'completed',
    'counter',
    'caller',
  ],
  LocalCounter: ['value', 'increment'],
  LocalCaller: ['stored'],
};
const bindings = {};
for (const [name, methods] of Object.entries(contracts)) {
  const source = ['LocalCounter', 'LocalCaller'].includes(name)
    ? 'LocalComposer'
    : name;
  const { abi } = JSON.parse(
    readFileSync('out/' + source + '.sol/' + name + '.json', 'utf8'),
  );
  bindings[name] = abi.filter(
    (item) => item.type === 'constructor' || methods.includes(item.name),
  );
}
writeFileSync(
  'out/demo-abis.ts',
  'export const abis = ' + JSON.stringify(bindings) + ' as const;\n',
);
