#!/usr/bin/env bash
# Run against the named books from ./eez deploy pricebook.
set -euo pipefail
export LOG_LEVEL=silent
active="${EEZ_RUN_DIR:-.state}/active"
pair="$active/pair-books.json"
cast_bin="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
word() { printf '0x%064x' "$1"; }
if [[ $(jq .customProtocolVersion "$active/network.json") -ge 4 ]]; then
  ./eez register "$(jq -er .noirApp "$pair")" |
    jq -e --slurpfile pair "$pair" '.proxy == $pair[0].proxy'
  ./eez register "$(jq -er .evmApp "$pair")" |
    jq -e --slurpfile pair "$pair" '.evmApp == $pair[0].evmApp and (.proxy | length) == 66'
  # Invalid encoded arguments must fail before the first named call can register the pair.
  rpc=$(jq -er .l1 "$active/network.json")
  block=$("$cast_bin" block-number --rpc-url "$rpc")
  if error=$(./eez to-ethereum books 'price(bytes)' "0x$(printf '%0514d' 0)" 2>&1); then exit 1; fi
  [[ "$error" == *'EEZ buffer exceeds 256 bytes'* ]]
  [[ $("$cast_bin" block-number --rpc-url "$rpc") == "$block" ]]

  # The stored proxy works even before the first buy.
  ./eez compose books 'buyFromLastPrice()' |
    jq -e --arg initial "$(word 0)" --arg next "$(word 3)" '.status == "settled" and .results == [$initial, $next]'
  jq --arg data "$("$cast_bin" calldata 'buy(uint256,uint256)' 7 21)" \
    '{origin: "ethereum", to: .evmApp, $data}' "$pair" > "$tmp"
  ./eez compose --file "$tmp" |
    jq -e --arg price "$(word 21)" '.status == "settled" and .results == [$price]'
fi

out=$(./eez to-ethereum books 'price(uint256)' 7)
jq -e --arg price "$(word 35)" '.status == "settled" and .result == $price' <<<"$out"

./eez register mybooks "$(jq -er .noirApp "$pair")" "$(jq -er .evmApp "$pair")" |
  jq -e --slurpfile pair "$pair" '. == $pair[0]'

# The same ID and equivalent JSON must resolve to the previously mined transaction.
jq --arg id "$(jq -er .id <<<"$out")" --arg data "$("$cast_bin" calldata 'price(uint256)' 7)" \
  '{noirApp, evmApp, direction: "aztec-to-ethereum", $data, $id}' "$pair" > "$tmp"
./eez call "$tmp" | jq -e --argjson first "$out" '. == $first'

./eez to-aztec mybooks 'price(uint256)' 7 --callback 'buy(uint256,uint256)' 7 21 |
  jq -e --arg price "$(word 21)" '.status == "settled" and .result == $price'
batch=(--static mybooks 'lastPrice()' --then mybooks 'price(uint256)' 9 --then --static mybooks 'lastPrice()')
receipt=$(./eez to-ethereum "${batch[@]}")
jq -e --arg before "$(word 21)" --arg after "$(word 45)" \
  '.status == "settled" and .results == [$before, $after, $after]' <<<"$receipt"
./eez to-ethereum --id "$(jq -er .id <<<"$receipt")" "${batch[@]}" |
  jq -e --argjson first "$receipt" '. == $first'

# One Solidity callback makes all three proxy calls on the Noir book.
./eez to-aztec --static mybooks 'lastPrice()' \
  --callback 'readBuyRead(uint256,uint256)' 7 45 \
  --then mybooks 'price(uint256)' 7 --then --static mybooks 'lastPrice()' |
  jq -e --arg before "$(word 45)" --arg after "$(word 21)" \
    '.status == "settled" and .results == [$before, $after, $after]'

if receipt=$(./eez to-aztec mybooks 'price(uint256)' 8 --callback 'buy(uint256,uint256)' 8 20); then
  echo 'Expected a nonzero exit when the Solidity buyer rejects the price' >&2
  exit 1
fi
jq -e '.status == "reverted"' <<<"$receipt"
./eez to-aztec --static mybooks 'lastPrice()' --callback 'readRemote()' |
  jq -e --arg prior "$(word 21)" '.status == "settled" and .result == $prior'

# Only the outer transaction is supplied. Test IDs against both the local journal
# and a recovery directory holding only the live network and deployment metadata.
if [[ $(jq .customProtocolVersion "$active/network.json") -ge 4 ]]; then
  if error=$(./eez compose --file "$tmp" 2>&1); then exit 1; fi
  [[ "$error" == *'Unexpected outer call field'* ]]
  evm=$(jq -er .evmApp "$pair")
  app=$(jq -er .noirApp "$pair")
  if ./eez compose --chain aztec "$evm" 'readRemote()'; then exit 1; fi
  if ./eez compose --chain ethereum "$app" 'buy_on_ethereum(Field)' 400; then exit 1; fi

  buy=$("$cast_bin" calldata 'buy(uint256,uint256)' 7 21)
  next=$("$cast_bin" calldata 'buyFromLastPrice()')
  composed=$(./eez compose --chain ethereum books 'multicall(bytes[])' "[$buy,$next]")
  jq -e --arg first "$(word 21)" --arg second "$(word 66)" \
    '.status == "settled" and .results == [$first, $first, $second]' <<<"$composed"
  rejected=$("$cast_bin" calldata 'buy(uint256,uint256)' 9 1)
  if error=$(./eez compose --chain ethereum books 'multicall(bytes[])' "[$buy,$rejected]" 2>&1); then exit 1; fi
  [[ "$error" == *'above ceiling'* ]]
  rpc=$(jq -er .l1 "$active/network.json")
  [[ $("$cast_bin" call --rpc-url "$rpc" "$evm" 'lastPrice()(uint256)') == 66 ]]

  # An external aggregator can mix local calls with calls that reach a proxy.
  multicall=0xcA11bde05977b3631167028862bE2a173976CA11
  local_getter=$("$cast_bin" calldata 'lastPrice()')
  remote_getter=$("$cast_bin" calldata 'lastRemotePrice()')
  static=$(./eez compose --chain ethereum "$multicall" 'aggregate3((address,bool,bytes)[])' \
    "[($evm,false,$local_getter),($evm,false,$remote_getter)]")
  jq -e --arg price "$(word 66)" '.results == [$price] and (.aztecTx == null)' <<<"$static"
  first_account=$("$cast_bin" rpc --rpc-url "$rpc" eth_accounts | jq -er '.[0] | ascii_downcase')
  "$cast_bin" rpc --rpc-url "$rpc" eth_getTransactionByHash "$(jq -er '.applicationTx // .ethereumTx' <<<"$static")" |
    jq -e --arg first "$first_account" '(.from | ascii_downcase) == $first'
  # The receipt records the remote write's result while the caught revert discards its effects.
  native_rollup=$(jq -er .native "$active/deployment.json")
  aztec_checkpoint() { "$cast_bin" call --rpc-url "$rpc" "$native_rollup" 'getPendingCheckpointNumber()(uint256)'; }
  before_caught_revert=$(aztec_checkpoint)
  child=$("$cast_bin" calldata 'multicall(bytes[])' "[$remote_getter,$rejected]")
  ./eez compose --chain ethereum "$multicall" 'aggregate3((address,bool,bytes)[])' \
      "[($evm,true,$child),($evm,false,$remote_getter)]" |
    jq -e --arg price "$(word 66)" --arg rolled_back "$(word 27)" \
      '.status == "settled" and .results == [$price, $rolled_back, $price] and (.aztecTx == null)'
  [[ $(aztec_checkpoint) == "$before_caught_revert" ]]

  # The limit counts remote calls. Local children use no remote slots.
  five="$remote_getter,$remote_getter,$remote_getter,$remote_getter,$remote_getter"
  ./eez compose --chain ethereum books 'multicall(bytes[])' "[$local_getter,$five]" |
    jq -e --arg price "$(word 66)" '.results == [$price, $price, $price, $price, $price]'
  ./eez compose --chain ethereum books 'multicall(bytes[])' "[$five,$remote_getter]" |
    jq -e --arg price "$(word 66)" '.results == [$price, $price, $price, $price, $price, $price]'
  if ./eez compose books 'buy(uint256,uint256)' 9 1; then exit 1; fi
  ./eez compose books 'readRemote()' | jq -e --arg price "$(word 66)" '.results == [$price]'
  native=$(./eez compose --chain aztec books 'buy_on_ethereum(Field)' 400)
  jq -e --arg first "$(word 66)" --arg second "$(word 335)" \
    '.status == "settled" and .results == [$first, $second]' <<<"$native"
  id=$(jq -er .id <<<"$native")
  ./eez compose --id "$id" --chain aztec "$app" "$(jq -er .request.data "$active/intent-$id.json")" |
    jq -e --argjson first "$native" '. == $first'
  clean=$(mktemp -d)
  trap 'rm -f "$tmp"; rm -rf "$clean"' EXIT
  cp "$active/network.json" "$active/deployment.json" "$clean/"
  for first in "$composed" "$static" "$native"; do
    id=$(jq -er .id <<<"$first")
    jq --arg id "$id" '{to: .request.to, data: .request.data, $id}' "$active/intent-$id.json" > "$tmp"
    EEZ_STATE="$clean" ./eez compose --file "$tmp" | jq -e --argjson first "$first" '. == $first'
  done
fi
