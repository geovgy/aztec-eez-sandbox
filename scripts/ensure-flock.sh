#!/usr/bin/env bash
set -euo pipefail

if command -v flock >/dev/null; then exit 0; fi

run_as_root() {
  if (( EUID == 0 )); then
    "$@"
  elif command -v sudo >/dev/null; then
    sudo "$@"
  else
    echo 'Installing flock requires root access. Install it with your package manager, then rerun bootstrap.' >&2
    exit 1
  fi
}

echo 'Installing missing flock command...'
case "$(uname -s)" in
  Darwin)
    if ! command -v brew >/dev/null; then
      echo 'Homebrew is required to install flock on macOS. Put brew or flock on PATH, then rerun bootstrap.' >&2
      exit 1
    fi
    brew install flock
    ;;
  Linux)
    if command -v apt-get >/dev/null; then
      run_as_root apt-get update
      run_as_root apt-get install -y --no-install-recommends --reinstall util-linux
    elif command -v dnf >/dev/null; then
      run_as_root dnf install -y /usr/bin/flock
    elif command -v yum >/dev/null; then
      run_as_root yum install -y /usr/bin/flock
    elif command -v zypper >/dev/null; then
      run_as_root zypper --non-interactive install util-linux
    elif command -v pacman >/dev/null; then
      run_as_root pacman -S --noconfirm util-linux
    else
      echo 'Install flock using your Linux package manager, then rerun bootstrap.' >&2
      exit 1
    fi
    ;;
  *)
    echo 'Install flock and put it on PATH, then rerun bootstrap.' >&2
    exit 1
    ;;
esac

if ! command -v flock >/dev/null; then
  echo 'The package manager finished, but flock is still missing from PATH.' >&2
  exit 1
fi
