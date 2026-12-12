const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { startHttpServer } = require('../src/http');
const { connectServer } = require('../src/client-connection');
const { main } = require('../src/mcptcl');
const { sink, temporaryDirectory, testToken, processState, runProcess } = require('./helpers');

async function fixture(t) {
  const directory = await fs.realpath(await temporaryDirectory(t));
  const root = path.join(directory, 'install');
  const work = path.join(directory, 'work');
  await fs.mkdir(path.join(root, 'config'), { recursive: true, mode: 0o700 });
  await fs.mkdir(work);
  const cli = (...args) => main(args, { root, output: sink() });
  await cli('log', 'off');
  const token = testToken();
  const server = await startHttpServer({ port: 0, token, toolOptions: { managedRoot: root, base: work } });
  const connect = () => connectServer({ url: server.url, headers: { Authorization: 'Bearer ' + token } });
  const a = await connect(), b = await connect();
  t.after(async () => { await a.close(); await b.close(); await server.close(); });
  return { root, work, cli, a, b };
}

async function error(result, code) {
  const reply = await result;
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.error_code, code);
}

async function eventually(predicate) {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail('Condition not met before deadline');
}

test('coding preset: real discovery, dispatch, live grants and explicit rollback on one SSE session', async t => {
  const { work, cli, a, b } = await fixture(t);
  const names = async () => (await a.listTools()).map(tool => tool.name);
  assert.deepEqual(await names(), ['file']);
  for (const tool of ['git', 'test', 'shell']) await error(a.callTool(tool, {}), 'TOOL_DISABLED');
  await cli('tools', 'preset', 'coding');
  assert.deepEqual(await names(), ['shell', 'git', 'test']);
  for (const tool of await a.listTools()) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.inputSchema.properties.result_selector);
  }
  await error(a.callTool('file', { action: 'list', target: '.' }), 'TOOL_DISABLED');
  await error(a.callTool('shell', { command: 'printf harmless' }), 'MCP_ACCESS_DENIED');
  await cli('chmod', '400', work);
  await error(a.callTool('shell', { command: 'printf harmless' }), 'MCP_ACCESS_DENIED');
  await error(a.callTool('test', { runner: 'node' }), 'MCP_ACCESS_DENIED');
  await error(a.callTool('git', { action: 'add', paths: ['a'] }), 'GIT_PERMISSION_DENIED');
  const init = await runProcess('git', ['init', '-q', '--template='], { cwd: work, env: { PATH: process.env.PATH, HOME: work } });
  assert.equal(init.code, 0);
  const status = await a.callTool('git', { action: 'status' });
  assert.equal(status.isError, false, status.content[0].text);
  await cli('chmod', '600', work);
  await fs.writeFile(path.join(work, 'case.test.js'), `require('node:test')('one', () => {});`);
  const result = await a.callTool('test', { runner: 'node' });
  assert.equal(result.structuredContent.succeeded, 1, result.content[0].text);
  await error(a.callTool('shell', { result_id: result.structuredContent.result_id }), 'RESULT_NOT_FOUND');
  await error(b.callTool('test', { result_id: result.structuredContent.result_id }), 'RESULT_NOT_FOUND');
  const pwd = await a.callTool('shell', { command: 'pwd' });
  assert.equal(pwd.structuredContent.stdout.trim(), work);
  await cli('tools', 'preset', 'default');
  assert.deepEqual(await names(), ['file']);
  await error(a.callTool('shell', { result_id: pwd.structuredContent.result_id }), 'TOOL_DISABLED');
  await cli('tools', 'preset', 'coding');
  await error(a.callTool('shell', { result_id: pwd.structuredContent.result_id }), 'RESULT_NOT_FOUND');
});

test('intercepts run before background dispatch, selected errors and exit status survive the wire', async t => {
  const { root, work, cli, a } = await fixture(t);
  await cli('tools', 'enable', 'shell');
  await cli('chmod', '600', work);
  await cli('intercept', 'printf denied*');
  await error(a.callTool('shell', { command: 'printf denied > artifact', run_in_background: true }), 'COMMAND_INTERCEPTED');
  assert.deepEqual(await fs.readdir(work), []);
  await error(a.callTool('shell', { command: 'printf ok', cwd: root }), 'MCP_ACCESS_DENIED');
  await fs.symlink(work, path.join(work, 'alias'));
  await error(a.callTool('shell', { command: 'printf ok', cwd: 'alias' }), 'MCP_ACCESS_DENIED');
  const result = await a.callTool('shell', { command: 'printf "a\\nb\\nc\\n"; exit 4',
    result_selector: { mode: 'line_range', start_line: 2, end_line: 2 } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 4);
  assert.equal(result.structuredContent.selection.text, 'b');
  await cli('intercept', 'remove', '1');
  assert.equal((await a.callTool('shell', { command: 'printf denied' })).isError, false);
});

test('managed background processes are session-local and terminate on SSE disconnect', async t => {
  const { work, cli, a, b } = await fixture(t);
  await cli('tools', 'enable', 'shell');
  await cli('chmod', '600', work);
  const result = await a.callTool('shell', { command: 'echo $$; sleep 15', run_in_background: true });
  assert.equal(result.isError, false, result.content[0].text);
  const { task_id } = result.structuredContent;
  await error(b.callTool('shell', { action: 'output', task_id }), 'TASK_NOT_FOUND');
  let pid;
  await eventually(async () => {
    const progress = await a.callTool('shell', { action: 'output', task_id, incremental: false });
    pid = Number(progress.structuredContent.stdout);
    return pid > 0;
  });
  await a.close();
  await eventually(async () => ['Z', 'gone'].includes(await processState(pid)));
  assert.deepEqual((await b.callTool('shell', { action: 'list' })).structuredContent.tasks, []);
});

test('observing a grant change cancels running background tasks; invalid configuration fails closed', async t => {
  const { root, work, cli, a } = await fixture(t);
  await cli('tools', 'enable', 'shell');
  await cli('chmod', '600', work);
  const started = await a.callTool('shell', { command: 'echo $$; sleep 15', run_in_background: true });
  const { task_id } = started.structuredContent;
  let pid;
  await eventually(async () => {
    const progress = await a.callTool('shell', { action: 'output', task_id, incremental: false });
    pid = Number(progress.structuredContent.stdout);
    return pid > 0;
  });
  await cli('tools', 'disable', 'shell');
  await error(a.callTool('shell', { action: 'output', task_id }), 'TOOL_DISABLED');
  await eventually(async () => ['gone', 'Z'].includes(await processState(pid)));
  await fs.writeFile(path.join(root, 'config', 'security.json'), '{invalid');
  await assert.rejects(a.listTools());
  assert.equal((await a.callTool('shell', { command: 'printf ok' })).isError, true);
});
