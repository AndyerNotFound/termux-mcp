#!/usr/bin/env bash
# Install an immutable, tested application snapshot; never track a moving branch.
set +x
set -euo pipefail
umask 077

readonly REPOSITORY='https://github.com/AndyerNotFound/termux-mcp.git'
readonly APP_REVISION='ed41e487e02707d4f5549ff84aa32d4bc6f05d07'
STAGING=''
INSTALL_DIR=''
LINK_PATH=''
LINK_CREATED=0

fail() { printf 'Install failed: %s\n' "$*" >&2; exit 1; }

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$STAGING" ]]; then
    # This exact directory was exclusively created by mktemp for this attempt.
    rm -rf -- "$STAGING"
  fi
  if (( LINK_CREATED == 1 )) && [[ -n "$LINK_PATH" && -L "$LINK_PATH" ]] \
    && [[ "$(readlink -- "$LINK_PATH" 2>/dev/null || true)" == "$INSTALL_DIR/mcptcl" ]]; then
    rm -f -- "$LINK_PATH"
  fi
  if (( status != 0 )); then
    printf 'Installation did not complete; existing installations/configuration were not replaced.\n' >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

usage() {
  printf '%s\n' \
    'Termux MCP installer (Node >=22.13.0; no build steps or background service).' \
    'Usage: bash install.sh' \
    'Optional: TERMUX_MCP_INSTALL_DIR=/absolute/new/directory bash install.sh' \
    'Default: $HOME/termux-mcp' \
    'The default installation also links $PREFIX/bin/mcptcl to the management CLI.' \
    'Existing destinations, including symlinks, are always refused.'
}

node_supported() {
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)' >/dev/null 2>&1
}

git_safe() (
  # Do not inherit a caller's repository/index or URL-rewrite configuration.
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
    GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_SSL_NO_VERIFY
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
    git -c core.hooksPath=/dev/null -c http.followRedirects=false -c http.sslVerify=true "$@"
)

write_launcher() {
  local destination=$1 entry=$2 mode=$3
  {
    printf '#!%s\nset +x\nset -euo pipefail\n' "$BASH"
    printf 'NODE_BIN=%q\n' "$NODE_BIN"
    cat <<'LAUNCHER'
ROOT="$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd -P)"
LAUNCHER
    case "$mode" in
      server)
        cat <<'LAUNCHER'
IFS= read -r MCP_AUTH_TOKEN < "$ROOT/config/token"
if [[ ! "$MCP_AUTH_TOKEN" =~ ^[a-f0-9]{64}$ ]]; then
  printf 'Invalid private MCP token file; refusing to start.\n' >&2
  exit 1
fi
export MCP_AUTH_TOKEN
export MCP_PORT=6218
LAUNCHER
        ;;
      client)
        cat <<'LAUNCHER'
IFS= read -r MCP_AUTH_TOKEN < "$ROOT/config/token"
if [[ ! "$MCP_AUTH_TOKEN" =~ ^[a-f0-9]{64}$ ]]; then
  printf 'Invalid private MCP token file; refusing to start.\n' >&2
  exit 1
fi
export MCP_AUTH_TOKEN
export MCP_SERVERS_FILE="$ROOT/config/servers.json"
LAUNCHER
        ;;
      admin)
        printf 'export TERMUX_MCP_ROOT="$ROOT"\n'
        ;;
      *)
        printf 'Unknown launcher mode: %s\n' "$mode" >&2
        return 1
        ;;
    esac
    printf 'exec "$NODE_BIN" "$ROOT/app/%s" "$@"\n' "$entry"
  } > "$destination"
  chmod 700 -- "$destination"
}

main() {
  if (( $# == 1 )) && [[ "$1" == '--help' ]]; then usage; return; fi
  (( $# == 0 )) || fail 'Unknown argument; use --help.'
  [[ -n "${HOME:-}" && "$HOME" == /* ]] || fail 'HOME must be an absolute private directory.'
  [[ -n "${PREFIX:-}" && -x "$PREFIX/bin/bash" ]] && command -v pkg >/dev/null 2>&1 \
    || fail 'Run this installer inside Termux, not a proot/Linux workspace.'

  local default_dir=${HOME%/}/termux-mcp
  local install_dir=${TERMUX_MCP_INSTALL_DIR:-$default_dir}
  [[ "$install_dir" == /* && "$install_dir" != *$'\n'* && "$install_dir" != *$'\r'* ]] \
    || fail 'TERMUX_MCP_INSTALL_DIR must be an absolute path without line breaks.'
  [[ ! -e "$install_dir" && ! -L "$install_dir" ]] \
    || fail 'The installation destination already exists; nothing was overwritten.'
  INSTALL_DIR=$install_dir

  local want_link=0
  if [[ "$install_dir" == "$default_dir" ]]; then
    want_link=1
    LINK_PATH=$PREFIX/bin/mcptcl
    [[ -d "$PREFIX/bin" && -w "$PREFIX/bin" ]] \
      || fail "$PREFIX/bin is not writable; cannot install the mcptcl command."
    [[ ! -e "$LINK_PATH" && ! -L "$LINK_PATH" ]] \
      || fail "The command $LINK_PATH already exists; remove it and run the installer again."
  fi

  local packages=()
  if command -v node >/dev/null 2>&1; then
    node_supported || fail 'Existing Node is unsupported; update to Node >=22.13.0 first.'
  else
    packages+=(nodejs-lts)
  fi
  command -v npm >/dev/null 2>&1 || packages+=(npm)
  command -v git >/dev/null 2>&1 || packages+=(git)
  if (( ${#packages[@]} )); then
    printf 'Installing missing tools from the configured, signed Termux package repositories.\n'
    pkg install -y "${packages[@]}" </dev/null
  fi
  command -v node >/dev/null 2>&1 && node_supported || fail 'Node >=22.13.0 is required.'
  command -v npm >/dev/null 2>&1 || fail 'npm is required (pkg install npm).'
  command -v git >/dev/null 2>&1 || fail 'git is required (pkg install git).'
  NODE_BIN=$(command -v node)
  [[ "$NODE_BIN" == /* && -x "$NODE_BIN" ]] || fail 'node must resolve to an executable absolute path.'

  local parent resolved
  parent=$(dirname -- "$install_dir")
  mkdir -p -- "$parent"
  STAGING=$(mktemp -d "$parent/.termux-mcp-stage.XXXXXXXX")
  printf 'Fetching pinned application revision %.12s.\n' "$APP_REVISION"
  git_safe init --quiet --template= "$STAGING/app"
  git_safe -C "$STAGING/app" remote add origin "$REPOSITORY"
  git_safe -C "$STAGING/app" fetch --quiet --depth=1 origin "$APP_REVISION" </dev/null
  resolved=$(git_safe -C "$STAGING/app" rev-parse --verify 'FETCH_HEAD^{commit}')
  [[ "$resolved" == "$APP_REVISION" ]] || fail 'Fetched revision does not match the pinned application commit.'
  git_safe -C "$STAGING/app" checkout --quiet --detach "$APP_REVISION"

  printf 'Installing locked production dependencies (lifecycle scripts disabled; no compilation).\n'
  npm --prefix "$STAGING/app" ci --omit=dev --ignore-scripts --no-audit --no-fund \
    --registry=https://registry.npmjs.org/ </dev/null
  "$NODE_BIN" --check "$STAGING/app/index.js"
  "$NODE_BIN" --check "$STAGING/app/.llm_mcp.js"
  "$NODE_BIN" --check "$STAGING/app/src/mcptcl.js"

  # Keep secrets outside the checked-out app, so they cannot be added to its Git tree.
  "$NODE_BIN" - "$STAGING" "$REPOSITORY" "$APP_REVISION" <<'CONFIG'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const [root, repository, revision] = process.argv.slice(2);
const config = path.join(root, 'config');
fs.mkdirSync(config, { mode: 0o700 });
if ((fs.statSync(root).mode & 0o077) || (fs.statSync(config).mode & 0o077)) {
  throw new Error('Installation filesystem must enforce private directory permissions');
}
const tokenPath = path.join(config, 'token');
fs.writeFileSync(tokenPath, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
if (fs.statSync(tokenPath).mode & 0o077) throw new Error('Private token permissions could not be enforced');
const servers = { servers: { termux: {
  url: 'http://127.0.0.1:6218/sse',
  headers: { Authorization: 'Bearer ${MCP_AUTH_TOKEN}' },
} } };
fs.writeFileSync(path.join(config, 'servers.json'), JSON.stringify(servers, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
fs.writeFileSync(path.join(root, 'installation.json'), JSON.stringify({ repository, revision, port: 6218 }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
CONFIG
  write_launcher "$STAGING/start" 'index.js' server
  write_launcher "$STAGING/client" '.llm_mcp.js' client
  write_launcher "$STAGING/mcptcl" 'src/mcptcl.js' admin

  if (( want_link == 1 )); then
    ln -s -- "$install_dir/mcptcl" "$LINK_PATH"
    LINK_CREATED=1
  fi
  # Same-filesystem rename; -n refuses a destination that appeared during setup.
  mv -T -n -- "$STAGING" "$install_dir"
  [[ ! -e "$STAGING" ]] || fail 'The installation destination appeared during setup; it was not replaced.'
  STAGING=''
  LINK_CREATED=0
  printf '\nInstalled Termux MCP at: %s\n' "$install_dir"
  if (( want_link == 1 )); then
    printf 'Global command: mcptcl\n'
  fi
  printf 'No background service was started and no shell/MCP client configuration was changed.\n'
  printf 'Start in the foreground:\n  %q\n' "$install_dir/start"
  printf 'From another Termux session, list tools:\n  %q list\n' "$install_dir/client"
  printf 'Manage this installation:\n  %q upgrade\n  %q install /absolute/new/directory\n' "$install_dir/mcptcl" "$install_dir/mcptcl"
}

main "$@"
