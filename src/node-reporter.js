// Loaded by the child Node test runner, not by the MCP server. Test stdout is
// a separate event: TAP-like strings printed by a test never become counts.
module.exports = async function* report(source) {
  let succeeded = 0, skipped = 0, failed = 0;
  const failures = [];
  for await (const { type, data } of source) {
    if (!['test:pass', 'test:fail'].includes(type)) continue;
    if (data.details?.type === 'suite') continue;
    if (data.skip || data.todo) { skipped++; continue; }
    if (type === 'test:pass') { succeeded++; continue; }
    failed++;
    if (failures.length >= 100) continue;
    const error = data.details?.error;
    failures.push({ name: String(data.name).slice(0, 512), file: data.file, line: data.line,
      message: String(error?.cause?.message ?? error?.message ?? 'Failed').slice(0, 2048) });
  }
  yield JSON.stringify({ succeeded, skipped, failed, failures }) + '\n';
};
