# 减少 npm 安装下载量

## Bug 修复

- npm 安装不再重复下载独立的 Claude Code CLI。应用内的 Claude Agent 继续使用 SDK 自带的运行程序；需要终端 `claude` 命令时，请单独安装 Claude Code。
