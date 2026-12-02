import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import type { Tx } from '@aztec-labs/stdlib/tx';
import { TxStatus } from '@aztec-labs/stdlib/tx';
import { state, root, read, save } from './state.ts';

export const checkpointWait = {
  waitForStatus: TxStatus.CHECKPOINTED,
  timeout: 80,
  interval: 0.2,
};
export async function aztec() {
  const node = createAztecNodeClient(read('network').l2);
  const signing = new AsyncLocalStorage<string>();
  const walletNode = new Proxy(node, {
    get(target, key, receiver) {
      if (key !== 'sendTx') return Reflect.get(target, key, receiver);
      return async (tx: Tx) => {
        const id = signing.getStore();
        if (id)
          save('submitted-' + id, {
            aztecTx: tx.getTxHash().toString(),
            raw: tx.toBuffer().toString('hex'),
          });
        return target.sendTx(tx);
      };
    },
  });
  const wallet = await EmbeddedWallet.create(walletNode, {
    pxeConfig: { dataDirectory: join(state, 'wallet'), proverEnabled: false },
  });
  wallet.setMinFeePadding(30);
  const [operator, user] = await getInitialTestAccountsData();
  for (const a of [operator, user])
    await wallet.createSchnorrInitializerlessAccount(
      a.secret,
      a.salt,
      a.signingKey,
    );
  const artifact = loadContractArtifact(
    JSON.parse(
      readFileSync(join(root, 'noir/target/eez_local-LocalEEZ.json'), 'utf8'),
    ),
  );
  return {
    node,
    wallet,
    operator: operator.address,
    user: user.address,
    artifact,
    signAndSubmit<T>(id: string, submit: () => Promise<T>) {
      return signing.run(id, submit);
    },
    contract(address: string) {
      return Contract.at(
        AztecAddress.fromBigIntUnsafe(BigInt(address)),
        artifact,
        wallet,
      );
    },
  };
}
export type AztecSession = Awaited<ReturnType<typeof aztec>>;
