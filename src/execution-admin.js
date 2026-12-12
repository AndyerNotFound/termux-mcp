const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolvePolicyPath } = require('./path-policy');
const { readSecurity, updateSecurity } = require('./security-config');
const { GIT_GRANTS, TOOL_NAMES, patternSchema, remoteName, remoteUrl, intercepted, executable, executionEnv } = require('./execution-policy');

const ADMIN_USAGE = [
  '  doctor | setup --git|--python|--make  检查环境 / 本机安装缺少的工具',
  '  tools list | tools enable|disable <file|shell|git|test>',
  '  tools preset coding|default       三工具（Git 仅读）或恢复仅 file',
  '  git status | git enable|disable <read|write|remote|destructive>',
  '  git allow <cwd> <name> <https-url> | git revoke <cwd> <name>',
  '  intercept <pattern> | list | remove <id> | check <command>  （* 和 ?）',
  '  注意：shell、test 可执行任意 Termux 代码；目录授权只限制启动位置，不是沙箱。',
];

async function installed(name) {
  return (await executable(name)) || (name === 'python' && await executable('python3'));
}

async function checkGit() {
  if (!await installed('git')) throw new Error('GIT_NOT_INSTALLED: 请先运行 mcptcl setup --git');
}

async function setup(name, output) {
  if (!await installed(name)) {
    const pkg = await executable('pkg');
    if (!pkg || !process.env.PREFIX || path.dirname(pkg) !== path.join(process.env.PREFIX, 'bin')) {
      throw new Error('需要 Termux pkg；未更改环境');
    }
    // An explicit local request only, never an MCP call. Leave confirmation to pkg.
    const code = await new Promise((resolve, reject) => {
      const child = spawn(pkg, ['install', name], { env: executionEnv(), stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0 || !await installed(name)) throw new Error('安装未完成: ' + name);
  }
  output.log(name + ' 已就绪；未更改工具权限。');
}

async function manageExecution(root, args, output) {
  const [group, op, target, alias, url] = args;
  const count = args.length;
  const change = fn => updateSecurity(root, state => fn(state.execution));
  const current = async () => (await readSecurity(root)).execution;
  if (group === 'doctor' && count === 1) {
    for (const name of ['node', 'git', 'python', 'make', 'pytest']) {
      output.log(name + ': ' + (await installed(name) ? 'installed' : 'missing'));
    }
    output.log('tools: ' + (await current()).tools.join(', '));
  } else if (group === 'setup' && count === 2 && ['--git', '--python', '--make'].includes(op)) {
    await setup(op.slice(2), output);
  } else if (group === 'tools' && count === 2 && ['list', 'status'].includes(op)) {
    const policy = await current();
    for (const tool of TOOL_NAMES) output.log(tool + ': ' + (policy.tools.includes(tool) ? 'enabled' : 'disabled'));
  } else if (group === 'tools' && count === 3 && op === 'preset' && ['coding', 'default'].includes(target)) {
    const coding = target === 'coding';
    if (coding) await checkGit();
    await change(policy => {
      policy.tools = coding ? ['shell', 'git', 'test'] : ['file'];
      policy.git = coding ? ['read'] : [];
      policy.remotes = [];
    });
    output.log(coding ? '已启用 shell、git (read)、test。仅限可信环境，执行权限不受文件 ACL 隔离。' : '已恢复仅 file。');
  } else if (['tools', 'git'].includes(group) && count === 3 && ['enable', 'disable'].includes(op)) {
    if (!(group === 'tools' ? TOOL_NAMES : GIT_GRANTS).some(name => name === target)) return false;
    const enable = op === 'enable';
    if (enable && (group === 'git' || target === 'git')) await checkGit();
    await change(policy => {
      const set = new Set(policy[group]);
      const wasEnabled = set.has(target);
      if (enable) set.add(target); else set.delete(target);
      policy[group] = [...set];
      if (group === 'tools' && target === 'git') {
        if (enable && !wasEnabled && !policy.git.length) policy.git = ['read'];
        if (!enable) { policy.git = []; policy.remotes = []; }
      }
    });
    output.log(group + ' ' + target + ': ' + (enable ? 'enabled' : 'disabled'));
    if (enable && ['test', 'shell'].includes(target)) output.log('仅限可信环境：执行权限不受文件 ACL 隔离。');
  } else if (group === 'git' && op === 'status' && count === 2) {
    const policy = await current();
    output.log('git: ' + (policy.tools.includes('git') ? 'enabled' : 'disabled') + '; grants: ' + policy.git.join(', '));
    for (const remote of policy.remotes) output.log(remote.cwd + ' ' + remote.name);
  } else if (group === 'git' && ((op === 'allow' && count === 5) || (op === 'revoke' && count === 4))) {
    const cwd = resolvePolicyPath(process.cwd(), target);
    if (!remoteName.safeParse(alias).success || (op === 'allow' && !remoteUrl.safeParse(url).success)) {
      throw new Error('需要合法的远程名称和不含凭证的 HTTPS 仓库地址');
    }
    await change(policy => {
      policy.remotes = policy.remotes.filter(item => item.cwd !== cwd || item.name !== alias);
      if (op === 'allow') policy.remotes.push({ cwd, name: alias, url });
    });
    output.log('Git 远程授权列表已更新；未改变工具开关。');
  } else if (group === 'intercept' && op === 'list' && count === 2) {
    (await current()).intercept.forEach((pattern, index) => output.log(`${index + 1}: ${pattern}`));
  } else if (group === 'intercept' && op === 'check' && count === 3) {
    const rule = intercepted((await current()).intercept, target);
    output.log(rule ? 'COMMAND_INTERCEPTED #' + rule : 'NO_MATCH');
  } else if (group === 'intercept' && op === 'remove' && count === 3 && /^[1-9]\d*$/.test(target)) {
    await change(policy => {
      if (Number(target) > policy.intercept.length) throw new Error('没有此拦截规则');
      policy.intercept.splice(Number(target) - 1, 1);
    });
    output.log('已删除拦截规则 #' + target);
  } else if (group === 'intercept' && count === 2 && !['remove', 'check'].includes(op)) {
    const pattern = patternSchema.safeParse(op);
    if (!pattern.success) throw new Error('拦截模式无效（1–256 个可打印字符）');
    const { execution } = await change(policy => {
      if (!policy.intercept.includes(pattern.data)) policy.intercept.push(pattern.data);
    });
    output.log('已设置拦截规则 #' + (execution.intercept.indexOf(pattern.data) + 1));
  } else return false;
  return true;
}

module.exports = { ADMIN_USAGE, manageExecution };
