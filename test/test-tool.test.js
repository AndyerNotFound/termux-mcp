const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { temporaryDirectory } = require('./helpers');
const { createExecutionSession } = require('../src/execution-session');
const { executable } = require('../src/execution-policy');
const { callTest } = require('../src/test-tool');
const { testResult } = require('../src/test-results');

async function fixture(t, files) {
  const base = await temporaryDirectory(t);
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(base, name), text);
  const session = createExecutionSession();
  t.after(() => session.close());
  return input => callTest(input, { base, session });
}

test('Node reporter separates noisy stdout from tests and replays only selected failures', async t => {
  const call = await fixture(t, { 'package.json': '{}', 'sample.test.js': `
    const {test, describe} = require('node:test');
    describe('suite', () => {
      test('ok', () => console.log('not ok 123 - noise'));
      test.skip('omitted', () => {});
      test('oops', () => { throw new Error('expected detail') });
    });` });
  const result = await call({ runner: 'auto' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /1 succeeded \/ 1 skipped \/ 1 failed/);
  assert.doesNotMatch(result.content[0].text, /noise/);
  const { result_id, failures, error_code } = result.structuredContent;
  assert.equal(error_code, 'TEST_FAILED');
  assert.equal(failures[0].name, 'oops');
  assert.match(failures[0].message, /expected detail/);
  const selected = await call({ result_id, result_selector: { mode: 'json_pointer', pointer: '/failures/0/name' } });
  assert.equal(selected.structuredContent.selection.value, 'oops');
  assert.equal(selected.isError, true);
  assert.equal('failures' in selected.structuredContent, false);
});

test('empty, missing runner, invalid options, malformed reports and abnormal process errors are distinct', async t => {
  const call = await fixture(t, {});
  await assert.rejects(call({}), { code: 'RUNNER_NOT_DETECTED' });
  await assert.rejects(call({ runner: 'jest' }), { code: 'RUNNER_NOT_INSTALLED' });
  await assert.rejects(call({ runner: 'node', paths: ['--help'] }), { name: 'ZodError' });
  await assert.rejects(call({ runner: 'make', filter: 'x' }), { code: 'UNSUPPORTED_OPTION' });
  const result = await call({ runner: 'node' });
  assert.equal(result.structuredContent.error_code, 'NO_TESTS_FOUND');
  assert.equal(testResult('node', { code: 0, stdout: 'not JSON' }).error_code, 'REPORT_PARSE_ERROR');
  assert.equal(testResult('node', { signal: 'SIGTERM', stdout: '' }).error_code, 'RUNNER_ERROR');
});

test('Python unittest with a failing item, skip and filtered path', async t => {
  if (!await executable('python3') && !await executable('python')) return t.skip('Python unavailable');
  const call = await fixture(t, { 'test_case.py': `import unittest
class Cases(unittest.TestCase):
    def test_ok(self): pass
    @unittest.skip('later')
    def test_skipped(self): pass
    def test_bad(self): self.fail('oops')
` });
  const result = await call({});
  assert.match(result.content[0].text, /1 succeeded \/ 1 skipped \/ 1 failed/);
  assert.match(result.structuredContent.failures[0].name, /test_bad/);
  const filtered = await call({ runner: 'python', paths: ['test_case.py'], filter: 'test_ok' });
  assert.equal(filtered.isError, false);
  assert.equal(filtered.structuredContent.succeeded, 1);
  assert.equal(filtered.structuredContent.skipped, 0);
});

test('Make target-only status has no fictional counts (fixture prints a line, no build)', async t => {
  if (!await executable('make')) return t.skip('Make unavailable');
  const call = await fixture(t, { Makefile: '.PHONY: test\ntest:\n\t@echo fixture\n' });
  const result = await call({});
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.counts_available, false);
  assert.equal('succeeded' in result.structuredContent, false);
  const failed = testResult('make', { code: 2, stdout: '', stderr: 'fixture failed' });
  assert.equal(failed.error_code, 'TEST_FAILED');
});

test('JSON report adapters reject inconsistencies rather than parsing arbitrary test logs', () => {
  const result = data => ({ code: 1, stdout: JSON.stringify(data), stderr: '' });
  const common = { numPassedTests: 2, numFailedTests: 1, numPendingTests: 2, numTodoTests: 1,
    testResults: [{ name: 'a.js', assertionResults: [{ status: 'failed', fullName: 'broken', failureMessages: ['error'] }] }] };
  for (const runner of ['jest', 'vitest']) {
    const report = testResult(runner, result(common));
    assert.equal(report.report.skipped, 3);
    assert.equal(report.report.failures[0].message, 'error');
    assert.equal(testResult(runner, result({ ...common, numFailedTests: 3 })).error_code, 'REPORT_PARSE_ERROR');
  }
  const mocha = testResult('mocha', result({ stats: { passes: 2, failures: 1, pending: 0 }, failures: [{ fullTitle: 'failed', err: { message: 'detail' } }] }));
  assert.equal(mocha.report.failures[0].name, 'failed');
  assert.equal(testResult('pytest', result({ error: 'RUNNER_NOT_INSTALLED' })).error_code, 'RUNNER_NOT_INSTALLED');
});
