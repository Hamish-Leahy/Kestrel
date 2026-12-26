#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
echo "Choose the Kestrel installation to update:"
echo "  1  Desktop — encrypted database, /Applications/Kestrel.app"
echo "  2  Login service — localhost:4317, ~/Applications/Kestrel.app"
printf "Enter 1 or 2, or press Return to cancel: "
read -r choice || exit 0
case "$choice" in
  1) ;;
  2)
    export KESTREL_REPO=""
    node scripts/mac.mjs install
    open "$HOME/Applications/Kestrel.app"
    exit 0 ;;
  *) echo "Canceled. Nothing changed."; exit 0 ;;
esac

app=/Applications/Kestrel.app
data="$HOME/Library/Application Support/Kestrel Desktop"
db="$data/kestrel.sqlite"
check_idle() {
  if /usr/bin/pgrep -f '^/Applications/Kestrel[.]app/Contents/MacOS/(Kestrel|node)( |$)' >/dev/null ||
     /usr/sbin/lsof -t "$db" >/dev/null 2>&1; then
    echo "Quit Kestrel Desktop with Command-Q, then run the update again." >&2
    exit 1
  fi
}
[ -s "$db" ] || { echo "No existing Desktop database found."; exit 1; }
[ "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = local.kestrel.desktop ] || exit 1
check_idle
stage=$(mktemp -d /Applications/.kestrel-update.XXXXXXXX)
trap 'if [ ! -e "$stage/previous.app" ]; then rm -rf "$stage"; else echo "Previous app retained at $stage/previous.app"; fi' EXIT
ditto Kestrel.app "$stage/new.app"
codesign --verify --deep --strict "$stage/new.app"
mkdir -p "$data/backups"
backup=$(mktemp -d "$data/backups/pre-update.XXXXXXXX")
for file in "$db" "$db-wal" "$db-shm"; do
  if [ -f "$file" ]; then
    cp "$file" "$backup/"
    cmp "$file" "$backup/${file##*/}"
  fi
done
echo "Encrypted backup saved to $backup"
check_idle
ditto "$app" "$backup/Kestrel.app"
mv "$app" "$stage/previous.app"
if ! mv "$stage/new.app" "$app"; then
  mv "$stage/previous.app" "$app"
  exit 1
fi
rm -rf "$stage/previous.app"
echo "Enter your existing database password in Kestrel to finish migration."
open "$app"
