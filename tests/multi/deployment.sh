#!/usr/bin/env bash
# Start only in the empty run directory created by ./aztec-eez test multi.
set -euo pipefail
test ! -e "${EEZ_RUN_DIR:?}/active"
export EEZ_ROLLUPS=2
d="$EEZ_RUN_DIR/active"
for step in primary/base primary/register peer/register peer/JointSettlement; do
  status=0
  EEZ_INTERRUPT="$step" NODE_OPTIONS="--import=./tests/multi/interrupt-deploy.ts" bash scripts/network.sh up || status=$?
  if [[ "$status" != 76 ]]; then
    echo "Expected deployment interruption at $step, got exit status $status" >&2
    exit 1
  fi
  if [[ "$step" == peer/register ]]; then
    # Resume a legacy deployment interrupted before the composer existed.
    mv "$d/peer/deployment-progress.json" "$d/peer/deployment-progress.json.registered"
  fi
done

# Old installations wrote the joint address before the peer's local
# record or index entry. Recreate crashes on both sides of that write.
bash scripts/network.sh up
progress="$d/peer/deployment-progress.json"
jq -e --slurpfile prior "$progress.registered" '.legacy and (.signed | contains($prior[0].signed))' "$progress" >/dev/null
echo "PASS legacy interruption after peer registration reused the exact signed deployment prefix"
rpc=$(jq -er .l1 "$d/network.json")
head=$(cast block-number --rpc-url "$rpc")
for f in deployment deployment-record deployment-progress; do mv "$d/peer/$f.json" "$d/peer/$f.json.partial"; done
mv "$d/rollups.json" "$d/rollups.json.partial"
cp "$d/joint.json" "$d/joint.json.partial"
registry=$(jq -er .registry "$d/deployment.json")
for window in after before; do
  if [[ "$window" == before ]]; then
    for f in peer/deployment peer/deployment-record joint; do mv "$d/$f.json" "$d/$f.json.before"; done
  fi
  jq 'del(."2")' "$d/rollups.json.partial" > "$d/rollups.json"
  bash scripts/network.sh up
  cmp <(jq -S .signed "$progress.partial") <(jq -S .signed "$progress")
  mv "$progress" "$progress.$window"
  diff -u <(jq -S . "$d/peer/deployment.json.partial") <(jq -S . "$d/peer/deployment.json")
  cmp "$d/joint.json.partial" "$d/joint.json"
  cmp "$d/rollups.json.partial" "$d/rollups.json"
  test "$(cast call --rpc-url "$rpc" "$registry" 'rollupCounter()(uint64)')" = 2
  test "$(cast block-number --rpc-url "$rpc")" = "$head"
  echo "PASS legacy interruption $window joint.json recovered the registered peer at L1 block $head"
done
mv "$d/peer/deployment-progress.json.partial" "$d/peer/deployment-progress.json"
