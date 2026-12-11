const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { runCommand, commandFailed, formatCommand } = require('../src/command');
const { createToolHandler } = require('../src/tools');

const shell = createToolHandler();

test('nonzero exit and both output streams are exposed as MCP errors', async () => {
  const empty = await shell('shell', { command: 'exit 7' });
  assert.equal(empty.isError, true);
  assert.equal(empty.structuredContent.code, 7);
  assert.match(empty.content[0].text, /Exit code: 7/);
  const both = await shell('shell', { command: 'printf partial; printf detail >&2; exit 2' });
  assert.equal(both.isError, true);
  assert.match(both.content[0].text, /partial/);
  assert.match(both.content[0].text, /detail/);
});

test('spawn failure is not reported as success', async () => {
  const result = await runCommand('/nonexistent-termux-mcp-test-executable', []);
  assert.equal(commandFailed(result), true);
  assert.match(formatCommand(result), /ENOENT/);
});

test('output is bounded and failures retain partial output', async () => {
  const result = await runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(20000));setTimeout(()=>{},1000)'], { maxOutputBytes: 1024 });
  assert.equal(result.outputLimit, true);
  assert.equal(Buffer.byteLength(result.stdout), 1024);
  assert.match(formatCommand(result), /output exceeded/);
});

test('timeout kills the shell process group, including its descendants', async () => {
  const worker = 'process.stdout.write("worker="+process.pid+"\\n");setTimeout(()=>{},5000)';
  const command = '"' + process.execPath + '" -e ' + "'" + worker + "'" + ' & wait';
  const result = await runCommand('sh', ['-c', command], { timeoutMs: 500 });
  assert.equal(result.timedOut, true);
  assert.match(formatCommand(result), /timed out/);
  const pid = Number(result.stdout.match(/worker=(\d+)/)?.[1]);
  assert.ok(pid);
  await new Promise(resolve => setTimeout(resolve, 100));
  let state = 'gone';
  try { const status = await fs.readFile('/proc/' + pid + '/stat', 'utf8'); state = status.slice(status.lastIndexOf(')') + 2).split(' ')[0]; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  assert.ok(['gone', 'Z'].includes(state), 'descendant must no longer execute');
});

test('explicit cancellation terminates a running command', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    const result = await runCommand('sh', ['-c', 'sleep 5'], { signal: controller.signal });
    assert.equal(result.cancelled, true);
    assert.equal(commandFailed(result), true);
  } finally { clearTimeout(timer); }
});

test('already-cancelled calls never spawn even an invalid executable', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await runCommand('/nonexistent-termux-mcp-test-executable', [], { signal: controller.signal });
  assert.equal(result.cancelled, true);
  assert.equal(result.error, null);
  assert.equal(result.code, null);
});

test('check_environment rejects shell substitutions instead of executing them', async () => {
  const invalid = await shell('check_environment', { tool: 'node$(printf injected)' });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /Invalid tool name/);
  const valid = await shell('check_environment', { tool: 'sh' });
  assert.equal(valid.isError, false);
});
