# AgentRecall Install

AgentRecall 2.0 统一了会话管理、轨迹与上下文分析、本地模型网关、灵动岛、Runtime、Agent、Eval、MCP、团队空间和 Skill 库，只需安装一个应用包即可使用全部能力。

## 安装与启动

先确认 Node.js 22.13+ 和 npm 可用，然后安装最新的 GitHub Release：

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz --registry=https://registry.npmjs.org/
agent-recall
```

本地搜索后台会自动创建 SQLite 数据库。

`--registry` 只影响依赖下载，不会加速 GitHub Release 安装包。GitHub 连接超时时，可先通过浏览器或代理下载 `agent-recall.tgz`，再使用上面的 npm 官方源从本地文件安装。

Electron 运行时下载慢时，可在安装前设置镜像：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
```

Windows PowerShell 用：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
```

装好后，在任意终端运行 `agent-recall` 即可启动。应用常驻菜单栏或系统托盘，macOS 默认按 **⌥ Option + Space**、Windows 和 Ubuntu 默认按 **Ctrl + Alt + Space** 唤起快速搜索，可在设置中修改或关闭。

### Ubuntu x86_64 桌面

在已登录的图形会话中运行 `agent-recall`。如果托盘不可见或全局快捷键没有送达应用，再次运行同一命令可打开主窗口。在 Ubuntu 26.04.1 x86_64 的 KDE Plasma 6（原生 Wayland 与 XWayland）下，均已验证再次运行命令能可靠重新弹出原窗口，也已验证系统托盘菜单的「Open AgentRecall」。

全局快捷键 `Ctrl + Alt + Space` 受桌面环境影响：在 KDE Plasma 6 Wayland 下按键可能不会送达应用。如需稳定使用键盘唤起，可在桌面环境的 **系统设置 → 快捷键** 中新增自定义命令快捷键，绑定执行 `agent-recall`（可用 `command -v agent-recall` 查看绝对路径）。

在设置中选择系统默认终端、Konsole 或 GNOME Terminal。系统默认项首先使用 Ubuntu 的 `x-terminal-emulator`，找不到时依次尝试 Konsole、GNOME Terminal。请确认已安装相应的 Agent CLI，原项目目录仍然存在。在会话列表搜索 Claude Code 或 Codex 的一段消息，打开详情，再用 Resume 在该目录继续对话。

#### 默认 AppArmor 策略与沙箱放行

在 Ubuntu 24.04+ / 26.04.1 默认策略（`sysctl kernel.apparmor_restrict_unprivileged_userns` 为 `1`）下，npm 安装包内的 `chrome-sandbox` 为普通用户权限而非 `root:4755`，普通用户 `unconfined` 会话直接运行 `agent-recall` 会被 AppArmor 拦截并报 `setuid_sandbox_host` 错误退出；`agent-recall` 会在终端直接输出首条错误与 Electron 路径。

可先用以下命令获取已安装 Electron 的绝对路径（`| tail -n 1` 用于过滤首次下载时的前置提示），必要时也可直接前台启动查看完整输出：

```bash
package_dir="$(npm root -g)/agent-recall"
electron_bin="$(node -p 'require(process.argv[1])' "$package_dir/node_modules/electron" | tail -n 1)"
"$electron_bin" "$package_dir"
```

如需在默认 AppArmor 策略下放行，请由管理员任选其一（不要全局关闭 AppArmor 或默认 `--no-sandbox`）：

1. **为该 Electron 路径添加 AppArmor 配置（推荐）**：将下方内容保存为 `/etc/apparmor.d/agent-recall`（替换 `<electron_bin>` 为上面的绝对路径），再执行 `sudo apparmor_parser -r /etc/apparmor.d/agent-recall`：

   ```text
   abi <abi/4.0>,
   include <tunables/global>

   profile agent-recall "<electron_bin>" flags=(unconfined) {
     userns,
   }
   ```

2. **或为 `chrome-sandbox` 设置 SUID 权限**（覆盖安装或更新 Electron 后需重新执行）：

   ```bash
   sandbox_bin="$(dirname "$electron_bin")/chrome-sandbox"
   sudo chown root:root "$sandbox_bin" && sudo chmod 4755 "$sandbox_bin"
   ```

更多关于 Ubuntu 非特权 user namespace 限制的说明参见 [Ubuntu 官方说明](https://documentation.ubuntu.com/release-notes/24.04/)。

### 从 V1 或旧版 V2 预览版升级

- **旧版 V1 用户**：安装 `agent-recall` 2.0 不会修改或覆盖 V1 原有的 SQLite 数据库；启动后可在 **设置 → 关于 → V1 数据迁移** 中一键导入历史会话、标签、收藏和设置。
- **旧版 `agent-recall-v2` 预览版用户**：可直接安装新包 `agent-recall`（并按需执行 `npm uninstall -g agent-recall-v2`），原有的 PostgreSQL 数据库、托管 Skill 库与设置会自动沿用，无需重新导入。

### 常见问题排查

如果安装或启动遇到 Electron 相关错误（如 `Error: ENOENT: no such file or directory, open '.../electron/path.txt'` 或 `dyld: Library not loaded`），请参考 [macOS Electron 安装故障排除指南](docs/troubleshooting-electron-installation.md)。

### 像普通 App 一样打开（macOS）

```bash
agent-recall install-app
```

之后就能从 Launchpad、Spotlight 或 Dock 直接打开 `AgentRecall.app`。启动器优先安装到 `/Applications`，不可写时退回 `~/Applications`。重复执行会原地刷新，`agent-recall uninstall` 会一并删除。

### 后续启动还要 `nvm use 22` 吗？

不需要重新执行 `npm ci` 或构建。如果新终端提示 `agent-recall: command not found`，可以执行 `nvm use 22`，或一次性设置默认版本 `nvm alias default 22`。

### 更新到新版本

日常从终端启动时会自动检查 GitHub Latest Release，也可以主动检查或直接更新：

```bash
agent-recall --check-update
agent-recall --update
```

App 内可在 **设置 → 关于** 检查并安装更新。手动覆盖安装始终使用同一个稳定链接：

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz --registry=https://registry.npmjs.org/
```

安装指定版本或回滚时使用对应 Release tag 的固定链接，例如：

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/download/v2.0.0/agent-recall.tgz --registry=https://registry.npmjs.org/
```

### 卸载

```bash
agent-recall uninstall
npm uninstall -g agent-recall
```

第一条命令只清理本应用写入的 Claude statusLine、Skill usage hook、会话同步 Hook、MCP 引用、macOS 启动器和集成缓存；它会保留本地会话数据库、Supabase 配置、自动更新偏好及其他用户偏好。第二条命令再删除全局安装的程序包。

### 从源码开发

从源码运行请查看 [CONTRIBUTING.md](./CONTRIBUTING.md)：

```bash
git clone https://github.com/zszz3/AgentRecall.git
cd AgentRecall
npm run setup
npm run dev
```

Windows 上请在普通终端（不要以管理员身份运行）中执行 `npm run setup` 与 `npm run dev`，内置 PostgreSQL 拒绝在管理员权限下启动；`npm run dev` 启动前会检查终端权限和项目目录的完整性级别，未通过时会给出处理命令。
