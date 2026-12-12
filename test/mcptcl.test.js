const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { installCopy, upgrade, fetchInstallerFor, parseRepository } = require('../src/install-manager');
const { main } = require('../src/mcptcl');
const { temporaryDirectory, sink, runProcess } = require('./helpers');
const { setRule, readSecurity, updateSecurity } = require('../src/security-config');
const { readRegistry } = require('../src/install-registry');
const { isSafeAncestor } = require('../src/private-state');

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
  if (!options.noDependencies) {
    // Only module resolution is required by setup. Use tiny offline stand-ins.
    const modules = path.join(root, 'app', 'node_modules');
    for (const name of ['async-mutex', 'express', 'minimatch', 'zod']) {
      await fs.mkdir(path.join(modules, name), { recursive: true });
      await fs.writeFile(path.join(modules, name, 'index.js'), '// fixture dependency\n');
    }
    const sdk = path.join(modules, '@modelcontextprotocol', 'sdk', 'server');
    await fs.mkdir(sdk, { recursive: true });
    await fs.writeFile(path.join(sdk, 'index.js'), '// fixture SDK\n');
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

test('install has private modes, an independent token and deny-by-default security', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root);
  await setRule(root, '600', path.join(base, 'allowed'));
  await updateSecurity(root, config => {
    config.shizuku = { directory: path.join(base, 'rish-home'), enabled: true, fingerprints: { rish: 'a'.repeat(64), dex: 'b'.repeat(64) } };
  });
  const target = path.join(base, "copy with 'quotes'");
  const output = sink();
  await installCopy(root, target, { output, name: 'backup-2' });
  const token = (await fs.readFile(path.join(target, 'config', 'token'), 'utf8')).trim();
  assert.ok(/^[a-f0-9]{64}$/.test(token) && token !== TOKEN, 'generated an independent token');
  assert.equal(output.stdout.join('\n').includes(token), false);
  assert.deepEqual((await readSecurity(target)).rules, []);
  assert.deepEqual((await readSecurity(target)).shizuku, { directory: null, enabled: false });
  assert.equal((await fs.stat(path.join(target, 'config'))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(target, 'config', 'token'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(target, 'mcptcl'))).mode & 0o777, 0o700);
  assert.equal(await fs.readFile(path.join(target, 'app', 'src', 'mcptcl.js'), 'utf8'), '// fixture\n');
  await assert.rejects(fs.stat(path.join(target, 'app', '.git')), { code: 'ENOENT' });
  const { id, ...metadata } = JSON.parse(await fs.readFile(path.join(target, 'installation.json'), 'utf8'));
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.deepEqual(metadata, { repository: REPOSITORY, revision: REVISION, port: 6218 });
  assert.deepEqual((await readRegistry(root)).installs, [{ id, path: target, name: 'backup-2' }]);
  assert.match(output.stdout.join('\n'), /已安装到/);
});

test('install refuses existing, relative, nested and ancestor destinations', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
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

test('ancestor validation permits only Android system-owned data roots or trusted Unix directories', async t => {
  const directory = await temporaryDirectory(t);
  const stat = await fs.lstat(directory);
  const termuxUid = 10123;
  Object.assign(stat, { uid: 1000, gid: 1000, mode: 0o40771 });
  for (const parent of ['/data', '/data/data', '/data/user/0', '/data/user_de/10']) {
    assert.equal(isSafeAncestor(parent, stat, 'android', termuxUid), true);
  }
  assert.equal(isSafeAncestor('/data/local/tmp', stat, 'android', termuxUid), false);
  assert.equal(isSafeAncestor('/data/data', stat, 'linux', termuxUid), false);
  stat.mode |= 0o002;
  assert.equal(isSafeAncestor('/data/data', stat, 'android', termuxUid), false);
  Object.assign(stat, { uid: termuxUid + 1, gid: 1000, mode: 0o40771 });
  assert.equal(isSafeAncestor('/data/data', stat, 'android', termuxUid), false);
  stat.mode = 0o41777;
  assert.equal(isSafeAncestor('/tmp', stat, 'linux', termuxUid), false);
  stat.uid = 0;
  assert.equal(isSafeAncestor('/tmp', stat, 'linux', termuxUid), true);
});

test('install refuses a configuration that is not private before writing anything', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root);
  await fs.chmod(path.join(root, 'config', 'token'), 0o644);
  await assert.rejects(installCopy(root, path.join(base, 'copy'), { output: sink() }), /token/);
  await assert.rejects(fs.stat(path.join(base, 'copy')), { code: 'ENOENT' });
});

test('upgrade swaps in the new snapshot, preserves config and retains a rollback point', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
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
  const siblings = await fs.readdir(base);
  const rollback = siblings.find(name => name.startsWith('.termux-mcp-previous.'));
  assert.ok(rollback);
  assert.equal(siblings.length, 2);
  assert.equal(JSON.parse(await fs.readFile(path.join(base, rollback, 'installation.json'), 'utf8')).revision, REVISION);
  assert.match(output.stdout.join('\n'), /更新完成/);
});

test('upgrade does not install when the pinned revision is already current', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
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
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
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
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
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
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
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

test('setup repairs only missing entrypoints and preserves custom settings', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root);
  const output = sink();
  const copy = path.join(base, 'copy');
  await main(['install', copy, 'desk'], { root, output });
  const tokenPath = path.join(copy, 'config', 'token');
  const original = await fs.readFile(tokenPath);
  await setRule(copy, '400', path.join(base, 'work'));
  await fs.unlink(path.join(copy, 'client'));
  await fs.unlink(path.join(copy, 'config', 'servers.json'));
  await main(['setup', 'desk'], { root, output });
  await main(['setup', copy], { root, output });
  assert.ok((await fs.readFile(tokenPath)).equals(original), 'kept the installation token');
  assert.equal((await readSecurity(copy)).rules[0].mode, '400');
  assert.equal((await fs.stat(path.join(copy, 'client'))).mode & 0o777, 0o700);
  const result = await runProcess(path.join(copy, 'client'), []);
  assert.equal(result.code, 0, result.stderr);
  await assert.rejects(main(['install', path.join(base, 'collision'), 'desk'], { root, output }), /已登记/);
  await assert.rejects(fs.stat(path.join(base, 'collision')), { code: 'ENOENT' });
});

test('setup refuses missing dependencies without inventing a config or starting services', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root, { noDependencies: true });
  await fs.unlink(path.join(root, 'start'));
  await assert.rejects(main(['setup', root], { root, output: sink() }), /依赖/);
  await assert.rejects(fs.stat(path.join(root, 'start')), { code: 'ENOENT' });
  assert.equal((await readSecurity(root)).rules.length, 0);
});

test('uninstall removes only the registered copy, its exact entries, and its alias', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root);
  const copy = path.join(base, 'copy');
  const output = sink();
  await main(['install', copy, 'desk_2'], { root, output });
  const keep = path.join(copy, 'notes.txt');
  await fs.writeFile(keep, 'personal');
  const personalAppFile = path.join(copy, 'app', 'keep.txt');
  await fs.writeFile(personalAppFile, 'keep inside app');
  await assert.rejects(main(['uninstall', 'desk_2'], { root, output }), /新增或已更改/);
  assert.equal(await fs.readFile(personalAppFile, 'utf8'), 'keep inside app');
  await fs.unlink(personalAppFile);
  await main(['uninstall', 'desk_2'], { root, output });
  assert.equal(await fs.readFile(keep, 'utf8'), 'personal');
  assert.deepEqual(await fs.readdir(copy), ['notes.txt']);
  assert.deepEqual((await readRegistry(root)).installs, []);
  await assert.rejects(main(['setup', 'desk_2'], { root, output }), /未找到安装名称/);
  await assert.rejects(main(['uninstall', root], { root, output }), /当前安装目录/);
});

test('uninstall neither follows changed destinations nor deletes another installation', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root);
  const copy = path.join(base, 'copy');
  const moved = path.join(base, 'moved');
  const output = sink();
  await main(['install', copy, 'remote'], { root, output });
  await fs.rename(copy, moved);
  await fs.symlink(moved, copy);
  await assert.rejects(main(['uninstall', 'remote'], { root, output }), /private/);
  await fs.unlink(copy);
  await makeInstall(copy);
  await assert.rejects(main(['uninstall', 'remote'], { root, output }), /标识不符/);
  assert.equal((await readRegistry(root)).installs.length, 1);
  assert.equal((await fs.lstat(path.join(moved, 'start'))).isFile(), true);
});

test('upgrade of a managed copy preserves its ID, ACL and independent token', async t => {
  const base = await temporaryDirectory(t, path.join(__dirname, '..'));
  const root = path.join(base, 'current');
  await makeInstall(root);
  const copy = path.join(base, 'copy');
  const output = sink();
  await main(['install', copy, 'upgradeable'], { root, output });
  const [{ id }] = (await readRegistry(root)).installs;
  const tokenPath = path.join(copy, 'config', 'token');
  const original = await fs.readFile(tokenPath);
  await setRule(copy, '400', path.join(base, 'work'));
  const revision = 'e'.repeat(40);
  await upgrade(copy, { output, fetchInstaller: async () => ({ revision, path: '/unused' }),
    runInstaller: async (_script, destination) => makeInstall(destination, { revision }) });
  const metadata = JSON.parse(await fs.readFile(path.join(copy, 'installation.json'), 'utf8'));
  assert.equal(metadata.id, id);
  assert.equal(metadata.revision, revision);
  assert.ok((await fs.readFile(tokenPath)).equals(original), 'kept the installation token');
  assert.equal((await readSecurity(copy)).rules[0].mode, '400');
  await main(['uninstall', 'upgradeable'], { root, output });
  await assert.rejects(fs.stat(copy), { code: 'ENOENT' });
});
