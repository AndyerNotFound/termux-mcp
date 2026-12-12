const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

async function temporaryDirectory(t, parent = os.tmpdir()) {
  const directory = await fs.mkdtemp(path.join(parent, 'termux-mcp-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function testToken() { return randomBytes(32).toString('hex'); }

function runProcess(bin, args, options = {}) {
  const { input, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: path.join(__dirname, '..'),
      env: process.env,
      ...spawnOptions,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Test subprocess timed out')); }, 8000);
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function sink() {
  const stdout = [], stderr = [];
  return { stdout, stderr, log: value => stdout.push(value), error: value => stderr.push(value) };
}

async function processState(pid, read = fs.readFile) {
  try {
    const stat = await read('/proc/' + pid + '/stat', 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
  } catch (error) {
    // A process can vanish after procfs opens the file but before read(2).
    // Linux reports ESRCH in that race, not only ENOENT at open time.
    if (['ENOENT', 'ESRCH'].includes(error.code)) return 'gone';
    throw error;
  }
}

module.exports = { temporaryDirectory, testToken, runProcess, sink, processState };
