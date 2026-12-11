// Copied behind an absolute Node shebang in an isolated PATH; never used by install.sh.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const state = JSON.parse(fs.readFileSync(process.env.INSTALLER_FIXTURE_STATE, 'utf8'));
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const gitEnvironment = name === 'git' ? {
  GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE,
  GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT, GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
  GIT_SSL_NO_VERIFY: process.env.GIT_SSL_NO_VERIFY,
} : undefined;
fs.appendFileSync(state.log, JSON.stringify({ name, args, gitEnvironment }) + '\n');

function executable(command) {
  const target = path.join(state.bin, command);
  if (fs.existsSync(target)) return;
  if (command === 'node') fs.symlinkSync(state.node, target);
  else fs.writeFileSync(target, '#!' + state.node + '\n' + fs.readFileSync(state.commandFixture, 'utf8'), { mode: 0o700 });
}

if (name === 'pkg') {
  for (const item of args) {
    if (item === 'nodejs-lts') executable('node');
    if (item === 'npm' || item === 'git') executable(item);
  }
} else if (name === 'git') {
  const params = [...args];
  let directory;
  while (params[0] === '-c' || params[0] === '-C') {
    const option = params.shift();
    const value = params.shift();
    if (option === '-C') directory = value;
  }
  const command = params.shift();
  if (command === 'init') fs.mkdirSync(params.at(-1), { recursive: true });
  else if (command === 'fetch' && state.fetchFails) process.exit(17);
  else if (command === 'rev-parse') console.log(state.wrongRevision ? '0'.repeat(40) : state.revision);
  else if (command === 'checkout') fs.cpSync(state.application, directory, { recursive: true });
} else if (name === 'npm') {
  if (state.npmFails) process.exit(23);
  const application = args[args.indexOf('--prefix') + 1];
  fs.mkdirSync(path.join(application, 'node_modules'), { recursive: true });
  if (state.destinationAppears) {
    fs.mkdirSync(state.destination, { recursive: true });
    fs.writeFileSync(path.join(state.destination, 'other-user-file'), 'preserve this');
  }
} else if (name === 'node') {
  // Only used to simulate an existing unsupported runtime, before any install work.
  process.exit(1);
} else if (name === 'mktemp') {
  const result = spawnSync(state.mktemp, args, { encoding: 'utf8' });
  if (result.status !== 0) process.exit(result.status || 1);
  const directory = result.stdout.trim();
  fs.chmodSync(directory, 0o777);
  process.stdout.write(result.stdout);
} else {
  throw new Error('Unexpected installer fixture command');
}
