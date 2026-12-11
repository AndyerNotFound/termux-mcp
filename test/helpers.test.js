const { test } = require('node:test');
const assert = require('node:assert/strict');
const { processState } = require('./helpers');

for (const code of ['ENOENT', 'ESRCH']) {
  test('process disappearance check accepts procfs ' + code + ' without hiding other errors', async () => {
    const read = async () => { throw Object.assign(new Error('fixture'), { code }); };
    assert.equal(await processState(1, read), 'gone');
    await assert.rejects(processState(1, async () => { throw Object.assign(new Error('permission failure'), { code: 'EACCES' }); }), { code: 'EACCES' });
  });
}

test('process state parsing handles spaces and parentheses in a process name', async () => {
  assert.equal(await processState(1, async () => '1 (worker (test)) S 0 0 0'), 'S');
  assert.equal(await processState(1, async () => '1 (worker) Z 0 0 0'), 'Z');
});
