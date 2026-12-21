#!/usr/bin/env bash
# Run after ./aztec-eez demo counter on a version 5 sandbox.
set -euo pipefail
export LOG_LEVEL=silent
active="${EEZ_RUN_DIR:-.state}/active"
app=$(jq -er .noirApp "$active/counter-demo.json")
evm=$(jq -er .counter "$active/deployment.json")
rpc=$(jq -er .l1 "$active/network.json")
cast="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
increment=$("$cast" calldata 'increment()')
native=$(node --input-type=module -e '
  import { noirCalldata } from "./src/aztec-discovery.ts";
  console.log(await noirCalldata("increment_ethereum_and_store()", []));
')
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
request="$tmp/request.json"
word() { printf '0x%064x' "$1"; }
evm_value() { "$cast" call --rpc-url "$rpc" "$evm" 'value()(uint32)'; }

single() {
  jq -n --arg origin "$1" --arg chain "$2" --arg to "$3" --arg data "$increment" \
    '{$origin, $chain, $to, $data}' > "$request"
  ./aztec-eez compose --file "$request"
}

# Single cross-chain calls take the destination's native address in either direction.
inbound=$(single ethereum aztec "$app")
noir_before=$("$cast" to-dec "$(jq -er 'select(.status == "settled") | .results[0]' <<<"$inbound")")
before=$(evm_value)
outbound=$(single aztec ethereum "$evm")
jq -e --arg value "$(word "$((before + 1))")" '.status == "settled" and .results == [$value]' <<<"$outbound" >/dev/null
[[ $(evm_value) == "$((before + 1))" ]]

# The first row is remote, but the middle row runs on the explicitly chosen origin.
before=$(evm_value)
jq -n --arg app "$app" --arg evm "$evm" --arg data "$increment" '
  {origin: "ethereum", calls: [
    {chain: "aztec", to: $app, $data}, {chain: "ethereum", to: $evm, $data}, {chain: "aztec", to: $app, $data}
  ]}' > "$request"
inbound=$(./aztec-eez compose --file "$request")
jq -e --arg first "$(word "$((noir_before + 1))")" --arg second "$(word "$((noir_before + 2))")" \
  '.status == "settled" and .results == [$first, $second]' <<<"$inbound" >/dev/null
[[ $(evm_value) == "$((before + 1))" ]]

# A local failure must not commit a preceding remote write.
jq '.calls[1].data = "0xffffffff"' "$request" > "$tmp/revert-ethereum.json"
if ./aztec-eez compose --file "$tmp/revert-ethereum.json"; then exit 1; fi
after_revert=$(single ethereum aztec "$app")
jq -e --arg next "$(word "$((noir_before + 3))")" '.status == "settled" and .results == [$next]' \
  <<<"$after_revert" >/dev/null

# The local Noir row makes a second remote call by executing its own application code.
before=$(evm_value)
jq -n --arg app "$app" --arg evm "$evm" --arg data "$increment" --arg native "$native" '
  {origin: "aztec", calls: [{chain: "ethereum", to: $evm, $data}, {chain: "aztec", to: $app, data: $native}]}' > "$request"
outbound=$(./aztec-eez compose --file "$request")
jq -e --arg first "$(word "$((before + 1))")" --arg second "$(word "$((before + 2))")" \
  '.status == "settled" and .results == [$first, $second]' <<<"$outbound" >/dev/null
[[ $(evm_value) == "$((before + 2))" ]]

# Recover from chain history with just deployment metadata, not the source router file or journal.
jq --arg id "$(jq -er .id <<<"$outbound")" '. + {$id}' "$request" > "$tmp/retry.json"
mkdir "$tmp/clean"
cp "$active/network.json" "$active/deployment.json" "$tmp/clean/"
EEZ_STATE="$tmp/clean" ./aztec-eez compose --file "$tmp/retry.json" |
  jq -e --argjson original "$outbound" '. == $original' >/dev/null

before=$(evm_value)
jq '.calls[1].data = "0xffffffff"' "$request" > "$tmp/revert.json"
if ./aztec-eez compose --file "$tmp/revert.json"; then exit 1; fi
[[ $(evm_value) == "$before" ]]

jq '.calls[0].to = "0x1111111111111111111111111111111111111111"' "$request" > "$tmp/unregistered.json"
if error=$(./aztec-eez compose --file "$tmp/unregistered.json" 2>&1); then exit 1; fi
[[ "$error" == *'No Aztec proxy for'*'./aztec-eez register'* ]]
echo 'PASS native-address singles, ordered mixed batches, recovery, rollback and missing proxy'
