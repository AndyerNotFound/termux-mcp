#!/usr/bin/env bash
# Exercise the shipped maintainer script in a disposable prefix.
set -euo pipefail
base=$(mktemp -d)
mkdir "$base/bin"
entry="$base/bin/mcptcl"
sed "s|^bin=.*|bin='$base/bin'|" packaging/termux/preinst > "$base/preinst"
sh "$base/preinst" install
for target in termux-mcp "$base/bin/termux-mcp"; do
  ln -s "$target" "$entry"
  sh "$base/preinst" upgrade '1.0.0~rc.1'
  [[ $(readlink "$entry") == "$target" ]]
  rm -- "$entry"
done
for kind in file link directory; do
  case "$kind" in
    file) printf 'legacy' > "$entry" ;;
    link) ln -s ../old-manager "$entry" ;;
    directory) mkdir "$entry" ;;
  esac
  for mode in install upgrade; do
    if sh "$base/preinst" "$mode"; then echo "Unexpected overwrite: $kind" >&2; exit 1; fi
  done
  case "$kind" in
    file) [[ $(cat "$entry") == legacy ]]; rm -- "$entry" ;;
    link) [[ $(readlink "$entry") == ../old-manager ]]; rm -- "$entry" ;;
    directory) rmdir "$entry" ;;
  esac
done
rm -- "$base/preinst"
rmdir "$base/bin" "$base"
echo 'PASS: existing mcptcl preserved; rc.1 workaround accepted'
