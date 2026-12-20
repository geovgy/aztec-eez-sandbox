// Emit literal ABI types from the same Foundry artifacts used for deployment.
import { readFileSync, writeFileSync } from 'node:fs';
const contracts = {
  EEZ: ['postAndVerifyBatch', 'BatchPosted', 'getOrCreateCrossChainProxy', 'InvalidProof', 'InvalidProofSystemConfig', 'ExpectedRootMismatch', 'AllImmediateL2TxsFailed', 'RollingHashMismatch', 'executeL2Txs', 'rollupCounter', 'registerRollup', 'RollupCreated', 'rollups', 'entryQueueIndex', 'queueLength', 'CallsReverted', 'computeCrossChainProxyAddress'],
  LocalRegistry: ['checkDelivery', 'batchPreview'],
  LocalBatchPreview: ['quote', 'CallFailed'],
  Rollup: ['setRoot', 'ThresholdNotMet', 'ProofSystemNotAllowed', 'BlockHashUnavailable', 'initialize', 'getCustomData', 'checkProofSystemsAndGetVkeys', 'threshold', 'verificationKey', 'addProofSystem', 'setThreshold', 'updateVerificationKey', 'rollupId'],
  LocalBatchBuilder: ['jointEntry', 'jointQueues'],
  JointSettlement: ['prepare', 'settle', 'enqueue', 'confirm', 'Queued', 'completed', 'epochSystem', 'native', 'registry', 'publisher', 'Settled'],
  BatchExecutor: ['post', 'MetaExecuted', 'executeMetaCrossChainTransactions'],
  EEZL2: ['loadExecutionTable', 'executeIncomingCrossChainCall', 'entryIndex', 'entriesLength', 'lastLoadBlock', 'getOrCreateCrossChainProxy', 'computeCrossChainProxyAddress', 'computeCrossChainCallHash', 'IncomingCrossChainCallExecuted', 'EntryHashMismatch', 'RollingHashMismatch'],
  ECDSAProofSystem: [],
  AztecEpochProofSystem: ['verificationKey', 'domain', 'VERIFIER_CODE_HASH'],
  TransparentUpgradeableProxy: [],
  LocalComposer: ['builder', 'rid', 'registry', 'nativeRollup',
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
  BatchChecks: ['consume', 'bump', 'lastSender', 'check', 'value'],
  JointOrigin: ['run', 'setMode', 'calls', 'Applied', 'catchFailures', 'retryPair', 'Caught', 'AztecRevert'],
  JointRelay: ['setBias', 'calls', 'bias', 'bump', 'total', 'observeAndBump', 'setPath', 'helper'],
  JointHelper: ['calls'],
  TreeCounter: ['longArgument', 'longOutput', 'largeOuter', 'fillSlots', 'echo', 'echoPayload', 'echoRaw', 'readMany', 'bind', 'step', 'peek', 'ticks', 'readChain', 'bump', 'catchFailure', 'repeatFailure', 'catchReadFailure', 'staticRateChanges', 'staticRateRetry', 'startAztecNestedRates', 'forceRollback', 'forceIdenticalRetry', 'Rejected'],
  SwapVault: ['aztecToken', 'underlying', 'pool', 'bindProxy', 'registerAsset', 'createPool', 'swap', 'swapAndDeposit',
    'deposit', 'retryDeposit', 'release', 'backing', 'Deposited', 'Released', 'AssetRegistered', 'PoolCreated', 'Swapped'],
  SwapAsset: [],
  SwapPool: ['quote', 'swap'],
};
const sources = {
  JointHelper: 'JointRelay',
  LocalCounter: 'LocalComposer',
  LocalCaller: 'LocalComposer',
  SwapPool: 'SwapVault',
  SwapAsset: 'SwapVault',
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
