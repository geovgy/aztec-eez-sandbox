#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .state
exec 9>.state/lifecycle.lock
flock 9
owns_process() {
  [[ -f .state/active/pid ]] || return 1
  local pid
  read -r pid < .state/active/pid
  [[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/cmdline" ]] &&
    tr '\0' '\n' < "/proc/$pid/cmdline" | grep -Fxq "$PWD/src/network.ts"
}
if [[ "$1" == down ]]; then
  exec 8>.state/operation.lock
  flock 8
  if owns_process; then
    pid=$(cat .state/active/pid)
    kill -TERM "$pid"
    for _ in {1..120}; do owns_process || break; sleep 0.25; done
    if owns_process; then echo 'Node still shutting down; see network.log' >&2; exit 1; fi
  fi
  exit 0
fi
if ! owns_process; then
  run=$(mktemp -d "$PWD/.state/run-XXXXXX")
  ln -sfn "$run" .state/active
  nohup node --import "$PWD/src/node-hooks.ts" "$PWD/src/network.ts" 9>&- </dev/null > "$run/network.log" 2>&1 &
  echo $! > "$run/pid"
fi
for _ in {1..600}; do
  # The newly forked child can still have the shell's argv until nohup execs node.
  if ! kill -0 "$(cat .state/active/pid)" 2>/dev/null; then tail -20 .state/active/network.log >&2; exit 1; fi
  [[ -s .state/active/network.json ]] && break
  sleep 0.5
done
if [[ ! -s .state/active/network.json ]]; then echo 'Node has not reached readiness; see network.log' >&2; exit 1; fi
node src/deploy.ts
