const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { createFileHandler } = require('../src/files');
const { connectServer } = require('../src/client-connection');
const { temporaryDirectory } = require('./helpers');

async function listener(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port + '/mcp';
}

async function readPacket(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return JSON.parse(body);
}

function initialize(id) {
  return { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } } };
}

function json(res, value) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)); }

test('SSE endpoint discovery is bounded even before an initialize request can be sent', async t => {
  const url = await listener(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders(); });
  const start = Date.now();
  await assert.rejects(connectServer({ url, transport: 'sse', connectTimeoutMs: 150 }), /timed out/);
  assert.ok(Date.now() - start < 2000);
});

test('HTTP client resolves the matching SSE event before the response reaches EOF', async t => {
  const url = await listener(t, async (req, res) => {
    if (req.method === 'GET') { res.writeHead(405).end(); return; }
    const packet = await readPacket(req);
    if (packet.method === 'initialize') { json(res, initialize(packet.id)); return; }
    if (packet.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: packet.id, result: { content: [{ type: 'text', text: 'before EOF' }] } }) + '\n\n');
    // Deliberately keep the response open. A res.text()-based client hangs here.
  });
  const connection = await connectServer({ url, timeoutMs: 500 });
  t.after(() => connection.close());
  const result = await connection.callTool('fixture', {});
  assert.equal(result.content[0].text, 'before EOF');
});

test('tool pagination is exhausted and repeated cursors fail instead of looping', async t => {
  let repeat = false;
  const url = await listener(t, async (req, res) => {
    if (req.method === 'GET') { res.writeHead(405).end(); return; }
    const packet = await readPacket(req);
    if (packet.method === 'initialize') { json(res, initialize(packet.id)); return; }
    if (packet.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
    const second = Boolean(packet.params?.cursor);
    json(res, { jsonrpc: '2.0', id: packet.id, result: { tools: [{ name: second ? 'second' : 'first', inputSchema: { type: 'object' } }], ...(!second || repeat ? { nextCursor: 'page-2' } : {}) } });
  });
  const connection = await connectServer({ url });
  t.after(() => connection.close());
  assert.deepEqual((await connection.listTools()).map(tool => tool.name), ['first', 'second']);
  repeat = true;
  await assert.rejects(connection.listTools(), /cursor repeated/);
});

test('HTTP redirects do not forward credentials or RPC bodies to another origin', async t => {
  let forwarded = 0;
  const destination = await listener(t, (req, res) => { forwarded += 1; res.writeHead(500).end(); });
  const url = await listener(t, (req, res) => { res.writeHead(307, { location: destination }).end(); });
  await assert.rejects(connectServer({ url, headers: { Authorization: 'Bearer fixture-not-a-real-credential' } }));
  assert.equal(forwarded, 0);
});

test('file lifecycle covers empty content, copy, move, append, info, chmod and delete', async t => {
  const directory = await temporaryDirectory(t);
  const file = createFileHandler({ base: directory });
  await file({ action: 'create_dir', target: 'nested' });
  await file({ action: 'create_file', target: 'nested/empty', content: '' });
  await file({ action: 'append', target: 'nested/empty', content: 'one\ntwo' });
  await file({ action: 'copy', target: 'nested/empty', dest: 'copy' });
  await file({ action: 'move', target: 'copy', dest: 'moved' });
  await file({ action: 'chmod', target: 'moved', mode: '640' });
  assert.equal(JSON.parse(await file({ action: 'info', target: 'moved' })).mode, '640');
  assert.equal(await file({ action: 'extract_lines', target: 'moved', searchPattern: 'two' }), 'two');
  await file({ action: 'replace', target: 'moved', searchPattern: 'two', replaceWith: '' });
  assert.equal(await fs.readFile(path.join(directory, 'moved'), 'utf8'), 'one\n');
  await file({ action: 'delete', target: 'nested' });
  await assert.rejects(fs.stat(path.join(directory, 'nested')), { code: 'ENOENT' });
});

test('replacement expansion and retained head/tail buffers fail within configured budgets', async t => {
  const directory = await temporaryDirectory(t);
  const target = path.join(directory, 'sample');
  await fs.writeFile(target, 'x'.repeat(32));
  const file = createFileHandler({ base: directory, limits: { maxBytes: 64 } });
  await assert.rejects(file({ action: 'replace', target: 'sample', searchPattern: 'x', replaceWith: 'y'.repeat(64) }), /expansion/);
  assert.equal(await fs.readFile(target, 'utf8'), 'x'.repeat(32));
  await fs.writeFile(target, '12345678901234567890\n'.repeat(5));
  await assert.rejects(file({ action: 'head', target: 'sample', lines: 4 }), /Output limit/);
  await assert.rejects(file({ action: 'tail', target: 'sample', lines: 4 }), /Output limit/);
});

test('concurrent replacements in separate sessions do not lose updates, including aliases', async t => {
  const directory = await temporaryDirectory(t);
  const target = path.join(directory, 'sample');
  await fs.writeFile(target, 'cat dog');
  await fs.symlink(target, path.join(directory, 'alias'));
  const first = createFileHandler({ base: directory });
  const second = createFileHandler({ base: directory });
  await Promise.all([
    first({ action: 'replace', target: 'sample', searchPattern: 'cat', replaceWith: 'cow' }),
    second({ action: 'replace', target: 'alias', searchPattern: 'dog', replaceWith: 'fox' }),
  ]);
  assert.equal(await fs.readFile(target, 'utf8'), 'cow fox');
  assert.equal((await fs.lstat(path.join(directory, 'alias'))).isSymbolicLink(), true);
});
