不知道怎么用, 弄不了让AI来

## 一键安装

在 Termux（F-Droid 版，非 proot）里执行：

```bash
curl -fsSL https://raw.githubusercontent.com/AndyerNotFound/termux-mcp/main/install.sh | bash
```

- 默认装到 `~/termux-mcp`；可用 `TERMUX_MCP_INSTALL_DIR` 指定其他绝对路径
- 默认安装会把管理命令链到 `$PREFIX/bin/mcptcl`；自定义目录只生成 `<目录>/mcptcl`
- 只补装缺少的 `nodejs-lts` / `npm` / `git`；已有 Node 低于 22.13 会直接报错
- 代码固定在测试过的 revision，依赖按 `package-lock.json` 安装，且不执行生命周期脚本
- 访问令牌写在 `config/token`（仅本人可读）；不改 shell 配置，也不覆盖已存在的目录或命令
- 重装前请自己删掉旧目录（以及残留的 `mcptcl` 链接），安装器不会合并或覆盖

装完在前台启动（会占住当前会话，只监听 `127.0.0.1:6218`）：

```bash
~/termux-mcp/start
```

另开一个 Termux 会话验证工具列表：

```bash
~/termux-mcp/client list
```

## 更新与复制

```bash
mcptcl upgrade                    # 更新到仓库 main 上固定的新快照，保留 config
mcptcl install ~/termux-mcp-copy  # 在指定目录复制一份，连同 config 和同一个 token
```

`install` 是离线复制当前安装；副本不占全局命令，用 `~/termux-mcp-copy/mcptcl` 管理，升级也各自独立。副本和原安装共用同一个 token 和 6218 端口，不要同时启动。

接入 MCP 客户端的配置见 [OPERATIONS.md](OPERATIONS.md)。
