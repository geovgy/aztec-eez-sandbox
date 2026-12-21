#!/usr/bin/env bash
# Run after ./aztec-eez demo counter on a version 7 sandbox.
set -euo pipefail
export LOG_LEVEL=silent
active="${EEZ_RUN_DIR:-.state}/active"
rpc=$(jq -er .l1 "$active/network.json")
native=$(jq -er .native "$active/deployment.json")
cast="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
sender=$("$cast" rpc --rpc-url "$rpc" eth_accounts | jq -er '.[1] | ascii_downcase')
publisher=$("$cast" rpc --rpc-url "$rpc" eth_accounts | jq -er '.[0] | ascii_downcase')
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Deliberately authorize only the EOA, so the call cannot succeed through LocalComposer.
target=$(SENDER="$sender" node --input-type=module <<'JS'
import { artifact, read } from './src/state.ts';
import { ethereum, evmWallet } from './src/ethereum.ts';
const rpc = ethereum();
const { abi, bytecode } = artifact('LocalCaller', 'LocalComposer');
const existing = read('counter-demo');
const proxy = await rpc.readContract({ address: existing.evmApp, abi: [
  { type: 'function', name: 'proxy', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
], functionName: 'proxy' });
const sender = process.env.SENDER;
const hash = await evmWallet().deployContract({ abi, bytecode: bytecode.object, args: [proxy, sender, sender] });
const deployed = await rpc.waitForTransactionReceipt({ hash });
if (deployed.status !== 'success' || !deployed.contractAddress) throw Error('Could not deploy user-only caller');
console.log(deployed.contractAddress);
JS
)

receipt=$(./aztec-eez compose --sender "$sender" "$target" 'incrementAztec()')
jq -e '.status == "settled" and .aztecTx and .applicationTx' <<<"$receipt" >/dev/null
post=$("$cast" rpc --rpc-url "$rpc" eth_getTransactionByHash "$(jq -er .ethereumTx <<<"$receipt")")
application=$("$cast" rpc --rpc-url "$rpc" eth_getTransactionByHash "$(jq -er .applicationTx <<<"$receipt")")
jq -e --arg sender "$sender" --arg publisher "$publisher" --argjson post "$post" '
  (.from | ascii_downcase) == $sender and ($post.from | ascii_downcase) == $publisher and .blockHash == $post.blockHash
' <<<"$application" >/dev/null

# Lose the journal and recover both transaction hashes without re-executing.
mkdir "$tmp/clean"
cp "$active/network.json" "$active/deployment.json" "$tmp/clean/"
EEZ_STATE="$tmp/clean" ./aztec-eez compose --sender "$sender" --id "$(jq -er .id <<<"$receipt")" "$target" 'incrementAztec()' |
  jq -e --argjson original "$receipt" '. == $original' >/dev/null

checkpoint() { "$cast" call --rpc-url "$rpc" "$native" 'getPendingCheckpointNumber()(uint256)'; }
stored() { "$cast" call --rpc-url "$rpc" "$target" 'stored()(uint32)'; }
before=$(checkpoint)
value=$(stored)
nonce=$("$cast" nonce --rpc-url "$rpc" "$sender")
publisher_nonce=$("$cast" nonce --rpc-url "$rpc" "$publisher")
sender_balance=$("$cast" balance --rpc-url "$rpc" "$sender")
next=$("$cast" block-number --rpc-url "$rpc")
id=0x00000000000000000000000000000000000000000000000000000000000045e2
# Discovery sees the current block; the actual user tx reverts after the proxy in the next block.
if rejected=$(./aztec-eez compose --sender "$sender" --id "$id" "$target" 'incrementAztecBefore(uint256)' "$next"); then exit 1; fi
jq -e '.status == "reverted" and (.reason | contains("Strict L1 bundle rejected"))' <<<"$rejected" >/dev/null
[[ $(checkpoint) == "$before" && $(stored) == "$value" && $("$cast" nonce --rpc-url "$rpc" "$sender") == "$nonce" ]]
[[ $("$cast" nonce --rpc-url "$rpc" "$publisher") == "$publisher_nonce" ]]
[[ $("$cast" balance --rpc-url "$rpc" "$sender") == "$sender_balance" ]]
settlement=$(jq -er .settlement "$active/deployment.json")
[[ $("$cast" call --rpc-url "$rpc" "$settlement" 'completed(bytes32)(bool)' "$id") == false ]]

# A subsequent successful call advances Aztec by exactly one, not two.
./aztec-eez compose --sender "$sender" "$target" 'incrementAztec()' | jq -e '.status == "settled"' >/dev/null
[[ $(stored) == "$((value + 1))" ]]
echo 'PASS strict bundles preserve the original sender and roll back late reverts on both chains'
