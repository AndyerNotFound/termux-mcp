const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { z } = require('zod');
const { LAUNCHERS, INSTANCE_ID, exists, verifyLauncher } = require('./install-layout');
const { assertPrivateDirectory, readPrivateJson, writePrivateJson } = require('./private-state');

const RECORD = '.mcptcl-copy.json';
const LIMIT = 4096;
const FILE_LIMIT = 128 * 1024 * 1024;
const TOTAL_LIMIT = 512 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.strictObject({ version: z.literal(1), id: z.string().regex(INSTANCE_ID), app: hex,
  launchers: z.strictObject({ start: hex, client: hex, mcptcl: hex }) });

async function fingerprintFile(file, stat, remaining) {
  if (stat.size > remaining) throw new Error('安装快照超过大小限制');
  const read = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await read.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) {
      throw new Error('安装文件类型异常或正在被替换');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of read.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > remaining) throw new Error('安装快照超过大小限制');
      hash.update(chunk);
    }
    const after = await read.stat();
    if (bytes !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || after.nlink !== 1) {
      throw new Error('安装快照在检查期间发生变化');
    }
    return { digest: hash.digest('hex'), bytes };
  } finally { await read.close(); }
}

/** Snapshot exact application entries without following symlinks. */
async function inventory(app) {
  const hash = createHash('sha256');
  const entries = [];
  let total = 0;
  async function scan(relative, depth) {
    if (entries.length >= MAX_ENTRIES || depth > 64) throw new Error('安装快照超过目录扫描限制');
    const file = path.join(app, relative);
    const stat = await fs.lstat(file);
    let value, type;
    if (stat.isFile()) {
      type = 'file';
      const { digest, bytes } = await fingerprintFile(file, stat, Math.min(FILE_LIMIT, TOTAL_LIMIT - total));
      value = digest;
      total += bytes;
    } else if (stat.isSymbolicLink()) {
      type = 'link';
      value = await fs.readlink(file);
      const resolved = path.resolve(path.dirname(file), value);
      if (path.isAbsolute(value) || !resolved.startsWith(app + '/')) throw new Error('安装快照包含指向应用目录外的链接');
    } else if (stat.isDirectory()) type = 'dir';
    else throw new Error('安装快照包含不支持的特殊文件');
    entries.push({ relative, type });
    hash.update(JSON.stringify([relative, type, stat.mode & 0o7777, value]) + '\n');
    if (type === 'dir') {
      for (const name of (await fs.readdir(file, { encoding: 'buffer' })).sort(Buffer.compare)) {
        const text = name.toString('utf8');
        if (!Buffer.from(text).equals(name)) throw new Error('安装快照包含非 UTF-8 文件名');
        await scan(path.join(relative, text), depth + 1);
      }
    }
  }
  await scan('.', 0);
  return { digest: hash.digest('hex'), entries };
}

async function readRecord(root) {
  await assertPrivateDirectory(root);
  const raw = await readPrivateJson(path.join(root, RECORD), LIMIT);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('安装所有权记录无效');
  return parsed.data;
}

async function launcherHash(root, name) {
  await verifyLauncher(root, name);
  const file = path.join(root, name);
  return (await fingerprintFile(file, await fs.lstat(file), 64 * 1024)).digest;
}

async function assertOwned(root, id, { allowMissingLaunchers = false } = {}) {
  const record = await readRecord(root);
  if (record.id !== id) throw new Error('安装所有权记录与安装标识不符');
  const appRoot = path.join(root, 'app');
  await assertPrivateDirectory(appRoot);
  const app = await inventory(appRoot);
  if (app.digest !== record.app) throw new Error('应用目录含新增或已更改的文件，未执行删除或替换');
  for (const name of LAUNCHERS) {
    if (allowMissingLaunchers && !await exists(path.join(root, name))) continue;
    if (await launcherHash(root, name) !== record.launchers[name]) throw new Error('启动入口已更改，未执行删除或替换: ' + name);
  }
  return app;
}

async function recordOwnership(root, id) {
  const app = await inventory(path.join(root, 'app'));
  const start = await launcherHash(root, 'start');
  const client = await launcherHash(root, 'client');
  const mcptcl = await launcherHash(root, 'mcptcl');
  const data = schema.parse({ version: 1, id, app: app.digest, launchers: { start, client, mcptcl } });
  await assertPrivateDirectory(root);
  await writePrivateJson(path.join(root, RECORD), data, LIMIT);
}

module.exports = { RECORD, readRecord, assertOwned, recordOwnership, inventory };
