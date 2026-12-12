const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { fileArguments, FILE_ACTIONS } = require('./file-schema');
const { BASE, DEFAULT_LIMITS, readBounded, readBoundedBytes, lineOperation, streamOperation } = require('./files');
const { createPathPolicy, accessDenied, resolvePolicyPath } = require('./path-policy');
const { fdPath, lstatOptional, regular, sameEntry, withEntry, openDirectory, openRegular } = require('./anchored-path');
const { managedList, managedFind } = require('./managed-list');
const { writeAndPublish } = require('./atomic-write');
const { withPathLocks } = require('./file-lock');
const { processText } = require('./text');

const UNSUPPORTED = new Set(['chmod', 'compress', 'extract']);
const MANAGED_ACTIONS = FILE_ACTIONS.filter(action => !UNSUPPORTED.has(action));
const WRITES = new Set(['create_file', 'create_dir', 'append', 'replace', 'delete', 'move']);
const MISSING = new Set(['create_file', 'create_dir', 'append', 'delete']);

function sameSnapshot(expected, now) {
  if (!expected || !now) return !expected && !now;
  return regular(now) && sameEntry(expected, now) && expected.size === now.size &&
    expected.mtimeNs === now.mtimeNs && expected.ctimeNs === now.ctimeNs;
}

async function requireWriteAccess(entry, old, target) {
  if (!old) return;
  const handle = await openRegular(entry, target, old);
  try { await fs.access(fdPath(handle), constants.W_OK); }
  finally { await handle.close(); }
}

function overwrite(entry, bytes, old, signal) {
  return writeAndPublish(entry, bytes, old ? Number(old.mode & 0o777n) : undefined, async () => {
    signal?.throwIfAborted();
    if (!sameSnapshot(old, await lstatOptional(entry))) throw new Error('File changed during operation; refusing to overwrite');
  });
}

function fileInfo(target, stat) {
  return JSON.stringify({ path: target, type: stat.isDirectory() ? 'dir' : 'file', size: Number(stat.size),
    mode: (stat.mode & 0o7777n).toString(8), modified: stat.mtime }, null, 2);
}

async function handleDirectory(entry, target, stat, args, policy, limits, signal) {
  if (!['info', 'list', 'find', 'create_dir', 'delete'].includes(args.action)) {
    throw new Error('Managed MCP only copies or moves regular files; this action needs a regular file');
  }
  const directory = await openDirectory(entry, target, stat);
  try {
    switch (args.action) {
      case 'info': return fileInfo(target, stat);
      case 'list': return await managedList(directory, target, policy, limits, signal);
      case 'find': return await managedFind(directory, target, args.pattern, policy, limits, signal);
      case 'create_dir': return 'Created: ' + target;
      case 'delete':
        signal?.throwIfAborted();
        if (!sameEntry(stat, await lstatOptional(entry))) throw accessDenied();
        try { await fs.rmdir(entry); } // Non-recursive even if an entry appeared after opening.
        catch (error) {
          if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw new Error('Managed MCP does not delete non-empty directories');
          throw error;
        }
        return 'Deleted: ' + target;
      default: throw accessDenied();
    }
  } finally { await directory.close(); }
}

async function operate({ args, policy, limits, target, dest, signal }) {
  return withEntry(target, limits.maxEntries, signal, async (at, current) => {
    signal?.throwIfAborted();
    if (current?.isDirectory()) return handleDirectory(at, target, current, args, policy, limits, signal);
    if (current && !regular(current)) throw accessDenied();
    // A missing path never causes an implicit recursive create in managed mode.
    if (!current && !MISSING.has(args.action)) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
    if (args.action === 'create_dir') {
      if (current) throw new Error('Target already exists and is not a directory');
      await fs.mkdir(at, { mode: 0o700 });
      return 'Created: ' + target;
    }
    if (args.action === 'delete') {
      if (current) {
        const handle = await openRegular(at, target, current);
        try {
          if (!sameSnapshot(current, await lstatOptional(at))) throw accessDenied();
          await fs.unlink(at);
        } finally { await handle.close(); }
      }
      return 'Deleted: ' + target;
    }
    if (args.action === 'create_file') {
      if (Buffer.byteLength(args.content) > limits.maxBytes) throw new Error('Content exceeds file size limit');
      await requireWriteAccess(at, current, target);
      await overwrite(at, args.content, current, signal);
      return 'Created: ' + target;
    }
    if (args.action === 'move' && target === dest) return 'Moved: ' + target + ' -> ' + dest;
    const handle = current ? await openRegular(at, target, current) : undefined;
    try {
      const pinned = handle && fdPath(handle);
      switch (args.action) {
        case 'info': return fileInfo(target, await handle.stat({ bigint: true }));
        case 'read_file': return (await readBounded(pinned, limits.maxBytes, signal)).text;
        case 'head': case 'tail': return await lineOperation(pinned, args.action, args.lines, limits, signal);
        case 'hash': case 'wc': return await streamOperation(pinned, args.action, args.algorithm, limits, signal);
        case 'search': case 'extract_lines': case 'replace': {
          const { text } = await readBounded(pinned, limits.maxBytes, signal);
          const value = await processText({ text, ...args, maxResults: limits.maxEntries, maxBytes: limits.maxBytes },
            { timeoutMs: limits.textTimeoutMs, signal });
          if (args.action !== 'replace') return value;
          if (value.count) {
            await fs.access(pinned, constants.W_OK);
            await overwrite(at, value.updated, current, signal);
          }
          return 'Replaced. ' + value.count + ' matches replaced.';
        }
        case 'append': {
          const data = Buffer.from(args.content);
          if (data.length > limits.maxBytes) throw new Error('Content exceeds file size limit');
          const previous = current ? (await readBoundedBytes(pinned, limits.maxBytes - data.length, signal)).bytes : Buffer.alloc(0);
          if (current) await fs.access(pinned, constants.W_OK);
          await overwrite(at, Buffer.concat([previous, data]), current, signal);
          return 'Appended: ' + target;
        }
        case 'copy': case 'move': {
          if (target === dest) throw new Error('Source and destination are the same file');
          return await withEntry(dest, limits.maxEntries, signal, async (to, original) => {
            if (original && !regular(original)) throw accessDenied();
            signal?.throwIfAborted();
            if (args.action === 'move') {
              if (!sameSnapshot(current, await lstatOptional(at)) || !sameSnapshot(original, await lstatOptional(to))) throw accessDenied();
              await fs.rename(at, to);
              return 'Moved: ' + target + ' -> ' + dest;
            }
            await requireWriteAccess(to, original, dest);
            const { bytes } = await readBoundedBytes(pinned, limits.maxBytes, signal);
            await overwrite(to, bytes, original, signal);
            return 'Copied: ' + target + ' -> ' + dest;
          });
        }
        default: throw new Error('Action requires a directory');
      }
    } finally { await handle?.close(); }
  });
}

/** @typedef {Awaited<ReturnType<typeof import('./security-config').readSecurity>>} Security */
/** @typedef {(request: {args: ReturnType<typeof fileArguments.parse>, target: string, policy: ReturnType<typeof createPathPolicy>, limits: typeof DEFAULT_LIMITS, security: Security, signal?: AbortSignal, error: NodeJS.ErrnoException}) => Promise<string | undefined>} ElevatedRead */
/** @param {{root: string, base?: string, limits?: Partial<typeof DEFAULT_LIMITS>, elevatedRead?: ElevatedRead}} options */
function createManagedFileHandler({ root, base = BASE, limits: overrides = {}, elevatedRead }) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  /** @param {unknown} input @param {Security} security @param {{signal?: AbortSignal}} [options] */
  return async function handle(input, security, { signal } = {}) {
    const args = fileArguments.parse(input);
    const target = resolvePolicyPath(base, args.target);
    const dest = args.dest ? resolvePolicyPath(base, args.dest) : undefined;
    if (args.dest && !['copy', 'move'].includes(args.action)) throw new Error('Unexpected destination argument');
    if (UNSUPPORTED.has(args.action)) throw new Error('Action not available in managed MCP');
    const policy = createPathPolicy(security.rules, [path.resolve(root), ...(security.shizuku.directory ? [security.shizuku.directory] : [])]);
    const writes = WRITES.has(args.action) || Boolean(dest);
    if (!WRITES.has(args.action) || ['replace', 'append'].includes(args.action)) policy.assert(target, 'read');
    if (WRITES.has(args.action)) {
      policy.assert(target, 'write');
      if (target === '/') throw accessDenied();
    }
    if (dest) {
      policy.assert(dest, 'write');
      if (dest === '/') throw accessDenied();
    }
    signal?.throwIfAborted();
    const local = () => operate({ args, policy, limits, target, dest, signal });
    let result;
    if (writes) result = await withPathLocks(dest ? [target, dest] : [target], local, signal);
    else {
      try { result = await local(); }
      catch (error) {
        if (security.shizuku.enabled && ['EACCES', 'EPERM'].includes(error.code)) {
          signal?.throwIfAborted();
          result = await elevatedRead?.({ args, target, policy, limits, security, signal, error });
        }
        if (result === undefined) throw error;
      }
    }
    if (Buffer.byteLength(result) > limits.maxBytes) throw new Error('Output limit exceeded');
    return result;
  };
}

module.exports = { createManagedFileHandler, MANAGED_ACTIONS };
