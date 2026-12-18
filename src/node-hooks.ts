import { registerHooks } from 'node:module';

const integration = new URL('./publisher.ts', import.meta.url).href;
const bundle = new URL('./l1-bundle.ts', import.meta.url).href;
const proofWindow = new URL('./proof-window.ts', import.meta.url).href;
const trace = new URL('./avm-trace.ts', import.meta.url).href;
function replaceOnce(source: string, before: string, after: string) {
  if (
    !source.includes(before) ||
    source.indexOf(before) !== source.lastIndexOf(before)
  )
    throw Error(
      'Pinned Aztec 6.0.0 node differs from the supported build',
    );
  return source.replace(before, after);
}
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (loaded instanceof Promise)
      throw Error('Expected synchronous Node module loader');
    const noir = url.endsWith('/simulator/dest/private/acvm_native.js');
    const socket = url.endsWith('/bb.js/dest/node/bb_backends/node/native_socket.js');
    if (process.env.EEZ_PROOF_MODE === 'native' && (noir || socket)) {
      const spawn = noir ? 'proc.spawn(this.pathToNoirExecute, args, {' : 'spawn(bbBinaryPath, args, {';
      return { ...loaded, source: 'import {spawnProofWorker} from ' + JSON.stringify(proofWindow) + ';\n' +
        replaceOnce(String(loaded.source), spawn, 'spawnProofWorker' + spawn.slice(spawn.indexOf('('))) };
    }
    if (process.env.EEZ_PROOF_MODE === 'native' && url.endsWith('/bb-prover/dest/prover/server/bb_prover.js')) {
      const factory = 'this.bbJsFactory = new BBJsFactory(config.bbBinaryPath, {\n            logger,\n            debugDir: config.bbDebugOutputDir\n        });';
      const source = 'import {proofInstance} from ' + JSON.stringify(proofWindow) + ';\n' +
        replaceOnce(String(loaded.source), factory, factory.replace('logger,', 'logger, threads: config.eezProverThreads,') +
          'const create = this.bbJsFactory.getInstance.bind(this.bbJsFactory); this.bbJsFactory.getInstance = () => proofInstance(create);');
      if (process.env.EEZ_FILE_BACKED !== '1') return { ...loaded, source };
      const original = 'const instance = _ts_add_disposable_resource(env, await this.bbJsFactory.getInstance(), true);\n' +
        '                proofResult = await instance.generateProof(circuitType, bytecode, this.getVerificationKeyDataForCircuit(circuitType).keyAsBytes, witness, getUltraHonkFlavorForCircuit(circuitType));';
      const fileProver = new URL('./file-prover.ts', import.meta.url).href;
      return { ...loaded, source: 'import {fileProof} from ' + JSON.stringify(fileProver) + ';\n' +
        replaceOnce(source, original,
          'const key = this.getVerificationKeyDataForCircuit(circuitType); if (key.circuitSize >= 22) {' +
          'proofResult = await fileProof(this.config.bbBinaryPath, workingDirectory, artifact.bytecode, ' +
          'key.keyAsBytes, outputWitnessFile, getUltraHonkFlavorForCircuit(circuitType), this.config.eezProverThreads); } else {' + original + '}') };
    }
    if (process.env.EEZ_PROOF_MODE === 'native' && url.endsWith('/aztec/dest/local-network/local-network.js')) {
      return { ...loaded, source: replaceOnce(String(loaded.source), 'realVerifier: false', 'realVerifier: true') };
    }
    if (url.endsWith('/validator-client/dest/checkpoint_builder.js')) {
      return { ...loaded, source: replaceOnce(String(loaded.source),
        'numTxs: processedTxs.length,', 'numTxs: processedTxs.length, processedTxs,') };
    }
    if (url.endsWith('/aztec-node/dest/aztec-node/node_public_calls_simulator.js')) {
      // The SDK defaults to five collected frames. Discovery needs the
      // deepest structured probe reply, even though its execution is dry.
      // This changes RPC trace collection, not the AVM execution limits.
      const line = 'maxDebugLogMemoryReads: this.config.rpcSimulatePublicMaxDebugLogMemoryReads';
      const source = replaceOnce(String(loaded.source), line,
        line + ', maxCallStackDepth: 80, maxCallStackItems: 512, maxCalldataSizeInFields: 1024');
      return { ...loaded, source: 'import {withAvmTrace} from ' + JSON.stringify(trace) + ';\n' +
        replaceOnce(source, 'await processor.process([\n                tx\n            ])',
          'await withAvmTrace(() => processor.process([tx]))') };
    }
    if (url.endsWith('/simulator/dest/public/public_processor/public_processor.js')) {
      const processed = 'const processedTx = makeProcessedTxFromTxWithPublicCalls(tx, this.globalVariables, avmProvingRequest, publicTxEffect, gasUsed, revertCode, revertReason);';
      const source = replaceOnce(String(loaded.source), processed, processed + '\n        recordCandidateTrace(processedTx.txEffect, result);');
      return { ...loaded, source: 'import {simulationDebugLogs,recordCandidateTrace} from ' + JSON.stringify(trace) + ';\n' +
        replaceOnce(source, 'result.logs ?? []', 'simulationDebugLogs(result)') };
    }
    if (url.endsWith('/simulator/dest/public/public_tx_simulator/public_tx_simulator.js')) {
      const source = replaceOnce(String(loaded.source), '}, this.config, txHint, this.globalVariables, this.protocolContracts);',
        '}, candidateTraceConfig(txHash.toString(), this.config), txHint, this.globalVariables, this.protocolContracts);');
      return { ...loaded, source: 'import {candidateTraceConfig} from ' +
        JSON.stringify(trace) + ';\n' + source };
    }
    // The reference two-burn scenario needs more than the Osaka per-tx
    // ceiling. This opt-in profile is only for the private 60M-gas Anvil.
    if (process.env.EEZ_HIGH_GAS === '1' && url.endsWith('/ethereum/dest/l1_tx_utils/constants.js')) {
      return { ...loaded, source: replaceOnce(String(loaded.source),
        'export const MAX_L1_TX_LIMIT = 16_777_216n;', 'export const MAX_L1_TX_LIMIT = 50_000_000n;') };
    }
    if (url.endsWith('/archiver/dest/modules/l1_synchronizer.js')) {
      const line = 'const currentL1Block = await this.publicClient.getBlock({\n            includeTransactions: false\n        });';
      return { ...loaded, source: 'import {readCommittedHead} from ' + JSON.stringify(bundle) + ';\n' +
        replaceOnce(String(loaded.source), line,
          'const currentL1Block = await readCommittedHead(() => this.publicClient.getBlock({includeTransactions:false}));') };
    }
    if (url.endsWith('/ethereum/dest/test/start_anvil.js')) {
      const line = "args.push('--hardfork', hardfork);";
      return { ...loaded, source: replaceOnce(String(loaded.source), line, line + "\n        args.push('--order', 'fifo');") };
    }
    if (url.endsWith('/ethereum/dest/l1_tx_utils/l1_tx_utils.js')) {
      const send = 'txHash = await this.client.sendRawTransaction({\n                    serializedTransaction: signedRequest\n                });';
      const publish = (request: string) => 'await (await import(' + JSON.stringify(bundle) + ')).sendPublisherTransaction(' +
        'signedRequest, ' + request + ', { account, nonce, gasLimit }, () => this.client.sendRawTransaction({ serializedTransaction: signedRequest }));';
      const source = replaceOnce(String(loaded.source), send, 'txHash = ' + publish('request'));
      const replacement = 'const newHash = await this.client.sendRawTransaction({\n                        serializedTransaction: signedRequest\n                    });';
      return { ...loaded, source: replaceOnce(source, replacement, 'const newHash = ' + publish('txData')) };
    }
    if (
      url.endsWith('/sequencer-client/dest/publisher/sequencer-publisher.js')
    ) {
      const original =
        'request: {\n                to: this.rollupContract.address,\n                data: rollupData\n            }';
      return {
        ...loaded,
        source:
          'import {wrapProposal} from ' +
          JSON.stringify(integration) +
          ';\n' +
          replaceOnce(
            // eth_simulateV1 sizes transactions from *consumed* gas. A
            // cheap destination with a large cap still has to pass EEZ's
            // forwarding preflight, even at the end of a candidate scan.
            replaceOnce(String(loaded.source), 'const gasLimit = affordable.gasLimit ?? MAX_L1_TX_LIMIT;',
              "const gasLimit = requests.some(r => r.action === 'propose') ? MAX_L1_TX_LIMIT : (affordable.gasLimit ?? MAX_L1_TX_LIMIT);"),
            original,
            'request: await wrapProposal(checkpoint, {to:this.rollupContract.address, data:rollupData}, encodedData.attestationsAndSigners.getPackedAttestations())',
          ),
      };
    }
    if (
      url.endsWith(
        '/sequencer-client/dest/sequencer/automine/automine_sequencer.js',
      )
    ) {
      const original =
        'await this.rollbackOptimisticInsert(syncedToBlockNumber);';
      const beforeInsert =
        'await this.deps.archiver.addBlock(buildResult.block, consumedPrefixRef);';
      const call = 'this.tryBuildBlock(checkpointBuilder, pendingTxs, nextBlockNumber, checkpointGlobals.timestamp, allowEmpty, checkpointNumber, streamingBundle)';
      const traced = replaceOnce(String(loaded.source), 'await ' + call, 'await withBlockTrace(() => ' + call + ')');
      const source = replaceOnce(
        ['native', 'simulate'].includes(process.env.EEZ_PROOF_MODE ?? '') ? replaceOnce(traced, 'includeProof: false', 'includeProof: true') : traced,
        beforeInsert,
        'if (!await prepareProposal(checkpoint, this.deps.l2BlockSource, targetEpoch, ' +
        '{worldState:this.deps.worldState, fork, streamingBundle, previousInboxRollingHash, buildResult}, ' +
        'this.deps.p2pClient)) return undefined;\n            ' + beforeInsert,
      );
      return {
        ...loaded,
        source:
          'import {prepareProposal, discard} from ' +
          JSON.stringify(integration) +
          ';\nimport {withBlockTrace} from ' + JSON.stringify(trace) + ';\n' +
          replaceOnce(
            source,
            original,
            original +
              '\n                await discard(checkpoint, this.deps.p2pClient);',
          ),
      };
    }
    return loaded;
  },
});
