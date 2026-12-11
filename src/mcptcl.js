const path = require('node:path');
const { installCopy, upgrade } = require('./install-manager');

const USAGE = [
  '用法: mcptcl <命令>',
  '  upgrade              把当前安装更新到仓库 main 上的固定快照（保留配置）',
  '  install <绝对路径>   把当前安装连同配置复制到指定目录',
  '  --help               显示这段说明',
].join('\n');

async function main(args = process.argv.slice(2), options = {}) {
  const output = options.output || console;
  const root = options.root !== undefined ? options.root : process.env.TERMUX_MCP_ROOT;
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { output.log(USAGE); return 0; }
  if (!root || !path.isAbsolute(root)) {
    output.error('TERMUX_MCP_ROOT 未设置；请通过安装目录里的 mcptcl 启动');
    return 1;
  }
  if (args.length === 1 && args[0] === 'upgrade') { await upgrade(root, { output }); return 0; }
  if (args.length === 2 && args[0] === 'install') { await installCopy(root, args[1], { output }); return 0; }
  output.error(USAGE);
  return 2;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { main };
