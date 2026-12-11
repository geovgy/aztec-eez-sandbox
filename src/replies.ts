import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { SimulationError } from '@aztec-labs/stdlib/errors';
import { mergeExecutionPayloads, type ExecutionPayload } from '@aztec-labs/stdlib/tx';
import { type Hex, concatHex, getAddress, toHex } from 'viem';
import { checkpointWait, type AztecSession } from './aztec.ts';
import { MAX_CROSSINGS, subtreeEnd, type Inspect, type UnquotedCall } from './call-tree.ts';
import { callFields, pack, unpack } from './custom-codec.ts';
import { has, read, root, save } from './state.ts';

export function loadArtifact(path: string) {
  return loadContractArtifact(JSON.parse(readFileSync(join(root, path), 'utf8')));
}

export async function sourceRouter(az: AztecSession, create = false) {
  const artifact = loadArtifact('discovery-router/target/eez_discovery-SourceRouter.json');
  const inbound = AztecAddress.fromStringUnsafe(read('deployment').inboundRouter);
  const deploy = Contract.deploy(az.wallet, artifact, [az.operator, az.user, az.alternate, inbound], 'constructor', {
    deployer: az.operator, salt: Fr.ZERO,
  });
  const known = has('source-router') ? read('source-router').router : undefined;
  const address = known ? AztecAddress.fromStringUnsafe(known) : (await deploy.getInstance()).address;
  if (!known && !await az.node.getContract(address)) {
    if (!create) throw Error('Run make eez-up to deploy the Aztec EEZ router');
    await deploy.send({ from: az.operator, wait: checkpointWait });
  }
  if (create && !known) {
    const router = Contract.at(inbound, loadArtifact('custom-router/target/eez_router-EEZRouter.json'), az.wallet);
    const { result: bound }: { result: AztecAddress } = await router.methods.tree_source().simulate({ from: az.operator });
    if (BigInt(bound.toString()) === 0n) {
      await router.methods.bind_tree_source(address).send({ from: az.operator, wait: checkpointWait });
    } else if (!bound.equals(address)) {
      throw Error('Inbound router is connected to a different EEZ source router');
    }
    save('source-router', { router: address.toString() });
  }
  return Contract.at(address, artifact, az.wallet);
}

export async function rowHashes(call: UnquotedCall) {
  const { selector, args } = callFields(call.data);
  const result = pack(call.result ?? '0x');
  const identity = await poseidon2Hash([call.isStatic ? 1n : 0n, BigInt(call.noirApp), BigInt(call.evmApp), selector, ...args]);
  return { identity, resultHash: await poseidon2Hash(result), selector, args, result };
}

async function program(calls: readonly UnquotedCall[]) {
  if (calls.length > MAX_CROSSINGS) throw Error('EEZ tree exceeds the router row count');
  const rows = await Promise.all(calls.map(async (call, i) => {
    const { identity, resultHash, selector, args, result } = await rowHashes(call);
    return [BigInt(call.parent), BigInt(subtreeEnd(calls, i + 1)), call.fromEthereum ? 1n : 0n,
      call.isStatic ? 1n : 0n, call.result !== undefined ? 1n : 0n,
      BigInt(call.noirApp), BigInt(call.evmApp), selector, identity, resultHash,
      ...(call.fromEthereum ? args : result)];
  }));
  return [...rows, ...Array(MAX_CROSSINGS - rows.length).fill(Array(27).fill(0n))];
}

export async function aztecTree(az: AztecSession, id: Hex, from?: AztecAddress, apps: ExecutionPayload[] = []) {
  const router = await sourceRouter(az);
  const finish = await router.methods.finish(BigInt(id)).request();
  const origin = from ?? az.operator;
  const incoming = from ? [] : [await router.methods.execute_inbound().request()];
  const build = async (calls: readonly UnquotedCall[], focus = 0) => {
    const open = await router.methods.begin(BigInt(id), !from, focus, calls.length, await program(calls)).request();
    return mergeExecutionPayloads([open, ...incoming, ...apps, finish]);
  };
  const inspect: Inspect = async (calls, focus) => {
    try {
      await az.wallet.simulateTx(await build(calls, focus), { from: origin });
      return { done: true };
    } catch (error) {
      if (process.env.EEZ_DEBUG_TREE && error instanceof SimulationError) {
        console.error('Aztec discovery probe', focus, calls.length, error.message.split('\n')[0], error.revertData.length);
      }
      if (!(error instanceof SimulationError) ||
          !error.getCallStack().some(frame => frame.contractAddress.equals(router.address))) throw error;
      const fields = error.revertData.slice(1).map(f => f.toBigInt());
      const [tag, operation, parent, isStatic, source, target, selector, ...args] = fields;
      if (operation !== BigInt(id) || parent !== BigInt(focus)) throw error;
      if (tag === 0x45455a07n && fields.length === 20) return { result: unpack(fields.slice(3)) };
      if (tag !== 0x45455a06n || fields.length !== 24 ||
          !error.getCallStack().at(-1)?.contractAddress.equals(router.address)) throw error;
      return { missing: { fromEthereum: false, isStatic: isStatic === 1n, noirApp: toHex(source, { size: 32 }),
        evmApp: getAddress(toHex(target, { size: 20 })), data: concatHex([toHex(selector, { size: 4 }), unpack(args)]) } };
    }
  };
  return { build, inspect };
}
