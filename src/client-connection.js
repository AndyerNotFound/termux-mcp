const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { CallToolResultSchema } = require('@modelcontextprotocol/sdk/types.js');
const { expandEnv } = require('./client-config');

const CLIENT_TIMEOUT_MS = 330_000;
const CONNECT_TIMEOUT_MS = 15_000;

/** SDK transports handle initialization ordering, framing, cancellation and timers. */
async function connectServer(server) {
  const timeout = server.timeoutMs ?? CLIENT_TIMEOUT_MS;
  const connectTimeout = server.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const requestOptions = { timeout, maxTotalTimeout: timeout };
  const headers = Object.fromEntries(Object.entries(server.headers || {}).map(([key, value]) => [key, expandEnv(value)]));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  for (const [key, value] of Object.entries(server.env || {})) environment[key] = expandEnv(value);
  /** @type {import('@modelcontextprotocol/sdk/shared/transport.js').Transport} */
  let transport;
  /** @type {Client} */
  let client;
  let closing = false;

  async function open(kind) {
    const deadline = new AbortController();
    let initializing = true;
    client = new Client({ name: 'termux-llm', version: '1.0.0' }, { capabilities: {} });
    if (!server.url) {
      const stdio = new StdioClientTransport({ command: server.command, args: server.args || [], cwd: server.cwd, env: environment, stderr: 'pipe' });
      stdio.stderr?.on('data', () => {}); // Drain without leaking credentials into diagnostics.
      transport = stdio;
    } else {
      const url = new URL(server.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('MCP URL must be HTTP(S) without embedded credentials');
      /** @type {typeof fetch} */
      const fetchWithHeaders = (input, init = {}) => {
        const target = new URL(input instanceof Request ? input.url : input.toString());
        if (target.origin !== url.origin) throw new Error('Refusing cross-origin MCP request');
        const combined = new Headers(init.headers);
        for (const [key, value] of Object.entries(headers)) combined.set(key, value);
        const signals = [];
        if (init.signal) signals.push(init.signal);
        if (initializing) signals.push(deadline.signal);
        if (closing) signals.push(AbortSignal.timeout(5000));
        return fetch(input, { ...init, headers: combined, redirect: 'error', signal: signals.length ? AbortSignal.any(signals) : undefined });
      };
      transport = kind === 'sse'
        ? new SSEClientTransport(url, { requestInit: { headers }, fetch: fetchWithHeaders })
        : new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: fetchWithHeaders });
    }
    const timer = setTimeout(() => deadline.abort(new Error('MCP connection timed out')), connectTimeout);
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error('MCP connection timed out'));
      deadline.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // Transport.start() may wait for an SSE endpoint before SDK RPC timeouts start.
      await Promise.race([client.connect(transport, { timeout: connectTimeout, signal: deadline.signal }), aborted]);
    } finally {
      initializing = false;
      clearTimeout(timer);
      deadline.signal.removeEventListener('abort', onAbort);
    }
  }

  try {
    await open(server.transport === 'sse' ? 'sse' : 'http');
  } catch (error) {
    await client?.close().catch(() => {});
    // Only fall back during connection setup, never after a tool may have run.
    if (!server.url || server.transport === 'http' || server.transport === 'sse' || ![404, 405].includes(error.code)) throw error;
    try { await open('sse'); }
    catch (cause) { await client?.close().catch(() => {}); throw cause; }
  }

  async function listTools() {
    const tools = [];
    const cursors = new Set();
    let cursor;
    do {
      const result = await client.listTools(cursor ? { cursor } : {}, requestOptions);
      tools.push(...result.tools);
      if (tools.length > 10_000) throw new Error('Tool listing limit exceeded');
      cursor = result.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('Tool pagination cursor repeated');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return tools;
  }

  let closePromise;
  return {
    listTools,
    callTool: async (name, args) => CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, requestOptions)),
    close() {
      closePromise ??= (async () => {
        closing = true;
        try {
          if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) await transport.terminateSession();
        } finally { await client.close(); }
      })();
      return closePromise;
    },
  };
}

module.exports = { connectServer, CLIENT_TIMEOUT_MS, CONNECT_TIMEOUT_MS };
