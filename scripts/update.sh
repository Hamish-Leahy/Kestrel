#!/bin/sh
set -eu

# The installed copy runs from anywhere. The npm script uses the current checkout.
if [ "${1:-}" = "--local" ]; then
  cd "$(dirname "$0")/.."
elif [ -f "$HOME/Library/Application Support/Kestrel/local-update/install.sh" ]; then
  exec sh "$HOME/Library/Application Support/Kestrel/local-update/install.sh"
else
  stage=$(mktemp -d "${TMPDIR:-/tmp}/kestrel-update.XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  git clone --depth 1 --branch main https://github.com/Hamish-Leahy/Kestrel.git "$stage/source"
  cd "$stage/source"
  if [ ! -f src/server/update.ts ] || [ ! -f scripts/update.sh ]; then
    echo "This release does not support safe updates yet. Installation unchanged." >&2
    exit 1
  fi
  export KESTREL_REPO=""
fi

npm ci
npm run install:mac
open "$HOME/Applications/Kestrel.app"
