// Emit literal ABI types from the same Foundry artifacts used for deployment.
import { readFileSync, writeFileSync } from 'node:fs';
const contracts = {
  EEZ: ['registerRollup', 'rollups', 'entryQueueIndex', 'queueLength', 'CallsReverted', 'computeCrossChainProxyAddress'],
  LocalRegistry: ['previewStatic', 'batchPreview'],
  LocalBatchPreview: ['quote', 'CallFailed'],
  Rollup: ['initialize'],
  ECDSAProofSystem: [],
  TransparentUpgradeableProxy: [],
  LocalComposer: [
    'proofDigest', 'registerProxy', 'noirForProxy', 'settleComposed', 'composedProofDigest',
    'setBundlePoster',
    'customProofDigest', 'registerPair', 'registered', 'customIntentHash', 'settleCustom', 'CustomSettled',
    'staticCallProofDigest', 'settleStaticCall', 'staticReadProofDigest', 'settleStaticRead', 'StaticReadSettled',
    'batchProofDigest', 'batchIntentHash', 'settleBatch', 'BatchSettled', 'StaticBatchSettled',
    'nativeProofDigest', 'syncNative',
    'intentHash',
    'settle',
    'Settled',
    'completed',
    'counter',
    'caller',
    'user',
    'canSendStatic',
  ],
  LocalBundlePoster: ['composedBundleDigest', 'postComposedBundle', 'BundlePosted', 'BatchSettled', 'StaticBatchSettled'],
  LocalCounter: ['value', 'increment'],
  LocalCaller: ['stored', 'incrementAztec', 'incrementAztecBefore'],
  TreeCounter: ['bind', 'step', 'peek', 'ticks', 'readChain', 'bump', 'catchFailure', 'repeatFailure', 'catchReadFailure', 'staticRateChanges', 'staticRateRetry', 'startAztecNestedRates', 'forceRollback', 'forceIdenticalRetry', 'Rejected'],
  SwapVault: ['tokenA', 'tokenB', 'pool', 'bindProxy', 'swap'],
  SwapPool: ['quote', 'swap'],
};
const sources = {
  LocalCounter: 'LocalComposer',
  LocalCaller: 'LocalComposer',
  SwapPool: 'SwapVault',
};
const bindings = {};
for (const [name, methods] of Object.entries(contracts)) {
  const source = sources[name] ?? name;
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
