#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
revision=$(jq -er '."lib/eez-core-protocol".rev' foundry.lock)
cd lib/eez-core-protocol
actual=$(git rev-parse HEAD)
if [[ "$actual" != "$revision" ]]; then
  echo "EEZ reference mismatch: expected $revision from foundry.lock, found $actual" >&2
  exit 1
fi
echo "EEZ reference: $revision"

export FOUNDRY_OUT=out/conformance FOUNDRY_CACHE_PATH=cache/conformance MAX_PARALLEL=1
scenarios=script/e2e/scenarios
cases=(
  counter counterL2
  nestedCounter nestedCounterL2
  staticReadWrite staticReadWriteL2
  catchRemoteRevertAfterCallback catchRemoteRevertAfterCallbackL2
  localCounterRevertAndRetry staticReadThenRollbackWriteL2
  rollbackGroupWithStaticReadThenWriteL2 nestedRollbackGroupsRestoreStateBeforeContinuationL2
  nestedBothValues nestedBothValuesL2
  gas-burn-multi
)
scripts=()
shopt -s nullglob
for name in "${cases[@]}"; do
  matches=("$scenarios"/*/*/"$name"/E2E*.s.sol)
  if (( ${#matches[@]} != 1 )); then
    echo "Expected exactly one EEZ scenario script for $name, found ${#matches[@]}" >&2
    exit 1
  fi
  scripts+=("${matches[0]}")
done

FOUNDRY_ISOLATE=false forge test -j 1 --json --match-path 'test/EEZ{Expressiveness,PooledEther}.t.sol' |
  jq -ers '
    def check($name; $count):
      .[$name].test_results |
      if type != "object" then error("Missing Forge results for \($name)")
      elif length != $count then error("\($name): expected \($count) tests, got \(length)")
      else
        "\($name) (\($count) tests)",
        (to_entries[] |
          if .value.status == "Success" then "  [PASS] \(.key)"
          else error("\($name) \(.key): \(.value.status) \(.value.reason // "")") end)
      end;

    if length != 1 then error("Expected one Forge test report, got \(length)") end |
    .[0] |
    check("test/EEZExpressiveness.t.sol:EEZExpressivenessL1Test"; 4),
    check("test/EEZExpressiveness.t.sol:EEZExpressivenessL2Test"; 7),
    check("test/EEZPooledEther.t.sol:EEZPooledEtherTest"; 16),
    if length != 3 then error("Unexpected Forge suites: \(keys)") else empty end
  '

forge build -j 1 "${scripts[@]}" \
  "$scenarios/shared/DeployInfra.s.sol" "$scenarios/shared/Verify.s.sol" \
  script/tools/DecodeExecutions.s.sol
bash script/e2e/run/local/parallel.sh "${cases[@]}"
for name in "${cases[@]}"; do
  status="tmp/e2e-parallel/$name.status"
  if [[ ! -f "$status" || $(<"$status") != PASS ]]; then
    echo "Missing or unsuccessful EEZ reference result: $name" >&2
    exit 1
  fi
done
