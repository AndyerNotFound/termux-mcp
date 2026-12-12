#!/usr/bin/env bash
# Exercise the packaged CLI layout on Linux without installing into the host.
set -euo pipefail
base=$(mktemp -d)
export HOME="$base/home"
export TERMUX_MCP_ROOT="$base/must-not-be-used"
export MCP_PORT=16219
root="$HOME/.termux-mcp"
cmd="$base/data/data/com.termux/files/usr/bin/termux-mcp"
mkdir -m 700 "$HOME"
install -Dm755 target/debug/termux-mcp "$cmd"
bin=${cmd%/*}
export PATH="$bin:$PATH"
bash packaging/termux/test-preinst.sh
ln -s termux-mcp "$bin/mcptcl"
mcptcl | grep -F '用法：mcptcl'
mcptcl --help | grep -F 'tools preset'
mcptcl --version | grep -E '[0-9]+\.[0-9]+\.[0-9]+'
mcptcl tools --help | grep -F 'tools enable'
mcptcl help chmod | grep -F '只读'
termux-mcp -h | grep -F '用法：termux-mcp'
[[ ! -e $root ]]
mcptcl tools list | grep -Fx 'file: enabled'
[[ $(mcptcl tools list) == "$(termux-mcp tools list)" ]]
[[ $(stat -c %a "$root/config/token") == 600 ]]
[[ $(stat -c %a "$root/config") == 700 ]]
[[ ! -e "$TERMUX_MCP_ROOT" && ! -e "$root/app" ]]
mcptcl chmod 400 "$base"
fingerprint=$(sha256sum "$root/config/token" "$root/config/security.json")
install -m755 target/debug/termux-mcp "$cmd"
mcptcl doctor | grep -Fx 'tools: file'
[[ $fingerprint == "$(sha256sum "$root/config/token" "$root/config/security.json")" ]]
if "$cmd" upgrade; then exit 1; fi
if env -u HOME "$cmd" tools list; then exit 1; fi
setsid "$cmd" server &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true' EXIT
for _ in {1..100}; do
  if [[ $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:16219/sse || :) == 401 ]]; then break; fi
  sleep .05
done
kill -0 "$pid"
MCP_AUTH_TOKEN="$(<"$root/config/token")" MCP_URL=http://127.0.0.1:16219/sse MCP_EXPECT_MANAGED=1 node scripts/smoke.js
kill "$pid"
wait "$pid"
trap - EXIT
rm -- "$root/config/token"
if "$cmd" tools list; then exit 1; fi
[[ ! -e "$root/config/token" ]]
echo 'PASS: APT profile, secure defaults, state persistence and fail-closed startup'
