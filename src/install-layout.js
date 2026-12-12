const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createRequire } = require('node:module');
const { createHash, randomBytes } = require('node:crypto');
const path = require('node:path');
const { assertPrivateDirectory, readPrivateFile, readPrivateJson, withStateLock } = require('./private-state');
const { readSecurity, updateSecurity } = require('./security-config');
const { resolvePolicyPath } = require('./path-policy');

const LAUNCHERS = ['start', 'client', 'mcptcl'];
const METADATA = 'installation.json';
const CONFIG_FILES = ['token', 'servers.json', 'security.json'];
const MAX_JSON = 64 * 1024;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const INSTANCE_ID = /^[a-f0-9]{32}$/;
const REPOSITORY = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/;
const DEPENDENCIES = ['@modelcontextprotocol/sdk/server/index.js', 'async-mutex', 'express', 'minimatch', 'zod'];

function parseRepository(value) {
  const match = REPOSITORY.exec(typeof value === 'string' ? value : '');
  if (!match || match[1].startsWith('.') || match[2].startsWith('.')) throw new Error('installation.json 的 repository 无效');
  return { owner: match[1], name: match[2] };
}

async function readMetadata(root) {
  const data = await readPrivateJson(path.join(root, METADATA), MAX_JSON);
  parseRepository(data?.repository);
  if (typeof data.revision !== 'string' || !/^[a-f0-9]{40}$/.test(data.revision)) throw new Error('installation.json 的 revision 无效');
  if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) throw new Error('installation.json 的 port 无效');
  if (data.id !== undefined && (typeof data.id !== 'string' || !INSTANCE_ID.test(data.id))) throw new Error('installation.json 的 id 无效');
  return data;
}

async function readToken(root, optional = false) {
  const token = await readPrivateFile(path.join(root, 'config', 'token'), 256, { optional });
  if (optional && token === undefined) return undefined;
  if (!/^[a-f0-9]{64}\n?$/.test(token)) throw new Error('config/token 内容无效');
  return token.trimEnd();
}

async function readServers(root, optional = false) {
  const servers = await readPrivateJson(path.join(root, 'config', 'servers.json'), MAX_JSON, { optional });
  if (optional && servers === undefined) return undefined;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('config/servers.json 结构无效');
  return servers;
}

async function exists(target) {
  try { return await fs.lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function nested(parent, child) { return child.startsWith(parent === '/' ? '/' : parent + '/') && parent !== child; }

function absoluteTarget(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('目标必须是绝对路径');
  return resolvePolicyPath('/', value);
}

async function canonicalRoot(value) {
  const target = absoluteTarget(value);
  await assertPrivateDirectory(target);
  const real = await fs.realpath(target);
  if (real !== target) throw new Error('安装目录不能经过符号链接；请使用真实路径: ' + real);
  return real;
}

function withInstallLock(root, action) {
  const lock = createHash('sha256').update(root).digest('hex').slice(0, 24);
  return withStateLock(path.dirname(root), 'layout-' + lock, action);
}

async function verifyApp(root, { dependencies = true } = {}) {
  const app = path.join(root, 'app');
  await assertPrivateDirectory(app);
  for (const name of ['index.js', '.llm_mcp.js', 'src/mcptcl.js']) {
    const file = path.join(app, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || await fs.realpath(file) !== file) throw new Error('无效的应用入口: ' + name);
  }
  if (!dependencies) return;
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('需要 Node.js >=22.13.0');
  const modulesPath = path.join(app, 'node_modules');
  const load = createRequire(path.join(app, 'index.js'));
  for (const dep of DEPENDENCIES) {
    let resolved;
    try { resolved = await fs.realpath(load.resolve(dep)); }
    catch { throw new Error('缺少本地锁定依赖: ' + dep); }
    if (!nested(modulesPath, resolved)) throw new Error('依赖不在本安装的 node_modules 中: ' + dep);
  }
}

function shellQuote(value) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

async function generatedLauncher(name, port) {
  const bash = process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'bash') : '/bin/bash';
  if (!path.isAbsolute(bash) || /\s/.test(bash)) throw new Error('Bash 路径无效');
  await fs.access(bash, constants.X_OK);
  const header = [`#!${bash}`, 'set +x', 'set -euo pipefail',
    'ROOT="$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd -P)"',
    'export TERMUX_MCP_ROOT="$ROOT"'];
  if (name !== 'mcptcl') header.push(
    'MCP_AUTH_TOKEN="$(< "$ROOT/config/token")"',
    'if [[ ! "$MCP_AUTH_TOKEN" =~ ^[a-f0-9]{64}$ ]]; then',
    '  printf "Invalid private MCP token file; refusing to start.\\n" >&2',
    '  exit 1',
    'fi',
    'export MCP_AUTH_TOKEN');
  if (name === 'start') header.push(`export MCP_PORT=${port}`);
  if (name === 'client') header.push('export MCP_SERVERS_FILE="$ROOT/config/servers.json"');
  const entry = { start: 'index.js', client: '.llm_mcp.js', mcptcl: 'src/mcptcl.js' }[name];
  header.push(`exec ${shellQuote(process.execPath)} "$ROOT/app/${entry}" "$@"`, '');
  return header.join('\n');
}

async function writeNew(file, content, mode = PRIVATE_FILE) {
  const handle = await fs.open(file, 'wx', mode);
  try {
    await handle.writeFile(content);
    const stat = await handle.stat();
    if ((stat.mode & 0o777) !== mode) await handle.chmod(mode);
    await handle.sync();
  } finally { await handle.close(); }
}

async function verifyLauncher(root, name) {
  const stat = await fs.lstat(path.join(root, name));
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== PRIVATE_DIR || stat.uid !== process.getuid()) {
    throw new Error(name + ' 必须是本人所有、权限为 700 的普通文件');
  }
}

/** Fill missing managed files only. Validate all existing files before writing any. */
async function setupLayout(root, metadata, { dependencies = true } = {}) {
  await verifyApp(root, { dependencies });
  const directory = path.join(root, 'config');
  const hasConfig = Boolean(await exists(directory));
  let token, servers;
  if (hasConfig) {
    await assertPrivateDirectory(directory);
    token = await readToken(root, true);
    servers = await readServers(root, true);
    await readSecurity(root);
  }
  const missing = new Map();
  for (const name of LAUNCHERS) {
    if (await exists(path.join(root, name))) await verifyLauncher(root, name);
    else missing.set(name, await generatedLauncher(name, metadata.port));
  }
  if (!hasConfig) await fs.mkdir(directory, { mode: PRIVATE_DIR });
  await assertPrivateDirectory(directory);
  if (token === undefined) await writeNew(path.join(directory, 'token'), randomBytes(32).toString('hex') + '\n');
  if (servers === undefined) await writeNew(path.join(directory, 'servers.json'), JSON.stringify({ servers: { termux: {
    url: 'http://127.0.0.1:' + metadata.port + '/sse', headers: { Authorization: 'Bearer ${MCP_AUTH_TOKEN}' },
  } } }, null, 2) + '\n');
  if (!await exists(path.join(directory, 'security.json'))) await updateSecurity(root, () => {});
  for (const [name, text] of missing) await writeNew(path.join(root, name), text, PRIVATE_DIR);
  await readToken(root);
  await readServers(root);
  await readSecurity(root);
  for (const name of LAUNCHERS) await verifyLauncher(root, name);
}

module.exports = { LAUNCHERS, METADATA, CONFIG_FILES, MAX_JSON, INSTANCE_ID, PRIVATE_DIR, PRIVATE_FILE, parseRepository, readMetadata,
  readToken, readServers, canonicalRoot, absoluteTarget, nested, exists, verifyApp, verifyLauncher, setupLayout, writeNew, shellQuote, withInstallLock };
