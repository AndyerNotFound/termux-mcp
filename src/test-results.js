const { z } = require('zod');
const { commandFailed } = require('./command');

const count = z.number().int().min(0);
const reportSchema = z.object({
  succeeded: count, skipped: count, failed: count,
  failures: z.array(z.object({ name: z.string().max(512), message: z.string().max(2048),
    file: z.string().max(4096).optional(), line: count.optional() })).max(100),
}).refine(report => report.failures.length === Math.min(report.failed, 100));

function jsReport(runner, data) {
  if (runner === 'mocha') {
    return { succeeded: data.stats.passes, skipped: data.stats.pending, failed: data.stats.failures,
      failures: data.failures.slice(0, 100).map(item => ({ name: item.fullTitle.slice(0, 512), file: item.file,
        message: String(item.err?.message ?? 'Failed').slice(0, 2048) })) };
  }
  if (!['jest', 'vitest'].includes(runner)) return data;
  const failures = [];
  for (const suite of data.testResults) {
    for (const item of suite.assertionResults) {
      if (item.status !== 'failed' || failures.length >= 100) continue;
      failures.push({ file: suite.name, line: item.location?.line, name: (item.fullName || item.title).slice(0, 512),
        message: (item.failureMessages?.join('\n') || 'Failed').slice(0, 2048) });
    }
  }
  return { succeeded: data.numPassedTests, skipped: data.numPendingTests + (data.numTodoTests ?? 0),
    failed: data.numFailedTests, failures };
}

function testResult(runner, result) {
  const problem = code => ({ ...result, runner, error_code: code, stdout: code + ': ' + runner, stderr: '' });
  if (result.cancelled || result.timedOut || result.outputLimit || result.signal || result.error) return problem('RUNNER_ERROR');
  if (runner === 'make') {
    // make has no portable test case protocol. Its exit code only describes
    // the target; never claim it ran one test or that zero cases failed.
    const ok = !commandFailed(result);
    return { ...result, stdout: 'make test: ' + (ok ? 'succeeded' : 'failed') + ' (case counts unavailable)' +
      (ok ? '' : '\n' + result.stdout.slice(-4096)), stderr: ok ? '' : result.stderr.slice(-4096),
    report: { runner, counts_available: false, target_succeeded: ok }, ...(!ok ? { error_code: 'TEST_FAILED' } : {}) };
  }
  let report;
  try {
    const data = JSON.parse(result.stdout);
    if (data.error === 'RUNNER_NOT_INSTALLED') return problem('RUNNER_NOT_INSTALLED');
    if (data.error === 'RUNNER_ERROR') return problem('RUNNER_ERROR');
    report = reportSchema.parse(jsReport(runner, data));
  } catch { return problem('REPORT_PARSE_ERROR'); }
  const { succeeded, skipped, failed, failures } = report;
  if (!failed && commandFailed(result)) return problem('RUNNER_ERROR');
  if (succeeded + skipped + failed === 0) return problem('NO_TESTS_FOUND');
  const lines = [`${succeeded} succeeded / ${skipped} skipped / ${failed} failed · ${runner}`];
  for (const item of failures) {
    const location = item.file ? item.file + (item.line ? ':' + item.line : '') + ' ' : '';
    lines.push(location + item.name + '\n' + item.message);
  }
  if (failed > failures.length) lines.push(`Showing ${failures.length} of ${failed} failures`);
  return { ...result, report: { runner, ...report, failures_truncated: failed > failures.length }, stdout: lines.join('\n'), stderr: '',
    ...(failed ? { error_code: 'TEST_FAILED' } : {}) };
}

module.exports = { testResult };
