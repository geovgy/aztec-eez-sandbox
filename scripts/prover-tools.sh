#!/usr/bin/env bash
# As in aztec-node v6.0.0 labs-aztec-toolchain/bootstrap.sh. The wallet's
# ordinary bb does not include the AVM prover. Install only for native mode.
set -euo pipefail
cd "$(dirname "$0")/.."
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    cpu=x64
    target=x86_64
    bb=d19bfed91ec4595ec3366ff28c2e4c491c00a80510e4a4218076678659991ab8
    noir=5792dd962afce1eed834570f95d9f72cc4a09d45cd846d3b80b7a57392732973
    ;;
  Linux-aarch64|Linux-arm64)
    cpu=arm64
    target=aarch64
    bb=b92989281cf2f97a3dca8f302287fde471c0434e79aa5288539a4f648589dbe6
    noir=98be47cd6b2a81f3857c029acd8298fd590eebeb153ef51e1dc6f10c973e00e9
    ;;
  *) echo 'The v6.0.0 AVM prover is published for Linux x64 and arm64.' >&2; exit 1 ;;
esac
mkdir -p .state/prover-bin
cd .state/prover-bin
exec 8>install.lock
flock 8
tmp=$(mktemp -d ./install-XXXXXX)
trap 'rm -rf "$tmp"' EXIT
fetch() {
  local file=$1 url=$2 digest=$3
  if [[ ! -f "$file" ]]; then
    curl -fsSL --retry 3 "$url" -o "$tmp/$file"
    echo "$digest  $tmp/$file" | sha256sum -c -
    mv "$tmp/$file" "$file"
  fi
  echo "$digest  $file" | sha256sum -c -
}
if [[ -z "${BB_BINARY_PATH:-}" ]]; then
  pkg=bb-avm-linux-$cpu
  fetch avm.tgz "https://registry.npmjs.org/@aztec-foundation/$pkg/-/$pkg-6.0.0.tgz" "$bb"
  tar xzf avm.tgz --strip-components=2 -C "$tmp" package/bin/bb-avm
  chmod +x "$tmp/bb-avm"
  mv "$tmp/bb-avm" bb-avm
fi
if [[ -z "${NOIR_EXECUTE_BINARY_PATH:-}" ]]; then
  fetch noir.tar.gz "https://github.com/noir-lang/noir/releases/download/v1.0.0-rc.3/noir-$target-unknown-linux-gnu.tar.gz" "$noir"
  tar xzf noir.tar.gz -C "$tmp" ./noir-execute
  chmod +x "$tmp/noir-execute"
  mv "$tmp/noir-execute" noir-execute
fi
