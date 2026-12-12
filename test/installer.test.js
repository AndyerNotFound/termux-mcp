const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { temporaryDirectory, runProcess } = require('./helpers');

const repository = path.join(__dirname, '..');
const installer = path.join(repository, 'install.sh');
const commandFixture = path.join(__dirname, 'fixtures', 'installer-command.js');
const realBash = execFileSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();

async function fixture(t, options = {}) {
  const root = await temporaryDirectory(t);
  const home = path.join(root, "home with 'quotes'");
  const prefix = path.join(root, 'prefix');
  const bin = path.join(prefix, 'bin');
  const application = path.join(root, 'application-fixture');
  for (const directory of [home, bin, application]) await fs.mkdir(directory, { recursive: true });
  const revision = (await fs.readFile(installer, 'utf8')).match(/readonly APP_REVISION='([a-f0-9]{40})'/)[1];
  const destination = options.customDestination ? path.join(home, 'custom install') : path.join(home, 'termux-mcp');
  const log = path.join(root, 'commands.log');
  const capture = path.join(root, 'launch-capture.json');
  const stateFile = path.join(root, 'state.json');
  const mktemp = execFileSync('sh', ['-c', 'command -v mktemp'], { encoding: 'utf8' }).trim();
  const state = { bin, application, destination, log, revision, node: process.execPath, commandFixture, mktemp, ...options };
  await fs.writeFile(stateFile, JSON.stringify(state));
  for (const name of ['bash', 'mkdir', 'mktemp', 'chmod', 'mv', 'rm', 'dirname', 'cat', 'ln', 'readlink']) {
    const actual = execFileSync('sh', ['-c', 'command -v "$1"', 'fixture', name], { encoding: 'utf8' }).trim();
    await fs.symlink(actual, path.join(bin, name));
  }
  const mock = '#!' + process.execPath + '\n' + await fs.readFile(commandFixture, 'utf8');
  for (const name of ['pkg', 'git', 'npm']) {
    if (!(options.missing || []).includes(name)) await fs.writeFile(path.join(bin, name), mock, { mode: 0o700 });
  }
  if (options.oldNode) await fs.writeFile(path.join(bin, 'node'), mock, { mode: 0o700 });
  else if (!(options.missing || []).includes('node')) await fs.symlink(process.execPath, path.join(bin, 'node'));
  if (options.insecurePermissions) {
    await fs.unlink(path.join(bin, 'mktemp'));
    await fs.writeFile(path.join(bin, 'mktemp'), mock, { mode: 0o700 });
  }
  for (const name of ['package.json', 'package-lock.json']) await fs.copyFile(path.join(repository, name), path.join(application, name));
  const entry = `const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const token = process.env.MCP_AUTH_TOKEN || '';
fs.writeFileSync(process.env.INSTALLER_CAPTURE, JSON.stringify({
  entry: path.basename(__filename), args: process.argv.slice(2),
  tokenLength: token.length, tokenDigest: crypto.createHash('sha256').update(token).digest('hex'),
  servers: process.env.MCP_SERVERS_FILE, port: process.env.MCP_PORT, root: process.env.TERMUX_MCP_ROOT || null,
}), { mode: 0o600 });`;
  await fs.writeFile(path.join(application, 'index.js'), entry);
  await fs.writeFile(path.join(application, '.llm_mcp.js'), entry);
  await fs.mkdir(path.join(application, 'src'), { recursive: true });
  await fs.writeFile(path.join(application, 'src', 'mcptcl.js'), entry);
  await fs.writeFile(path.join(home, '.mcp_servers.json'), 'existing client settings');
  await fs.writeFile(path.join(home, '.bashrc'), 'existing shell settings');
  const env = { ...process.env, HOME: home, PREFIX: prefix, PATH: bin, INSTALLER_FIXTURE_STATE: stateFile, INSTALLER_CAPTURE: capture };
  delete env.TERMUX_MCP_INSTALL_DIR;
  if (options.customDestination) env.TERMUX_MCP_INSTALL_DIR = destination;
  async function records() {
    try { return (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  async function noStagingLeft() {
    const parent = path.dirname(destination);
    try { assert.equal((await fs.readdir(parent)).some(name => name.startsWith('.termux-mcp-stage.') && name !== '.termux-mcp-stage.keep'), false); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { root, home, prefix, bin, destination, env, revision, capture, records, noStagingLeft,
    run: () => runProcess(realBash, [installer], { env }),
    runPiped: script => runProcess(realBash, [], { env, input: script }) };
}

test('README documents the installer URL and one-liner that this repository ships', async () => {
  const readme = await fs.readFile(path.join(repository, 'README.md'), 'utf8');
  const source = await fs.readFile(installer, 'utf8');
  const declared = source.match(/readonly REPOSITORY='https:\/\/github\.com\/([^/']+)\/([^/']+)\.git'/);
  assert.ok(declared, 'installer must declare its source repository');
  const url = `https://raw.githubusercontent.com/${declared[1]}/${declared[2]}/main/install.sh`;
  const commands = [...readme.matchAll(/```bash\r?\n([\s\S]*?)```/g)].map(match => match[1]);
  const command = commands.find(candidate => candidate.includes(url));
  assert.ok(command, 'README must show a bash block containing ' + url);
  assert.ok(command.includes('curl -fsSL ' + url + ' | bash'), 'README must document the curl | bash form');
  const syntax = await runProcess(realBash, ['-n'], { input: command });
  assert.equal(syntax.code, 0, syntax.stderr);
});

test('the documented curl | bash form works when the script arrives on stdin', async t => {
  const f = await fixture(t);
  const result = await f.runPiped(await fs.readFile(installer, 'utf8'));
  assert.equal(result.code, 0, result.stderr);
  await fs.stat(path.join(f.destination, 'start'));
  await fs.stat(path.join(f.destination, 'client'));
  await f.noStagingLeft();
});

test('installer help is read-only and available outside Termux', async () => {
  const result = await runProcess(realBash, [installer, '--help'], { env: { ...process.env, PREFIX: '' } });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Existing destinations.*refused/);
  assert.match(result.stdout, /Default: \$HOME\/termux-mcp/);
  assert.match(result.stdout, /mcptcl/);
});

test('installer rejects non-Termux environments before touching package or app state', async t => {
  const f = await fixture(t);
  f.env.PREFIX = '';
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /inside Termux/);
  assert.deepEqual(await f.records(), []);
  await assert.rejects(fs.stat(f.destination), { code: 'ENOENT' });
});

test('installer uses a pinned source and locked script-free dependencies, with private non-repository secrets', async t => {
  const f = await fixture(t);
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  const token = (await fs.readFile(path.join(f.destination, 'config', 'token'), 'utf8')).trim();
  assert.equal(/^[a-f0-9]{64}$/.test(token), true);
  assert.equal(result.stdout.includes(token) || result.stderr.includes(token), false, 'token must never appear in logs');
  assert.equal((await fs.stat(path.join(f.destination, 'config'))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(f.destination, 'config', 'token'))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(f.destination, 'start'))).mode & 0o777, 0o700);
  const servers = JSON.parse(await fs.readFile(path.join(f.destination, 'config', 'servers.json'), 'utf8'));
  assert.equal(servers.servers.termux.headers.Authorization, 'Bearer ${MCP_AUTH_TOKEN}');
  assert.equal(servers.servers.termux.url, 'http://127.0.0.1:6218/sse');
  const metadata = JSON.parse(await fs.readFile(path.join(f.destination, 'installation.json'), 'utf8'));
  assert.equal(metadata.revision, f.revision);
  await assert.rejects(fs.stat(f.capture), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.destination, 'app', 'config', 'token')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(f.home, '.mcp_servers.json'), 'utf8'), 'existing client settings');
  assert.equal(await fs.readFile(path.join(f.home, '.bashrc'), 'utf8'), 'existing shell settings');
  const records = await f.records();
  const fetch = records.find(record => record.name === 'git' && record.args.includes('fetch'));
  assert.ok(fetch.args.includes(f.revision));
  assert.ok(fetch.args.includes('http.followRedirects=false'));
  const npm = records.find(record => record.name === 'npm');
  for (const flag of ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--registry=https://registry.npmjs.org/']) assert.ok(npm.args.includes(flag));
  assert.equal(records.some(record => record.name === 'pkg'), false);
  const start = await runProcess(path.join(f.destination, 'start'), [], { env: f.env });
  assert.equal(start.code, 0, start.stderr);
  let captured = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  assert.equal(captured.entry, 'index.js');
  assert.equal(captured.root, f.destination);
  assert.equal(captured.port, '6218');
  assert.equal(captured.tokenLength, 64);
  assert.equal(captured.tokenDigest, crypto.createHash('sha256').update(token).digest('hex'));
  const client = await runProcess(path.join(f.destination, 'client'), ['call', 'termux::shell', '{"command":"printf hello"}'], { env: f.env });
  assert.equal(client.code, 0, client.stderr);
  captured = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  assert.equal(captured.entry, '.llm_mcp.js');
  assert.deepEqual(captured.args, ['call', 'termux::shell', '{"command":"printf hello"}']);
  assert.equal(captured.servers, path.join(f.destination, 'config', 'servers.json'));
  const command = path.join(f.prefix, 'bin', 'mcptcl');
  assert.equal((await fs.lstat(command)).isSymbolicLink(), true);
  assert.equal(await fs.readlink(command), path.join(f.destination, 'mcptcl'));
  const admin = await runProcess(command, [], { env: f.env });
  assert.equal(admin.code, 0, admin.stderr);
  captured = JSON.parse(await fs.readFile(f.capture, 'utf8'));
  assert.equal(captured.entry, 'mcptcl.js');
  assert.equal(captured.tokenLength, 0);
  assert.equal(captured.port, undefined);
  assert.equal(captured.root, f.destination);
  assert.match(result.stdout, /Global command: mcptcl/);
  assert.match(result.stdout, /mcptcl.* --help/);
  await f.noStagingLeft();
});

test('custom private destinations work without inheriting repository or insecure TLS overrides', async t => {
  const f = await fixture(t, { customDestination: true });
  Object.assign(f.env, { GIT_DIR: '/unrelated/repository', GIT_WORK_TREE: '/unrelated/worktree', GIT_CONFIG_COUNT: '1', GIT_CONFIG_PARAMETERS: 'untrusted', GIT_SSL_NO_VERIFY: 'true' });
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  for (const record of (await f.records()).filter(record => record.name === 'git')) {
    assert.deepEqual(record.gitEnvironment, {});
    assert.ok(record.args.includes('http.sslVerify=true'));
  }
  await fs.stat(path.join(f.destination, 'start'));
  await assert.rejects(fs.lstat(path.join(f.prefix, 'bin', 'mcptcl')), { code: 'ENOENT' });
  await f.noStagingLeft();
});

test('invalid relative destinations fail before package installation', async t => {
  const f = await fixture(t, { missing: ['node', 'npm', 'git'] });
  f.env.TERMUX_MCP_INSTALL_DIR = 'relative-path';
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /must be an absolute path/);
  assert.deepEqual(await f.records(), []);
});

test('missing tools include the separately packaged Termux npm, without unsigned repository options', async t => {
  const f = await fixture(t, { missing: ['node', 'npm', 'git'] });
  const result = await f.run();
  assert.equal(result.code, 0, result.stderr);
  const packages = (await f.records()).find(record => record.name === 'pkg');
  assert.deepEqual(packages.args, ['install', '-y', 'nodejs-lts', 'npm', 'git']);
});

test('an unsupported existing Node fails without replacing it or installing other packages', async t => {
  const f = await fixture(t, { oldNode: true, missing: ['npm', 'git'] });
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Existing Node is unsupported/);
  assert.equal((await f.records()).some(record => ['pkg', 'git', 'npm'].includes(record.name)), false);
  await assert.rejects(fs.stat(f.destination), { code: 'ENOENT' });
});

test('an existing mcptcl command blocks installation before any package work', async t => {
  const f = await fixture(t, { missing: ['node', 'npm', 'git'] });
  await fs.writeFile(path.join(f.prefix, 'bin', 'mcptcl'), 'existing', { mode: 0o700 });
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /already exists/);
  assert.deepEqual(await f.records(), []);
  await assert.rejects(fs.stat(f.destination), { code: 'ENOENT' });
});

for (const kind of ['directory', 'file', 'dangling symlink']) {
  test('an existing destination (' + kind + ') is never overwritten', async t => {
    const f = await fixture(t, { missing: ['node', 'npm', 'git'] });
    await fs.mkdir(path.dirname(f.destination), { recursive: true });
    if (kind === 'directory') {
      await fs.mkdir(f.destination);
      await fs.writeFile(path.join(f.destination, 'keep'), 'unchanged');
    } else if (kind === 'file') await fs.writeFile(f.destination, 'unchanged');
    else await fs.symlink(f.destination + '-missing', f.destination);
    const result = await f.run();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /destination already exists/);
    assert.deepEqual(await f.records(), []);
    if (kind === 'directory') assert.equal(await fs.readFile(path.join(f.destination, 'keep'), 'utf8'), 'unchanged');
    else if (kind === 'file') assert.equal(await fs.readFile(f.destination, 'utf8'), 'unchanged');
    else assert.equal((await fs.lstat(f.destination)).isSymbolicLink(), true);
  });
}

test('wrong source revisions fail before dependency installation and cleanup preserves other staging directories', async t => {
  const f = await fixture(t, { wrongRevision: true });
  const foreign = path.join(path.dirname(f.destination), '.termux-mcp-stage.keep');
  await fs.mkdir(foreign, { recursive: true });
  await fs.writeFile(path.join(foreign, 'keep'), 'not owned by this installer');
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /does not match the pinned/);
  assert.equal((await f.records()).some(record => record.name === 'npm'), false);
  assert.equal(await fs.readFile(path.join(foreign, 'keep'), 'utf8'), 'not owned by this installer');
  await f.noStagingLeft();
});

test('dependency installation failure does not publish a partial application', async t => {
  const f = await fixture(t, { npmFails: true });
  const result = await f.run();
  assert.notEqual(result.code, 0);
  await assert.rejects(fs.stat(f.destination), { code: 'ENOENT' });
  await f.noStagingLeft();
});

test('a destination that appears during installation is preserved, not merged or replaced', async t => {
  const f = await fixture(t, { destinationAppears: true });
  const result = await f.run();
  assert.notEqual(result.code, 0);
  assert.equal(await fs.readFile(path.join(f.destination, 'other-user-file'), 'utf8'), 'preserve this');
  await assert.rejects(fs.stat(path.join(f.destination, 'app')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(path.join(f.prefix, 'bin', 'mcptcl')), { code: 'ENOENT' });
  await f.noStagingLeft();
});

test('filesystems that cannot protect private directories are refused before a token is written', async t => {
  const f = await fixture(t, { insecurePermissions: true });
  const result = await f.run();
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /enforce private directory permissions/);
  await assert.rejects(fs.stat(f.destination), { code: 'ENOENT' });
  await f.noStagingLeft();
});

test('launchers fail closed when the private token file is invalid', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).code, 0);
  await fs.writeFile(path.join(f.destination, 'config', 'token'), 'invalid\n');
  const result = await runProcess(path.join(f.destination, 'start'), [], { env: f.env });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Invalid private MCP token/);
  await assert.rejects(fs.stat(f.capture), { code: 'ENOENT' });
});
