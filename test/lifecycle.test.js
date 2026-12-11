const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { startHttpServer } = require('../src/http');
const { connectServer } = require('../src/client-connection');
const { withFileLocks } = require('../src/file-lock');
const { temporaryDirectory, testToken, runProcess } = require('./helpers');

async function waitForFile(file) {
  for (let i = 0; i < 100; i += 1) {
    try { return await fs.readFile(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Fixture command did not start');
}

test('both service entrypoints refuse to start without a configured secret', async () => {
  const env = { ...process.env };
  delete env.MCP_AUTH_TOKEN;
  for (const entry of ['index.js', 'srv-debug.js']) {
    const result = await runProcess(process.execPath, [entry], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /MCP_AUTH_TOKEN/);
    assert.equal(result.stdout, '');
  }
  assert.equal(require('../index').launch, require('../srv-debug').launch);
});

test('explicit browser Origins are exact allowlist entries and still require authentication', async t => {
  const token = testToken();
  const running = await startHttpServer({ token, port: 0, allowedOrigins: ['https://client.example.invalid'] });
  t.after(() => running.close());
  const unauthorized = await fetch(running.url, { headers: { Origin: 'https://client.example.invalid' } });
  assert.equal(unauthorized.status, 401);
  const controller = new AbortController();
  const accepted = await fetch(running.url, { headers: { Origin: 'https://client.example.invalid', Authorization: 'Bearer ' + token }, signal: controller.signal });
  assert.equal(accepted.status, 200);
  controller.abort();
  const denied = await fetch(running.url, { headers: { Origin: 'https://client.example.invalid.evil.invalid', Authorization: 'Bearer ' + token } });
  assert.equal(denied.status, 403);
});

test('closing an SSE session aborts the associated running shell process group', async t => {
  const directory = await temporaryDirectory(t);
  const pidFile = path.join(directory, 'pid');
  const token = testToken();
  const running = await startHttpServer({ token, port: 0 });
  t.after(() => running.close());
  const connection = await connectServer({ url: running.url, headers: { Authorization: 'Bearer ' + token } });
  const pending = connection.callTool('shell', { command: 'echo $$ > ' + JSON.stringify(pidFile) + '; sleep 5' });
  const rejected = assert.rejects(pending);
  const pid = Number((await waitForFile(pidFile)).trim());
  await connection.close();
  await rejected;
  let terminated = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      const stat = await fs.readFile('/proc/' + pid + '/stat', 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] === 'Z') { terminated = true; break; }
    } catch (error) { if (error.code === 'ENOENT') { terminated = true; break; } throw error; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminated, true);
});

test('path locks release after failure and cancellation, without deadlocking reversed targets', async t => {
  const directory = await temporaryDirectory(t);
  const a = path.join(directory, 'a'), b = path.join(directory, 'b');
  await assert.rejects(withFileLocks([a], async () => { throw new Error('fixture failure'); }), /fixture failure/);
  const controller = new AbortController();
  controller.abort();
  let ran = false;
  await assert.rejects(withFileLocks([a], async () => { ran = true; }, controller.signal));
  assert.equal(ran, false);
  const order = [];
  await Promise.all([
    withFileLocks([a, b], async () => { order.push('first'); await new Promise(resolve => setTimeout(resolve, 20)); }),
    withFileLocks([b, a], async () => { order.push('second'); }),
  ]);
  assert.equal(order.length, 2);
});
