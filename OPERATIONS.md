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
mcptcl upgrade
mcptcl install /absolute/new/directory
```

`upgrade` reads `installation.json`, downloads `install.sh` from the recorded
repository's `main`, checks that the script declares the same repository, and
compares its pinned `APP_REVISION` with the installed revision. A newer
snapshot is installed into a private sibling directory; the existing `config/`
(token and client settings) then replaces the new one, the new tree is
verified, and only then are the directories swapped. A failed download,
install or verification leaves the current tree in place; the previous tree is
removed only after a successful swap. Restart the `start` session afterwards.

`install` copies the current `app/`, launchers, `config/` and
`installation.json` to a new directory without network access. It refuses
relative paths, existing destinations, and paths nested with the current
installation. Modes stay at 700/600, and the copy shares the source token.
Copies have no global command; manage them with `<directory>/mcptcl`.

Both commands refuse a source whose `installation.json` or `config/` is
readable by group or others.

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

```sh
node .llm_mcp.js list
node .llm_mcp.js call 'termux::shell' '{"command":"printf hello"}'
```

Listed function names are stable, server-qualified, and limited to 64 characters.
Those names can be passed back to `call`. A bare tool name still works when
unambiguous; duplicates are rejected before execution. A failed or uncertain tool
call is **never** retried against another server. `isError` produces exit code 1.
Transport diagnostics do not print arbitrary upstream bodies or auth headers.

Default client request timeout is 330 seconds (longer than the 300-second archive
operation deadline); `timeoutMs` can override it. `connectTimeoutMs` defaults to
15 seconds and also bounds SSE endpoint discovery, before RPC timeouts begin.

## File and command behavior

- Tool names and file action names remain unchanged.
- Absolute paths remain allowed; `BASE` is only the relative-path start, **not a
  filesystem sandbox**. An authenticated Shell client has the Termux user's
  permissions. Authentication does not protect against an authorized destructive
  command or prompt injection in the client.
- Shell results retain stdout, stderr, exit code, signal, timeout, cancellation,
  and output-limit state. Errors are MCP `isError` results, not `(ok)`.
- Timeout/cancellation kills the owned POSIX process group, including ordinary
  shell descendants. A process deliberately escaping that group is not contained;
  this is not an OS-level process sandbox.
- `replace` requires both `searchPattern` and `replaceWith`; an empty replacement
  is valid. Plain replacements preserve `$` literally; regex mode supports native
  JavaScript replacement syntax. The result reports match count.
- Rewrites use a same-directory temporary file and atomic rename; existing
  permission bits are preserved. Replacement refuses a changed file snapshot.
  Atomic rename replaces the directory entry, so existing hard links continue to
  reference their old inode. Mutations of the same canonical path are serialized
  across MCP sessions; unrelated paths remain concurrent. Directory trees and
  external Shell writers are not transactionally locked.
- `head`/`tail` treat a terminating newline correctly and accept zero lines.
  `wc` counts LF characters, like POSIX `wc -l`.
- `find` uses full basename glob matching and skips symlinks, including loops.
  `list` reports dangling symlinks rather than failing the entire listing.
- `extract` without `dest` extracts beside the archive, not into the server's
  working directory. Explicit destinations are created. Archive input is trusted;
  this interface does not sandbox archive extraction.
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
# Against a running server, with the same MCP_AUTH_TOKEN:
bash test-mcp-bash.sh
```

`check` runs ESLint, Bash syntax checks, `tsc --noEmit` for JavaScript type checking,
and Node's regression tests. It does not emit application binaries or generated
JavaScript. Tests cover real local SSE/HTTP sessions and harmless subprocesses;
they are not a substitute for Termux-device verification. The smoke script uses
the shared SDK client, asserts the tool result, closes the session in `finally`,
and returns an explicit PASS/FAIL status.
