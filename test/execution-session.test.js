const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { temporaryDirectory } = require('./helpers');
const { createExecutionSession } = require('../src/execution-session');
const { callShell } = require('../src/shell-tool');

function fixture(t, options) {
  const session = createExecutionSession(options);
  t.after(() => session.close());
  return input => callShell(input, { base: process.cwd(), session });
}

test('line filtering preserves failure, omits unselected streams and replays without another command', async t => {
  const cwd = await temporaryDirectory(t);
  const call = fixture(t);
  const result = await call({ cwd, command: 'printf x >> ran; printf "one\\ntwo\\nthree\\nfour\\n"; printf hidden >&2; exit 7',
    result_selector: { mode: 'line_match', field: 'absent' } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 7);
  assert.equal(JSON.stringify(result).includes('hidden'), false);
  const { result_id } = result.structuredContent;
  const replay = async result_selector => (await call({ result_id, result_selector })).structuredContent.selection;
  assert.equal((await replay({ mode: 'line_range', ranges: [[1, 1], [3, 4]], show_line_numbers: true })).text, '1: one\n3: three\n4: four');
  assert.equal((await replay({ mode: 'line_match', regex: '^T', ignore_case: true, context_before: 1, context_after: 1 })).text, 'one\ntwo\nthree\nfour');
  assert.equal((await replay({ mode: 'tail', lines: 1, stream: 'stderr' })).text, 'hidden');
  const page = await replay({ mode: 'head', lines: 3, limit: 1, offset: 1 });
  assert.equal(page.text, 'two');
  assert.equal(page.next_offset, 2);
  await assert.rejects(call({ result_id, command: 'printf y >> ran' }));
  assert.equal(await fs.readFile(path.join(cwd, 'ran'), 'utf8'), 'x');
  await assert.rejects(fixture(t)({ result_id }), { code: 'RESULT_NOT_FOUND' });
});

test('JSON pointer uses exact RFC 6901 keys and never returns inherited properties', async t => {
  const call = fixture(t);
  const result = await call({ command: `printf '%s' '{"a/b":{"~":[false,null]}}'`,
    result_selector: { mode: 'json_pointer', pointer: '/a~1b/~0/0' } });
  assert.equal(result.structuredContent.selection.value, false);
  for (const pointer of ['/constructor', '/a~1b/~0/length', '/a~1b/~0/01']) {
    const bad = await call({ result_id: result.structuredContent.result_id, result_selector: { mode: 'json_pointer', pointer } });
    assert.equal(bad.structuredContent.error_code, 'RESULT_SELECTION_FAILED');
    assert.equal(bad.structuredContent.code, 0);
  }
});

test('selector errors are rejected before execution and disabled caching does not issue IDs', async t => {
  const cwd = await temporaryDirectory(t);
  const call = fixture(t);
  for (const result_selector of [{ mode: 'line_range', start_line: 5, end_line: 2 }, { mode: 'line_match', regex: '[' },
    { mode: 'line_match', regex: 'a', field: 'b' }, { mode: 'json_pointer', pointer: '/~2' }]) {
    await assert.rejects(call({ cwd, command: 'printf x > ran', result_selector }));
  }
  assert.deepEqual(await fs.readdir(cwd), []);
  const noCache = await call({ command: 'printf ok', cache: false });
  assert.equal(noCache.structuredContent.result_id, undefined);
});

test('result retention enforces capacity and expiration', async t => {
  const call = fixture(t, { maxBytes: 3, ttl: 100 });
  const run = async () => (await call({ command: 'printf abc' })).structuredContent.result_id;
  const a = await run(), b = await run();
  await assert.rejects(call({ result_id: a }), { code: 'RESULT_NOT_FOUND' });
  assert.equal((await call({ result_id: b })).structuredContent.stdout, 'abc');
  await delay(140);
  await assert.rejects(call({ result_id: b }), { code: 'RESULT_NOT_FOUND' });
});

test('task output is incremental, replayable and private; cancellation terminates the task', async t => {
  const call = fixture(t);
  const { task_id } = (await call({ command: 'printf hello; sleep 10', run_in_background: true })).structuredContent;
  const read = async () => (await call({ action: 'output', task_id })).structuredContent;
  await assert.rejects(fixture(t)({ action: 'cancel', task_id }), { code: 'TASK_NOT_FOUND' });
  assert.equal((await call({ action: 'list' })).structuredContent.tasks[0].task_id, task_id);
  let first = await read();
  for (let i = 0; !first.stdout && i < 50; i++) { await delay(20); first = await read(); }
  assert.equal(first.stdout, 'hello');
  assert.equal((await read()).stdout, '');
  const cancelled = await call({ action: 'cancel', task_id });
  assert.equal(cancelled.structuredContent.status, 'cancelled');
  const last = await read();
  assert.equal(last.error_code, 'CANCELLED');
  assert.equal((await call({ result_id: last.result_id })).structuredContent.stdout, 'hello');
});

test('background completion retains the original exit code, with a selectable snapshot', async t => {
  const call = fixture(t);
  const { task_id } = (await call({ command: 'printf "start\\nend\\n"; exit 9', run_in_background: true })).structuredContent;
  let result;
  for (let i = 0; i < 50; i++) {
    result = await call({ action: 'output', task_id, result_selector: { mode: 'tail', lines: 1 } });
    if (result.structuredContent.status !== 'running') break;
    await delay(20);
  }
  assert.equal(result.structuredContent.status, 'failed');
  assert.equal(result.structuredContent.code, 9);
  assert.equal(result.structuredContent.selection.text, 'end');
  assert.equal(result.isError, true);
});

test('a blank line is still a match and a closed session cannot start jobs', async () => {
  const session = createExecutionSession();
  const input = { command: 'printf "\\n"', result_selector: { mode: 'head', lines: 1 } };
  const context = { session, base: process.cwd() };
  try { assert.equal((await callShell(input, context)).content[0].text, ''); }
  finally { session.close(); }
  await assert.rejects(callShell({ ...input, run_in_background: true }, context), { name: 'AbortError' });
});
