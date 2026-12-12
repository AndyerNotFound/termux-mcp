const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const { hostHeaderValidation } = require('@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const { createServer } = require('./tools');
const { readSecurity } = require('./security-config');
const { logEvent } = require('./logging');

function validateToken(token) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{32,}$/.test(token)) {
    throw new Error('MCP_AUTH_TOKEN must contain at least 32 printable non-whitespace ASCII characters');
  }
  return token;
}

function createApplication({ token, allowedOrigins = [], maxSessions = 64, toolOptions = {} }) {
  validateToken(token);
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) throw new Error('Invalid session limit');
  const origins = new Set(allowedOrigins.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) throw new Error('Invalid allowed Origin');
    return value;
  }));
  const tokenDigest = crypto.createHash('sha256').update('Bearer ' + token).digest();
  const app = express();
  const sessions = new Map();
  let closing = false;
  app.disable('x-powered-by');
  app.use(hostHeaderValidation(['127.0.0.1', 'localhost', '[::1]', '::1']));
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const port = req.socket.localPort;
    const localOrigins = ['http://127.0.0.1:' + port, 'http://localhost:' + port, 'http://[::1]:' + port];
    if (origin && !origins.has(origin) && !localOrigins.includes(origin)) {
      res.status(403).send('Origin not allowed');
      return;
    }
    const authorization = req.headers.authorization || '';
    const digest = crypto.createHash('sha256').update(authorization).digest();
    if (!crypto.timingSafeEqual(digest, tokenDigest)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="termux-mcp"');
      res.status(401).send('Authentication required');
      return;
    }
    if (closing) { res.status(503).send('Server is closing'); return; }
    next();
  });

  app.get('/sse', async (req, res) => {
    if (sessions.size >= maxSessions) { res.status(503).send('Session limit reached'); return; }
    const transport = new SSEServerTransport('/messages', res);
    const server = createServer(toolOptions);
    sessions.set(transport.sessionId, { transport, server });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sessions.delete(transport.sessionId);
      void server.close().catch(() => {});
    };
    res.once('close', cleanup);
    try {
      await server.connect(transport);
      if (res.destroyed) cleanup();
    } catch {
      cleanup();
      if (!res.headersSent) res.status(500).send('Connection failed');
      else res.end();
    }
  });

  app.post('/messages', async (req, res) => {
    const id = req.query.sessionId;
    const session = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!session) { res.status(404).send('Session not found'); return; }
    try { await session.transport.handlePostMessage(req, res); }
    catch {
      if (!res.headersSent) res.status(500).send('Message handling failed');
      else res.end();
    }
  });

  async function closeSessions() {
    closing = true;
    await Promise.allSettled([...sessions.values()].map(session => session.server.close()));
    sessions.clear();
  }
  return { app, sessions, closeSessions };
}

/** @param {{token: string, port?: number, allowedOrigins?: string[], maxSessions?: number, toolOptions?: Parameters<typeof createServer>[0]}} options */
async function startHttpServer({ port = 6218, ...options }) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid MCP_PORT');
  const application = createApplication(options);
  const managedRoot = options.toolOptions?.managedRoot;
  if (managedRoot !== undefined) await readSecurity(managedRoot);
  const httpServer = await new Promise((resolve, reject) => {
    const listener = application.app.listen(port, '127.0.0.1');
    listener.once('error', reject);
    listener.once('listening', () => resolve(listener));
  });
  const address = httpServer.address();
  let closePromise;
  function close() {
    closePromise ??= (async () => {
      await application.closeSessions();
      await new Promise((resolve, reject) => {
        httpServer.close(error => error ? reject(error) : resolve());
        httpServer.closeAllConnections();
      });
    })();
    return closePromise;
  }
  return { ...application, httpServer, url: 'http://127.0.0.1:' + address.port + '/sse', close };
}

async function launch({ defaultPort = 6218 } = {}) {
  // Infer the installation for pre-existing start launchers as well. Direct
  // source checkout entrypoints retain their explicitly authenticated legacy API.
  const app = path.resolve(__dirname, '..');
  const managedRoot = path.basename(app) === 'app' ? path.dirname(app) : process.env.TERMUX_MCP_ROOT;
  const running = await startHttpServer({
    token: process.env.MCP_AUTH_TOKEN,
    port: Number(process.env.MCP_PORT ?? defaultPort),
    allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
    toolOptions: { managedRoot },
  });
  async function serviceLog(event) {
    if (managedRoot === undefined) return;
    const { logLevel } = await readSecurity(managedRoot).catch(() => ({ logLevel: 'warn' }));
    logEvent(logLevel, event);
  }
  if (managedRoot === undefined) console.error('Termux MCP listening at ' + running.url + ' (Bearer authentication required)');
  else await serviceLog('started');
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    try { await running.close(); await serviceLog('stopped'); }
    catch {
      if (managedRoot === undefined) console.error('Failed to close Termux MCP cleanly');
      else await serviceLog('shutdown_error');
      process.exitCode = 1;
    }
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return running;
}

module.exports = { createApplication, startHttpServer, launch, validateToken };
