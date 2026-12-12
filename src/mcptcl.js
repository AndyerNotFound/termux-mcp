const path = require('node:path');
const { upgrade } = require('./install-manager');
const { installCopy, setupInstall, uninstallCopy } = require('./install-copy');
const { registerShizuku, setShizuku } = require('./shizuku');
const { setLogLevel } = require('./logging');
const { canonicalRoot, withInstallLock } = require('./install-layout');
const { resolvePolicyPath } = require('./path-policy');
const { setRule } = require('./security-config');
const { manageExecution, ADMIN_USAGE } = require('./execution-admin');

const USAGE = [
  '用法: mcptcl <命令>',
  ...ADMIN_USAGE,
  '  upgrade                         更新当前安装（保留配置）',
  '  install <path> [<name>]          离线安装到绝对路径，可登记管理名称',
  '  setup <path 或 name>             验证并补齐环境，不启动服务',
  '  uninstall <path 或 name>         卸载本管理器登记的安装副本',
  '  chmod <000|400|600> <path>       设置 MCP 权限（拒绝、只读、读写）',
  '  shizuku-setup <path>             登记 Termux 中已导入的 Shizuku 目录',
  '  shizuku <on|off>                 启用或禁用 Shizuku 读取',
  '  log <error|warn|debug|off>       设置 MCP 服务日志级别',
  '  --help                          显示这段说明',
].join('\n');

async function main(args = process.argv.slice(2), options = {}) {
  const output = options.output || console;
  const root = options.root !== undefined ? options.root : process.env.TERMUX_MCP_ROOT;
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { output.log(USAGE); return 0; }
  if (!root || !path.isAbsolute(root)) {
    output.error('TERMUX_MCP_ROOT 未设置；请通过安装目录里的 mcptcl 启动');
    return 1;
  }
  const [command, value, target] = args;
  const count = args.length;
  if (['tools', 'git', 'intercept', 'doctor'].includes(command) ||
      (command === 'setup' && value?.startsWith('--'))) {
    const directory = await canonicalRoot(root);
    const handled = await withInstallLock(directory, () => manageExecution(directory, args, output));
    if (!handled) output.error(USAGE);
    return handled ? 0 : 2;
  }
  const task = {
    upgrade: count === 1 && (directory => upgrade(directory, { output })),
    install: (count === 2 || count === 3) && (directory => installCopy(directory, value, { output, name: target })),
    setup: count === 2 && (directory => setupInstall(directory, value, { output })),
    uninstall: count === 2 && (directory => uninstallCopy(directory, value, { output })),
    chmod: count === 3 && (async directory => {
      const resolved = resolvePolicyPath(process.cwd(), target);
      await setRule(directory, value, resolved);
      output.log('已设置 MCP 权限 ' + value + ': ' + resolved);
    }),
    'shizuku-setup': count === 2 && (async directory => {
      const registered = await registerShizuku(directory, value);
      output.log('已登记现有 Shizuku 文件目录（保持关闭）: ' + registered);
    }),
    shizuku: count === 2 && ['on', 'off'].includes(value) && (async directory => {
      await setShizuku(directory, value === 'on');
      output.log(value === 'on' ? '已验证 Android shell 授权并启用 Shizuku 读取。' : '已关闭 Shizuku 读取；Android 授权未更改。');
    }),
    log: count === 2 && (async directory => {
      await setLogLevel(directory, value);
      output.log('MCP 日志级别: ' + value);
    }),
  };
  if (!Object.hasOwn(task, command) || !task[command]) { output.error(USAGE); return 2; }
  const directory = await canonicalRoot(root);
  await withInstallLock(directory, () => task[command](directory));
  return 0;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
