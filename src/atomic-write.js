const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

/** Write beside the destination and rename only after a complete, flushed write. */
async function atomicWrite(target, content, expected = undefined) {
  let resolved = target;
  let original;
  try {
    resolved = await fs.realpath(target);
    original = await fs.stat(resolved);
    if (!original.isFile()) throw new Error('Target must be a regular file');
    await fs.access(resolved, constants.W_OK);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Do not replace a dangling symlink with a regular file.
    try {
      const entry = await fs.lstat(target);
      if (entry.isSymbolicLink()) throw new Error('Target is a dangling symbolic link');
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
    }
  }
  const temp = path.join(path.dirname(resolved), '.mcp-write-' + randomUUID());
  let handle;
  let created = false;
  try {
    handle = await fs.open(temp, 'wx', original ? original.mode & 0o777 : 0o600);
    created = true;
    await handle.writeFile(content, 'utf8');
    // open(mode) is filtered by umask; restore existing permission bits explicitly.
    if (original) await handle.chmod(original.mode & 0o777);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (expected) {
      const now = await fs.stat(resolved);
      if (now.ino !== expected.ino || now.size !== expected.size || now.mtimeMs !== expected.mtimeMs || now.ctimeMs !== expected.ctimeMs) {
        throw new Error('File changed during replacement; refusing to overwrite');
      }
    }
    await fs.rename(temp, resolved);
  } finally {
    await handle?.close();
    if (created) await fs.rm(temp, { force: true });
  }
}

module.exports = { atomicWrite };
