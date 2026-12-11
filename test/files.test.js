const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createFileHandler } = require('../src/files');
const { createToolHandler } = require('../src/tools');
const { atomicWrite } = require('../src/atomic-write');
const { temporaryDirectory } = require('./helpers');

async function fixture(t, content = 'cat cat') {
  const directory = await temporaryDirectory(t);
  const file = path.join(directory, 'sample.txt');
  await fs.writeFile(file, content);
  return { directory, file, handle: createFileHandler({ base: directory }) };
}

test('search returns every consecutive matching line in both modes', async t => {
  const { handle } = await fixture(t, 'hit\nhit\nhit\n');
  for (const useRegex of [false, true]) {
    const matches = JSON.parse(await handle({ action: 'search', target: 'sample.txt', searchPattern: 'hit', useRegex }));
    assert.deepEqual(matches.map(item => item.line), [1, 2, 3]);
  }
});

test('missing replacement and malformed write arguments never modify a file', async t => {
  const { file, handle, directory } = await fixture(t);
  for (const input of [
    { action: 'replace', target: 'sample.txt', searchPattern: 'cat' },
    { action: 'replace', target: 'sample.txt', replaceWith: '' },
    { action: 'create_file', target: 'sample.txt' },
    { action: 'append', target: 'sample.txt' },
    { action: 'chmod', target: 'sample.txt', mode: '888' },
    { action: 'replace', target: 'sample.txt', searchPattern: '', replaceWith: 'x' },
  ]) await assert.rejects(handle(input));
  assert.equal(await fs.readFile(file, 'utf8'), 'cat cat');
  const failed = await createToolHandler({ base: directory })('file', { action: 'read_file', target: 'missing' });
  assert.equal(failed.isError, true);
});

test('literal replacement preserves dollar text and reports match count', async t => {
  const { file, handle } = await fixture(t);
  const result = await handle({ action: 'replace', target: 'sample.txt', searchPattern: 'cat', replaceWith: '$&$1' });
  assert.match(result, /2 matches/);
  assert.equal(await fs.readFile(file, 'utf8'), '$&$1 $&$1');
});

test('regex replacements preserve captures and invalid regex leaves original intact', async t => {
  const { file, handle } = await fixture(t);
  await assert.rejects(handle({ action: 'replace', target: 'sample.txt', searchPattern: '[', replaceWith: 'dog', useRegex: true }));
  assert.equal(await fs.readFile(file, 'utf8'), 'cat cat');
  await handle({ action: 'replace', target: 'sample.txt', searchPattern: '(c)at', replaceWith: '$1ow', useRegex: true });
  assert.equal(await fs.readFile(file, 'utf8'), 'cow cow');
});

test('atomic replacement preserves permissions and rejects a stale snapshot', async t => {
  const { file, directory } = await fixture(t);
  await fs.chmod(file, 0o640);
  const snapshot = await fs.stat(file);
  await fs.writeFile(file, 'external change');
  await assert.rejects(atomicWrite(file, 'incorrect overwrite', snapshot), /changed during/);
  assert.equal(await fs.readFile(file, 'utf8'), 'external change');
  await atomicWrite(file, 'new');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  assert.deepEqual(await fs.readdir(directory), ['sample.txt']);
});

test('failed exclusive temp creation never cleans up a path it does not own', async t => {
  const { file } = await fixture(t);
  const failure = Object.assign(new Error('fixture collision'), { code: 'EEXIST' });
  const remove = t.mock.method(fs, 'rm', async () => {});
  t.mock.method(fs, 'open', async () => { throw failure; });
  await assert.rejects(atomicWrite(file, 'bad'), { code: 'EEXIST' });
  assert.equal(remove.mock.callCount(), 0);
  t.mock.restoreAll();
  assert.equal(await fs.readFile(file, 'utf8'), 'cat cat');
});

test('head, tail and wc handle terminal newlines, empty files and zero lines', async t => {
  const { handle, file } = await fixture(t, 'a\nb\n');
  assert.equal(await handle({ action: 'tail', target: 'sample.txt', lines: 1 }), 'b');
  assert.equal(await handle({ action: 'tail', target: 'sample.txt', lines: 2 }), 'a\nb');
  assert.equal(await handle({ action: 'head', target: 'sample.txt', lines: 0 }), '');
  assert.equal(await handle({ action: 'tail', target: 'sample.txt', lines: 0 }), '');
  assert.equal(await handle({ action: 'wc', target: 'sample.txt' }), 'Lines:2 Words:2 Bytes:4');
  await fs.writeFile(file, '');
  assert.equal(await handle({ action: 'wc', target: 'sample.txt' }), 'Lines:0 Words:0 Bytes:0');
  await fs.writeFile(file, 'a\nb');
  assert.equal(await handle({ action: 'tail', target: 'sample.txt', lines: 1 }), 'b');
  await assert.rejects(handle({ action: 'head', target: 'sample.txt', lines: -1 }));
});

test('find implements full glob matching and skips cyclic/dangling symlinks', async t => {
  const { handle, directory } = await fixture(t);
  await fs.writeFile(path.join(directory, 'notesXtxt'), '');
  await fs.writeFile(path.join(directory, 'a.txt.bak'), '');
  await fs.symlink(directory, path.join(directory, 'loop'));
  await fs.symlink(path.join(directory, 'missing'), path.join(directory, 'dangling'));
  const found = await handle({ action: 'find', target: '.', pattern: '*.txt' });
  assert.equal(found, path.join(directory, 'sample.txt'));
  const listed = JSON.parse(await handle({ action: 'list', target: '.' }));
  assert.equal(listed.find(item => item.name === 'dangling').symlink, true);
});

test('bounded reads, scans and traversal fail explicitly rather than truncate silently', async t => {
  const { directory } = await fixture(t, '123456789');
  const bounded = createFileHandler({ base: directory, limits: { maxBytes: 4, maxScanBytes: 4, maxEntries: 1 } });
  await assert.rejects(bounded({ action: 'read_file', target: 'sample.txt' }), /size limit/);
  await assert.rejects(bounded({ action: 'hash', target: 'sample.txt' }), /size limit/);
  await fs.writeFile(path.join(directory, 'extra'), '');
  const traversal = createFileHandler({ base: directory, limits: { maxEntries: 1 } });
  await assert.rejects(traversal({ action: 'find', target: '.' }), /entry limit/);
});

test('streaming hash matches standard digest', async t => {
  const { handle } = await fixture(t, '你好\ncat');
  const expected = crypto.createHash('sha256').update('你好\ncat').digest('hex');
  assert.equal(await handle({ action: 'hash', target: 'sample.txt', algorithm: 'sha256' }), expected);
});

test('expensive regex is terminated without overwriting the target', async t => {
  const content = 'a'.repeat(40) + '!';
  const { file, directory } = await fixture(t, content);
  const handle = createFileHandler({ base: directory, limits: { textTimeoutMs: 300 } });
  await assert.rejects(handle({ action: 'replace', target: 'sample.txt', searchPattern: '(a+)+$', replaceWith: 'bad', useRegex: true }), /timed out/);
  assert.equal(await fs.readFile(file, 'utf8'), content);
});

test('archive operations report failure and default extraction beside the archive', async t => {
  const { handle, directory } = await fixture(t, 'archive contents');
  await handle({ action: 'compress', target: 'sample.txt' });
  await fs.unlink(path.join(directory, 'sample.txt'));
  await handle({ action: 'extract', target: 'sample.txt.tar.gz' });
  assert.equal(await fs.readFile(path.join(directory, 'sample.txt'), 'utf8'), 'archive contents');
  await assert.rejects(handle({ action: 'extract', target: 'missing.tar.gz' }), /tar failed/);
});
