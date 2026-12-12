const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { main } = require('../src/mcptcl');
const { createToolHandler } = require('../src/tools');
const { logEvent } = require('../src/logging');
const { setRule } = require('../src/security-config');
const { sink, temporaryDirectory } = require('./helpers');

test('logging thresholds accept only fixed events and format UTC', () => {
  const output = sink();
  logEvent('warn', 'request_ok', output);
  logEvent('off', 'configuration_error', output);
  logEvent('debug', 'arbitrary text', output);
  logEvent('error', 'access_denied', output);
  assert.deepEqual(output.stderr, []);
  logEvent('error', 'backend_error', output);
  logEvent('warn', 'access_denied', output);
  logEvent('debug', 'request_ok', output);
  const records = output.stderr.map(JSON.parse);
  assert.deepEqual(records.map(record => record.level), ['error', 'warn', 'debug']);
  for (const { time } of records) assert.equal(new Date(time).toISOString(), time);
});

test('mcptcl log changes queued MCP requests without logging input or output', async t => {
  const base = await fs.realpath(await temporaryDirectory(t));
  const root = path.join(base, 'install');
  const target = path.join(base, 'canary-path');
  await fs.mkdir(path.join(root, 'config'), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, 'content-canary');
  const out = sink();
  const logged = [];
  t.mock.method(console, 'error', record => logged.push(record));
  const call = createToolHandler({ managedRoot: root });
  const read = () => call('file', { action: 'read_file', target });
  await main(['log', 'off'], { root, output: out });
  assert.equal((await read()).isError, true);
  assert.deepEqual(logged, []);
  await main(['log', 'warn'], { root, output: out });
  assert.equal((await read()).isError, true);
  await setRule(root, '400', target);
  await main(['log', 'debug'], { root, output: out });
  assert.equal((await read()).content[0].text, 'content-canary');
  await assert.rejects(main(['log', 'verbose'], { root, output: out }), /日志级别/);
  assert.deepEqual(logged.map(line => JSON.parse(line).event), ['access_denied', 'request_ok']);
  assert.equal(logged.join('\n').includes('canary'), false);
});
