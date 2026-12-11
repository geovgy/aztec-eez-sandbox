#!/usr/bin/env bash
# Run after make counter-demo on a version 8 sandbox.
set -euo pipefail
export LOG_LEVEL=silent
active="${EEZ_RUN_DIR:-.state}/active"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Use a Noir application that accepts only an alternate wallet, never the router.
node --input-type=module <<'JS' > "$tmp/app.json"
import { readFileSync } from 'node:fs';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { aztec, checkpointWait } from './src/aztec.ts';
import { registerEthereumProxy } from './src/aztec-discovery.ts';
import { read } from './src/state.ts';
const az = await aztec();
try {
  const { proxy } = await registerEthereumProxy(az, read('deployment').counter);
  const artifact = loadContractArtifact(JSON.parse(readFileSync('examples/counter/noir/target/eez_counter-Counter.json', 'utf8')));
  const { contract } = await Contract.deploy(az.wallet, artifact, [read('custom').router, az.alternate, proxy])
    .send({ from: az.operator, wait: checkpointWait });
  console.log(JSON.stringify({ to: contract.address.toString(), sender: az.alternate.toString() }));
} finally {
  await az.wallet.stop();
}
JS
app=$(jq -er .to "$tmp/app.json")
sender=$(jq -er .sender "$tmp/app.json")
if error=$(./eez compose "$app" 'increment_ethereum_and_store()' 2>&1); then exit 1; fi
[[ "$error" == *'owner only'* ]]
receipt=$(./eez compose --sender "$sender" "$app" 'increment_ethereum_and_store()')
jq -e '.status == "settled" and (.results | length == 1)' <<<"$receipt" >/dev/null

# Exercise all five application slots. Even the nested account entrypoint's
# calls must be enqueued with the chosen wallet as their immediate sender.
data=$(node --input-type=module -e '
  import { noirCalldata } from "./src/aztec-discovery.ts";
  console.log(await noirCalldata("increment_ethereum_and_store()", []));
')
jq --arg data "$data" '.to as $app | {origin: "aztec", sender, calls: [range(5) | {chain: "aztec", to: $app, data: $data}]}' \
  "$tmp/app.json" > "$tmp/batch.json"
batch=$(./eez compose --file "$tmp/batch.json")
id=$(jq -er 'select(.status == "settled" and (.results | length == 5)) | .id' <<<"$batch")
node --input-type=module - "$active/submitted-$id.json" "$app" "$sender" "$receipt" "$batch" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Tx } from '@aztec-labs/stdlib/tx';
const [, , path, app, sender, single, batch] = process.argv;
const { raw } = JSON.parse(readFileSync(path, 'utf8'));
const tx = Tx.fromBuffer(Buffer.from(raw, 'hex'));
const calls = tx.getPublicCallRequestsWithCalldata().filter(({ request }) => request.contractAddress.toString() === app);
assert.equal(calls.length, 5);
assert.ok(calls.every(({ request }) => request.msgSender.toString() === sender));
assert.equal(tx.data.feePayer.toString(), sender);
const previous = BigInt(JSON.parse(single).results[0]);
assert.deepEqual(JSON.parse(batch).results.map(BigInt), [1n, 2n, 3n, 4n, 5n].map(i => previous + i));
JS

# A native transaction that loads a table without finishing is not checkpointed.
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { loadContractArtifact } from '@aztec-labs/stdlib/abi';
import { aztec } from './src/aztec.ts';
import { read } from './src/state.ts';
const az = await aztec();
try {
  const artifact = loadContractArtifact(JSON.parse(readFileSync('discovery-router/target/eez_discovery-SourceRouter.json', 'utf8')));
  const router = Contract.at(AztecAddress.fromStringUnsafe(read('source-router').router), artifact, az.wallet);
  const before = await az.node.getCheckpointNumber();
  const { txHash } = await router.methods.begin(0x4242n, false, 0, 0, Array.from({ length: 16 }, () => Array(27).fill(0n)))
    .send({ from: az.alternate, wait: 'NO_WAIT' });
  let status;
  for (let i = 0; i < 100; ++i) {
    status = (await az.node.getTxReceipt(txHash)).status;
    if (status === 'dropped') break;
    await setTimeout(500);
  }
  assert.equal(status, 'dropped');
  assert.equal(await az.node.getCheckpointNumber(), before);
} finally {
  await az.wallet.stop();
}
JS
./eez compose --sender "$sender" "$app" 'increment_ethereum_and_store()' | jq -e '.status == "settled"' >/dev/null
echo 'PASS direct Aztec wallet sender, five application calls, fee payer and incomplete-table rollback'
