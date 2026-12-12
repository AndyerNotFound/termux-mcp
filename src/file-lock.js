const fs = require('node:fs/promises');
const path = require('node:path');
const { Mutex } = require('async-mutex');

// Shared across MCP sessions. Resolve aliases before locking so a symlink and
// its target cannot concurrently perform read/modify/rename transactions.
const locks = new Map();

async function canonicalPath(target) {
  try { return await fs.realpath(target); }
  catch (error) {
    if (!['ENOENT', 'ELOOP'].includes(error.code)) throw error;
    const parent = path.dirname(target);
    if (parent === target) return target;
    return path.join(await canonicalPath(parent), path.basename(target));
  }
}

async function withFileLocks(targets, operation, signal) {
  return withPathLocks(await Promise.all(targets.map(canonicalPath)), operation, signal);
}

// Managed paths are already normalized, and must not be followed before authorization.
async function withPathLocks(targets, operation, signal) {
  const keys = [...new Set(targets)].sort();
  const held = [];
  try {
    for (const key of keys) {
      signal?.throwIfAborted();
      const entry = locks.get(key) || { mutex: new Mutex(), users: 0 };
      locks.set(key, entry);
      entry.users += 1;
      const release = await entry.mutex.acquire();
      held.push({ key, entry, release });
    }
    signal?.throwIfAborted();
    return await operation();
  } finally {
    for (const { key, entry, release } of held.reverse()) {
      release();
      if (--entry.users === 0) locks.delete(key);
    }
  }
}

module.exports = { withFileLocks, withPathLocks };
