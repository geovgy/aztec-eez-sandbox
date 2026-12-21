#!/usr/bin/env bash
# Run after ./aztec-eez deploy. Keep the user's installed command untouched.
set -euo pipefail
tmp=$(mktemp -d)
prefix="$tmp/cli tools"
export PATH="$prefix/bin:$PATH"
link="$prefix/bin/aztec-eez"
trap 'rm "$link" "$tmp/quote request.json"; rmdir "$prefix/bin" "$prefix" "$tmp"' EXIT
cp "${EEZ_RUN_DIR:-.state}/active/latest-pair/to-ethereum.json" "$tmp/quote request.json"

make install PREFIX="$prefix"
make install PREFIX="$prefix"
(
  cd "$tmp"
  [[ $(command -v aztec-eez) == "$link" ]]
  sh -c 'aztec-eez --help' | grep -F '  aztec-eez compose --file REQUEST.json'
  aztec-eez simulate --file 'quote request.json' |
    jq -e '.status == "simulated" and .calls[0].decoded == ["35"]' >/dev/null
  [[ ! -e .state ]]
)

make uninstall PREFIX="$prefix"
[[ ! -L "$link" && ! -e "$link" ]]
make uninstall PREFIX="$prefix"
echo unrelated > "$link"
for target in install uninstall; do
  if make "$target" PREFIX="$prefix" 2>/dev/null; then exit 1; fi
  [[ $(cat "$link") == unrelated ]]
done
echo "PASS global CLI installation, relative request and safe removal"
