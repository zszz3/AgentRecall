# 缩小 macOS 安装包和 npm 下载量

## Bug 修复

- 减少 Apple Silicon 版 DMG 的下载大小和安装后的磁盘占用，保留内置 Claude 功能。
- npm 安装不再重复下载独立的 Claude Code CLI。应用内的 Claude Agent 继续使用 SDK 自带的运行程序；需要终端 `claude` 命令时，请单独安装 Claude Code。
