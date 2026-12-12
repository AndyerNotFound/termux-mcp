const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { main } = require('../src/mcptcl');
const { readSecurity, setRule } = require('../src/security-config');
const { createPathPolicy } = require('../src/path-policy');
const { DEFAULT_LIMITS } = require('../src/files');
const { registerShizuku, setShizuku, elevatedRead, makeShellCommand, listResult } = require('../src/shizuku');
const { runProcess, sink, temporaryDirectory } = require('./helpers');

async function fixture(t, options = {}) {
  const base = await fs.realpath(await temporaryDirectory(t, path.join(__dirname, '..')));
  const root = path.join(base, 'install');
  const directory = path.join(base, 'rish-home');
  await fs.mkdir(root, { mode: 0o700 });
  await fs.mkdir(path.join(root, 'config'), { mode: 0o700 });
  await fs.mkdir(directory, { mode: 0o700 });
  const script = path.join(directory, 'rish');
  const dex = path.join(directory, 'rish_shizuku.dex');
  await fs.writeFile(script, '#!/system/bin/sh\nexit 5\n', { mode: 0o700 });
  // Probe with a separate file: proot can toggle owner-write during reads of
  // a read-only inode, changing ctime. Model that mode bit only in the fixture
  // when needed; the real permission and metadata checks stay in production.
  const probe = path.join(base, 'mode-probe');
  await fs.writeFile(probe, '', { mode: 0o400 });
  const hasReadOnlyMode = ((await fs.lstat(probe)).mode & 0o222) === 0;
  await fs.writeFile(dex, 'dex\n039\x00testing', { mode: hasReadOnlyMode ? 0o400 : 0o600 });
  let pretendReadonly = true;
  if (!hasReadOnlyMode) {
    const open = fs.open.bind(fs);
    t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === dex) {
        const stat = handle.stat.bind(handle);
        handle.stat = async (...args) => {
          const info = await stat(...args);
          if (pretendReadonly) info.mode &= ~0o222;
          return info;
        };
      }
      return handle;
    });
  }
  const dexMode = async readonly => {
    pretendReadonly = readonly;
    if (hasReadOnlyMode) await fs.chmod(dex, readonly ? 0o400 : 0o600);
  };
  const calls = [];
  async function run(bin, args, runOptions) {
    calls.push({ bin, args, runOptions });
    return { stdout: options.response ?? 'TMCP1:2000\n', stderr: options.stderr || '', code: options.code ?? 0 };
  }
  return { base, root, directory, script, dex, dexMode, calls, run };
}

test('shizuku-setup registers already imported files in place, without executing or rewriting them', async t => {
  const f = await fixture(t);
  const script = await fs.readFile(f.script);
  const dex = await fs.readFile(f.dex);
  const before = (await fs.stat(f.dex)).mode;
  const output = sink();
  assert.equal(await main(['shizuku-setup', f.directory], { root: f.root, output }), 0);
  const { shizuku } = await readSecurity(f.root);
  assert.equal(shizuku.directory, f.directory);
  assert.equal(shizuku.enabled, false);
  assert.match(shizuku.fingerprints.rish, /^[a-f0-9]{64}$/);
  assert.deepEqual(await fs.readFile(f.script), script);
  assert.deepEqual(await fs.readFile(f.dex), dex);
  assert.equal((await fs.stat(f.dex)).mode, before);
  assert.deepEqual((await fs.readdir(f.directory)).sort(), ['rish', 'rish_shizuku.dex']);
  await assert.rejects(setRule(f.root, '600', f.directory), /受保护/);
  assert.match(output.stdout.join('\n'), /保持关闭/);
});

test('on verifies ADB shell authorization, uses a clean environment, and off never runs rish', async t => {
  const f = await fixture(t);
  await assert.rejects(setShizuku(f.root, true, { run: f.run }), /先运行/);
  await registerShizuku(f.root, f.directory);
  await setShizuku(f.root, true, { run: f.run });
  assert.equal((await readSecurity(f.root)).shizuku.enabled, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].bin, '/system/bin/sh');
  assert.deepEqual(f.calls[0].args.slice(0, 2), [f.script, '-c']);
  assert.match(f.calls[0].args[2], /set -- 'probe'/);
  assert.deepEqual(Object.keys(f.calls[0].runOptions.env).sort(), ['PATH', 'RISH_APPLICATION_ID', 'RISH_PRESERVE_ENV']);
  assert.equal(f.calls[0].runOptions.env.RISH_PRESERVE_ENV, '0');
  const output = sink();
  assert.equal(await main(['shizuku', 'off'], { root: f.root, output }), 0);
  assert.equal((await readSecurity(f.root)).shizuku.enabled, false);
  assert.equal(f.calls.length, 1);
});

test('invalid registration and authorization fail closed without persisting a new grant', async t => {
  const f = await fixture(t, { response: '0\n' });
  const alias = path.join(f.base, 'alias');
  await fs.symlink(f.directory, alias);
  await assert.rejects(registerShizuku(f.root, alias), /真实私有目录/);
  const wildcard = path.join(f.base, 'rish[backup]');
  await fs.mkdir(wildcard, { mode: 0o700 });
  await assert.rejects(registerShizuku(f.root, wildcard), /不允许空白、通配符/);
  await f.dexMode(false);
  await assert.rejects(registerShizuku(f.root, f.directory), /只读/);
  await f.dexMode(true);
  await registerShizuku(f.root, f.directory);
  await assert.rejects(setShizuku(f.root, true, { run: f.run }), /未能验证/);
  assert.equal((await readSecurity(f.root)).shizuku.enabled, false);
  await fs.writeFile(f.script, '#!/system/bin/sh\nexit 1\n');
  await assert.rejects(setShizuku(f.root, true, { run: f.run }), /已更改/);
  assert.equal(f.calls.length, 1, 'modified rish was not invoked');
});

test('elevated bridge restricts actions and roots, verifies authorization, and suppresses backend stderr', async t => {
  const f = await fixture(t, { stderr: 'sensitive backend detail', code: 1 });
  await registerShizuku(f.root, f.directory);
  const security = await readSecurity(f.root);
  security.shizuku.enabled = true;
  const target = '/data/local/tmp/mcp-canary';
  const policy = createPathPolicy([{ path: target, mode: '400' }]);
  const elevate = request => elevatedRead(request, f.run);
  const request = { target, policy, security, limits: DEFAULT_LIMITS, error: { code: 'EACCES' } };
  assert.equal(await elevate({ ...request, args: { action: 'append' } }), undefined);
  assert.equal(await elevate({ ...request, target: '/data/user/0/private', args: { action: 'read_file' } }), undefined);
  assert.equal(await elevate({ ...request, args: { action: 'read_file' }, error: { code: 'ENOENT' } }), undefined);
  assert.equal(f.calls.length, 0);
  const result = await elevate({ ...request, args: { action: 'read_file' } }).catch(error => error);
  assert.match(result.message, /Shizuku 请求失败/);
  assert.equal(result.message.includes('sensitive backend detail'), false);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].args[2], /set -- 'read_file' '\/data\/local\/tmp\/mcp-canary'/);
});

test('the Shizuku shell bridge reads literal names and rejects links in a local fixture', async t => {
  const base = await fs.realpath(await temporaryDirectory(t));
  const target = path.join(base, "name with [brackets] and 'quotes'");
  await fs.writeFile(target, 'fixture data');
  const alias = path.join(base, 'symlink');
  await fs.symlink(target, alias);
  function localBridge(action, file) {
    // Run only this fixture with host applets and a simulated ADB UID/storage
    // root. The actual Shizuku integration still needs device verification.
    const code = makeShellCommand(action, file, 64)
      .replace('PATH=/system/bin', 'PATH=/usr/bin:/bin')
      .replace('[ "$(id -u)" = 2000 ]', '[ 2000 = 2000 ]')
      .replace('/storage/emulated/0/*)', '"$BRIDGE_FIXTURE"/*)');
    return runProcess('/bin/sh', ['-c', code], { env: { BRIDGE_FIXTURE: base } });
  }
  const result = await localBridge('read_file', target);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'fixture data');
  const info = await localBridge('info', target);
  assert.equal(info.code, 0, info.stderr);
  assert.match(info.stdout, /^file 12 [0-7]+ \d+\n$/);
  assert.equal((await localBridge('read_file', alias)).code, 21);
});

test('Shizuku listing strips denied entries and treats paths as arguments, not shell code', async () => {
  const target = '/data/local/tmp/mcp';
  const policy = createPathPolicy([{ path: target, mode: '400' }, { path: target + '/private', mode: '000' }]);
  const framed = ['visible', 'file 4 123', 'private', 'file 27 123', 'nested/name', 'file 1 123', ''].join('\x00');
  assert.deepEqual(JSON.parse(listResult(target, framed, policy)).map(row => row.name), ['visible']);
  assert.throws(() => listResult(target, 'unframed', policy), /无效的目录信息/);
  const awkward = "space and 'quotes' ; $literal";
  const assignment = makeShellCommand('read_file', target + '/' + awkward, 32).split('\n', 1)[0];
  const result = await runProcess('/bin/sh', ['-c', assignment + '\nprintf "%s" "$2"']);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, target + '/' + awkward);
});
