import assert from 'node:assert/strict';
import { aztec } from './aztec.ts';
import { runOperation, values } from './operations.ts';
const az = await aztec();
try {
  for (const fromEthereum of [true, false]) {
    const before = await values(az),
      receipt = await runOperation(az, fromEthereum),
      after = await values(az);
    assert.equal(receipt.status, 'settled');
    const value = fromEthereum
      ? before.aztecCounter + 1
      : before.ethereumCounter + 1;
    assert.equal(receipt.result, value);
    assert.equal(
      fromEthereum ? after.ethereumStored : after.aztecStored,
      value,
    );
    assert.equal(
      fromEthereum ? after.aztecCounter : after.ethereumCounter,
      value,
    );
    console.log(
      JSON.stringify(
        {
          direction: fromEthereum ? 'Ethereum -> Aztec' : 'Aztec -> Ethereum',
          before,
          after,
          receipt,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await az.wallet.stop();
}
