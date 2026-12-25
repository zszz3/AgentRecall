# AgentRecall Install

AgentRecall 2.0 统一了会话管理、轨迹与上下文分析、本地模型网关、灵动岛、MCP、Memory 经验卡、团队空间和 Skill 库，只需安装一个应用包即可使用全部能力。

## 安装与启动

### macOS Apple Silicon：DMG 预览版

从对应版本的 [GitHub Release Assets](https://github.com/zszz3/AgentRecall/releases) 下载 `AgentRecall-<版本>-macos-arm64.dmg`。打开磁盘映像后，把 `AgentRecall.app` 拖到 `Applications`。这个独立桌面包不需要先安装 Node.js 或全局 npm 包。

预览包未做 Apple 公证，Gatekeeper 可能阻止启动；遇到拦截，请使用下方的 npm 安装方式。DMG 不使用 npm 自更新，升级时下载新版本 DMG 并替换旧的 App。

### npm：macOS 与 Windows

先确认 Node.js 22.13+ 和 npm 可用，然后安装最新的 GitHub Release：

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz --registry=https://registry.npmjs.org/
agent-recall
```

本地搜索后台会自动创建 SQLite 数据库。后台优先使用随应用安装的 Electron 内置的 Node.js，不受系统 Node.js 版本影响。Electron 尚未下载（首次启动桌面端时下载）或无法运行时，改用系统 Node.js，此时要求其内置 SQLite 支持 FTS5 和 trigram 分词器。若启动时提示缺少支持，可先启动一次桌面端完成下载；仍有提示时，请切换 Node.js 构建，运行 `node -v` 确认版本，再运行 `agent-recall backend start` 验证。无需删除索引。Windows 上经 fnm 安装的 22.22.3 和 24.24.0 已通过验证，23.11.1 缺少 FTS5。其他构建以实际检测结果为准。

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

Ubuntu x86_64 桌面当前为实验性支持。在已登录的图形会话中运行 `agent-recall`。托盘可见性和全局快捷键取决于桌面环境；如果托盘不可见或快捷键无响应，再次运行 `agent-recall` 可唤起主窗口。

当前已实测的环境区分如下（桌面启动始终保留 Electron 沙箱）：

- **已验证可用环境**：Ubuntu 26.04.1 x86_64 + KDE Plasma 6（`kernel.apparmor_restrict_unprivileged_userns=0`），原生 Wayland 和 XWayland 均可首次打开主窗口并再次运行命令唤起原窗口，XWayland 也可从托盘选「Open AgentRecall」。
- **默认 AppArmor 策略下已知受限**：Ubuntu 26.04.1 默认 AppArmor 策略（`kernel.apparmor_restrict_unprivileged_userns=1`）下，通过 npm 安装的包已实测会被沙箱阻止、无法打开窗口。此时 `agent-recall` 会在终端输出失败原因与排障入口，并以非零退出码退出。原生 X11 尚未验证。

若启动失败或需要核对完整诊断信息，可先退出已有实例，在图形会话终端中确认 Electron 路径并前台运行：

```bash
package_dir="$(npm root -g)/agent-recall"
electron_bin="$(node -p 'require(process.argv[1])' "$package_dir/node_modules/electron" | tail -n 1)"
"$electron_bin" "$package_dir"
```

若输出涉及沙箱或用户命名空间，请向管理员提供 Electron 的实际路径（`echo "$electron_bin"`）和对应的 AppArmor 拒绝记录，以便核对或配置本机策略，不要全局放宽 AppArmor 策略、关闭沙箱或修改用户目录权限。[Ubuntu 官方说明](https://documentation.ubuntu.com/release-notes/24.04/)

### 从旧版 `agent-recall-v2` 预览版升级

可直接安装新包 `agent-recall`（并按需执行 `npm uninstall -g agent-recall-v2`），原有的本地数据库、托管 Skill 库与设置会自动沿用，无需重新导入。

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

Windows 上请在普通终端（不要以低完整性/沙箱终端运行）中执行 `npm run setup` 与 `npm run dev`；`npm run dev` 启动前会检查终端和项目目录的完整性级别，未通过时会给出处理命令。
