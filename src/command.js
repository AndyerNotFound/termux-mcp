const { spawn } = require('node:child_process');

const COMMAND_TIMEOUT_MS = 120_000;
const ARCHIVE_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Run one owned process group. A timeout/cancellation kills descendants as well
 * as the shell; detached alone does not make child.kill() recursive.
 * @param {string} bin
 * @param {string[]} args
 * @param {{timeoutMs?: number, maxOutputBytes?: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv, cwd?: string, input?: string, onData?: (stream: 'stdout'|'stderr', chunk: Buffer) => void}} [options]
 */
function runCommand(bin, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid command timeout');
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) throw new Error('Invalid output limit');
  if (options.signal?.aborted) {
    return Promise.resolve({ stdout: '', stderr: '', code: null, signal: null, error: null, timedOut: false, cancelled: true, outputLimit: false });
  }

  return new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    let size = 0;
    let timedOut = false;
    let cancelled = false;
    let outputLimit = false;
    let error = null;
    let finished = false;
    let fallback;
    const child = spawn(bin, args, {
      detached: process.platform !== 'win32',
      env: options.env,
      cwd: options.cwd,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    if (options.input !== undefined) {
      child.stdin.on('error', cause => { if (!('code' in cause) || cause.code !== 'EPIPE') error = 'Command input failed'; });
      child.stdin.end(options.input);
    }

    function finish(code, signal) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(fallback);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        code, signal, error, timedOut, cancelled, outputLimit,
      });
    }

    function terminate() {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (cause) {
        if (cause.code !== 'ESRCH') error = 'Could not terminate command process group';
      }
      // A child that explicitly escaped the group must not keep the RPC open.
      fallback ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null, 'SIGKILL');
      }, 1000);
    }

    function collect(chunks, chunk) {
      const remaining = Math.max(0, maxOutputBytes - size);
      if (remaining) {
        const data = chunk.subarray(0, remaining);
        chunks.push(data);
        options.onData?.(chunks === stdout ? 'stdout' : 'stderr', data);
      }
      size += chunk.length;
      if (size > maxOutputBytes && !outputLimit) {
        outputLimit = true;
        terminate();
      }
    }

    function onAbort() {
      cancelled = true;
      terminate();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    child.stdout.on('data', chunk => collect(stdout, chunk));
    child.stderr.on('data', chunk => collect(stderr, chunk));
    child.on('error', cause => { error = cause.message; });
    child.on('close', (code, signal) => finish(code, signal));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
}

function commandFailed(result) {
  return result.code !== 0 || result.timedOut || result.cancelled || result.outputLimit || Boolean(result.error);
}

function formatCommand(result) {
  const parts = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) parts.push('[stderr]\n' + result.stderr);
  if (result.timedOut) parts.push('Error: command timed out; process group killed');
  if (result.cancelled) parts.push('Error: command cancelled; process group killed');
  if (result.outputLimit) parts.push('Error: command output exceeded the byte limit; process group killed');
  if (result.error) parts.push('Error: ' + result.error);
  if (commandFailed(result)) parts.push('Exit code: ' + (result.code ?? 'none') + (result.signal ? '; signal: ' + result.signal : ''));
  return parts.join('\n') || '(ok)';
}

module.exports = { runCommand, commandFailed, formatCommand, COMMAND_TIMEOUT_MS, ARCHIVE_TIMEOUT_MS, MAX_OUTPUT_BYTES };
