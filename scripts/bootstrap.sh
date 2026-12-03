#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/ensure-flock.sh
export AZTEC_HOME="${AZTEC_HOME:-$HOME/.aztec}"
version=6.0.0
release="$AZTEC_HOME/versions/$version"

has_release() {
  [[ -x "$release/bin/aztec" && -x "$release/internal-bin/forge" &&
     -x "$release/internal-bin/anvil" && -x "$release/internal-bin/nargo" &&
     -x "$release/node_modules/.bin/aztec" && -x "$release/node_modules/.bin/tsc" ]]
}

if ! has_release; then
  mkdir -p "$AZTEC_HOME"
  (
    # Two clones can bootstrap the same release at the same time.
    flock 9
    if has_release; then exit 0; fi
    if [[ -x "$AZTEC_HOME/bin/aztec-up" ]]; then
      "$AZTEC_HOME/bin/aztec-up" install "$version"
    elif command -v aztec-up >/dev/null; then
      aztec-up install "$version"
    else
      curl -fsSL --retry 3 https://install.aztec.network | VERSION="$version" NON_INTERACTIVE=1 bash
    fi
    if ! has_release; then
      echo "Aztec $version installation is incomplete in $release" >&2
      exit 1
    fi
  ) 9>"$AZTEC_HOME/.eez-install.lock"
fi

# Refresh symlinks from older clones, including links to a removed .work/aztec.
if [[ ! node_modules -ef "$release/node_modules" && ( -L node_modules || ! -e node_modules ) ]]; then
  ln -sfn "$release/node_modules" node_modules
fi

mkdir -p .work
pin=9a1f815336c20d28e5ec5cecbf195c41fbd5ab0f
if [[ ! -d .work/eez-core/.git ]]; then git init -q .work/eez-core; fi
if ! git -C .work/eez-core cat-file -e "$pin^{commit}" 2>/dev/null; then
  git -C .work/eez-core fetch -q --depth=1 https://github.com/eez-association/eez-core-protocol.git "$pin"
fi
git -C .work/eez-core checkout -q --detach "$pin"
git -C .work/eez-core submodule update --init --recursive --depth=1
