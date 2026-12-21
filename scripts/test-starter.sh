#!/usr/bin/env bash
# Exercise the exact JSON files produced by ./aztec-eez deploy.
set -euo pipefail
cli="$PWD/aztec-eez"
active="${EEZ_RUN_DIR:-.state}/active"
pair=$(cd "$active/latest-pair" && pwd -P)
rpc=$(jq -er .l1 "$active/network.json")
cast="${AZTEC_HOME:-$HOME/.aztec}/versions/6.0.0/bin/aztec-cast"

check_call() {
  local request="$pair/$1.json" expected=$2 block receipt result
  block=$("$cast" block-number --rpc-url "$rpc")
  (cd "$pair" && "$cli" simulate --file "$1.json") | jq -e --arg expected "$expected" \
    '.status == "simulated" and .scope == "destination-only" and .calls[0].decoded == [$expected]' >/dev/null
  test "$block" = "$("$cast" block-number --rpc-url "$rpc")"
  receipt=$(./aztec-eez call "$request")
  result=$(jq -er 'select(.status == "settled") | .result' <<< "$receipt")
  test "$("$cast" to-dec "$result")" = "$expected"
  echo "PASS $1 preview and settlement returned $expected"
}

check_call to-aztec 21
check_call to-ethereum 35
