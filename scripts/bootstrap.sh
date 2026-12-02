#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .work
export AZTEC_HOME="$PWD/.work/aztec"
if [[ ! -x "$AZTEC_HOME/versions/6.0.0/bin/aztec" ]]; then
  curl -fsSL --retry 3 https://install.aztec-labs.com/aztec-up -o .work/aztec-up
  chmod +x .work/aztec-up
  NON_INTERACTIVE=1 .work/aztec-up install 6.0.0
fi
if [[ ! -e node_modules ]]; then ln -s .work/aztec/versions/6.0.0/node_modules node_modules; fi
pin=9a1f815336c20d28e5ec5cecbf195c41fbd5ab0f
if [[ ! -d .work/eez-core/.git ]]; then git init -q .work/eez-core; fi
if ! git -C .work/eez-core cat-file -e "$pin^{commit}" 2>/dev/null; then
  git -C .work/eez-core fetch -q --depth=1 https://github.com/eez-association/eez-core-protocol.git "$pin"
fi
git -C .work/eez-core checkout -q --detach "$pin"
git -C .work/eez-core submodule update --init --recursive --depth=1
