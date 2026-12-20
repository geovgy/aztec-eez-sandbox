#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Public v6.0.0 root-rollup vector. Do not use a fixture as a proposal proof.
commit=d2e67c1d938f06a6476dd7d4bd01e73771923dd1
checksum=b244718db58cbc2696f1ab10fa7cbacc9d549320cbe400804e01fd9cddec59bf
mkdir -p .state
file=.state/aztec-v6-epoch.json
if [[ ! -f "$file" ]]; then
  tmp=$(mktemp .state/epoch-XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  curl -fsSL --retry 3 "https://raw.githubusercontent.com/aztec-labs-eng/aztec-node/$commit/yarn-project/end-to-end/src/fixtures/dumps/epoch_proof_result.json" -o "$tmp"
  echo "$checksum  $tmp" | sha256sum -c -
  mv "$tmp" "$file"
fi
echo "$checksum  $file" | sha256sum -c -
