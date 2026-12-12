const { z } = require('zod');
const { executionFields, requestSchema, validateKeys, requireKeys, nonempty, toolDefinition } = require('./execution-schema');
const { remoteName, failure } = require('./execution-policy');

// Cmdline arguments are constructed only here. No arbitrary flags, raw
// revisions, credentials, transport addresses or config overrides from MCP.
const actions = {
  status: ['read', ['paths']], diff: ['read', ['paths', 'staged']], numstat: ['read', ['paths', 'staged']],
  log: ['read', ['limit', 'paths']], show: ['read', ['revision', 'paths']], blame: ['read', ['paths'], ['paths']],
  branches: ['read', []], worktrees: ['read', []],
  add: ['write', ['paths'], ['paths']], commit: ['write', ['message', 'paths'], ['message']],
  checkout: ['write', ['branch', 'create'], ['branch']], worktree_add: ['write', ['path', 'branch', 'create'], ['path', 'branch']],
  worktree_remove: ['destructive', ['path'], ['path']], restore: ['destructive', ['paths', 'staged'], ['paths']],
  discard_hunk: ['destructive', ['paths', 'hunk'], ['paths', 'hunk']],
  fetch: ['remote', ['remote', 'branch'], ['branch']], pull: ['remote', ['remote', 'branch'], ['branch']],
  push: ['remote', ['remote', 'branch'], ['branch']],
};
const gitPath = nonempty.refine(value => !value.startsWith('/') && !/[\x00-\x1f]/.test(value) &&
  !value.split('/').some(part => ['', '..', '.', '.git'].includes(part)), 'Use a relative path inside this repository');
const branch = z.string().max(240).regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/)
  .refine(value => value !== 'HEAD' && !value.includes('..') && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock') && !part.endsWith('.')));
const schema = requestSchema({
  action: z.enum(Object.keys(actions)).optional(), paths: z.array(gitPath).min(1).max(128).optional(),
  path: nonempty.optional().describe('Worktree path (absolute or relative to cwd).'),
  branch: branch.optional(), create: z.boolean().optional(), remote: remoteName.optional(),
  message: z.string().trim().min(1).max(8192).regex(/^[^\0]+$/).optional(), staged: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(), revision: z.string().regex(/^(?:HEAD|[0-9a-fA-F]{7,64})$/).optional(),
  hunk: z.number().int().min(0).max(10000).optional().describe('Zero-based unstaged diff hunk index; requires exactly one path.'),
}, (args, ctx) => {
  if (!args.action) return requireKeys(args, ['action'], ctx);
  const [, allowed, required = []] = actions[args.action];
  validateKeys(args, [...Object.keys(executionFields), 'action', ...allowed], ctx);
  requireKeys(args, required, ctx);
  if (['blame', 'discard_hunk'].includes(args.action) && args.paths?.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'Exactly one path required' });
  }
});

const gitTool = toolDefinition('git', 'Structured Git in a trusted repository root. commit needs message; add, restore and blame need paths. checkout and remote actions need branch; remote defaults to administrator-approved origin. No arbitrary args.', schema);

function argumentsFor(args, target) {
  const paths = ['--', ...(args.paths ?? [])];
  const safeDiff = ['--no-ext-diff', '--no-textconv', '--no-color'];
  switch (args.action) {
    case 'status': return ['status', '--short', '--branch', '--ignore-submodules=all', ...paths];
    case 'diff': case 'numstat': case 'discard_hunk':
      return ['diff', ...safeDiff, '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/',
        ...(args.action === 'numstat' ? ['--numstat'] : []), ...(args.staged ? ['--cached'] : []), ...paths];
    case 'log': return ['log', '--oneline', '-n', String(args.limit ?? 20), ...paths];
    case 'show': return ['show', ...safeDiff, '--format=short', args.revision ?? 'HEAD', ...paths];
    case 'blame': return ['blame', '--no-textconv', ...paths];
    case 'branches': return ['branch', '--list', '--no-color'];
    case 'add': return ['add', ...paths];
    case 'commit': return ['commit', '--no-gpg-sign', '-m', args.message, ...paths];
    case 'checkout': return ['switch', '--no-guess', ...(args.create ? ['-c'] : []), args.branch];
    case 'restore': return ['restore', ...(args.staged ? ['--staged'] : []), ...paths];
    case 'worktrees': return ['worktree', 'list', '--porcelain'];
    case 'worktree_add': return ['worktree', 'add', ...(args.create ? ['-b', args.branch, target] : [target, args.branch])];
    case 'worktree_remove': return ['worktree', 'remove', target];
    case 'fetch': return ['fetch', '--no-tags', '--no-recurse-submodules', target, 'refs/heads/' + args.branch];
    case 'pull': return ['pull', '--ff-only', '--no-rebase', '--no-recurse-submodules', target, 'refs/heads/' + args.branch];
    case 'push': return ['push', '--no-follow-tags', '--recurse-submodules=no', target, 'refs/heads/' + args.branch + ':refs/heads/' + args.branch];
    default: throw failure('INVALID_REQUEST', 'Unsupported Git action');
  }
}

function singleHunk(diff, index) {
  const hunks = diff.split(/(?=^@@ -\d)/m);
  const header = hunks.shift();
  if (!hunks[index] || (diff.match(/^diff --git /gm) || []).length !== 1 || !header.startsWith('diff --git ') ||
      /^((new|deleted) file mode|old mode|new mode|rename from|copy from) /m.test(header)) {
    throw failure('INVALID_HUNK', 'Expected one modified text file and an existing unstaged hunk');
  }
  return header + hunks[index];
}

module.exports = { actions, schema, gitTool, argumentsFor, singleHunk };
