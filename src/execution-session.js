const { randomBytes, createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { failure } = require('./execution-policy');
const { renderResult, envelope } = require('./result-selector');
const { commandFailed } = require('./command');

// Shared admission control prevents each SSE connection reserving a separate
// process/memory budget. Only the owning session ever holds a lookup table.
const MAX_RUNNING = 8;
const MAX_CACHED = 32 * 1024 * 1024;
let running = 0, retained = 0;

function identifier() { return randomBytes(16).toString('hex'); }
function revision(security) {
  if (!security) return 'legacy';
  return createHash('sha256').update(JSON.stringify([security.execution, security.rules, security.shizuku])).digest('hex');
}

function stateOf(item) {
  if (!item.result) return 'running';
  if (item.result.cancelled) return 'cancelled';
  return commandFailed(item.result) || item.result.error_code ? 'failed' : 'completed';
}

function summary(item) {
  return { task_id: item.id, status: stateOf(item), duration_ms: item.result?.duration_ms ?? Date.now() - item.started };
}

function createExecutionSession({ ttl = 300_000, maxBytes = 8 * 1024 * 1024, maxItems = 16 } = {}) {
  const tasks = new Map();
  const results = new Map();
  const lifetime = new AbortController();
  let bytes = 0, active = 0;

  function release(item) {
    clearTimeout(item.timer);
    if (results.delete(item.id)) { retained -= item.bytes; bytes -= item.bytes; }
    tasks.delete(item.id);
    item.controller?.abort();
  }

  function reset() {
    for (const item of tasks.values()) release(item);
    for (const item of results.values()) release(item);
  }

  function refresh(security) {
    const hash = revision(security);
    for (const map of [tasks, results]) {
      for (const item of map.values()) if (item.hash !== hash) release(item);
    }
  }

  function retain(item, result) {
    const size = Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) +
      (result.report ? Buffer.byteLength(JSON.stringify(result.report)) : 0);
    if (size > maxBytes || lifetime.signal.aborted) return false;
    while (results.size && (bytes + size > maxBytes || results.size >= maxItems || retained + size > MAX_CACHED)) {
      release(results.values().next().value);
    }
    if (retained + size > MAX_CACHED) return false;
    item.bytes = size;
    item.result = result;
    bytes += size;
    retained += size;
    results.set(item.id, item);
    item.timer = setTimeout(() => release(item), ttl);
    item.timer.unref();
    return true;
  }

  async function admitted(operation) {
    if (active >= 4 || running >= MAX_RUNNING) throw failure('BUSY', 'Concurrent execution limit reached');
    active++; running++;
    try { return await operation(); }
    finally { active--; running--; }
  }

  async function execute(tool, args, security, signal, operation) {
    lifetime.signal.throwIfAborted();
    const hash = revision(security);
    const selector = args.result_selector;
    if (args.result_id) {
      const item = results.get(args.result_id);
      if (!item || item.tool !== tool || item.hash !== hash) throw failure('RESULT_NOT_FOUND', 'Result unavailable in this session');
      return admitted(() => renderResult(item.result, selector, { result_id: item.id }, signal));
    }
    if (args.run_in_background) {
      if (active >= 4 || running >= MAX_RUNNING) throw failure('BUSY', 'Concurrent execution limit reached');
      signal?.throwIfAborted();
      const controller = new AbortController();
      const decoders = { stdout: new StringDecoder(), stderr: new StringDecoder() };
      const item = { id: identifier(), hash, controller, tool, started: Date.now(), stdout: '', stderr: '',
        cursor: { stdout: 0, stderr: 0 }, selector };
      tasks.set(item.id, item);
      const collect = (stream, data) => { item[stream] += decoders[stream].write(data); };
      const run = admitted(() => operation(controller.signal, collect));
      // Install the completion handler before acknowledging this task. Do not
      // tie it to the transient RPC signal after returning the task ID.
      const done = run.catch(() => ({ stdout: '', stderr: '', code: null, error: 'Command could not start' }))
        .then(result => {
          if (!tasks.has(item.id)) return;
          item.stdout = item.stderr = '';
          item.controller = undefined;
          const completed = { ...result, duration_ms: Date.now() - item.started };
          if (!retain(item, completed)) {
            const overflow = { ...completed, stdout: '', stderr: '', error: 'Task result cache full', error_code: 'RESULT_LIMIT' };
            if (!retain(item, overflow)) release(item);
          }
        });
      Object.assign(item, { done });
      return envelope(JSON.stringify(summary(item)), false, summary(item));
    }
    return admitted(async () => {
      const started = Date.now();
      const effective = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const value = await operation(effective);
      const result = { ...value, duration_ms: Date.now() - started };
      const item = { id: identifier(), hash, tool };
      const cached = args.cache !== false && retain(item, result);
      return renderResult(result, selector, cached ? { result_id: item.id } : {}, effective);
    });
  }

  async function task(args, security, signal) {
    const hash = revision(security);
    if (args.action === 'list') {
      const list = [...tasks.values()].filter(item => item.hash === hash).map(summary);
      return envelope(JSON.stringify(list), false, { tasks: list });
    }
    const item = tasks.get(args.task_id);
    if (!item || item.hash !== hash) throw failure('TASK_NOT_FOUND', 'Task unavailable in this session');
    if (args.action === 'cancel') {
      item.controller?.abort();
      await item.done;
      return envelope(JSON.stringify(summary(item)), false, summary(item));
    }
    const result = item.result || { stdout: item.stdout, stderr: item.stderr, code: null };
    const details = { ...summary(item), ...(item.result ? { result_id: item.id } : {}) };
    const selector = args.result_selector ?? item.selector;
    // Selectors address the whole snapshot; unfiltered reads consume only the
    // unread portion. Set incremental:false to explicitly replay all output.
    if (selector) return admitted(() => renderResult(result, selector, details, signal));
    if (args.incremental === false) return renderResult(result, undefined, details, signal);
    const stdout = result.stdout.slice(item.cursor.stdout), stderr = result.stderr.slice(item.cursor.stderr);
    item.cursor = { stdout: result.stdout.length, stderr: result.stderr.length };
    return renderResult({ ...result, stdout, stderr }, undefined, details, signal);
  }

  return { execute, task, refresh, reset, close() { lifetime.abort(); reset(); } };
}

module.exports = { createExecutionSession };
