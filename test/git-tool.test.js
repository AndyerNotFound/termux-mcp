const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { runProcess, temporaryDirectory } = require('./helpers');
const { createExecutionSession } = require('../src/execution-session');
const { callGit } = require('../src/git-tool');
const { argumentsFor, singleHunk } = require('../src/git-actions');
const { readSecurity, setRule, updateSecurity } = require('../src/security-config');

async function fixture(t) {
  const directory = await fs.realpath(await temporaryDirectory(t));
  const original = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (original) process.env.HOME = original; else delete process.env.HOME; });
  const root = path.join(directory, 'install');
  const base = path.join(directory, 'repo');
  await fs.mkdir(path.join(root, 'config'), { recursive: true, mode: 0o700 });
  await fs.mkdir(base);
  const session = createExecutionSession();
  t.after(() => session.close());
  const git = async (...args) => {
    const result = await runProcess('git', args, { cwd: base, env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1' } });
    assert.equal(result.code, 0, result.stderr);
  };
  await git('init', '-q', '--template=', '-b', 'main');
  // PRoot may represent hard-linked loose objects as pairs of temporary
  // symlinks. Avoid racing their backing files during parallel fixture teardown.
  await git('config', 'core.createObject', 'rename');
  await git('config', 'user.name', 'MCP Test');
  await git('config', 'user.email', 'mcp@example.invalid');
  await setRule(root, '600', base);
  const grant = (...grants) => updateSecurity(root, security => {
    security.execution.tools = ['git'];
    security.execution.git = grants;
  });
  await grant('read');
  const call = async input => callGit(input, { session, root, base, security: await readSecurity(root) });
  const ok = async input => {
    const result = await call(input);
    assert.equal(result.isError, false, result.content[0].text);
    return result.content[0].text;
  };
  return { root, directory, base, grant, call, ok, git };
}

test('structured Git: grant checks, literal paths, commit, selected diff and restore a hunk', async t => {
  const { base, call, ok, grant } = await fixture(t);
  const file = 'sample [1].txt';
  const paths = [file];
  const content = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join('');
  await fs.writeFile(path.join(base, file), content);
  assert.match(await ok({ action: 'status' }), /sample/);
  await assert.rejects(call({ action: 'add', paths }), { code: 'GIT_PERMISSION_DENIED' });
  await grant('read', 'write');
  await ok({ action: 'add', paths });
  await ok({ action: 'commit', message: 'test: literal path' });
  assert.match(await ok({ action: 'log', limit: 1 }), /literal path/);
  const changed = content.replace('line 0', 'first').replace('line 19', 'last');
  await fs.writeFile(path.join(base, file), changed);
  assert.equal(await ok({ action: 'diff', paths, result_selector: { mode: 'line_match', regex: '^\\+first' } }), '+first');
  await assert.rejects(call({ action: 'discard_hunk', paths, hunk: 0 }), { code: 'GIT_PERMISSION_DENIED' });
  await grant('read', 'write', 'destructive');
  await ok({ action: 'discard_hunk', paths, hunk: 0 });
  assert.equal(await fs.readFile(path.join(base, file), 'utf8'), content.replace('line 19', 'last'));
  await ok({ action: 'restore', paths });
  assert.equal(await fs.readFile(path.join(base, file), 'utf8'), content);
  await ok({ action: 'checkout', branch: 'topic', create: true });
  assert.match(await ok({ action: 'branches' }), /topic/);
  assert.match(await ok({ action: 'blame', paths }), /line 1/);
});

test('structured Git rejects raw options, ambiguous or out-of-scope paths and restricted descendants', async t => {
  const { root, base, call } = await fixture(t);
  for (const input of [{ action: 'status', args: ['--help'] }, { action: 'log', paths: ['../other'] },
    { action: 'checkout', branch: '-x' }, { action: 'commit' }, { action: 'add' }, { action: 'show', revision: 'x:y' },
    { action: 'push', remote: 'https://example.invalid', branch: 'main' }]) {
    await assert.rejects(call(input), { name: 'ZodError' });
  }
  await setRule(root, '000', path.join(base, 'private'));
  await assert.rejects(call({ action: 'status' }), { code: 'MCP_ACCESS_DENIED' });
  assert.throws(() => singleHunk('not a diff', 0), { code: 'INVALID_HUNK' });
});

test('remote actions require separate grants and a pinned target; do not contact a real remote', async t => {
  const { root, base, call, grant, git } = await fixture(t);
  const push = { action: 'push', branch: 'main' };
  await assert.rejects(call(push), { code: 'GIT_PERMISSION_DENIED' });
  await grant('read', 'write', 'remote');
  await assert.rejects(call(push), { code: 'GIT_REMOTE_DENIED' });
  const url = 'https://example.invalid/team/demo.git';
  await updateSecurity(root, security => {
    security.execution.remotes.push({ cwd: base, name: 'origin', url });
    security.execution.intercept.push('git push *');
  });
  await assert.rejects(call(push), { code: 'COMMAND_INTERCEPTED' });
  await assert.rejects(call({ ...push, remote: 'other' }), { code: 'GIT_REMOTE_DENIED' });
  assert.deepEqual(argumentsFor(push, url).slice(-2), [url, 'refs/heads/main:refs/heads/main']);
  await git('config', 'url.https://example.invalid/alias.insteadOf', 'https://example.invalid/team');
  await assert.rejects(call({ action: 'fetch', branch: 'main' }), { code: 'GIT_REMOTE_DENIED' });
});

test('offline Git transport fixture checks fixed destinations and suppresses diagnostics even on replay', async t => {
  const { root, base, directory, call, grant } = await fixture(t);
  const url = 'https://example.invalid/team/fixture.git';
  await grant('read', 'write', 'remote');
  await updateSecurity(root, security => security.execution.remotes.push({ cwd: base, name: 'origin', url }));
  const stub = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('rev-parse')) {
  const repo = process.cwd();
  console.log([repo, repo + '/.git', repo + '/.git'].join('\\n'));
} else if (args.includes('config')) process.exit(1);
else if (args.includes('status')) console.log(process.env.GIT_ALLOW_PROTOCOL === '' ? 'local' : 'unexpected');
else {
  if (!args.includes(${JSON.stringify(url)}) || process.env.GIT_ALLOW_PROTOCOL !== 'https') process.exit(42);
  console.log('private-fixture-output');
  console.error('private-fixture-diagnostic');
  process.exit(args.includes('push') ? 3 : 0);
}\n`;
  await fs.writeFile(path.join(directory, 'git'), stub, { mode: 0o700 });
  const original = process.env.PATH;
  try {
    process.env.PATH = directory;
    assert.equal((await call({ action: 'status' })).structuredContent.stdout.trim(), 'local');
    for (const action of ['fetch', 'pull', 'push']) {
      const reply = await call({ action, branch: 'main' });
      assert.equal(reply.structuredContent.code, action === 'push' ? 3 : 0);
      assert.equal(reply.isError, action === 'push');
      const replay = await call({ result_id: reply.structuredContent.result_id });
      assert.doesNotMatch(JSON.stringify([reply, replay]), /private-fixture|example\.invalid/);
    }
  } finally { process.env.PATH = original; }
});

test('worktree operations check destination permissions including linked tree metadata', async t => {
  const { root, grant, directory, call, ok, git } = await fixture(t);
  await git('commit', '--allow-empty', '-m', 'initial');
  await grant('read', 'write', 'destructive');
  const other = path.join(directory, 'other');
  const add = { action: 'worktree_add', path: other, branch: 'topic', create: true };
  await assert.rejects(call(add), { code: 'MCP_ACCESS_DENIED' });
  await setRule(root, '600', other);
  await fs.mkdir(other);
  await assert.rejects(call(add), { code: 'WORKTREE_EXISTS' });
  await fs.rmdir(other);
  await ok(add);
  assert.match(await ok({ action: 'status', cwd: other }), /topic/);
  await ok({ action: 'worktree_remove', path: other });
  await assert.rejects(fs.stat(other), { code: 'ENOENT' });
});
