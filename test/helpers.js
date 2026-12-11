const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'termux-mcp-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function testToken() { return randomBytes(32).toString('hex'); }

function runProcess(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: path.join(__dirname, '..'), env: process.env, ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Test subprocess timed out')); }, 8000);
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function sink() {
  const stdout = [], stderr = [];
  return { stdout, stderr, log: value => stdout.push(value), error: value => stderr.push(value) };
}

module.exports = { temporaryDirectory, testToken, runProcess, sink };
