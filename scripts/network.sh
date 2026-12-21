#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
run_dir=${EEZ_RUN_DIR:-"$PWD/.state"}
mkdir -p "$run_dir"
run_dir=$(cd "$run_dir" && pwd)
exec 9>"$run_dir/lifecycle.lock"
flock 9
owns_process() {
  [[ -f "$run_dir/active/pid" ]] || return 1
  local pid command args
  read -r pid < "$run_dir/active/pid"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  command=$(LC_ALL=C ps -ww -p "$pid" -o command=) || return 1
  args="--import $PWD/src/node-hooks.ts $PWD/src/network.ts"
  [[ "$command" == "node $args" || "$command" == */"node $args" ]]
}
if [[ "$1" == down ]]; then
  exec 8>"$run_dir/operation.lock"
  flock 8
  if owns_process; then
    pid=$(cat "$run_dir/active/pid")
    kill -TERM "$pid"
    for _ in {1..120}; do owns_process || break; sleep 0.25; done
    if owns_process; then echo 'Node still shutting down; see network.log' >&2; exit 1; fi
  fi
  exit 0
fi
if ! owns_process; then
  if [[ ${EEZ_PROOF_MODE:-mock} == native ]]; then
    if [[ -z "${BB_BINARY_PATH:-}" || -z "${NOIR_EXECUTE_BINARY_PATH:-}" ]]; then
      bash scripts/prover-tools.sh
    fi
    export BB_BINARY_PATH=${BB_BINARY_PATH:-"$PWD/.state/prover-bin/bb-avm"}
    export NOIR_EXECUTE_BINARY_PATH=${NOIR_EXECUTE_BINARY_PATH:-"$PWD/.state/prover-bin/noir-execute"}
  fi
  run=$(mktemp -d "$run_dir/run-XXXXXX")
  ln -sfn "$run" "$run_dir/active"
  EEZ_STATE="$run" nohup node --import "$PWD/src/node-hooks.ts" "$PWD/src/network.ts" 9>&- </dev/null > "$run/network.log" 2>&1 &
  echo $! > "$run/pid"
fi
for _ in {1..600}; do
  # The newly forked child can still have the shell's argv until nohup execs node.
  if ! kill -0 "$(cat "$run_dir/active/pid")" 2>/dev/null; then tail -20 "$run_dir/active/network.log" >&2; exit 1; fi
  [[ -s "$run_dir/active/network.json" ]] && break
  sleep 0.5
done
if [[ ! -s "$run_dir/active/network.json" ]]; then echo 'Node has not reached readiness; see network.log' >&2; exit 1; fi
node --input-type=module -e '
  import { cliName } from "./src/cli-name.ts";
  import { read } from "./src/state.ts";
  import { CUSTOM_PROTOCOL_VERSION } from "./src/limits.ts";
  const n = read("network");
  const configured = process.env.EEZ_PROVER_BROKERS?.split(",") ?? [];
  if (JSON.stringify(configured) !== JSON.stringify(n.proofBrokers ?? [])) {
    throw Error(`Prover brokers changed. Run ${cliName} down before restarting.`);
  }
  if (n.customProtocolVersion !== CUSTOM_PROTOCOL_VERSION || n.proofMode !== (process.env.EEZ_PROOF_MODE ?? "mock")) {
    throw Error(`Incompatible active network or proof mode. Run ${cliName} down before restarting.`);
  }
'
exec 8>"$run_dir/operation.lock"
flock 8
node src/run-nodes.ts src/deploy.ts
