const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createToolHandler } = require('../src/tools');
const { startHttpServer } = require('../src/http');
const { connectServer } = require('../src/client-connection');
const { setRule, readSecurity, updateSecurity } = require('../src/security-config');
const { main } = require('../src/mcptcl');
const { sink, temporaryDirectory, testToken } = require('./helpers');

async function fixture(t, options = {}) {
  const base = await fs.realpath(await temporaryDirectory(t));
  const root = path.join(base, 'install');
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(path.join(root, 'config'), { mode: 0o700 });
  const work = path.join(base, 'work');
  await fs.mkdir(work);
  const toolOptions = { managedRoot: root, base: work, ...options };
  const call = createToolHandler(toolOptions);
  return { base, root, work, toolOptions, rule: (mode, target = work) => setRule(root, mode, target),
    call, file: (action, target, args) => call('file', { action, target, ...args }) };
}

async function ok(result) {
  const value = await result;
  assert.equal(value.isError, false, value.content[0].text);
  return value.content[0].text;
}

async function error(result, message = /access denied/) {
  const value = await result;
  assert.equal(value.isError, true);
  assert.match(value.content[0].text, message);
}

test('managed discovery and direct RPC both remove shell, with live ACLs in existing sessions', async t => {
  const f = await fixture(t);
  const token = testToken();
  const running = await startHttpServer({ token, port: 0, toolOptions: f.toolOptions });
  t.after(() => running.close());
  const connection = await connectServer({ url: running.url, headers: { Authorization: 'Bearer ' + token } });
  t.after(() => connection.close());
  const tools = await connection.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['file']);
  assert.equal(tools[0].inputSchema.properties.action.enum.includes('extract'), false);
  await error(connection.callTool('shell', { command: 'printf harmless' }), /not available/);
  await error(connection.callTool('check_environment', { tool: 'sh' }), /not available/);
  const file = path.join(f.work, 'example');
  await fs.writeFile(file, 'hello');
  await fs.chmod(file, 0o640);
  const read = () => connection.callTool('file', { action: 'read_file', target: 'example' });
  await error(read());
  const out = sink();
  assert.equal(await main(['chmod', '400', file], { root: f.root, output: out }), 0);
  assert.equal(await ok(read()), 'hello');
  await error(connection.callTool('file', { action: 'append', target: file, content: 'x' }));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  await f.rule('000', file);
  await error(read());
});

test('ACL inheritance uses normalized components and listing hides denied, linked and protected entries', async t => {
  const f = await fixture(t);
  const child = path.join(f.work, 'sub');
  await fs.mkdir(child);
  await fs.writeFile(path.join(child, 'allowed'), 'visible');
  await fs.writeFile(path.join(child, 'hidden'), 'private');
  const prefixSibling = f.work + '-extra';
  await fs.mkdir(prefixSibling);
  await fs.writeFile(path.join(prefixSibling, 'outside'), 'outside');
  await fs.symlink(prefixSibling, path.join(f.work, 'link'));
  await fs.symlink(path.join(child, 'allowed'), path.join(child, 'leaf-link'));
  const other = path.join(f.work, 'another-install');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'installation.json'), '{}');
  await fs.writeFile(path.join(other, 'private'), 'private');
  await f.rule('600');
  await f.rule('000', path.join(child, 'hidden'));
  await f.rule('400', path.join(child, 'allowed'));
  assert.equal(await ok(f.file('read_file', 'sub/../sub/allowed')), 'visible');
  for (const target of ['sub/hidden', 'link/outside', 'sub/leaf-link', 'another-install/private', prefixSibling + '/outside']) {
    await error(f.file('read_file', target));
  }
  await error(f.file('read_file', 'invalid\u0000path'), /Invalid MCP path/);
  const names = JSON.parse(await ok(f.file('list', 'sub'))).map(row => row.name);
  assert.deepEqual(names, ['allowed']);
  assert.equal(await ok(f.file('find', '.')), path.join(child, 'allowed'));
  await f.rule('000', child);
  await error(f.file('list', 'sub'));
  assert.equal(await ok(f.file('read_file', 'sub/allowed')), 'visible');
});

test('managed access requires the exact directory-entry spelling even if lookup accepts an alias', async t => {
  const f = await fixture(t);
  const original = path.join(f.work, 'Original');
  await fs.writeFile(original, 'preserve');
  await fs.writeFile(path.join(f.work, 'ordinary'), 'payload');
  await f.rule('600');
  // Model an Android storage lookup that finds an entry but leaves the real
  // spelling visible only through directory enumeration.
  const lstat = fs.lstat.bind(fs);
  t.mock.method(fs, 'lstat', async (target, options) => {
    if (typeof target === 'string' && target.startsWith('/proc/self/fd/') && target.endsWith('/original')) {
      return lstat(target.slice(0, -'original'.length) + 'Original', options);
    }
    return lstat(target, options);
  });
  for (const action of ['info', 'read_file', 'delete']) await error(f.file(action, 'original'));
  for (const action of ['copy', 'move']) await error(f.file(action, 'ordinary', { dest: 'original' }));
  assert.equal(await ok(f.file('read_file', 'Original')), 'preserve');
  assert.equal(await fs.readFile(path.join(f.work, 'ordinary'), 'utf8'), 'payload');
});

test('managed reads reject aliases to multiply-linked regular files', async t => {
  const f = await fixture(t);
  const alias = path.join(f.work, 'alias');
  await fs.writeFile(alias, 'private');
  const lstat = fs.lstat.bind(fs);
  t.mock.method(fs, 'lstat', async (target, options) => {
    const stat = await lstat(target, options);
    // Proot may emulate hardlinks as symlinks. Model a real inode's link count.
    if (typeof target === 'string' && target.startsWith('/proc/self/fd/') && target.endsWith('/alias')) stat.nlink = 2n;
    return stat;
  });
  await f.rule('600');
  await error(f.file('read_file', 'alias'));
  await error(f.file('append', 'alias', { content: 'x' }));
  assert.deepEqual(JSON.parse(await ok(f.file('list', '.'))), []);
  assert.equal(await fs.readFile(alias, 'utf8'), 'private');
});

test('managed mutations check each endpoint and never recurse or chmod the host', async t => {
  const f = await fixture(t);
  const writable = path.join(f.work, 'write-zone');
  const source = path.join(f.work, 'read-zone');
  await fs.mkdir(writable);
  await fs.mkdir(source);
  const input = path.join(source, 'source');
  await fs.writeFile(input, 'payload');
  await f.rule('400', source);
  await f.rule('600', writable);
  await error(f.file('copy', input, { dest: path.join(source, 'new') }));
  await error(f.file('copy', input, { dest: path.join(f.base, 'unauthorized') }));
  await error(f.file('move', input, { dest: path.join(writable, 'move') }));
  await error(f.file('copy', path.join(f.base, 'absent'), { dest: path.join(writable, 'copy') }));
  const file = path.join(writable, 'copy');
  await ok(f.file('copy', input, { dest: file }));
  await ok(f.file('append', file, { content: '\nhi' }));
  await ok(f.file('replace', file, { searchPattern: 'hi', replaceWith: 'changed' }));
  assert.equal(await ok(f.file('head', file, { lines: 1 })), 'payload');
  assert.equal(await ok(f.file('tail', file, { lines: 1 })), 'changed');
  await ok(f.file('move', file, { dest: path.join(writable, 'moved') }));
  await error(f.file('copy', writable, { dest: path.join(writable, 'dircopy') }), /regular files/);
  await error(f.file('delete', writable), /non-empty/);
  await error(f.file('create_file', path.join(writable, 'missing', 'file'), { content: 'x' }), /ENOENT/);
  for (const action of ['compress', 'extract', 'chmod']) {
    await error(f.file(action, path.join(writable, 'moved')), /not available/);
  }
  assert.equal(await fs.readFile(input, 'utf8'), 'payload');
  assert.deepEqual(await fs.readdir(writable), ['moved']);
});

test('inherited grants cannot expose install files or grant access through a malformed policy', async t => {
  const f = await fixture(t);
  const hostFile = path.join(f.root, 'config', 'canary');
  await fs.writeFile(hostFile, 'local control');
  await f.rule('600', f.base);
  await assert.rejects(f.rule('600', hostFile), /受保护/);
  await error(f.file('read_file', hostFile));
  await error(f.file('create_file', hostFile, { content: 'changed' }));
  await error(f.file('delete', f.root));
  assert.equal(await fs.readFile(hostFile, 'utf8'), 'local control');
  assert.equal((await fs.stat(path.join(f.root, 'config', 'security.json'))).mode & 0o777, 0o600);
  await fs.writeFile(path.join(f.root, 'config', 'security.json'), '{malformed');
  await error(f.file('list', '.'), /Invalid or unavailable MCP security configuration/);
  await assert.rejects(f.rule('600'), /Invalid JSON/);
});

test('policy files reject symlinks and permissive modes; the cross-process guard never steals a lock', async t => {
  const f = await fixture(t);
  await f.rule('400');
  const configuration = path.join(f.root, 'config', 'security.json');
  await fs.chmod(configuration, 0o644);
  await assert.rejects(readSecurity(f.root), /private file/);
  const backup = configuration + '.fixture';
  await fs.rename(configuration, backup);
  await fs.symlink(backup, configuration);
  await assert.rejects(readSecurity(f.root), { code: 'ELOOP' });
  await fs.unlink(configuration);
  const guard = path.join(f.root, 'config', '.mcptcl-security.lock');
  await fs.mkdir(guard);
  await assert.rejects(f.rule('600'), /Another mcptcl operation/);
  assert.equal((await fs.stat(guard)).isDirectory(), true);
});

test('denials occur before invoking a configured elevated backend', async t => {
  let calls = 0;
  const f = await fixture(t, { elevatedRead: async () => { calls += 1; return 'verified mock'; } });
  const fingerprints = { rish: 'a'.repeat(64), dex: 'b'.repeat(64) };
  await updateSecurity(f.root, config => { config.shizuku = { directory: path.join(f.base, 'shell-export'), enabled: true, fingerprints }; });
  await error(f.file('read_file', 'no-grant'));
  assert.equal(calls, 0);
  await f.rule('400');
  await fs.writeFile(path.join(f.work, 'granted'), 'local read');
  assert.equal(await ok(f.file('read_file', 'granted')), 'local read');
  assert.equal(calls, 0, 'do not invoke Shizuku for a successful regular read');
  const lstat = fs.lstat.bind(fs);
  t.mock.method(fs, 'lstat', async (target, options) => {
    if (typeof target === 'string' && target.startsWith('/proc/self/fd/') && target.endsWith('/granted')) {
      throw Object.assign(new Error('Fixture permission failure'), { code: 'EACCES' });
    }
    return lstat(target, options);
  });
  assert.equal(await ok(f.file('read_file', 'granted')), 'verified mock');
  assert.equal(calls, 1);
  await updateSecurity(f.root, config => { config.shizuku.enabled = false; });
  await error(f.file('read_file', 'granted'), /Fixture permission failure/);
  assert.equal(calls, 1);
});
