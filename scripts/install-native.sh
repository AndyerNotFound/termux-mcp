#!/usr/bin/env bash
# Run from a verified, extracted Native CI archive, not the JS installer.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
sha256sum --check --status termux-mcp.sha256 || { echo 'Binary checksum mismatch' >&2; exit 1; }
if [[ -n ${TERMUX_MCP_ROOT:-} ]]; then
  echo 'Run outside the existing manager environment.' >&2
  exit 1
fi
case "$#" in
  0) exec ./termux-mcp install "${TERMUX_MCP_INSTALL_DIR:-$HOME/termux-mcp-rust}" ;;
  1) exec ./termux-mcp install "$1" ;;
  2) exec ./termux-mcp migrate "$1" "$2" ;;
  *) echo 'Usage: bash install-native.sh [<absolute-dest> | <old-root> <new-root>]' >&2; exit 2 ;;
esac
