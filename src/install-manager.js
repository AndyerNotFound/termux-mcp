const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runCommand } = require('./command');
const { installCopy } = require('./install-copy');
const { REGISTRY, readRegistry } = require('./install-registry');
const { RECORD, assertOwned, recordOwnership } = require('./install-record');
const { privateConfig, writePrivateJson } = require('./private-state');
const { readSecurity } = require('./security-config');
const { LAUNCHERS, METADATA, CONFIG_FILES, MAX_JSON, PRIVATE_DIR, PRIVATE_FILE, parseRepository, readMetadata,
  readToken, readServers, canonicalRoot, verifyApp, verifyLauncher, exists } = require('./install-layout');

const INSTALLER_LIMIT = 256 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

function runVisible(bin, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'inherit', 'inherit'], ...options });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function preserveConfig(source, staging) {
  const target = await privateConfig(staging);
  for (const name of [...CONFIG_FILES, REGISTRY]) {
    const from = path.join(source, 'config', name);
    if (await exists(from)) await fs.copyFile(from, path.join(target, name));
  }
  await readToken(staging);
  await readServers(staging);
  await readSecurity(staging);
  await readRegistry(staging);
}

async function move(source, destination) {
  await runCommand('mv', ['-T', '-n', '--', source, destination], { timeoutMs: 15_000, maxOutputBytes: 16 * 1024 });
  if (await exists(source) || !await exists(destination)) throw new Error('无法移动安装目录，未覆盖任何目录: ' + destination);
}

async function verifyReplaceable(root, metadata) {
  await privateConfig(root);
  await readToken(root);
  await readServers(root);
  await readSecurity(root);
  await readRegistry(root);
  const allowed = ['app', METADATA, ...LAUNCHERS, 'config', ...(metadata.id ? [RECORD] : [])];
  if ((await fs.readdir(root)).some(name => !allowed.includes(name)) ||
      (await fs.readdir(path.join(root, 'config'))).some(name => ![...CONFIG_FILES, REGISTRY].includes(name))) {
    throw new Error('安装目录含附加文件；请备份并移走后再升级');
  }
  if (metadata.id) await assertOwned(root, metadata.id);
}

async function swap(source, staging, output) {
  const backup = path.join(path.dirname(source), '.termux-mcp-previous.' + crypto.randomBytes(8).toString('hex'));
  await move(source, backup);
  try { await move(staging, source); }
  catch (error) {
    try { await move(backup, source); }
    catch { throw new Error('替换失败且无法回滚；原安装保留在 ' + backup); }
    throw error;
  }
  // An older bootstrap install has no recorded app inventory. Keep it rather
  // than recursively deleting potential user files mixed into that app tree.
  output.log('原安装已保留作为回滚点: ' + backup);
}

/** @param {string} root @param {{output?: Pick<Console,'log'|'error'>, fetchInstaller?: typeof fetchInstallerFor, runInstaller?: typeof runInstallerScript}} [options] */
async function upgrade(root, { output = console, fetchInstaller = fetchInstallerFor, runInstaller = runInstallerScript } = {}) {
  const source = await canonicalRoot(root);
  const metadata = await readMetadata(source);
  await verifyReplaceable(source, metadata);
  const installer = await fetchInstaller(metadata.repository);
  try {
    if (installer.revision === metadata.revision) {
      output.log('已是最新快照: ' + metadata.revision);
      return 0;
    }
    const job = await fs.mkdtemp(path.join(path.dirname(source), '.mcptcl-upgrade-'));
    try {
      const staging = path.join(job, 'install');
      await runInstaller(installer.path, staging);
      await canonicalRoot(staging);
      const next = await readMetadata(staging);
      if (next.revision !== installer.revision) throw new Error('安装器写入的 revision 与预期不符');
      if (next.repository !== metadata.repository) throw new Error('安装器写入的仓库与当前安装不符');
      if (next.port !== metadata.port) throw new Error('新安装端口不符，未替换原有配置');
      await verifyApp(staging, { dependencies: false });
      for (const entry of LAUNCHERS) await verifyLauncher(staging, entry);
      await preserveConfig(source, staging);
      if (metadata.id) {
        // Upstream installer snapshots include Git metadata. Managed copies
        // never own a repository and must retain their registration identity.
        const git = path.join(staging, 'app', '.git');
        if (await exists(git)) await fs.rm(git, { recursive: true, force: true });
        await writePrivateJson(path.join(staging, METADATA), { ...next, id: metadata.id }, MAX_JSON);
        await recordOwnership(staging, metadata.id);
      }
      await swap(source, staging, output);
    } finally {
      try { await fs.rm(job, { recursive: true, force: true }); }
      catch { output.error('临时目录未能删除，可手动清理: ' + job); }
    }
    output.log('更新完成: ' + metadata.revision.slice(0, 12) + ' -> ' + installer.revision.slice(0, 12));
    output.log('重启正在运行的 start 会话以加载新快照。');
    return 0;
  } finally {
    try { await installer.cleanup?.(); } catch { /* Keep the primary result. */ }
  }
}

async function readLimited(response, limit) {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > limit) throw new Error('安装器脚本过大');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('安装器脚本过大');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchInstallerFor(repository, options = {}) {
  const request = options.request || fetch;
  const { owner, name } = parseRepository(repository);
  const url = 'https://raw.githubusercontent.com/' + owner + '/' + name + '/main/install.sh';
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response || response.ok !== true) throw new Error('无法下载安装器（HTTP ' + (response?.status ?? '?') + '）');
  const text = await readLimited(response, INSTALLER_LIMIT);
  if (!text.startsWith('#!/usr/bin/env bash\n')) throw new Error('安装器脚本格式不符');
  const declared = /readonly REPOSITORY='([^']+)'/.exec(text);
  if (!declared || declared[1] !== repository) throw new Error('安装器声明的仓库与当前安装不符');
  const revision = /readonly APP_REVISION='([a-f0-9]{40})'/.exec(text);
  if (!revision) throw new Error('安装器没有固定 revision');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mcptcl-installer-'));
  const script = path.join(directory, 'install.sh');
  try {
    await fs.chmod(directory, PRIVATE_DIR);
    await fs.writeFile(script, text, { mode: PRIVATE_FILE, flag: 'wx' });
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
  return { path: script, revision: revision[1], async cleanup() { await fs.rm(directory, { recursive: true, force: true }); } };
}

async function runInstallerScript(script, destination) {
  const result = await runVisible('bash', [script], {
    env: { ...process.env, TERMUX_MCP_INSTALL_DIR: destination },
  });
  if (result.code !== 0) throw new Error('安装器执行失败（退出码 ' + (result.code ?? 'signal ' + result.signal) + '）');
}

module.exports = { installCopy, upgrade, fetchInstallerFor, parseRepository };
