# Running and verifying Termux MCP

## Runtime and installation

Use Node.js **22.13.0 or newer**. Keep the repository together: the three root
entrypoints now delegate to `src/`; `.llm_mcp.js` is no longer a standalone,
zero-dependency script. Install the committed dependency graph without lifecycle
scripts:

```sh
npm ci --ignore-scripts
```

The app and MCP implementation version numbers have not changed. Dependency
versions are pinned, and `package-lock.json` includes the security fixes.

## Management CLI

The default installation (`$HOME/termux-mcp`) links `mcptcl` into
`$PREFIX/bin`. A custom `TERMUX_MCP_INSTALL_DIR` does not touch the global
command; use `<directory>/mcptcl` instead.

```sh
mcptcl --help
mcptcl install "$HOME/mcp-work" work
mcptcl setup work
mcptcl uninstall work
mcptcl upgrade
```

- `install <absolute-path> [name]` copies the local application and its
  dependencies offline. It creates private launchers, a new token, and a new
  policy that starts with no grants and Shizuku off. It does not copy client
  secrets, policy rules, or aliases from the source. The target must not exist
  or be nested with the source. The optional name is scoped to the current
  manager, not `$PREFIX/bin`. Both installations use the same port by default;
  stop one before starting the other.
- `setup <absolute-path-or-name>` checks Node and the local dependencies and
  fills missing launchers and configuration. It neither overwrites existing
  settings nor installs packages or starts the listener. Use an absolute path
  for an existing installation with no alias.
- `uninstall <absolute-path-or-name>` requires a copy registered by the current
  manager. Stop its foreground `start` first. It checks the installation ID and
  fingerprints before deleting exact owned entries, and removes the alias.
  Unrelated files at the root are kept; additions or changes inside `app/` or
  extra entries in `config/` make it refuse to uninstall. It never follows
  symlinks into another installation or removes the running manager itself.
- `upgrade` fetches the pinned application snapshot advertised by the recorded
  repository. It preserves the token, policy, client configuration and alias
  state. Stop `start` before upgrading, especially when moving from a release
  that exposed the legacy `shell` tool. A failed verification leaves the current
  installation in place. A successful upgrade prints the private rollback
  directory; keep it until the restarted service is verified. Rollback copies
  contain the saved private configuration; do not share or publish them.

### Shizuku

Use an official Shizuku App export you have **already imported into Termux**.
Place `rish` and `rish_shizuku.dex` together in a real Termux-private directory
(mode `700`, without whitespace, glob characters or symlinks). The DEX must
already be read-only (such as `400`). Verify the files came from your official
Shizuku app before registering them:

```sh
mcptcl shizuku-setup "$HOME/shizuku"
mcptcl shizuku on
mcptcl shizuku off
```

`shizuku-setup` records the existing directory and SHA-256 fingerprints. These
fingerprints detect later changes; they do not verify an official signature.
The command does not execute, import or change those files; it always leaves
Shizuku routing off. `on` verifies the authorized Android ADB shell UID (`2000`), so
Shizuku must be running in ADB mode with Termux authorized. A changed export
must be verified and registered again. `off` stops using Shizuku for subsequent
requests; it does not revoke the Android app's existing authorization.

Only ACL-authorized `info`, `list`, and `read_file` can fall back to Shizuku
when the Termux UID encounters a permission error. The bridge is limited to
canonical shared-storage paths under `/storage/emulated/0` and file paths
under `/data/local/tmp`. It never grants an arbitrary shell or allows writes.
It still rejects symlinks and unauthorized paths, and filters denied listing
entries. Actual Android permissions and version-specific restrictions still
apply; successful Linux fixture tests do not certify device behavior.

### Logging

`mcptcl log error|warn|debug|off` updates the current installation immediately.
The default is `warn`. Logs are JSON lines on `stderr` with UTC timestamps and
fixed event names. They exclude tokens, headers, request arguments, paths,
file contents and subprocess output. `off` disables these events, not CLI
failure messages or MCP error replies.

## Required authentication (migration)

Both `/sse` and `/messages` now require `Authorization: Bearer <token>`. The server
refuses to start without `MCP_AUTH_TOKEN` containing at least 32 printable,
non-whitespace ASCII characters. Generate a random token without printing it:

```sh
export MCP_AUTH_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
node index.js
```

Reuse the **same** secret in server and client environments. Store it in your
private service configuration if persistence is needed; never put its value in
Git, command-line arguments, logs, or the server URL. Do not regenerate it on
every client invocation.

The production listener remains `127.0.0.1:6218`. `MCP_PORT` can override the
port; `srv-debug.js` defaults to 3001 but uses exactly the same secure server.
Host validation always restricts access to localhost names. Requests without an
Origin header (normal CLI clients) are accepted; browser Origins must match the
listener or an exact, comma-separated `MCP_ALLOWED_ORIGINS` entry. This does not
enable permissive CORS or remove the authentication requirement.

Merge the following server into the client's configuration. Only the environment
placeholder belongs in JSON:

```json
{
  "servers": {
    "termux": {
      "url": "http://127.0.0.1:6218/sse",
      "headers": {
        "Authorization": "Bearer ${MCP_AUTH_TOKEN}"
      }
    }
  }
}
```

The CLI reads `MCP_SERVERS_FILE`, or `~/.mcp_servers.json` by default. It also
accepts the `mcpServers` wrapper. Missing files are distinguished from malformed
JSON and invalid settings. Missing environment placeholders are errors.

## Client compatibility

The client uses official SDK transports for stdio, Streamable HTTP, and legacy
HTTP+SSE. `transport` can be `auto` (default), `http`, or `sse`. Auto mode falls
back from HTTP to SSE only on 404/405 during connection setup. Discovery and
execution reuse the same initialized session. HTTP sessions are explicitly
terminated on close where supported.

With an installed service running, use its `client` launcher to read the private
client configuration. For example, after granting read access to the target:

```sh
"$HOME/termux-mcp/client" list
"$HOME/termux-mcp/client" call 'termux::file' '{"action":"info","target":"reference"}'
```

Listed function names are stable, server-qualified, and limited to 64 characters.
Those names can be passed back to `call`. A bare tool name still works when
unambiguous; duplicates are rejected before execution. A failed or uncertain tool
call is **never** retried against another server. `isError` produces exit code 1.
Transport diagnostics do not print arbitrary upstream bodies or auth headers.

Default client request timeout is 330 seconds (longer than the 300-second archive
operation deadline); `timeoutMs` can override it. `connectTimeoutMs` defaults to
15 seconds and also bounds SSE endpoint discovery, before RPC timeouts begin.

## Managed path permissions

An installed `start` exposes the scoped `file` tool, not `shell` or
`check_environment`. It denies access until the local administrator adds grants:

```sh
mcptcl chmod 600 /storage/emulated/0/Download/Termux
mcptcl chmod 400 /storage/emulated/0/Download/Termux/reference
mcptcl chmod 000 /storage/emulated/0/Download/Termux/private
```

`000` denies, `400` allows reads, and `600` allows reads and writes. The most
specific matching path wins; an explicit child grant can override a denied
parent. Rules apply to new requests, including on already-connected sessions,
and do not run the operating-system `chmod`. Relative `mcptcl chmod` paths are
relative to the administrator's working directory. Relative paths in MCP tool
calls start at `/storage/emulated/0/Download/Termux/`. Use actual filesystem paths
with exact capitalization, not symlink aliases such as `/sdcard`. Managed access
requires verifiable directory-entry names, so it may refuse an entry in an
unlistable directory or one beyond the directory scan limit. System pseudo-filesystems,
installation directories, Shizuku files, links, and special files are excluded.
The service does not recurse when deleting or copying a directory and does not
expose archive operations or OS `chmod` in managed mode. A parent directory must
already exist before creating a file or subdirectory.

## File and command behavior

- A direct source-checkout server without an installation root retains the
  authenticated legacy tools for local development. It is **not sandboxed**;
  its `shell` has the Termux user's permissions. Use the installed `start`
  launcher for path enforcement.
- In legacy development mode only, `shell` returns stdout, stderr, exit code,
  signal, timeout, cancellation, and output-limit state. Timeout/cancellation
  kills the owned POSIX process group but does not contain processes that escape
  it. Errors are MCP `isError` results, not `(ok)`.
- `replace` requires both `searchPattern` and `replaceWith`; an empty replacement
  is valid. Plain replacements preserve `$` literally; regex mode supports native
  JavaScript replacement syntax. The result reports match count.
- Rewrites use a same-directory temporary file and atomic rename; existing
  permission bits are preserved. Replacement refuses a changed file snapshot.
  In legacy mode, other hard links continue to reference their old inode; managed
  mode refuses multiply-linked files. Mutations of the same canonical path are
  serialized across MCP sessions; unrelated paths remain concurrent. Directory
  trees and external shell writers are not transactionally locked.
- `head`/`tail` treat a terminating newline correctly and accept zero lines.
  `wc` counts LF characters, like POSIX `wc -l`.
- `find` uses full basename glob matching and skips symlinks, including loops.
  `list` hides symlinks in managed mode; only legacy mode reports dangling links.
- In legacy development mode only, `extract` without `dest` extracts beside the
  archive; explicit destinations are created. Archive input is trusted; this
  interface does not sandbox archive extraction.
- Defaults: 8 MiB file/text/output limit, 64 MiB streaming scan limit, 10,000
  directory entries/search matches, traversal depth 64. There is no silent
  truncation. Regex work runs in a bounded worker with a two-second deadline;
  replacement expansion is conservatively preflighted before allocation.
- The HTTP service caps simultaneous sessions at 64. SIGINT/SIGTERM closes sessions
  and aborts in-flight SDK handlers.

## Verification (no build output)

```sh
npm run check
npm audit --audit-level=low
```

From another Termux session, verify the running installed service without
printing its token (replace the path for a custom installation):

```sh
(
  set +x
  install_root="$HOME/termux-mcp"
  IFS= read -r MCP_AUTH_TOKEN < "$install_root/config/token" || exit 1
  MCP_AUTH_TOKEN="$MCP_AUTH_TOKEN" MCP_URL=http://127.0.0.1:6218/sse MCP_EXPECT_MANAGED=1 \
    bash "$install_root/app/test-mcp-bash.sh"
)
```

`check` runs ESLint, Bash syntax checks, `tsc --noEmit` for JavaScript type checking,
and Node's regression tests. It does not emit application binaries or generated
JavaScript. Tests cover real local SSE/HTTP sessions and harmless subprocesses;
they are not a substitute for Termux-device verification of Shizuku. The managed
smoke test verifies that only `file` is advertised, direct `shell` requests fail,
and a protected path is denied. It closes the session and returns PASS/FAIL.
For the source-checkout development server, use the same token as the listener
and omit `MCP_EXPECT_MANAGED=1` to check the legacy shell behavior instead.
