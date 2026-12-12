const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { runCommand, commandFailed } = require('./command');
const { LAUNCHERS, METADATA, CONFIG_FILES, PRIVATE_DIR, canonicalRoot, absoluteTarget,
  nested, readMetadata, readToken, readServers, exists, verifyApp, setupLayout, writeNew, withInstallLock } = require('./install-layout');
const { privateConfig, isOwner, isSafeAncestor } = require('./private-state');
const { readSecurity } = require('./security-config');
const { RECORD, recordOwnership, assertOwned } = require('./install-record');
const { NAME, lookup, withRegistry } = require('./install-registry');

function assertSeparate(source, target) {
  if (source === target) throw new Error('目标不能是当前安装目录');
  if (nested(source, target)) throw new Error('目标不能在当前安装目录内');
  if (nested(target, source)) throw new Error('目标不能是当前安装目录的上级');
}

async function assertSafeParent(parent, create = false) {
  const parts = parent.split('/').filter(Boolean);
  let current = '/';
  for (const name of parts) {
    current = path.join(current, name);
    const info = await exists(current);
    if (!info) {
      if (create) await fs.mkdir(current, { mode: PRIVATE_DIR });
      else throw new Error('目标的上级不存在');
      continue;
    }
    if (!isSafeAncestor(current, info)) {
      throw new Error('目标的上级必须是非共享目录，且不能经过符号链接: ' + current);
    }
    if (process.platform === 'android' && !isOwner(info)) continue;
    if (await exists(path.join(current, METADATA))) throw new Error('不能在其他安装目录内创建或管理副本');
  }
  if (await fs.realpath(parent) !== parent) throw new Error('目标的上级不是实际路径');
}

async function publish(source, destination) {
  await runCommand('mv', ['-T', '-n', '--', source, destination], { timeoutMs: 15_000, maxOutputBytes: 16 * 1024 });
  if (await exists(source) || !await exists(destination)) throw new Error('无法发布目录，目标可能已存在: ' + destination);
}

async function copyApp(root, target) {
  await verifyApp(root);
  const app = path.join(root, 'app');
  await fs.mkdir(target, { mode: PRIVATE_DIR });
  for (const name of await fs.readdir(app)) {
    if (name === '.git') continue;
    if (name === 'config') throw new Error('源 app/ 内含配置目录；为避免复制配置和凭证，已取消安装');
    const result = await runCommand('cp', ['-a', '--', path.join(app, name), path.join(target, name)],
      { timeoutMs: 300_000, maxOutputBytes: 16 * 1024 });
    if (commandFailed(result)) throw new Error('复制应用快照失败: ' + name);
  }
}

async function cleanupJob(job, output) {
  try { await fs.rm(job, { recursive: true, force: true }); }
  catch { output.error('未能删除本次临时目录: ' + job); }
}

/** @param {string} root @param {string} destination @param {{name?: string, output?: Pick<Console,'log'|'error'>}} [options] */
async function installCopy(root, destination, { name, output = console } = {}) {
  if (name !== undefined && !NAME.test(name)) throw new Error('安装名称只允许 1–64 个字母、数字、下划线或连字符，且以字母或数字开头');
  const source = await canonicalRoot(root);
  const target = absoluteTarget(destination);
  assertSeparate(source, target);
  const metadata = await readMetadata(source);
  await privateConfig(source);
  await readToken(source);
  await readServers(source);
  await readSecurity(source);
  return withRegistry(source, async (installs, commit) => {
    if (installs.some(item => item.path === target || (name !== undefined && item.name === name))) throw new Error('安装路径或名称已登记');
    if (await exists(target)) throw new Error('目标已存在: ' + target);
    const parent = path.dirname(target);
    await assertSafeParent(parent, true);
    const job = await fs.mkdtemp(path.join(parent, '.mcptcl-install-'));
    const staging = path.join(job, 'install');
    let published = false;
    try {
      await fs.mkdir(staging, { mode: PRIVATE_DIR });
      const copy = { repository: metadata.repository, revision: metadata.revision, port: metadata.port, id: randomBytes(16).toString('hex') };
      await copyApp(source, path.join(staging, 'app'));
      await writeNew(path.join(staging, METADATA), JSON.stringify(copy, null, 2) + '\n');
      await setupLayout(staging, copy);
      await recordOwnership(staging, copy.id);
      await publish(staging, target);
      published = true;
      await commit([...installs, { id: copy.id, path: target, name: name ?? null }]);
    } catch (error) {
      if (published) {
        try { await publish(target, staging); }
        catch { throw new Error('登记失败且无法回滚；安装仍在 ' + target); }
      }
      throw error;
    } finally { await cleanupJob(job, output); }
    output.log('已安装到: ' + target);
    if (name !== undefined) output.log('管理名称: ' + name);
    output.log('已生成独立令牌；路径权限默认拒绝，Shizuku 默认关闭。没有启动服务。');
    return target;
  });
}

async function verifyIdentity(target, entry) {
  const metadata = await readMetadata(target);
  if (entry && metadata.id !== entry.id) throw new Error('安装标识不符：目录已被替换');
  return metadata;
}

/** @param {string} root @param {string} key @param {{output?: Pick<Console,'log'|'error'>}} [options] */
async function setupInstall(root, key, { output = console } = {}) {
  const source = await canonicalRoot(root);
  const absolute = path.isAbsolute(key) ? absoluteTarget(key) : undefined;
  // Setup of the original install is allowed to fill a missing config directory.
  if (absolute === source) {
    const metadata = await readMetadata(source);
    if (metadata.id) await assertOwned(source, metadata.id, { allowMissingLaunchers: true });
    await setupLayout(source, metadata);
    if (metadata.id) await recordOwnership(source, metadata.id);
    output.log('环境配置已验证: ' + source + '；未启动服务。');
    return source;
  }
  return withRegistry(source, async installs => {
    const { target, entry } = lookup(installs, key);
    await canonicalRoot(target);
    await assertSafeParent(path.dirname(target));
    await withInstallLock(target, async () => {
      const metadata = await verifyIdentity(target, entry);
      if (metadata.id) {
        await assertOwned(target, metadata.id, { allowMissingLaunchers: true });
      } else if (entry) throw new Error('安装没有有效的所有权记录');
      await setupLayout(target, metadata);
      if (metadata.id) await recordOwnership(target, metadata.id);
    });
    output.log('环境配置已验证: ' + target + '；未启动服务。');
    return target;
  });
}

async function verifyRemoval(root, id) {
  const app = await assertOwned(root, id);
  await readToken(root);
  await readServers(root);
  await readSecurity(root);
  const config = path.join(root, 'config');
  const removable = new Set(CONFIG_FILES);
  const files = [];
  for (const name of await fs.readdir(config)) {
    if (!removable.has(name)) throw new Error('配置目录包含额外文件或下级安装：先备份并移走，再卸载');
    const target = path.join(config, name);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || !isOwner(stat) || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error('配置文件已被替换: ' + name);
    files.push(name);
  }
  return { app, files };
}

async function removeExact(root, { app, files }) {
  for (const { relative, type } of [...app.entries].reverse()) {
    const entry = path.join(root, 'app', relative);
    if (type === 'dir') await fs.rmdir(entry);
    else await fs.unlink(entry);
  }
  for (const name of files) await fs.unlink(path.join(root, 'config', name));
  await fs.rmdir(path.join(root, 'config'));
  for (const name of LAUNCHERS) await fs.unlink(path.join(root, name));
  await fs.unlink(path.join(root, RECORD));
  await fs.unlink(path.join(root, METADATA));
}

/** @param {string} root @param {string} key @param {{output?: Pick<Console,'log'|'error'>}} [options] */
async function uninstallCopy(root, key, { output = console } = {}) {
  const source = await canonicalRoot(root);
  return withRegistry(source, async (installs, commit) => {
    const { target, entry } = lookup(installs, key);
    assertSeparate(source, target);
    if (!entry) throw new Error('只能卸载由当前管理器登记的安装副本');
    await assertSafeParent(path.dirname(target));
    await withInstallLock(target, async () => {
      await canonicalRoot(target);
      const metadata = await verifyIdentity(target, entry);
      const verified = await verifyRemoval(target, metadata.id);
      const expected = new Set(['app', 'config', METADATA, RECORD, ...LAUNCHERS]);
      const extras = (await fs.readdir(target)).some(name => !expected.has(name));
      const job = await fs.mkdtemp(path.join(path.dirname(target), '.mcptcl-uninstall-'));
      const quarantine = path.join(job, 'install');
      let moving = false;
      let committed = false;
      try {
        // Avoid moving user extras. Otherwise remove the entire install from its
        // public path before touching individual verified files.
        if (!extras) { await publish(target, quarantine); moving = true; }
        await commit(installs.filter(item => item.id !== entry.id));
        committed = true;
        await removeExact(moving ? quarantine : target, verified);
        if (moving) { await fs.rmdir(quarantine); moving = false; }
      } catch (error) {
        if (moving && !committed) {
          try { await publish(quarantine, target); moving = false; }
          catch { throw new Error('卸载未完成，保留的目录位于: ' + quarantine); }
        }
        if (committed) throw new Error('安装已取消登记，部分文件未删除；保留位置: ' + (moving ? quarantine : target), { cause: error });
        throw error;
      } finally { if (!moving) await fs.rmdir(job); }
      output.log((extras ? '已卸载 MCP；目录中其他文件仍保留在: ' : '已卸载: ') + target);
    });
  });
}

module.exports = { installCopy, setupInstall, uninstallCopy };