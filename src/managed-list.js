const fs = require('node:fs/promises');
const path = require('node:path');
const { Minimatch } = require('minimatch');
const { fdPath, lstatOptional, openDirectory, regular } = require('./anchored-path');
const { resolvePolicyPath } = require('./path-policy');

function validName(name) {
  // Never decode an invalid UTF-8 filename to the same logical path as a
  // different, valid filename. Don't advertise paths that requests cannot use.
  try { return resolvePolicyPath('/', name) === '/' + name && !name.includes('/'); }
  catch { return false; }
}

async function directoryChildren(handle, target, policy, state, limits, signal, visit) {
  // Node accepts 'buffer' at runtime; the pinned Node 22 types omit it for opendir.
  const encoding = /** @type {BufferEncoding} */ (/** @type {unknown} */ ('buffer'));
  const directory = await fs.opendir(fdPath(handle), { encoding });
  for await (const entry of directory) {
    signal?.throwIfAborted();
    if (++state.scanned > limits.maxEntries) throw new Error('Directory entry limit exceeded');
    const raw = /** @type {Buffer | string} */ (entry.name);
    const name = raw.toString();
    if ((Buffer.isBuffer(raw) && !Buffer.from(name).equals(raw)) || !validName(name)) continue;
    const logical = path.join(target, name);
    if (!policy.allows(logical, 'read')) continue;
    const at = path.join(fdPath(handle), name);
    const stat = await lstatOptional(at);
    if (!stat || (!stat.isDirectory() && !regular(stat))) continue;
    await visit({ name, logical, at, stat });
  }
}

async function visibleDirectory(at, logical, stat) {
  try { return await openDirectory(at, logical, stat); }
  catch (error) {
    if (['MCP_ACCESS_DENIED', 'ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return undefined;
    throw error;
  }
}

async function managedList(handle, target, policy, limits, signal) {
  const rows = [];
  await directoryChildren(handle, target, policy, { scanned: 0 }, limits, signal, async ({ name, logical, at, stat }) => {
    if (stat.isDirectory()) {
      const child = await visibleDirectory(at, logical, stat);
      if (!child) return;
      await child.close();
    }
    rows.push({ name, dir: stat.isDirectory(), symlink: false, size: Number(stat.size), mtime: stat.mtime });
  });
  return JSON.stringify(rows, null, 2);
}

async function managedFind(handle, target, pattern, policy, limits, signal) {
  const matcher = new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true });
  const state = { scanned: 0 };
  const matches = [];
  let bytes = 0;
  async function walk(parent, logical, depth) {
    signal?.throwIfAborted();
    if (depth > limits.maxDepth) throw new Error('Directory depth limit exceeded');
    await directoryChildren(parent, logical, policy, state, limits, signal, async entry => {
      if (entry.stat.isDirectory()) {
        const child = await visibleDirectory(entry.at, entry.logical, entry.stat);
        if (!child) return;
        try { await walk(child, entry.logical, depth + 1); }
        finally { await child.close(); }
      } else if (matcher.match(entry.name)) {
        bytes += Buffer.byteLength(entry.logical) + 1;
        if (bytes > limits.maxBytes) throw new Error('Find output limit exceeded');
        matches.push(entry.logical);
      }
    });
  }
  await walk(handle, target, 0);
  return matches.sort().join('\n') || '(none)';
}

module.exports = { managedList, managedFind };
