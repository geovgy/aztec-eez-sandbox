#!/usr/bin/env bash
# Run after ./aztec-eez deploy and ./aztec-eez deploy pricebook on a version 6 sandbox.
set -euo pipefail
export LOG_LEVEL=silent
active="${EEZ_RUN_DIR:-.state}/active"
rpc=$(jq -er .l1 "$active/network.json")
cast="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
evm=$(jq -er .evmApp "$active/pair-books.json")
app=$(jq -er .noirApp "$active/pair-books.json")
accounts=$("$cast" rpc --rpc-url "$rpc" eth_accounts)
first=$(jq -er '.[0] | ascii_downcase' <<<"$accounts")
eth_sender=$(jq -er '.[1] | ascii_downcase' <<<"$accounts")
aztec_sender=$(node --input-type=module -e '
  import { getInitialTestAccountsData } from "@aztec-labs/accounts/testing";
  console.log((await getInitialTestAccountsData())[2].address.toString());
')
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Both preview flag orders select a wallet but neither broadcasts nor changes fees.
block=$("$cast" block-number --rpc-url "$rpc")
preview="$active/latest-pair/to-aztec.json"
./aztec-eez simulate --sender "$eth_sender" --file "$preview" |
  jq -e --arg sender "$eth_sender" '.status == "simulated" and .sender == $sender and .calls[0].decoded == ["21"]' >/dev/null
./aztec-eez simulate --file="$preview" --sender="$eth_sender" |
  jq -e --arg sender "$eth_sender" '.status == "simulated" and .sender == $sender' >/dev/null
jq --arg sender "$aztec_sender" '. + {$sender}' "$active/latest-pair/to-ethereum.json" > "$tmp/preview.json"
./aztec-eez simulate --file "$tmp/preview.json" |
  jq -e --arg sender "$aztec_sender" '.status == "simulated" and .sender == $sender and .calls[0].decoded == ["35"]' >/dev/null
[[ $("$cast" block-number --rpc-url "$rpc") == "$block" ]]

# The Ethereum signer, nonce and fees belong to the selected wallet, not the publisher.
balance=$("$cast" balance --rpc-url "$rpc" "$eth_sender")
receipt=$(./aztec-eez compose --sender "$eth_sender" "$evm" 'readRemote()')
hash=$(jq -er 'select(.status == "settled" and .aztecTx == null) | .applicationTx' <<<"$receipt")
"$cast" rpc --rpc-url "$rpc" eth_getTransactionByHash "$hash" |
  jq -e --arg sender "$eth_sender" '(.from | ascii_downcase) == $sender' >/dev/null
[[ $("$cast" balance --rpc-url "$rpc" "$eth_sender") != "$balance" ]]
jq -n --arg sender "$eth_sender" --arg to "$evm" --arg data "$("$cast" calldata 'readRemote()')" \
  --arg id "$(jq -er .id <<<"$receipt")" '{origin: "ethereum", $sender, $to, $data, $id}' > "$tmp/retry.json"
mkdir "$tmp/clean"
cp "$active/network.json" "$active/deployment.json" "$tmp/clean/"
EEZ_STATE="$tmp/clean" ./aztec-eez compose --file "$tmp/retry.json" |
  jq -e --argjson original "$receipt" '. == $original' >/dev/null
if error=$(./aztec-eez compose --sender "$first" --file "$tmp/retry.json" 2>&1); then exit 1; fi
[[ "$error" == *'different senders'* ]]
receipt=$(./aztec-eez compose --sender "$eth_sender" "$evm" 'buy(uint256,uint256)' 7 21)
hash=$(jq -er 'select(.status == "settled" and .aztecTx != null) | .applicationTx' <<<"$receipt")
"$cast" rpc --rpc-url "$rpc" eth_getTransactionByHash "$hash" |
  jq -e --arg sender "$eth_sender" '(.from | ascii_downcase) == $sender' >/dev/null
if error=$(./aztec-eez compose --sender 0x1111111111111111111111111111111111111111 "$evm" 'readRemote()' 2>&1); then exit 1; fi
[[ "$error" == *'funded Ethereum wallet known to this sandbox'* ]]

# A JSON sender on an Aztec-origin call pays the L2 fee. The L1 publisher is unchanged.
jq -n --arg sender "$aztec_sender" --arg to "$evm" --arg data "$("$cast" calldata 'price(uint256)' 7)" \
  '{origin: "aztec", chain: "ethereum", $sender, $to, $data}' > "$tmp/aztec.json"
receipt=$(./aztec-eez compose --file "$tmp/aztec.json")
id=$(jq -er 'select(.status == "settled" and .aztecTx != null) | .id' <<<"$receipt")
node --input-type=module - "$active/submitted-$id.json" "$aztec_sender" "$(jq -er .aztecTx <<<"$receipt")" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Tx } from '@aztec-labs/stdlib/tx';
const [, , path, sender, hash] = process.argv;
const { raw } = JSON.parse(readFileSync(path, 'utf8'));
const tx = Tx.fromBuffer(Buffer.from(raw, 'hex'));
assert.equal(tx.getTxHash().toString(), hash);
assert.equal(tx.data.feePayer.toString(), sender);
JS
"$cast" rpc --rpc-url "$rpc" eth_getTransactionByHash "$(jq -er .ethereumTx <<<"$receipt")" |
  jq -e --arg first "$first" '(.from | ascii_downcase) == $first' >/dev/null
jq --arg id "$id" '. + {$id}' "$tmp/aztec.json" > "$tmp/retry-aztec.json"
EEZ_STATE="$tmp/clean" ./aztec-eez compose --file "$tmp/retry-aztec.json" |
  jq -e --argjson original "$receipt" '. == $original' >/dev/null
jq 'del(.sender)' "$tmp/retry-aztec.json" > "$tmp/retry-default.json"
if error=$(EEZ_STATE="$tmp/clean" ./aztec-eez compose --file "$tmp/retry-default.json" 2>&1); then exit 1; fi
[[ "$error" == *'Operation ID conflict'* ]]

receipt=$(./aztec-eez call "$tmp/preview.json")
jq -e '.status == "settled" and .aztecTx != null' <<<"$receipt" >/dev/null
id=$(jq -er .id <<<"$receipt")
jq --arg id "$id" '. + {$id}' "$tmp/preview.json" > "$tmp/retry-explicit.json"
cp "$active/custom.json" "$tmp/clean/"
EEZ_STATE="$tmp/clean" ./aztec-eez call "$tmp/retry-explicit.json" |
  jq -e --argjson original "$receipt" '. == $original' >/dev/null
echo 'PASS alternate Ethereum and Aztec senders, preview, publishing separation, and retries'
