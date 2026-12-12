const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { main } = require('../src/mcptcl');
const { readSecurity, updateSecurity, defaultSecurity } = require('../src/security-config');
const { executionEnv, intercepted } = require('../src/execution-policy');
const { temporaryDirectory, sink } = require('./helpers');

async function fixture(t) {
  const base = await fs.realpath(await temporaryDirectory(t));
  const root = path.join(base, 'install');
  await fs.mkdir(path.join(root, 'config'), { recursive: true, mode: 0o700 });
  const output = sink();
  const cli = (...args) => main(args, { root, output });
  const policy = async () => (await readSecurity(root)).execution;
  return { root, base, output, cli, policy };
}

test('existing policies opt into no execution; invalid changes never publish', async t => {
  const { root, policy, cli, output } = await fixture(t);
  await fs.writeFile(path.join(root, 'config', 'security.json'), JSON.stringify(defaultSecurity()), { mode: 0o600 });
  assert.deepEqual((await policy()).tools, ['file']);
  await assert.rejects(updateSecurity(root, state => state.execution.tools.push('unknown')), /Invalid MCP/);
  assert.deepEqual((await policy()).tools, ['file']);
  assert.equal(await cli('tools', 'enable', 'unknown'), 2);
  assert.equal(await cli('tools', 'enable', 'test'), 0);
  assert.deepEqual((await policy()).tools, ['file', 'test']);
  assert.equal(await cli('tools', 'disable', 'test'), 0);
  assert.equal(await cli('doctor'), 0);
  assert.match(output.stdout.join('\n'), /node: installed/);
});

test('coding preset gives no implicit write or remote grant; reset clears remote approvals', async t => {
  const { cli, base, policy, output } = await fixture(t);
  assert.equal(await cli('setup', '--git'), 0);
  assert.equal(await cli('tools', 'preset', 'coding'), 0);
  assert.deepEqual((await policy()).tools, ['shell', 'git', 'test']);
  assert.deepEqual((await policy()).git, ['read']);
  await cli('git', 'disable', 'read');
  await cli('tools', 'enable', 'git');
  assert.deepEqual((await policy()).git, []);
  await cli('git', 'enable', 'remote');
  await assert.rejects(cli('git', 'allow', base, 'origin', 'https://user@example.invalid/r'), /HTTPS/);
  await cli('git', 'allow', base, 'origin', 'https://example.invalid/org/repo.git');
  assert.equal((await policy()).remotes.length, 1);
  await cli('git', 'status');
  assert.equal(output.stdout.join(' ').includes('example.invalid'), false);
  await cli('tools', 'preset', 'default');
  assert.deepEqual(await policy(), { tools: ['file'], git: [], remotes: [], intercept: [] });
});

test('missing Git fails enable atomically with setup guidance', async t => {
  const { cli, policy, base } = await fixture(t);
  const original = process.env.PATH;
  try {
    process.env.PATH = base;
    await assert.rejects(cli('tools', 'preset', 'coding'), /mcptcl setup --git/);
    await assert.rejects(cli('tools', 'enable', 'git'), /GIT_NOT_INSTALLED/);
    assert.deepEqual((await policy()).tools, ['file']);
  } finally { process.env.PATH = original; }
});

test('local setup uses only the selected pkg package, rechecks installation and leaves grants alone', async t => {
  const { cli, policy, base } = await fixture(t);
  const bin = path.join(base, 'bin');
  await fs.mkdir(bin);
  const pkg = `#!${process.execPath}
const fs = require('node:fs');
if (JSON.stringify(process.argv.slice(2)) !== '["install","git"]') process.exit(1);
fs.writeFileSync(__dirname + '/git', '', { mode: 0o700, flag: 'wx' });\n`;
  await fs.writeFile(path.join(bin, 'pkg'), pkg, { mode: 0o700 });
  const oldPath = process.env.PATH, oldPrefix = process.env.PREFIX;
  try {
    process.env.PATH = bin;
    process.env.PREFIX = base;
    assert.equal(await cli('setup', '--git'), 0);
    assert.equal(await cli('setup', '--git'), 0);
    assert.deepEqual((await policy()).tools, ['file']);
    assert.equal(await cli('tools', 'enable', 'git'), 0);
  } finally {
    process.env.PATH = oldPath;
    if (oldPrefix === undefined) delete process.env.PREFIX; else process.env.PREFIX = oldPrefix;
  }
});

test('intercept rules persist, normalize whitespace, match literal punctuation, and can be removed', async t => {
  const { cli, output, policy } = await fixture(t);
  const pattern = 'printf [?]*';
  await cli('intercept', pattern);
  await cli('intercept', pattern);
  assert.deepEqual((await policy()).intercept, [pattern]);
  await cli('intercept', 'check', '  printf\t[x]abc/def');
  assert.match(output.stdout.at(-1), /COMMAND_INTERCEPTED #1/);
  assert.equal(intercepted([pattern], 'printf x'), 0);
  await cli('intercept', 'remove', '1');
  assert.deepEqual((await policy()).intercept, []);
  await assert.rejects(cli('intercept', 'remove', '1'), /没有/);
  assert.deepEqual(Object.keys(executionEnv({ PATH: '/bin:.:', HOME: '/home', PRIVATE: 'fixture' })).sort(),
    ['GIT_TERMINAL_PROMPT', 'HOME', 'NO_COLOR', 'PATH']);
});
