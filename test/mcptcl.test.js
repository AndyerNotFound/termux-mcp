const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { installCopy, upgrade, fetchInstallerFor, parseRepository } = require('../src/install-manager');
const { main } = require('../src/mcptcl');
const { temporaryDirectory, sink } = require('./helpers');

const REPOSITORY = 'https://github.com/AndyerNotFound/termux-mcp.git';
const REVISION = 'a'.repeat(40);
const TOKEN = 'b'.repeat(64);

async function makeInstall(root, options = {}) {
  const revision = options.revision || REVISION;
  await fs.mkdir(path.join(root, 'app', 'src'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(root, 'app', '.git'), { recursive: true });
  await fs.writeFile(path.join(root, 'app', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  for (const file of ['index.js', '.llm_mcp.js', path.join('src', 'mcptcl.js')]) {
    await fs.writeFile(path.join(root, 'app', file), '// fixture\n');
  }
  await fs.mkdir(path.join(root, 'config'), { mode: 0o700 });
  await fs.writeFile(path.join(root, 'config', 'token'), (options.token || TOKEN) + '\n', { mode: 0o600 });
  await fs.writeFile(path.join(root, 'config', 'servers.json'), JSON.stringify({
    servers: { termux: { url: 'http://127.0.0.1:6218/sse', headers: { Authorization: 'Bearer ${MCP_AUTH_TOKEN}' } } },
  }) + '\n', { mode: 0o600 });
  await fs.writeFile(path.join(root, 'installation.json'), JSON.stringify({ repository: REPOSITORY, revision, port: 6218 }) + '\n', { mode: 0o600 });
  for (const name of ['start', 'client', 'mcptcl']) await fs.writeFile(path.join(root, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await fs.chmod(path.join(root, 'app'), 0o700);
  await fs.chmod(root, 0o700);
}

function installerText(repository, revision) {
  return [
    '#!/usr/bin/env bash',
    "readonly REPOSITORY='" + repository + "'",
    "readonly APP_REVISION='" + revision + "'",
    'printf installed',
    '',
  ].join('\n');
}

test('install copies the complete snapshot and keeps its private modes', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  const target = path.join(base, 'copy');
  const output = sink();
  await installCopy(root, target, { output });
  assert.equal(await fs.readFile(path.join(target, 'config', 'token'), 'utf8'), TOKEN + '\n');
  assert.equal((await fs.stat(path.join(target, 'config'))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(target, 'config', 'token'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(target, 'mcptcl'))).mode & 0o777, 0o700);
  assert.equal(await fs.readFile(path.join(target, 'app', 'src', 'mcptcl.js'), 'utf8'), '// fixture\n');
  await assert.rejects(fs.stat(path.join(target, 'app', '.git')), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(target, 'installation.json'), 'utf8')), {
    repository: REPOSITORY, revision: REVISION, port: 6218,
  });
  assert.match(output.stdout.join('\n'), /已复制安装到/);
});

test('install refuses existing, relative, nested and ancestor destinations', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  await assert.rejects(installCopy(root, 'relative', { output: sink() }), /绝对路径/);
  const existing = path.join(base, 'existing');
  await fs.mkdir(existing);
  await assert.rejects(installCopy(root, existing, { output: sink() }), /已存在/);
  await assert.rejects(installCopy(root, path.join(root, 'nested'), { output: sink() }), /当前安装目录内/);
  await assert.rejects(installCopy(root, base, { output: sink() }), /上级/);
  assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith('.mcptcl-')), []);
});

test('install refuses a configuration that is not private before writing anything', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  await fs.chmod(path.join(root, 'config', 'token'), 0o644);
  await assert.rejects(installCopy(root, path.join(base, 'copy'), { output: sink() }), /token/);
  await assert.rejects(fs.stat(path.join(base, 'copy')), { code: 'ENOENT' });
});

test('upgrade swaps in the new snapshot, preserves config and removes its work directories', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  const next = 'c'.repeat(40);
  let fetched;
  const output = sink();
  const fetchInstaller = async repository => {
    fetched = repository;
    return { revision: next, path: '/nonexistent', cleanup: async () => {} };
  };
  const runInstaller = async (_script, destination) => {
    await makeInstall(destination, { revision: next, token: 'd'.repeat(64) });
    await fs.writeFile(path.join(destination, 'app', 'marker.txt'), 'new');
  };
  assert.equal(await upgrade(root, { output, fetchInstaller, runInstaller }), 0);
  assert.equal(fetched, REPOSITORY);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'installation.json'), 'utf8')).revision, next);
  assert.equal(await fs.readFile(path.join(root, 'config', 'token'), 'utf8'), TOKEN + '\n');
  assert.equal(await fs.readFile(path.join(root, 'app', 'marker.txt'), 'utf8'), 'new');
  assert.deepEqual((await fs.readdir(base)).sort(), ['current']);
  assert.match(output.stdout.join('\n'), /更新完成/);
});

test('upgrade does not install when the pinned revision is already current', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  let ran = false;
  const output = sink();
  const result = await upgrade(root, {
    output,
    fetchInstaller: async () => ({ revision: REVISION, path: '/nonexistent', cleanup: async () => {} }),
    runInstaller: async () => { ran = true; },
  });
  assert.equal(result, 0);
  assert.equal(ran, false);
  assert.match(output.stdout.join('\n'), /已是最新/);
});

test('upgrade leaves the current installation untouched when the installer fails', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  await assert.rejects(upgrade(root, {
    output: sink(),
    fetchInstaller: async () => ({ revision: 'c'.repeat(40), path: '/nonexistent', cleanup: async () => {} }),
    runInstaller: async (_script, destination) => {
      await fs.mkdir(destination, { recursive: true });
      throw new Error('boom');
    },
  }), /boom/);
  assert.equal(await fs.readFile(path.join(root, 'config', 'token'), 'utf8'), TOKEN + '\n');
  assert.deepEqual((await fs.readdir(base)).sort(), ['current']);
});

test('upgrade rejects a snapshot whose revision does not match the installer', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  await assert.rejects(upgrade(root, {
    output: sink(),
    fetchInstaller: async () => ({ revision: 'c'.repeat(40), path: '/nonexistent', cleanup: async () => {} }),
    runInstaller: async (_script, destination) => { await makeInstall(destination, { revision: 'd'.repeat(40) }); },
  }), /revision/);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'installation.json'), 'utf8')).revision, REVISION);
  assert.deepEqual((await fs.readdir(base)).sort(), ['current']);
});

test('installer download pins the expected repository, revision and private mode', async t => {
  const requested = [];
  const installer = await fetchInstallerFor(REPOSITORY, {
    request: async url => {
      requested.push(url);
      return new Response(installerText(REPOSITORY, 'e'.repeat(40)), { status: 200 });
    },
  });
  t.after(() => installer.cleanup());
  assert.deepEqual(requested, ['https://raw.githubusercontent.com/AndyerNotFound/termux-mcp/main/install.sh']);
  assert.equal(installer.revision, 'e'.repeat(40));
  assert.equal((await fs.stat(installer.path)).mode & 0o777, 0o600);
  assert.match(await fs.readFile(installer.path, 'utf8'), /APP_REVISION/);
});

test('installer download rejects a script from another repository', async () => {
  await assert.rejects(fetchInstallerFor(REPOSITORY, {
    request: async () => new Response(installerText('https://github.com/evil/repo.git', 'e'.repeat(40))),
  }), /仓库/);
});

test('installer download caps oversized scripts', async () => {
  const oversized = '#!/usr/bin/env bash\n' + 'x'.repeat(300 * 1024);
  await assert.rejects(fetchInstallerFor(REPOSITORY, { request: async () => new Response(oversized) }), /过大/);
});

test('repository parsing rejects URL tricks', () => {
  assert.deepEqual(parseRepository(REPOSITORY), { owner: 'AndyerNotFound', name: 'termux-mcp' });
  for (const value of ['http://github.com/a/b.git', 'https://github.com/a/b.git?x=1', 'https://github.com/a/../b.git', 'https://github.com/a/b']) {
    assert.throws(() => parseRepository(value), /repository/);
  }
});

test('mcptcl exposes help, install and usage exit codes', async t => {
  const base = await temporaryDirectory(t);
  const root = path.join(base, 'current');
  await makeInstall(root);
  const output = sink();
  assert.equal(await main(['--help'], { output, root }), 0);
  assert.match(output.stdout.join('\n'), /upgrade/);
  assert.equal(await main(['install', path.join(base, 'copy')], { output, root }), 0);
  await fs.stat(path.join(base, 'copy', 'mcptcl'));
  assert.equal(await main(['bogus'], { output, root }), 2);
  assert.equal(await main([], { output, root: '' }), 1);
});
