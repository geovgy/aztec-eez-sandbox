#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bin=$2
if [[ "$bin" != /* ]]; then bin=$PWD/$bin; fi
link=$bin/aztec-eez
if [[ -e "$link" || -L "$link" ]]; then
  if [[ ! -L "$link" || $(readlink "$link") != "$PWD/aztec-eez" ]]; then
    echo "Refusing to change $link. It is not a link installed by this checkout." >&2
    exit 1
  fi
fi

case "$1" in
  install)
    mkdir -p "$bin"
    if [[ ! -L "$link" ]]; then ln -s "$PWD/aztec-eez" "$link"; fi
    echo "Installed $link -> $PWD/aztec-eez"
    if [[ ! $(command -v aztec-eez) -ef "$link" ]]; then
      echo "Add $bin to the front of PATH in your shell startup file." >&2
      printf '  export PATH=%q:"$PATH"  # Bash or Zsh\n  fish_add_path %q  # Fish\n' "$bin" "$bin" >&2
    fi
    ;;
  uninstall)
    if [[ -L "$link" ]]; then rm "$link"; echo "Removed $link"; fi
    ;;
  *) exit 2 ;;
esac
