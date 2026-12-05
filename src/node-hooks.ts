import { registerHooks } from 'node:module';

const integration = new URL('./publisher.ts', import.meta.url).href;
function replaceOnce(source: string, before: string, after: string) {
  if (
    !source.includes(before) ||
    source.indexOf(before) !== source.lastIndexOf(before)
  )
    throw Error(
      'Pinned Aztec 6.0.0 publisher differs from the supported build',
    );
  return source.replace(before, after);
}
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (loaded instanceof Promise)
      throw Error('Expected synchronous Node module loader');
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
      const source = replaceOnce(
        String(loaded.source),
        beforeInsert,
        'await prepareProposal(checkpoint, this.deps.l2BlockSource, targetEpoch);\n            ' + beforeInsert,
      );
      return {
        ...loaded,
        source:
          'import {prepareProposal, discard} from ' +
          JSON.stringify(integration) +
          ';\n' +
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
