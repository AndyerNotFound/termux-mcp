const fs = require('node:fs/promises');
const { createReadStream, constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { Minimatch } = require('minimatch');
const { fileArguments } = require('./file-schema');
const { atomicWrite } = require('./atomic-write');
const { withFileLocks } = require('./file-lock');
const { processText } = require('./text');
const { runCommand, commandFailed, formatCommand, ARCHIVE_TIMEOUT_MS } = require('./command');

const BASE = '/storage/emulated/0/Download/Termux/';
const DEFAULT_LIMITS = { maxBytes: 8 * 1024 * 1024, maxScanBytes: 64 * 1024 * 1024, maxEntries: 10_000, maxDepth: 64, textTimeoutMs: 2000 };

function checkSignal(signal) {
  signal?.throwIfAborted();
}

async function regularFile(target, maxBytes) {
  const info = await fs.stat(target);
  if (!info.isFile()) throw new Error('Target must be a regular file');
  if (info.size > maxBytes) throw new Error('File exceeds size limit (' + maxBytes + ' bytes)');
  return info;
}

async function readBoundedBytes(target, limit, signal) {
  // O_NONBLOCK ensures a FIFO cannot block the thread pool between stat/open.
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Target must be a regular file');
    if (info.size > limit) throw new Error('File exceeds size limit (' + limit + ' bytes)');
    const chunks = [];
    let total = 0;
    while (true) {
      checkSignal(signal);
      const buffer = Buffer.alloc(Math.min(64 * 1024, limit - total + 1));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw new Error('File exceeds size limit');
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return { bytes: Buffer.concat(chunks), info };
  } finally { await handle.close(); }
}

async function readBounded(target, limit, signal) {
  const { bytes, info } = await readBoundedBytes(target, limit, signal);
  return { text: bytes.toString('utf8'), info };
}

async function lineOperation(target, action, count, limits, signal) {
  await regularFile(target, limits.maxScanBytes);
  if (count === 0) return '';
  const stream = createReadStream(target, { encoding: 'utf8', signal });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const kept = [];
  let visited = 0;
  let keptBytes = 0;
  let bytes = 0;
  const checkChunk = chunk => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > limits.maxScanBytes) stream.destroy(new Error('File scan limit exceeded'));
  };
  stream.on('data', checkChunk);
  try {
    for await (const line of lines) {
      const lineBytes = Buffer.byteLength(line);
      if (lineBytes > limits.maxBytes) throw new Error('Line exceeds output limit');
      if (action === 'head') {
        keptBytes += lineBytes + (kept.length ? 1 : 0);
        if (keptBytes > limits.maxBytes) throw new Error('Output limit exceeded');
        kept.push(line);
        if (kept.length === count) break;
      } else {
        const slot = visited % count;
        keptBytes -= kept[slot] === undefined ? 0 : Buffer.byteLength(kept[slot]);
        keptBytes += lineBytes + (kept[slot] === undefined && kept.length ? 1 : 0);
        if (keptBytes > limits.maxBytes) throw new Error('Output limit exceeded');
        kept[slot] = line;
        visited += 1;
      }
    }
    const ordered = action === 'tail' && visited > count
      ? kept.slice(visited % count).concat(kept.slice(0, visited % count)) : kept;
    const output = ordered.join('\n');
    if (Buffer.byteLength(output) > limits.maxBytes) throw new Error('Output limit exceeded');
    return output;
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function streamOperation(target, action, algorithm, limits, signal) {
  await regularFile(target, limits.maxScanBytes);
  const stream = createReadStream(target, { signal });
  const hash = action === 'hash' ? crypto.createHash(algorithm) : null;
  let bytes = 0, lines = 0, words = 0, inWord = false;
  if (!hash) stream.setEncoding('utf8');
  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > limits.maxScanBytes) throw new Error('File scan limit exceeded');
    if (hash) { hash.update(chunk); continue; }
    for (const char of chunk) {
      if (char === '\n') lines += 1;
      const whitespace = /\s/u.test(char);
      if (!whitespace && !inWord) words += 1;
      inWord = !whitespace;
    }
  }
  return hash ? hash.digest('hex') : 'Lines:' + lines + ' Words:' + words + ' Bytes:' + (await fs.stat(target)).size;
}

async function findFiles(target, pattern, limits, signal) {
  const matcher = new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true });
  const pending = [{ dir: target, depth: 0 }];
  const matches = [];
  let scanned = 0;
  let bytes = 0;
  while (pending.length) {
    checkSignal(signal);
    const { dir, depth } = pending.pop();
    if (depth > limits.maxDepth) throw new Error('Directory depth limit exceeded');
    const directory = await fs.opendir(dir);
    for await (const entry of directory) {
      checkSignal(signal);
      if (++scanned > limits.maxEntries) throw new Error('Directory entry limit exceeded');
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) pending.push({ dir: full, depth: depth + 1 });
      else if (entry.isFile() && matcher.match(entry.name)) {
        bytes += Buffer.byteLength(full) + 1;
        if (bytes > limits.maxBytes) throw new Error('Find output limit exceeded');
        matches.push(full);
      }
    }
  }
  return matches.sort().join('\n') || '(none)';
}

function createFileHandler({ base = BASE, limits: overrides = {} } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  function absolute(value) { return path.resolve(base, value); }
  const mutations = new Set(['create_file', 'create_dir', 'delete', 'copy', 'move', 'append', 'chmod', 'compress', 'extract', 'replace']);
  async function perform(args, { signal = undefined } = {}) {
    const target = absolute(args.target);
    const dest = args.dest ? absolute(args.dest) : undefined;
    checkSignal(signal);
    let output;
    switch (args.action) {
      case 'list': {
        const entries = [];
        const directory = await fs.opendir(target);
        for await (const entry of directory) {
          checkSignal(signal);
          if (entries.length >= limits.maxEntries) throw new Error('Directory entry limit exceeded');
          const info = await fs.lstat(path.join(target, entry.name));
          entries.push({ name: entry.name, dir: info.isDirectory(), symlink: info.isSymbolicLink(), size: info.size, mtime: info.mtime });
        }
        output = JSON.stringify(entries, null, 2);
        break;
      }
      case 'read_file': output = (await readBounded(target, limits.maxBytes, signal)).text; break;
      case 'create_file':
        if (Buffer.byteLength(args.content) > limits.maxBytes) throw new Error('Content exceeds file size limit');
        await fs.mkdir(path.dirname(target), { recursive: true });
        checkSignal(signal);
        await atomicWrite(target, args.content);
        output = 'Created: ' + target;
        break;
      case 'create_dir': await fs.mkdir(target, { recursive: true }); output = 'Created: ' + target; break;
      case 'delete': await fs.rm(target, { recursive: true, force: true }); output = 'Deleted: ' + target; break;
      case 'copy':
        await fs.cp(target, dest, { recursive: true });
        output = 'Copied: ' + target + ' -> ' + dest;
        break;
      case 'move': await fs.rename(target, dest); output = 'Moved: ' + target + ' -> ' + dest; break;
      case 'append':
        if (Buffer.byteLength(args.content) > limits.maxBytes) throw new Error('Content exceeds file size limit');
        await fs.appendFile(target, args.content);
        output = 'Appended: ' + target;
        break;
      case 'head': case 'tail': output = await lineOperation(target, args.action, args.lines, limits, signal); break;
      case 'hash': case 'wc': output = await streamOperation(target, args.action, args.algorithm, limits, signal); break;
      case 'find': output = await findFiles(target, args.pattern, limits, signal); break;
      case 'chmod': await fs.chmod(target, parseInt(args.mode, 8)); output = 'Chmod ' + args.mode + ': ' + target; break;
      case 'compress': {
        const destination = dest || target + '.tar.gz';
        const result = await runCommand('tar', ['-czf', destination, '-C', path.dirname(target), '--', path.basename(target)], { timeoutMs: ARCHIVE_TIMEOUT_MS, signal });
        if (commandFailed(result)) throw new Error('tar failed: ' + formatCommand(result));
        output = 'Compressed: ' + destination;
        break;
      }
      case 'extract': {
        const destination = dest || path.dirname(target);
        await fs.mkdir(destination, { recursive: true });
        const result = await runCommand('tar', ['-xzf', target, '-C', destination], { timeoutMs: ARCHIVE_TIMEOUT_MS, signal });
        if (commandFailed(result)) throw new Error('tar failed: ' + formatCommand(result));
        output = 'Extracted: ' + target + ' -> ' + destination;
        break;
      }
      case 'info': {
        const info = await fs.stat(target);
        output = JSON.stringify({ path: target, type: info.isDirectory() ? 'dir' : 'file', size: info.size, mode: (info.mode & 0o7777).toString(8), modified: info.mtime }, null, 2);
        break;
      }
      case 'search': case 'extract_lines': case 'replace': {
        const { text, info } = await readBounded(target, limits.maxBytes, signal);
        const processed = await processText({ text, ...args, maxResults: limits.maxEntries, maxBytes: limits.maxBytes }, { timeoutMs: limits.textTimeoutMs, signal });
        if (args.action === 'replace') {
          checkSignal(signal);
          if (processed.count) await atomicWrite(target, processed.updated, info);
          output = 'Replaced. ' + processed.count + ' matches replaced.';
        } else output = processed;
        break;
      }
      default: throw new Error('Unknown action');
    }
    if (Buffer.byteLength(output) > limits.maxBytes) throw new Error('Output limit exceeded');
    return output;
  }
  return async function handleFile(input, options = {}) {
    const args = fileArguments.parse(input);
    const operation = () => perform(args, options);
    if (!mutations.has(args.action)) return operation();
    const target = absolute(args.target);
    const destinations = args.dest ? [absolute(args.dest)]
      : args.action === 'compress' ? [target + '.tar.gz']
      : args.action === 'extract' ? [path.dirname(target)] : [];
    // Serialize transactions on the same path across all HTTP sessions, not
    // just within one handler. Unrelated paths remain concurrent.
    return withFileLocks([target, ...destinations], operation, options.signal);
  };
}

module.exports = { createFileHandler, BASE, DEFAULT_LIMITS, readBoundedBytes, readBounded, lineOperation, streamOperation };
