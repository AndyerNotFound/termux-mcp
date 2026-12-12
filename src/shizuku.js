const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { runCommand, commandFailed } = require('./command');
const { isOwner, isSafeAncestor } = require('./private-state');
const { resolvePolicyPath, accessDenied } = require('./path-policy');
const { updateSecurity } = require('./security-config');
const { shellQuote } = require('./install-layout');

const BRIDGE = fsSync.readFileSync(path.join(__dirname, 'shizuku-command.sh'), 'utf8');
const ACTIONS = new Set(['info', 'list', 'read_file']);
const BRIDGE_EXECUTABLE = '/system/bin/sh';
const DEX_LIMIT = 32 * 1024 * 1024;
const SHELL_LIMIT = 64 * 1024;
const ACCESS_ERRORS = new Set(['EACCES', 'EPERM']);

function invalid(message) { return Object.assign(new Error(message), { code: 'MCP_SHIZUKU' }); }

async function inspect(directory, file, maximum) {
  const target = path.join(directory, file);
  const handle = await fs.open(target, fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK | fsSync.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !isOwner(stat) || stat.nlink !== 1 || !stat.size || stat.size > maximum || (stat.mode & 0o7022)) {
      throw invalid('Shizuku 文件必须是 Termux 本人所有的普通私有文件');
    }
    if (file === 'rish_shizuku.dex' && (stat.mode & 0o222)) throw invalid('请先将 rish_shizuku.dex 设为只读（例如 400）');
    const hash = createHash('sha256');
    let bytes = 0;
    let header;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      header ??= chunk.subarray(0, 16);
      bytes += chunk.length;
      if (bytes > maximum) throw invalid('Shizuku 文件过大');
      hash.update(chunk);
    }
    const after = await handle.stat();
    if (bytes !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) throw invalid('Shizuku 文件已变化');
    if (file === 'rish_shizuku.dex' && (header?.length < 8 || !/^dex\n\d{3}\x00/.test(header.toString('latin1')))) {
      throw invalid('rish_shizuku.dex 文件格式无效');
    }
    if (file === 'rish' && !header?.toString('ascii').startsWith('#!')) throw invalid('rish 不是 Shizuku 导出的脚本');
    return hash.digest('hex');
  } finally { await handle.close(); }
}

async function validateDirectory(directory) {
  const stat = await fs.lstat(directory);
  // Some official rish exports expand the DEX path without quoting it.
  if (!stat.isDirectory() || !isOwner(stat) || (stat.mode & 0o077) || /[\s*?\[\]]/.test(directory) || await fs.realpath(directory) !== directory) {
    throw invalid('请指定 Termux 内已导入 Shizuku 文件的真实私有目录（700）；不允许空白、通配符或符号链接');
  }
  for (let parent = path.dirname(directory); parent !== '/'; parent = path.dirname(parent)) {
    const info = await fs.lstat(parent);
    if (!isSafeAncestor(parent, info)) throw invalid('Shizuku 文件的上级目录可被其他用户改写');
  }
  const rish = await inspect(directory, 'rish', SHELL_LIMIT);
  const dex = await inspect(directory, 'rish_shizuku.dex', DEX_LIMIT);
  return { rish, dex };
}

async function registerShizuku(root, entry) {
  const directory = resolvePolicyPath(process.cwd(), entry);
  const fingerprints = await validateDirectory(directory);
  await updateSecurity(root, security => { security.shizuku = { directory, enabled: false, fingerprints }; });
  return directory;
}

function makeShellCommand(action, target, limit) {
  const args = [action, target, String(limit)].map(shellQuote).join(' ');
  return 'set -- ' + args + '\n' + BRIDGE;
}

/** @param {{directory?: string | null, fingerprints?: {rish: string, dex: string}}} config */
async function locate(config) {
  if (!config.directory || !config.fingerprints) throw invalid('请先运行 mcptcl shizuku-setup 登记目录');
  const actual = await validateDirectory(config.directory);
  if (actual.rish !== config.fingerprints.rish || actual.dex !== config.fingerprints.dex) {
    throw invalid('Shizuku 文件自登记后已更改；请重新核验来源并执行 shizuku-setup');
  }
  return path.join(config.directory, 'rish');
}

/** @param {{directory?: string | null, fingerprints?: {rish: string, dex: string}}} config @param {string} action @param {string} target @param {number} limit @param {{run?: typeof runCommand, signal?: AbortSignal, maxOutputBytes?: number}} [options] */
async function invoke(config, action, target, limit, { run = runCommand, signal, maxOutputBytes = 4096 } = {}) {
  const file = await locate(config);
  signal?.throwIfAborted();
  const env = {
    PATH: '/system/bin',
    RISH_APPLICATION_ID: /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(process.env.TERMUX_APP__PACKAGE_NAME || '')
      ? process.env.TERMUX_APP__PACKAGE_NAME : 'com.termux',
    RISH_PRESERVE_ENV: '0',
  };
  // Connected as Android's authorized shell UID, not root. No token, LD_*, or
  // Termux-private PATH crosses the rish boundary. JS supplies exactly one command.
  const result = await run(BRIDGE_EXECUTABLE, [file, '-c', makeShellCommand(action, target, limit)],
    { env, signal, timeoutMs: 15_000, maxOutputBytes });
  if (result.outputLimit || result.code === 22) throw invalid('Shizuku 输出超过限制');
  if (result.code === 21) throw accessDenied();
  if (commandFailed(result) || result.stderr) throw invalid('Shizuku 请求失败；请检查服务、Termux 授权和 ADB 模式');
  return result.stdout;
}

/** @param {string} root @param {boolean} enabled @param {{run?: typeof runCommand}} [options] */
async function setShizuku(root, enabled, options = {}) {
  await updateSecurity(root, async security => {
    if (enabled && await invoke(security.shizuku, 'probe', '/', 0, options) !== 'TMCP1:2000\n') {
      throw invalid('未能验证 Shizuku 的 Android shell 授权');
    }
    security.shizuku.enabled = enabled;
  });
}

function toFileInfo(target, response) {
  const match = /^(file|dir) (\d+) ([0-7]{1,4}) (-?\d+)\n$/.exec(response);
  if (!match) throw invalid('Shizuku 返回了无效的文件信息');
  const [, type, size, mode, seconds] = match;
  const mtime = new Date(Number(seconds) * 1000);
  if (!Number.isSafeInteger(Number(size)) || !Number.isFinite(mtime.valueOf())) throw invalid('Shizuku 返回了无效的文件信息');
  return JSON.stringify({ path: target, type, size: Number(size), mode, modified: mtime }, null, 2);
}

function listResult(target, response, policy) {
  const fields = response ? response.split('\x00') : [''];
  if (fields.pop() !== '' || fields.length % 2) throw invalid('Shizuku 返回了无效的目录信息');
  const rows = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [name, row] = fields.slice(i, i + 2);
    let logical;
    try { logical = resolvePolicyPath(target, name); }
    catch { continue; }
    if (name.includes('/') || name.includes('\ufffd') || path.dirname(logical) !== target || !policy.allows(logical, 'read')) continue;
    const match = /^(file|dir) (\d+) (-?\d+)$/.exec(row);
    if (!match) throw invalid('Shizuku 返回了无效的目录信息');
    const [, type, size, seconds] = match;
    const mtime = new Date(Number(seconds) * 1000);
    if (!Number.isSafeInteger(Number(size)) || !Number.isFinite(mtime.valueOf())) throw invalid('Shizuku 返回了无效的目录信息');
    rows.push({ name, dir: type === 'dir', symlink: false, size: Number(size), mtime });
  }
  return JSON.stringify(rows, null, 2);
}

/** @type {NonNullable<Parameters<typeof import('./managed-files').createManagedFileHandler>[0]['elevatedRead']>} */
async function elevatedRead({ args, target, policy, limits, security, signal, error }, run = runCommand) {
  if (!security.shizuku.enabled || !ACTIONS.has(args.action) || !ACCESS_ERRORS.has(error?.code)) return undefined;
  // Only canonical shared-storage or ADB-owned temporary paths. In particular
  // this bridge can never open Android application data or installed credentials.
  if (!/^\/(?:storage\/emulated\/0|data\/local\/tmp)(?:\/|$)/.test(target)) return undefined;
  if (target === '/data/local/tmp' || target.includes('\ufffd')) return undefined;
  policy.assert(target, 'read');
  const maxOutputBytes = Math.min(limits.maxBytes + 1, 8 * 1024 * 1024 + 1);
  const result = await invoke(security.shizuku, args.action, target, args.action === 'list' ? limits.maxEntries : limits.maxBytes,
    { run, signal, maxOutputBytes });
  if (args.action === 'read_file') return result;
  if (args.action === 'info') return toFileInfo(target, result);
  return listResult(target, result, policy);
}

module.exports = { registerShizuku, setShizuku, elevatedRead, makeShellCommand, listResult };