const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const { createPathPolicy, resolvePolicyPath, accessDenied } = require('./path-policy');
const { withEntry, openDirectory, fdPath } = require('./anchored-path');

const TOOL_NAMES = /** @type {const} */ (['file', 'shell', 'git', 'test']);
const GIT_GRANTS = /** @type {const} */ (['read', 'write', 'remote', 'destructive']);
const remoteName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const remoteUrl = z.string().max(1024).regex(/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/);
const patternSchema = z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/);
const unique = values => new Set(values).size === values.length;

function executionSchema(canonical) {
  return z.strictObject({
    tools: z.array(z.enum(TOOL_NAMES)).max(4).refine(unique),
    git: z.array(z.enum(GIT_GRANTS)).max(4).refine(unique),
    remotes: z.array(z.strictObject({ cwd: canonical, name: remoteName, url: remoteUrl })).max(64)
      .refine(items => unique(items.map(item => JSON.stringify([item.cwd, item.name])))),
    intercept: z.array(patternSchema).max(64).refine(unique),
  }).default(() => ({ tools: [TOOL_NAMES[0]], git: [], remotes: [], intercept: [] }));
}

function failure(code, message) { return Object.assign(new Error(message), { code }); }

// Full-command glob: only '*' and '?' have special meaning, including across
// slashes. No regular expression, shell evaluation or brace expansion.
function matchesGlob(pattern, text) {
  let i = 0, j = 0, star = -1, retry = 0;
  while (j < text.length) {
    if (pattern[i] === '*') { star = i++; retry = j; }
    else if (pattern[i] === '?' || pattern[i] === text[j]) { i++; j++; }
    else if (star >= 0) { i = star + 1; j = ++retry; }
    else return false;
  }
  while (pattern[i] === '*') i++;
  return i === pattern.length;
}

function intercepted(patterns, command) {
  const normalized = command.trim().replace(/\s+/g, ' ');
  const index = patterns.findIndex(pattern => matchesGlob(pattern.replace(/ +/g, ' '), normalized));
  return index < 0 ? 0 : index + 1;
}

function checkCommand(patterns, command) {
  const rule = intercepted(patterns, command);
  if (rule) throw failure('COMMAND_INTERCEPTED', 'Command denied by administrator rule #' + rule);
}

/** Only forward environment entries needed by ordinary Termux programs. This
 * is hygiene, NOT isolation from arbitrary code running under the same UID. */
function executionEnv(source = process.env) {
  const env = {};
  for (const key of ['HOME', 'PREFIX', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'ANDROID_ROOT', 'ANDROID_DATA',
    'ANDROID_RUNTIME_ROOT', 'ANDROID_ART_ROOT', 'ANDROID_TZDATA_ROOT', 'LD_LIBRARY_PATH', 'LD_PRELOAD']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.PATH = (source.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).join(path.delimiter);
  return { ...env, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' };
}

async function executable(name, env = executionEnv()) {
  for (const dir of env.PATH.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      await fs.access(file, constants.X_OK);
      if ((await fs.stat(file)).isFile()) return file;
    } catch { /* Not available to this user. */ }
  }
}

/** Check the launch directory, not the future file accesses of a process. */
async function withWorkDirectory({ root, base, security, cwd, signal, write }, action) {
  const logical = resolvePolicyPath(base, cwd ?? '.');
  if (!security) return action(logical, logical);
  const policy = createPathPolicy(security.rules, [root, ...(security.shizuku.directory ? [security.shizuku.directory] : [])]);
  policy.assert(logical, write ? 'write' : 'read');
  if (logical === '/') throw accessDenied();
  return withEntry(logical, 10_000, signal, async (entry, stat) => {
    if (!stat?.isDirectory()) throw accessDenied();
    const directory = await openDirectory(entry, logical, stat);
    try {
      signal?.throwIfAborted();
      return await action(fdPath(directory), logical);
    } finally { await directory.close(); }
  });
}

module.exports = { TOOL_NAMES, GIT_GRANTS, remoteName, remoteUrl, patternSchema, executionSchema, failure,
  intercepted, checkCommand, executionEnv, executable, withWorkDirectory };
