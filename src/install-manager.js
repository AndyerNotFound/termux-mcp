const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const INSTALLER_LIMIT = 256 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const COPY_ENTRIES = ['app', 'start', 'client', 'mcptcl', 'config', 'installation.json'];
const REPOSITORY_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\.git$/;

function parseRepository(repository) {
  const match = REPOSITORY_PATTERN.exec(typeof repository === 'string' ? repository : '');
  const unsafe = value => value === '.' || value === '..' || value.startsWith('.');
  if (!match || unsafe(match[1]) || unsafe(match[2])) throw new Error('installation.json 的 repository 无效');
  return { owner: match[1], name: match[2] };
}

function run(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

function runVisible(bin, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'inherit', 'inherit'], ...options });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function copyEntry(source, target) {
  const result = await run('cp', ['-a', '--', source, target]);
  if (result.code !== 0) throw new Error('复制失败: ' + (result.stderr.trim() || path.basename(source)));
}

async function publish(staging, target) {
  const result = await run('mv', ['-T', '-n', '--', staging, target]);
  if (result.code !== 0) throw new Error('无法发布安装: ' + (result.stderr.trim() || 'mv failed'));
  let remains = false;
  try { await fs.lstat(staging); remains = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (remains) throw new Error('目标已存在，未覆盖: ' + target);
}

async function requirePrivateRoot(root) {
  const stat = await fs.lstat(root);
  if (!stat.isDirectory()) throw new Error('安装目录无效: ' + root);
  if ((stat.mode & 0o077) !== 0) throw new Error('安装目录权限过于宽松: ' + root);
}

async function readMetadata(root) {
  const file = path.join(root, 'installation.json');
  const stat = await fs.lstat(file);
  if (!stat.isFile()) throw new Error('installation.json 不是普通文件');
  if ((stat.mode & 0o077) !== 0) throw new Error('installation.json 权限过于宽松');
  if (stat.size > 64 * 1024) throw new Error('installation.json 过大');
  let data;
  try { data = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { throw new Error('installation.json 不是有效 JSON'); }
  parseRepository(data?.repository);
  if (typeof data.revision !== 'string' || !/^[a-f0-9]{40}$/.test(data.revision)) throw new Error('installation.json 的 revision 无效');
  if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) throw new Error('installation.json 的 port 无效');
  return data;
}

async function readConfig(root) {
  const directory = path.join(root, 'config');
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory()) throw new Error('config 目录缺失或被替换');
  if ((directoryStat.mode & 0o077) !== 0) throw new Error('config 目录权限过于宽松');
  const tokenPath = path.join(directory, 'token');
  const tokenStat = await fs.lstat(tokenPath);
  if (!tokenStat.isFile() || (tokenStat.mode & 0o077) !== 0) throw new Error('config/token 必须是仅本人可读的普通文件');
  if (tokenStat.size > 256) throw new Error('config/token 过大');
  if (!/^[a-f0-9]{64}\n?$/.test(await fs.readFile(tokenPath, 'utf8'))) throw new Error('config/token 内容无效');
  const serversPath = path.join(directory, 'servers.json');
  const serversStat = await fs.lstat(serversPath);
  if (!serversStat.isFile() || (serversStat.mode & 0o077) !== 0) throw new Error('config/servers.json 必须是仅本人可读的普通文件');
  if (serversStat.size > 64 * 1024) throw new Error('config/servers.json 过大');
  let servers;
  try { servers = JSON.parse(await fs.readFile(serversPath, 'utf8')); }
  catch { throw new Error('config/servers.json 不是有效 JSON'); }
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('config/servers.json 结构无效');
  return servers;
}

async function verifyConfig(root) {
  const directory = path.join(root, 'config');
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || (directoryStat.mode & 0o777) !== PRIVATE_DIR) throw new Error('config 目录权限必须为 700');
  for (const name of ['token', 'servers.json']) {
    const stat = await fs.lstat(path.join(directory, name));
    if (!stat.isFile() || (stat.mode & 0o777) !== PRIVATE_FILE) throw new Error('config/' + name + ' 权限必须为 600');
  }
  await readConfig(root);
}

async function verifyTree(root, metadata) {
  await requirePrivateRoot(root);
  for (const name of ['start', 'client', 'mcptcl']) {
    const stat = await fs.lstat(path.join(root, name));
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o700) throw new Error(name + ' 必须是权限为 700 的普通文件');
  }
  const metaStat = await fs.lstat(path.join(root, 'installation.json'));
  if (!metaStat.isFile() || (metaStat.mode & 0o777) !== PRIVATE_FILE) throw new Error('installation.json 权限必须为 600');
  await verifyConfig(root);
  const copied = await readMetadata(root);
  if (copied.repository !== metadata.repository || copied.revision !== metadata.revision || copied.port !== metadata.port) {
    throw new Error('复制后的安装元数据不一致');
  }
}

function inside(child, parent) {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function validateDestination(root, destination) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination) || /[\r\n]/.test(destination)) {
    throw new Error('目标必须是绝对路径，且不能包含换行');
  }
  const target = path.resolve(destination);
  if (target === root) throw new Error('目标不能是当前安装目录');
  if (inside(target, root)) throw new Error('目标不能在当前安装目录内');
  if (inside(root, target)) throw new Error('目标不能是当前安装目录的上级');
  return target;
}

async function assertAbsent(target) {
  let stat;
  try { stat = await fs.lstat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stat) throw new Error('目标已存在: ' + target);
}

async function createJob(parent, prefix) {
  await fs.mkdir(parent, { recursive: true, mode: PRIVATE_DIR });
  const stat = await fs.stat(parent);
  if (!stat.isDirectory()) throw new Error('目标的上级不是目录: ' + parent);
  const job = await fs.mkdtemp(path.join(parent, prefix));
  await fs.chmod(job, PRIVATE_DIR);
  return job;
}

async function copyApplication(source, target) {
  const stat = await fs.lstat(source);
  if (!stat.isDirectory()) throw new Error('app 必须是目录');
  await fs.mkdir(target, { mode: PRIVATE_DIR });
  await fs.chmod(target, PRIVATE_DIR);
  for (const name of await fs.readdir(source)) {
    if (name === '.git') continue;
    await copyEntry(path.join(source, name), path.join(target, name));
  }
}

async function installCopy(root, destination, options = {}) {
  const output = options.output || console;
  const source = path.resolve(root);
  await requirePrivateRoot(source);
  const metadata = await readMetadata(source);
  await readConfig(source);
  const target = validateDestination(source, destination);
  await assertAbsent(target);
  const job = await createJob(path.dirname(target), '.mcptcl-install-');
  try {
    const staging = path.join(job, 'install');
    await fs.mkdir(staging, { mode: PRIVATE_DIR });
    await fs.chmod(staging, PRIVATE_DIR);
    for (const entry of COPY_ENTRIES) {
      const from = path.join(source, entry);
      if ((await fs.lstat(from)).isSymbolicLink()) throw new Error(entry + ' 不能是符号链接');
      if (entry === 'app') await copyApplication(from, path.join(staging, 'app'));
      else await copyEntry(from, path.join(staging, entry));
    }
    await verifyTree(staging, metadata);
    await publish(staging, target);
  } finally {
    try { await fs.rm(job, { recursive: true, force: true }); }
    catch { output.error('临时目录未能删除，可手动清理: ' + job); }
  }
  output.log('已复制安装到: ' + target);
  output.log('副本命令: ' + path.join(target, 'mcptcl'));
  output.log('全局 mcptcl（如果存在）仍指向原安装；副本使用自己的目录，需要单独升级。');
  return target;
}

async function verifySnapshot(staging, revision, repository) {
  const metadata = await readMetadata(staging);
  if (metadata.revision !== revision) throw new Error('安装器写入的 revision 与预期不符');
  if (metadata.repository !== repository) throw new Error('安装器写入的仓库与当前安装不符');
  await requirePrivateRoot(staging);
  for (const name of ['start', 'client', 'mcptcl', path.join('app', 'index.js'), path.join('app', '.llm_mcp.js'), path.join('app', 'src', 'mcptcl.js')]) {
    const stat = await fs.lstat(path.join(staging, name));
    if (!stat.isFile()) throw new Error('新安装缺少 ' + name);
    if (name === 'start' || name === 'client' || name === 'mcptcl') {
      if ((stat.mode & 0o777) !== 0o700) throw new Error('新安装的 ' + name + ' 权限必须为 700');
    }
  }
  await readConfig(staging);
}

async function replaceConfig(source, staging) {
  const target = path.join(staging, 'config');
  await fs.rm(target, { recursive: true, force: true });
  await copyEntry(path.join(source, 'config'), target);
  await verifyConfig(staging);
}

async function swap(source, staging, output) {
  const backup = path.join(path.dirname(source), '.termux-mcp-previous.' + crypto.randomBytes(8).toString('hex'));
  await fs.rename(source, backup);
  try {
    await fs.rename(staging, source);
  } catch (error) {
    try { await fs.rename(backup, source); }
    catch { throw new Error('替换失败且无法回滚；原安装保留在 ' + backup); }
    throw error;
  }
  try { await fs.rm(backup, { recursive: true, force: true }); }
  catch { output.error('旧安装未能删除，可手动清理: ' + backup); }
}

async function upgrade(root, options = {}) {
  const output = options.output || console;
  const fetchInstaller = options.fetchInstaller || fetchInstallerFor;
  const runInstaller = options.runInstaller || runInstallerScript;
  const source = path.resolve(root);
  await requirePrivateRoot(source);
  const metadata = await readMetadata(source);
  await readConfig(source);
  const installer = await fetchInstaller(metadata.repository);
  try {
    if (installer.revision === metadata.revision) {
      output.log('已是最新快照: ' + metadata.revision);
      return 0;
    }
    const job = await createJob(path.dirname(source), '.mcptcl-upgrade-');
    try {
      const staging = path.join(job, 'install');
      await runInstaller(installer.path, staging);
      await verifySnapshot(staging, installer.revision, metadata.repository);
      await replaceConfig(source, staging);
      await swap(source, staging, output);
    } finally {
      try { await fs.rm(job, { recursive: true, force: true }); }
      catch { output.error('临时目录未能删除，可手动清理: ' + job); }
    }
    output.log('更新完成: ' + metadata.revision.slice(0, 12) + ' -> ' + installer.revision.slice(0, 12));
    output.log('重启正在运行的 start 会话以加载新快照。');
    return 0;
  } finally {
    try { await installer.cleanup?.(); } catch { /* 临时脚本清理失败不应掩盖主结果 */ }
  }
}

function readLimited(response, limit) {
  return (async () => {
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
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  })();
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
    await fs.chmod(script, PRIVATE_FILE);
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    path: script,
    revision: revision[1],
    async cleanup() { await fs.rm(directory, { recursive: true, force: true }); },
  };
}

async function runInstallerScript(script, destination) {
  const result = await runVisible('bash', [script], {
    env: { ...process.env, TERMUX_MCP_INSTALL_DIR: destination },
  });
  if (result.code !== 0) throw new Error('安装器执行失败（退出码 ' + (result.code ?? 'signal ' + result.signal) + '）');
}

module.exports = { installCopy, upgrade, fetchInstallerFor, parseRepository };
