const { withEntry, openDirectory, fdPath, lstatOptional, regular } = require('./anchored-path');
const path = require('node:path');
const { runCommand, commandFailed, COMMAND_TIMEOUT_MS } = require('./command');
const { actions, schema, gitTool, argumentsFor, singleHunk } = require('./git-actions');
const { createPathPolicy, resolvePolicyPath, pathWithin, accessDenied } = require('./path-policy');
const { executionEnv, executable, failure, checkCommand, withWorkDirectory } = require('./execution-policy');
const { withPathLocks } = require('./file-lock');

// Repository-local config, attributes and working files must be trusted. Do
// not advertise file-level isolation for Git: even status inspects a tree.
const gitOptions = ['--no-pager', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never',
  '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true'];

function assertTree(context, logical, write) {
  if (!context.security) return;
  const { rules, shizuku } = context.security;
  const protectedPaths = [context.root, ...(shizuku.directory ? [shizuku.directory] : [])];
  const policy = createPathPolicy(rules, protectedPaths);
  const access = write ? 'write' : 'read';
  policy.assert(logical, access);
  if (logical === '/' || protectedPaths.some(target => pathWithin(logical, target)) ||
      rules.some(rule => pathWithin(logical, rule.path) && !policy.allows(rule.path, access))) throw accessDenied();
}

async function worktreePath(context, args, logical, signal) {
  const target = resolvePolicyPath(logical, args.path);
  assertTree(context, target, true);
  if (pathWithin(logical, target) || pathWithin(target, logical)) throw accessDenied();
  return withEntry(target, 10000, signal, async (entry, stat) => {
    if (args.action === 'worktree_add') {
      if (stat) throw failure('WORKTREE_EXISTS', 'Worktree destination must not exist');
    } else {
      if (!stat?.isDirectory()) throw accessDenied();
      const handle = await openDirectory(entry, target, stat);
      try {
        const marker = await lstatOptional(path.join(fdPath(handle), '.git'));
        if (!marker || !regular(marker)) throw accessDenied();
      } finally { await handle.close(); }
    }
    return target;
  });
}

function remoteTarget(policy, args, logical) {
  const name = args.remote ?? 'origin';
  const remote = policy?.remotes.find(item => item.cwd === logical && item.name === name);
  if (!remote) throw failure('GIT_REMOTE_DENIED', 'No approved HTTPS destination for this repository and name');
  return remote.url;
}

async function runGit(args, context, cwd, logical, signal) {
  const policy = context.security?.execution;
  const [grant] = actions[args.action];
  const write = grant !== 'read';
  // Partial clones can otherwise fetch missing objects during a local diff.
  const env = { ...executionEnv(), GIT_ALLOW_PROTOCOL: grant === 'remote' ? 'https' : '', GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat',
    GIT_CEILING_DIRECTORIES: path.dirname(logical), GIT_CONFIG_NOSYSTEM: '1' };
  const bin = await executable('git', env);
  if (!bin) throw failure('GIT_NOT_INSTALLED', 'Git CLI unavailable. Run mcptcl setup --git');
  const deadline = Date.now() + (args.timeout ? args.timeout * 1000 : COMMAND_TIMEOUT_MS);
  const run = (argv, input = undefined) => {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw failure('TIMEOUT', 'Git operation timed out');
    return runCommand(bin, [...gitOptions, ...argv], { env, cwd, signal, timeoutMs, input });
  };
  let target;
  if (grant === 'remote') target = remoteTarget(policy, args, logical);
  if (args.path) target = await worktreePath(context, args, logical, signal);
  const argv = argumentsFor(args, target);
  checkCommand(policy?.intercept ?? [], 'git ' + argv.join(' '));
  const repo = await run(['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir', '--absolute-git-dir']);
  if (repo.timedOut || repo.cancelled || repo.outputLimit) return { ...repo, stdout: '', stderr: '' };
  if (commandFailed(repo)) throw failure('GIT_REPOSITORY_REQUIRED', 'A trusted Git working tree root is required');
  const [top, common, gitDir] = repo.stdout.trimEnd().split('\n');
  if (top !== logical || !common || !gitDir || !common.endsWith('/.git') || !pathWithin(common, gitDir)) throw accessDenied();
  assertTree(context, path.dirname(common), write);
  if (grant === 'remote') {
    // A named approval resolves only to the stored URL, never to a mutable
    // remote.*.url. Reject rewriting rather than trying to emulate Git here.
    const rewrites = await run(['config', '--name-only', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$']);
    if (rewrites.code !== 1 || rewrites.error || rewrites.timedOut || rewrites.cancelled || rewrites.outputLimit) {
      throw failure('GIT_REMOTE_DENIED', 'Remote URL rewriting is unsupported');
    }
  }
  async function perform() {
    const result = await run(argv);
    if (grant === 'remote') {
      // Do not forward transport messages, helper diagnostics or URLs to the
      // caller, selector, logs or cache (including when authentication fails).
      return { ...result, stdout: commandFailed(result) ? '' : `Git ${args.action} completed`,
        stderr: commandFailed(result) ? 'Git remote operation failed; check access locally' : '' };
    }
    if (args.action !== 'discard_hunk' || commandFailed(result)) return result;
    const patch = singleHunk(result.stdout, args.hunk);
    checkCommand(policy?.intercept ?? [], 'git apply --reverse');
    return run(['apply', '--reverse', '--whitespace=nowarn', '-'], patch);
  }
  return write ? withPathLocks([common], perform, signal) : perform();
}

async function callGit(input, context) {
  const args = schema.parse(input);
  const { session, security, signal } = context;
  if (args.result_id) return session.execute('git', args, security, signal);
  const [grant] = actions[args.action];
  const grants = security?.execution.git ?? [];
  if (!grants.includes(grant) || (grant === 'remote' && !grants.includes('write'))) {
    throw failure('GIT_PERMISSION_DENIED', 'Git operation not authorized: ' + grant);
  }
  const write = grant !== 'read';
  return session.execute('git', args, security, signal, effective =>
    withWorkDirectory({ ...context, cwd: args.cwd, signal: effective, write }, (cwd, logical) => {
      assertTree(context, logical, write);
      return runGit(args, context, cwd, logical, effective);
    }));
}

module.exports = { gitTool, callGit, remoteTarget };
