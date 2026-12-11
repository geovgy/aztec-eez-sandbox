import { registerHooks } from 'node:module';

const integration = new URL('./publisher.ts', import.meta.url).href;
const bundle = new URL('./l1-bundle.ts', import.meta.url).href;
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
    if (url.endsWith('/ethereum/dest/test/start_anvil.js')) {
      const line = "args.push('--hardfork', hardfork);";
      return { ...loaded, source: replaceOnce(String(loaded.source), line, line + "\n        args.push('--order', 'fifo');") };
    }
    if (url.endsWith('/ethereum/dest/l1_tx_utils/l1_tx_utils.js')) {
      const send = 'txHash = await this.client.sendRawTransaction({\n                    serializedTransaction: signedRequest\n                });';
      return { ...loaded, source: replaceOnce(String(loaded.source), send,
        'txHash = await (await import(' + JSON.stringify(bundle) + ')).sendPublisherTransaction(' +
        'signedRequest, request, { account, nonce, gasLimit }, () => this.client.sendRawTransaction({ serializedTransaction: signedRequest }));',
      ) };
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
            String(loaded.source),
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
        traced,
        beforeInsert,
        'await prepareProposal(checkpoint, this.deps.l2BlockSource, targetEpoch);\n            ' + beforeInsert,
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
