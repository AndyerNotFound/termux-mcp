//! Help is local and read-only: it must also work before state initialization.
use anyhow::{Context, Result};

const TOPICS: &[(&str, &str)] = &[
    ("doctor", "doctor  检查本机工具和 MCP 配置"),
    (
        "auth",
        "auth status | on | off | refresh | token  管理本机 Bearer 认证；状态不泄露令牌，token 会明文输出，修改后需重启服务",
    ),
    (
        "tools",
        "tools list | status  查看工具状态\n  tools enable|disable <file|shell|git|test>  开关单个工具\n  tools preset default|coding  仅文件 / 编程工具（重置 Git 授权）",
    ),
    (
        "chmod",
        "chmod <000|400|600> <路径>  拒绝 / 只读 / 读写，仅修改 MCP 权限",
    ),
    (
        "git",
        "git status  查看授权\n  git enable|disable <read|write|remote|destructive>  修改 Git 权限\n  git allow <工作目录> <名称> <HTTPS 地址>  登记远端\n  git revoke <工作目录> <名称>  撤销远端",
    ),
    (
        "intercept",
        "intercept '<模式>'  添加整条命令拦截规则（支持 * 和 ?）\n  intercept list | remove <编号> | check '<命令>'  列出、删除或检查规则",
    ),
    ("log", "log <off|error|warn|debug>  设置日志级别"),
    (
        "shizuku-setup",
        "shizuku-setup <目录>  登记已导入的 Shizuku 文件，默认关闭",
    ),
    ("shizuku", "shizuku on|off  开关 Shizuku 辅助读取"),
    (
        "install",
        "install <绝对路径> [名称]  创建独立安装，使用新令牌",
    ),
    (
        "setup",
        "setup <路径或名称>  检查独立安装\n  setup --git|--python|--make  用 Termux pkg 补装工具",
    ),
    (
        "uninstall",
        "uninstall <路径或名称>  移除已登记的独立副本；卸载 DEB 用 apt remove termux-mcp",
    ),
    (
        "upgrade",
        "upgrade  独立版使用本地校验升级；DEB 版请用 apt install ./<新版包名>.deb",
    ),
    (
        "migrate",
        "migrate <旧目录> <新目录>  将 Node 版配置迁移到新的独立安装",
    ),
    (
        "server",
        "server [start]  安装版默认后台启动，监听 127.0.0.1:6218，提供 /mcp 和 /sse\n  server status | stop | restart  查看运行状态、停止或重启当前安装的服务\n  server --foreground  前台调试，用 Ctrl+C 停止",
    ),
    (
        "client",
        "client servers | list  列出服务器或工具\n  client call <工具名或服务器::工具名> [JSON]  调用工具",
    ),
];

pub fn show(args: &[&str]) -> Result<bool> {
    let topic = match args {
        [] | ["-h" | "--help" | "help"] => None,
        ["help", topic] | [topic, "--help" | "-h"] => Some(*topic),
        _ => return Ok(false),
    };
    let name = std::env::args_os()
        .next()
        .filter(|arg| std::path::Path::new(arg).ends_with("mcptcl"));
    let command = if name.is_some() {
        "mcptcl"
    } else {
        "termux-mcp"
    };
    if let Some(key) = topic {
        let (_, text) = TOPICS
            .iter()
            .find(|(name, _)| *name == key)
            .context("未知子命令，请运行 mcptcl 查看帮助")?;
        println!("用法：{command} {text}");
    } else {
        println!("Termux MCP 管理工具\n用法：{command} <命令> [参数]\n");
        for (_, text) in TOPICS {
            println!("  {text}");
        }
        println!("\n示例：{command} tools list  ·  {command} chmod --help");
    }
    if topic.is_none() || topic == Some("tools") || topic == Some("chmod") {
        println!("注意：shell 和 test 可执行代码，文件权限不隔离进程。仅向可信客户端开放。");
    }
    Ok(true)
}

#[test]
fn help_does_not_consume_arguments() {
    assert!(show(&[]).unwrap());
    assert!(show(&["tools", "--help"]).unwrap());
    assert!(!show(&["setup", "--git"]).unwrap());
    assert!(!show(&["client", "call", "help"]).unwrap());
}
