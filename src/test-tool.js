const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { z } = require('zod');
const { runCommand } = require('./command');
const { executable, executionEnv, checkCommand, withWorkDirectory, failure } = require('./execution-policy');
const { requestSchema, toolDefinition, nonempty } = require('./execution-schema');
const { testResult } = require('./test-results');

const schema = requestSchema({
  runner: z.enum(['auto', 'node', 'jest', 'vitest', 'mocha', 'python', 'unittest', 'pytest', 'make']).optional(),
  paths: z.array(nonempty.refine(value => !value.startsWith('-') && !value.startsWith('@') && !path.isAbsolute(value) &&
    !value.split('/').includes('..'), 'Only relative test paths are allowed')).min(1).max(128).optional(),
  filter: z.string().min(1).max(512).regex(/^[^\0]+$/).optional(), fail_fast: z.boolean().optional(),
  rerun_failed: z.boolean().optional().describe('pytest only: use its last-failed cache; no run if unavailable.'),
}, () => {});

const testTool = toolDefinition('test', 'Run tests in a trusted project; summarize outcomes and up to 100 failures. Defaults to auto. Use node for node:test, python for unittest, or an explicit runner. make test reports target status only.', schema);

async function present(cwd, name) {
  try { return (await fs.stat(path.join(cwd, name))).isFile(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function detectRunner(cwd, paths) {
  if (paths?.some(item => item.endsWith('.py'))) return await present(cwd, 'pytest.ini') ? 'pytest' : 'unittest';
  if (await present(cwd, 'package.json')) {
    for (const name of ['vitest', 'jest', 'mocha']) if (await present(cwd, `node_modules/.bin/${name}`)) return name;
    return 'node';
  }
  if (await present(cwd, 'pytest.ini') || await present(cwd, 'conftest.py')) return 'pytest';
  if (await present(cwd, 'pyproject.toml') || await present(cwd, 'setup.py')) return 'unittest';
  if (await present(cwd, 'Makefile') || await present(cwd, 'makefile') || await present(cwd, 'GNUmakefile')) return 'make';
  const directory = await fs.opendir(cwd);
  let count = 0;
  for await (const entry of directory) {
    if (++count > 10000) break;
    if (/^test.*\.py$/.test(entry.name)) return 'unittest';
    if (/\.test\.[cm]?js$/.test(entry.name)) return 'node';
  }
  if (paths?.some(item => /\.[cm]?js$/.test(item))) return 'node';
  throw failure('RUNNER_NOT_DETECTED', 'No known project marker. Select a test runner explicitly.');
}

async function launchPlan(runner, args, cwd, logical, env) {
  const { paths = [], filter, fail_fast, rerun_failed } = args;
  const unsupported = () => { throw failure('UNSUPPORTED_OPTION', 'Unsupported test option for ' + runner); };
  if (rerun_failed && runner !== 'pytest') unsupported();
  if (runner === 'node') {
    if (fail_fast) unsupported();
    return { bin: process.execPath, argv: ['--test', '--test-reporter=' + path.join(__dirname, 'node-reporter.js'),
      ...(filter ? ['--test-name-pattern=' + filter] : []), ...paths] };
  }
  if (runner === 'make') {
    if (paths.length || filter || fail_fast) unsupported();
    return { bin: await executable('make', env), argv: ['test'] };
  }
  if (['unittest', 'pytest'].includes(runner)) {
    return { bin: await executable('python3', env) || await executable('python', env),
      argv: ['-B', path.join(__dirname, 'python-reporter.py'), runner, filter || '', fail_fast ? '1' : '0',
        ...(rerun_failed ? ['--lf', '--lfnf=none'] : []), ...paths] };
  }
  // Only the project-installed binary; never invoke npx or fetch packages.
  const local = `node_modules/.bin/${runner}`;
  try { await fs.access(path.join(cwd, local), constants.X_OK); }
  catch { throw failure('RUNNER_NOT_INSTALLED', 'Missing project test runner: ' + runner); }
  const bin = path.join(logical, local);
  if (runner === 'mocha') return { bin, argv: ['--reporter', 'json', ...(filter ? ['--grep', filter] : []), ...(fail_fast ? ['--bail'] : []), ...paths] };
  const flags = runner === 'jest' ? ['--json', '--runInBand', '--passWithNoTests'] : ['run', '--reporter=json', '--passWithNoTests'];
  return { bin, argv: [...flags, ...(filter ? ['-t', filter] : []), ...(fail_fast ? ['--bail=1'] : []), ...paths] };
}

async function callTest(input, context) {
  const args = schema.parse(input);
  const { security, session, signal } = context;
  return session.execute('test', args, security, signal, effective =>
    withWorkDirectory({ ...context, signal: effective, cwd: args.cwd, write: true }, async (cwd, logical) => {
      const runner = !args.runner || args.runner === 'auto' ? await detectRunner(cwd, args.paths) : args.runner === 'python' ? 'unittest' : args.runner;
      const env = executionEnv();
      const { bin, argv } = await launchPlan(runner, args, cwd, logical, env);
      if (!bin) throw failure('RUNNER_NOT_INSTALLED', 'Missing test runner: ' + runner);
      checkCommand(security?.execution.intercept ?? [], [path.basename(bin), ...argv].join(' '));
      const result = await runCommand(bin, argv, { cwd, env, signal: effective, timeoutMs: args.timeout && args.timeout * 1000 });
      return testResult(runner, result);
    }));
}

module.exports = { testTool, callTest };
