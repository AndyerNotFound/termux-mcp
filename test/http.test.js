const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { randomUUID } = require('node:crypto');
const { startHttpServer, createApplication } = require('../src/http');
const { createServer } = require('../src/tools');
const { connectServer } = require('../src/client-connection');
const { temporaryDirectory, testToken, runProcess } = require('./helpers');

async function runningServer(t, extra = {}) {
  const token = testToken();
  const running = await startHttpServer({ token, port: 0, ...extra });
  t.after(() => running.close());
  return { ...running, token, config: { url: running.url, headers: { Authorization: 'Bearer ' + token } } };
}

async function eventually(predicate) {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(predicate());
}

test('server refuses missing/short auth tokens before binding a port', () => {
  for (const token of [undefined, '', 'short', 'a'.repeat(32) + '\n']) {
    assert.throws(() => createApplication({ token }), /MCP_AUTH_TOKEN/);
  }
});

test('GET and POST require auth and reject hostile Host and Origin headers', async t => {
  const running = await runningServer(t);
  let response = await fetch(running.url);
  assert.equal(response.status, 401);
  response = await fetch(running.url.replace('/sse', '/messages'), { method: 'POST' });
  assert.equal(response.status, 401);
  response = await fetch(running.url, { headers: { Authorization: 'Bearer ' + running.token, Origin: 'https://evil.invalid' } });
  assert.equal(response.status, 403);
  const status = await new Promise((resolve, reject) => {
    const req = http.get(running.url, { headers: { Host: 'evil.invalid', Authorization: 'Bearer ' + running.token } }, res => { res.resume(); resolve(res.statusCode); });
    req.once('error', reject);
  });
  assert.equal(status, 403);
  assert.equal(running.sessions.size, 0);
});

test('SDK auto-fallback connects to legacy SSE with auth and supports concurrent isolated sessions', async t => {
  const running = await runningServer(t);
  const first = await connectServer(running.config);
  const second = await connectServer(running.config);
  t.after(() => Promise.all([first.close(), second.close()]));
  assert.equal(running.sessions.size, 2);
  const [one, two] = await Promise.all([
    first.callTool('shell', { command: 'printf one' }),
    second.callTool('shell', { command: 'printf two' }),
  ]);
  assert.equal(one.content[0].text, 'one');
  assert.equal(two.content[0].text, 'two');
  const failed = await first.callTool('shell', { command: 'exit 7' });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.code, 7);
  await first.close();
  await second.close();
  await eventually(() => running.sessions.size === 0);
});

test('session cap and malformed session IDs fail without prototype lookups', async t => {
  const running = await runningServer(t, { maxSessions: 1 });
  const connection = await connectServer(running.config);
  t.after(() => connection.close());
  const response = await fetch(running.url, { headers: { Authorization: 'Bearer ' + running.token } });
  assert.equal(response.status, 503);
  const bad = await fetch(running.url.replace('/sse', '/messages?sessionId=__proto__'), { method: 'POST', headers: { Authorization: 'Bearer ' + running.token } });
  assert.equal(bad.status, 404);
});

test('file errors and invalid arguments retain error status over real MCP transport', async t => {
  const directory = await temporaryDirectory(t);
  const running = await runningServer(t, { toolOptions: { base: directory } });
  const connection = await connectServer(running.config);
  t.after(() => connection.close());
  await fs.writeFile(path.join(directory, 'sample'), 'cat');
  const result = await connection.callTool('file', { action: 'replace', target: 'sample', searchPattern: 'cat' });
  assert.equal(result.isError, true);
  assert.equal(await fs.readFile(path.join(directory, 'sample'), 'utf8'), 'cat');
});

test('real CLI and smoke script propagate success and failure and close sessions', async t => {
  const directory = await temporaryDirectory(t);
  const running = await runningServer(t);
  const config = path.join(directory, 'servers.json');
  await fs.writeFile(config, JSON.stringify({ servers: { local: { url: running.url, headers: { Authorization: 'Bearer ${MCP_AUTH_TOKEN}' } } } }));
  const env = { ...process.env, MCP_AUTH_TOKEN: running.token, MCP_URL: running.url, MCP_SERVERS_FILE: config };
  const ok = await runProcess(process.execPath, ['.llm_mcp.js', 'call', 'local::shell', '{"command":"printf cli_ok"}'], { env });
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /cli_ok/);
  const fail = await runProcess(process.execPath, ['.llm_mcp.js', 'call', 'local::shell', '{"command":"exit 7"}'], { env });
  assert.equal(fail.code, 1);
  const smoke = await runProcess('bash', ['test-mcp-bash.sh'], { env });
  assert.equal(smoke.code, 0, smoke.stderr);
  assert.match(smoke.stdout, /PASS:/);
  const wrongMode = await runProcess('bash', ['test-mcp-bash.sh'], { env: { ...env, MCP_EXPECT_MANAGED: '1' } });
  assert.equal(wrongMode.code, 1);
  assert.match(wrongMode.stderr, /FAIL:/);
  const denied = await runProcess('bash', ['test-mcp-bash.sh'], { env: { ...env, MCP_AUTH_TOKEN: testToken() } });
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /FAIL:/);
  await eventually(() => running.sessions.size === 0);
});

test('managed smoke verifies only file is advertised, checks denials and closes its SSE session', async t => {
  const root = await fs.realpath(await temporaryDirectory(t));
  await fs.mkdir(path.join(root, 'config'), { mode: 0o700 });
  const running = await runningServer(t, { toolOptions: { managedRoot: root } });
  const result = await runProcess('bash', ['test-mcp-bash.sh'], { env: {
    ...process.env, MCP_AUTH_TOKEN: running.token, MCP_URL: running.url, MCP_EXPECT_MANAGED: '1',
  } });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /PASS: authenticated initialize, managed file tool and protected-path denial/);
  await eventually(() => running.sessions.size === 0);
});

test('SDK Streamable HTTP sends initialized Accept/protocol headers and DELETE cleanup', async t => {
  const token = testToken();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
  const server = createServer();
  await server.connect(transport);
  const packets = [];
  const listener = http.createServer(async (req, res) => {
    packets.push({ method: req.method, accept: req.headers.accept, version: req.headers['mcp-protocol-version'] });
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401).end(); return; }
    await transport.handleRequest(req, res);
  });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await server.close(); await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); }); });
  const connection = await connectServer({ url: 'http://127.0.0.1:' + listener.address().port + '/mcp', headers: { Authorization: 'Bearer ' + token } });
  const result = await connection.callTool('shell', { command: 'printf streamable_ok' });
  assert.equal(result.content[0].text, 'streamable_ok');
  await connection.close();
  const posts = packets.filter(packet => packet.method === 'POST');
  assert.ok(posts.length >= 3);
  assert.ok(posts.every(packet => packet.accept.includes('application/json') && packet.accept.includes('text/event-stream')));
  assert.ok(posts.slice(1).every(packet => packet.version));
  assert.ok(packets.some(packet => packet.method === 'DELETE'));
});
