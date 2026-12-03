#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../lib/eez-core-protocol"
export FOUNDRY_OUT=out/counter FOUNDRY_CACHE_PATH=cache/counter MAX_PARALLEL=1
scenarios=script/e2e/scenarios
forge build -j 1 \
  "$scenarios/one_way/L1_to_L2/counter/E2ECounter.s.sol" \
  "$scenarios/one_way/L2_to_L1/counterL2/E2ECounterL2.s.sol" \
  "$scenarios/shared/DeployInfra.s.sol" "$scenarios/shared/Verify.s.sol" \
  script/tools/DecodeExecutions.s.sol
bash script/e2e/run/local/parallel.sh counter counterL2
