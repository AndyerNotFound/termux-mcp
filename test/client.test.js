const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { main, publicToolName } = require('../src/cli');
const { sanitizeSchema } = require('../src/client-schema');
const { loadServers, expandEnv } = require('../src/client-config');
const { connectServer } = require('../src/client-connection');
const { temporaryDirectory, sink } = require('./helpers');

const tool = { name: 'shared_tool', inputSchema: { type: 'object' } };
function mockConnection(calls, { fail = false, isError = false } = {}) {
  return { listTools: async () => [tool], callTool: async name => { calls.push(name); if (fail) throw new Error('outcome unknown'); return { isError, content: [{ type: 'text', text: 'result' }] }; }, close: async () => { calls.push('close'); } };
}

test('schema cleaning preserves referenced type definitions and property names', () => {
  const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { kind: { $ref: '#/$defs/Kind' } }, $defs: { Kind: { type: 'string', enum: ['a', 'b'] } } };
  const result = sanitizeSchema(schema);
  assert.equal(result.properties.kind.$ref, '#/$defs/Kind');
  assert.deepEqual(result.$defs.Kind.enum, ['a', 'b']);
  assert.equal(result.$schema, undefined);
  const reserved = sanitizeSchema({ type: 'object', $id: 'https://example.invalid/schema', properties: { $id: { type: 'string' }, $schema: { type: 'boolean' } } });
  assert.equal(reserved.$id, 'https://example.invalid/schema');
  assert.deepEqual(Object.keys(reserved.properties), ['$id', '$schema']);
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
});

test('ambiguous bare tool names fail before any operation runs', async () => {
  const calls = [];
  const connect = async () => mockConnection(calls);
  await assert.rejects(main(['call', 'shared_tool'], { servers: { first: {}, second: {} }, connect, output: sink() }), /Ambiguous/);
  assert.deepEqual(calls, ['close', 'close']);
});

test('failed operation is never retried against another server', async () => {
  const calls = [];
  let connections = 0;
  const connect = async () => { connections += 1; return mockConnection(calls, { fail: true }); };
  await assert.rejects(main(['call', 'first::shared_tool'], { servers: { first: {}, second: {} }, connect, output: sink() }), /no automatic retry/);
  assert.equal(connections, 1);
  assert.deepEqual(calls, ['shared_tool', 'close']);
});

test('discovery and call reuse one connection, and isError returns exit code 1', async () => {
  const calls = [];
  let connections = 0;
  const connect = async () => { connections += 1; return mockConnection(calls, { isError: true }); };
  const output = sink();
  const code = await main(['call', 'shared_tool', '{}'], { servers: { first: {} }, connect, output });
  assert.equal(code, 1);
  assert.equal(connections, 1);
  assert.deepEqual(calls, ['shared_tool', 'close']);
  assert.deepEqual(output.stdout, ['result']);
});

test('listed names are stable, qualified, bounded and route back to the right server', async () => {
  const calls = [];
  const servers = { 'first server': {}, second: {} };
  const connect = async () => mockConnection(calls);
  const output = sink();
  assert.equal(await main(['list'], { servers, connect, output }), 0);
  const listed = JSON.parse(output.stdout[0]);
  assert.notEqual(listed[0].function.name, listed[1].function.name);
  assert.match(listed[0].function.name, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(publicToolName('first server', tool.name), listed[0].function.name);
  assert.equal(await main(['call', listed[1].function.name], { servers, connect, output: sink() }), 0);
  assert.equal(calls.filter(value => value === 'shared_tool').length, 1);
});

test('partial discovery fails safely and diagnostics never echo upstream credentials', async () => {
  const output = sink();
  const calls = [];
  const servers = { first: { fail: true }, second: {} };
  const connect = async config => { if (config.fail) throw new Error('fixture credential must not leak'); return mockConnection(calls); };
  await assert.rejects(main(['call', 'shared_tool'], { servers, connect, output }), /discovery incomplete/);
  assert.doesNotMatch(output.stderr.join('\n'), /fixture credential/);
  assert.deepEqual(calls, ['close']);
});

test('malformed JSON arguments cannot open a connection', async () => {
  let opened = false;
  await assert.rejects(main(['call', 'shell', '{bad'], { servers: { local: {} }, connect: async () => { opened = true; }, output: sink() }), /JSON/);
  assert.equal(opened, false);
});

test('configuration parse errors are distinguished from missing files', async t => {
  const directory = await temporaryDirectory(t);
  const config = path.join(directory, 'servers.json');
  assert.deepEqual(await loadServers(config), {});
  await fs.writeFile(config, '{broken');
  await assert.rejects(loadServers(config), /invalid JSON/);
  await fs.writeFile(config, JSON.stringify({ servers: { local: { url: 'http://127.0.0.1:6218/sse' } } }));
  assert.equal((await loadServers(config)).local.transport, 'auto');
  assert.throws(() => expandEnv('${MISSING}', {}), /Missing environment variable/);
});

test('stdio startup failure returns promptly without a 90-second timer leak', async () => {
  const start = Date.now();
  await assert.rejects(connectServer({ command: process.execPath, args: ['-e', 'process.exit(3)'] }));
  assert.ok(Date.now() - start < 3000);
});
