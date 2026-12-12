const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { accessDenied } = require('./path-policy');

// Linux/Android O_PATH opens a directory for traversal, not reading. Node does
// not export it. Resolve each component relative to its already-open parent;
// neither an intermediate directory nor a final link is ever followed.
const PATH_FLAGS = 0o10000000 | constants.O_NOFOLLOW;
const DIRECTORY_FLAGS = PATH_FLAGS | constants.O_DIRECTORY;

function fdPath(handle) { return '/proc/self/fd/' + handle.fd; }
function regular(stat) { return stat.isFile() && stat.nlink === 1n; }

async function lstatOptional(target) {
  try { return await fs.lstat(target, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function sameEntry(first, second) {
  return first && second && first.dev === second.dev && first.ino === second.ino;
}

/** Guard other installation roots and recognizable Shizuku exports. */
async function assertUnmanagedDirectory(directory, logical) {
  // Normal Android application domains may traverse these OS-owned roots but
  // cannot probe arbitrary child names there. Neither can host an MCP install.
  if (process.platform === 'android' && (logical === '/' || logical === '/data')) return;
  const at = fdPath(directory);
  for (const marker of ['installation.json', 'rish_shizuku.dex']) {
    if (await lstatOptional(path.join(at, marker))) throw accessDenied();
  }
}

async function openDirectory(entry, logical, expected = undefined) {
  let handle;
  try { handle = await fs.open(entry, DIRECTORY_FLAGS); }
  catch (error) {
    if (error.code === 'ELOOP' || error.code === 'ENOTDIR') throw accessDenied();
    throw error;
  }
  try {
    if (await fs.readlink(fdPath(handle)) !== logical || (expected && !sameEntry(expected, await handle.stat({ bigint: true })))) {
      throw accessDenied();
    }
    await assertUnmanagedDirectory(handle, logical);
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function assertExactName(parent, target, maxEntries, signal) {
  const container = path.dirname(target);
  // Android's mount scaffolding can be searchable without being listable.
  // Check names inside the storage volume, not its OS-owned mount points.
  if (target === '/' || (process.platform === 'android' &&
      /^(?:\/|\/data(?:\/data|\/local|\/user(?:_de)?(?:\/\d+)?)?|\/storage(?:\/emulated)?)$/.test(container))) return;
  // On case-insensitive storage even /proc/self/fd can report the spelling
  // used at open time. Check against the raw names returned by readdir.
  const encoding = /** @type {BufferEncoding} */ (/** @type {unknown} */ ('buffer'));
  const entries = await fs.opendir(fdPath(parent), { encoding });
  const expected = Buffer.from(path.basename(target));
  let scanned = 0;
  for await (const entry of entries) {
    signal?.throwIfAborted();
    if (++scanned > maxEntries) break;
    if (expected.equals(Buffer.from(entry.name))) return;
  }
  throw accessDenied();
}

/** @template T @param {string} target @param {number} maxEntries @param {AbortSignal | undefined} signal @param {(entry: string, stat: Awaited<ReturnType<typeof lstatOptional>>) => Promise<T>} action */
async function withEntry(target, maxEntries, signal, action) {
  const parts = target.split('/').filter(Boolean);
  let logical = '/';
  let parent = await openDirectory(logical, logical);
  try {
    for (const part of parts.slice(0, -1)) {
      signal?.throwIfAborted();
      logical = path.join(logical, part);
      const next = await openDirectory(path.join(fdPath(parent), part), logical);
      const old = parent;
      parent = next;
      try { await assertExactName(old, logical, maxEntries, signal); }
      finally { await old.close(); }
    }
    // The trailing /. for the root follows only our own descriptor, not any
    // user-provided symlink. Managed writes to the filesystem root are denied.
    const leaf = parts.at(-1);
    const entry = leaf ? path.join(fdPath(parent), leaf) : fdPath(parent) + '/.';
    const stat = await lstatOptional(entry);
    if (stat) await assertExactName(parent, target, maxEntries, signal);
    return await action(entry, stat);
  } finally { await parent.close(); }
}

async function openRegular(entry, logical, expected) {
  const handle = await fs.open(entry, PATH_FLAGS);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!regular(stat) || !sameEntry(expected, stat) || await fs.readlink(fdPath(handle)) !== logical) throw accessDenied();
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

module.exports = { fdPath, lstatOptional, regular, sameEntry, withEntry, openDirectory, openRegular };
