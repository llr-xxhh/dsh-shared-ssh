# dsh-shared-ssh

DeepSeek Harness 插件：**Remote Shared Terminal / 远程共享终端** —— 人与 Agent 共用同一个交互式终端，重点支持 **SSH / Telnet / 串口 Console** 远程连接与 **SFTP 文件传输**，也支持本机终端。

![共享 SSH 终端：左侧 Agent 对话，右侧同一 PTY 终端，输入输出双方实时可见](docs/images/shared-terminal.png)

- 终端显示在会话**右侧栏**（`sidebar.right` tab），左侧 Harness 对话保留，不会被全屏面板替换。
- 人与 Agent 操作的是**同一个 PTY 会话**：同一 `cwd`、环境变量、shell 历史、输出与回显；用户在界面上看到的和 Agent 读到的是同一份。
- 主机列表首次自动导入 `dsh-ssh` 的配置（`~/.dsh/dsh-ssh.json`，凭据用系统钥匙串里的 dsh-ssh 主密钥解密）；之后可在右侧栏终端工具栏「＋ 新增 / 管理」直接新增、编辑、删除主机。

## 安装

**方式一：插件市场（推荐）**

在 DSH 插件市场（dshmarket / 发现页）搜索 `dsh-shared-ssh`，一键安装。

**方式二：预构建包（Windows x64，免构建、含全部依赖）**

```powershell
dsh plugin --profile web add https://github.com/llr-xxhh/dsh-shared-ssh/releases/download/v0.2.2/dsh-shared-ssh-0.2.2-win-x64.tgz
```

**方式三：GitHub 源码**

```powershell
dsh plugin --profile web add github:llr-xxhh/dsh-shared-ssh
# 或锁定版本
dsh plugin --profile web add github:llr-xxhh/dsh-shared-ssh#v0.2.2
```

源码安装首次需要按提示在 profile 的 `pnpm-workspace.yaml` 配置 `allowBuilds` 构建授权后重试；不想处理构建授权就用方式二。

把 `web` 换成你实际使用的 profile 名（例如 `desktop`）。安装后重启 DeepSeek Harness 加载插件。

## 与 dsh-live-terminal 的区别

本插件不是“把 Agent 本地 shell 命令显示在侧栏”的可视化终端，也不接管 DSH 自带的 shell 调用；核心是**远程共享终端与文件传输**：

- 多协议连接：SSH / Telnet / 串口 Console，以及本机终端；
- 主机与凭据管理：自动导入 `dsh-ssh` 配置，密码/私钥口令用系统钥匙串加密保存；
- SSH 会话内置 SFTP 文件管理，并提供 `ssh_file_*` Agent 工具；
- 人与 Agent 操作同一个 PTY，支持 Telnet/串口设备交互和多会话共享。

只需要查看 Agent 在本机执行的 shell 命令，用 `dsh-live-terminal` 即可；需要远程连接、设备 Console 或 SFTP 文件操作，用本插件。

## 连接类型

| 类型 | 说明 | 主要参数 |
| --- | --- | --- |
| SSH | 密码 / 私钥文件（可带口令）/ ssh-agent（`SSH_AUTH_SOCK`、Windows OpenSSH Agent 管道、Pageant） | 地址、端口（默认 22）、用户名、认证方式 |
| Telnet | 明文远程终端，仅建议可信内网使用 | 地址、端口（默认 23）；账号密码在终端里手动输入 |
| 本机终端 | 在 DSH 所在电脑上开 Shell（优先 node-pty 真 PTY，支持 PSReadLine / 颜色 / TTY 检测；不可用时回退 pipe） | `powershell` / `pwsh` / `cmd` / `bash` / `sh` / `zsh` |
| 串口 Console | 连接 DSH 所在电脑的 COM 口（交换机 / 路由器 / 防火墙配置口） | 串口路径（如 `COM9`）；默认 9600 8N1，可调波特率、数据位、校验位、停止位、流控 |

## 使用

1. 在会话 header 点击 **SSH 终端** 按钮，或展开右侧栏，在引导页点击「共享 SSH 终端」。
2. 在顶部选择主机；还没有主机时点「＋ 新增主机」，选连接类型并填写参数，保存后立即连接。
3. 工具栏操作：
   - `＋ 新增`：新增主机（SSH / Telnet / 本机终端 / 串口 Console）；
   - `管理`：查看主机列表，执行「连接 / 编辑 / 删除」；编辑时密码和私钥口令留空表示保持原值；
   - `文件`：打开远程 SFTP 文件管理（进入目录、上传本机文件、下载远程文件、新建目录、删除文件或目录），仅 SSH 会话可用；
   - `复制 / 粘贴 / 清屏`：复制选中文本、粘贴剪贴板、清空当前屏幕（不影响远端会话），也支持 `Ctrl+Shift+C` / `Ctrl+Shift+V`；
   - 连接失败会在终端下方显示具体原因（超时 / 拒绝连接 / 认证失败等），可直接点「修改配置」。

**会话生命周期**：关闭终端标签页 / 断开浏览器只解除显示，Host 保留远端会话 30 分钟（方便 Agent 继续使用，或重新打开页面重连）；点击「结束会话」或调用 `ssh_term_close` 才真正关闭远端 shell。

## Agent 工具

终端（与用户共用同一会话，可与用户同时输入）：

- `ssh_term_list`：查看主机列表与活跃共享会话（别名、状态、是否有人在看、输出序号）；
- `ssh_term_open`：打开或复用某主机的共享终端，并让右侧栏自动显示；
- `ssh_term_run`：在共享会话里输入一行并回车，等输出稳定后返回新增输出；SSH / 本机是 shell 命令，Telnet / 串口是发给设备的原始文本；
- `ssh_term_send`：发送原始按键 / 控制字符（不自动回车），用于确认 `y/n`、密码、`Ctrl+C`（`\u0003`）、方向键、vim 按键、设备菜单等；
- `ssh_term_read`：读取自上次读取以来的新增输出（含用户手动输入产生的输出），可等待或按正则匹配；
- `ssh_term_close`：结束共享会话。

SFTP 文件（通过已连接 SSH 会话的 SFTP 通道）：

- `ssh_file_list`：列出远程目录；
- `ssh_file_read`：读取远程文本文件（支持 offset / maxBytes 分页，单次最多 256 KiB）；
- `ssh_file_upload`：从本机上传文件到远程；
- `ssh_file_download`：从远程下载文件到本机；
- `ssh_file_mkdir`：创建远程目录；
- `ssh_file_delete`：删除远程文件或目录（目录需 `recursive=true`）。

一次性非交互的远程命令仍优先用底座自带的 `ssh_exec`，一次性本机命令用 bash 工具；需要用户一起看、保持交互或延续 cwd/env 时才用本插件。

## 数据与安全

- 主机与凭据保存在 `~/.dsh/dsh-shared-ssh.json`，密码 / 私钥口令用 AES-256-GCM 加密，主密钥存放在系统钥匙串，与 `dsh-ssh` 共用；Host 日志在 `~/.dsh/shared-ssh-host.log`。
- **安全提示**：当前 SSH 连接不校验 host key（接受任意主机密钥）；Telnet 是明文协议。仅建议在实验环境或可信内网使用。
- 凭据加密依赖系统钥匙串（`@napi-rs/keyring`）。

## 限制

- 仅支持直连主机；带 `ProxyJump` / `ProxyCommand` 的主机会在连接时明确报错。
- 同一主机别名在 Host 侧只有一个共享会话（一对多视图，不区分多个独立终端标签）。
- SFTP 文件工具仅支持 SSH；Telnet / 本机终端 / 串口只有终端能力。
- 串口依赖 `serialport` 原生模块；本机终端真 PTY 依赖 `node-pty`（Windows 使用 winpty，macOS/Linux 使用 forkpty），加载失败自动回退 pipe 模式，不影响其他连接类型。

## 开发与自测

```powershell
git clone https://github.com/llr-xxhh/dsh-shared-ssh.git
cd dsh-shared-ssh
pnpm install
pnpm run build   # 用 esbuild 把 xterm 打进 client.js；xterm.css 从本机 DSH profile 的 @xterm/xterm 读取，需要本机装有 DSH 桌面端
pnpm run smoke   # 本地起一个进程内 SSH 服务 + WebSocket 客户端做共享往返测试
```

## 许可

MIT