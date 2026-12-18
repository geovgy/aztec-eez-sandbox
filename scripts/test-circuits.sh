#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export EEZ_ROLLUPS=1 EEZ_PROOF_MODE=simulate EEZ_PROOF_WINDOW_MS=72000
EEZ_RUN_DIR=$(mktemp -d "$PWD/.state/circuits-XXXXXX")
export EEZ_RUN_DIR
trap 'bash scripts/network.sh down' EXIT
NODE_OPTIONS="${NODE_OPTIONS:-} --import=./tests/proof/observe.ts" bash scripts/network.sh up
node src/e2e.ts
node tests/proof/publication.ts
bash scripts/network.sh down
bash scripts/network.sh up
node tests/proof/fees.ts
bash scripts/network.sh down
export EEZ_PROOF_WINDOW_MS=1
if bash scripts/network.sh up > "$EEZ_RUN_DIR/rejection.log" 2>&1; then
  echo 'Expected the deadline to prevent deployment' >&2
  exit 1
fi
node tests/proof/timeout.ts
