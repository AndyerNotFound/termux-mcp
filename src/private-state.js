const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-write');

function isOwner(stat) {
  return typeof process.getuid === 'function' && stat.uid === process.getuid();
}

/** @param {string} directory @param {import('node:fs').Stats} stat @param {NodeJS.Platform} [platform] @param {number} [uid] */
function isSafeAncestor(directory, stat, platform = process.platform, uid = process.getuid?.()) {
  if (!stat.isDirectory()) return false;
  // AOSP keeps these ancestors system:system, with group write on /data
  // and the per-user app-data roots (e.g. 0771). Never allow other-write here.
  if (platform === 'android' && stat.uid === 1000 && stat.gid === 1000 &&
      /^\/data(?:\/data|\/user(?:_de)?(?:\/\d+)?)?$/.test(directory)) return !(stat.mode & 0o002);
  // A sticky directory such as /tmp protects children from other users, but
  // only when its owner is trusted too (its owner can rename any child).
  return (stat.uid === 0 || stat.uid === uid) && (!(stat.mode & 0o022) || Boolean(stat.mode & 0o1000));
}

async function assertPrivateDirectory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || !isOwner(stat) || (stat.mode & 0o077)) {
    throw new Error('Expected a private, owner-controlled directory: ' + path.basename(directory));
  }
}

async function privateConfig(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Expected an absolute installation directory');
  await assertPrivateDirectory(root);
  const config = path.join(root, 'config');
  await assertPrivateDirectory(config);
  return config;
}

/** @param {string} target @param {number} limit @param {{optional?: boolean}} [options] */
async function readPrivateFile(target, limit, { optional = false } = {}) {
  let handle;
  try { handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (optional && error.code === 'ENOENT') return undefined; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !isOwner(stat) || (stat.mode & 0o077) || stat.size > limit) {
      throw new Error('Invalid private file: ' + path.basename(target));
    }
    const data = Buffer.alloc(limit + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const { bytesRead } = await handle.read(data, bytes, data.length - bytes, null);
      if (!bytesRead) {
        try { return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytes)); }
        catch { throw new Error('Invalid UTF-8 in ' + path.basename(target)); }
      }
      bytes += bytesRead;
    }
    throw new Error('Private file exceeds size limit: ' + path.basename(target));
  } finally { await handle.close(); }
}

/** @param {string} target @param {number} limit @param {{optional?: boolean}} [options] */
async function readPrivateJson(target, limit, options) {
  const content = await readPrivateFile(target, limit, options);
  if (content === undefined) return undefined;
  try { return JSON.parse(content); }
  catch { throw new Error('Invalid JSON in ' + path.basename(target)); }
}

async function writePrivateJson(target, value, limit) {
  const content = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(content) > limit) throw new Error(path.basename(target) + ' exceeds size limit');
  await atomicWrite(target, content);
}

/** Cross-process update guard. Never remove a lock owned by a different invocation. */
async function withStateLock(config, purpose, action) {
  const lock = path.join(config, '.mcptcl-' + purpose + '.lock');
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Another mcptcl operation is active. If interrupted, verify it has exited before removing ' + lock);
    throw error;
  }
  try { return await action(); }
  finally { await fs.rmdir(lock); }
}

module.exports = { assertPrivateDirectory, privateConfig, readPrivateFile, readPrivateJson, writePrivateJson, withStateLock, isOwner, isSafeAncestor };
