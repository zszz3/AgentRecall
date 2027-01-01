# 补齐 Antigravity 项目解析、定价、删除清理、应用唤起与灵动岛

## 新增功能

- ✨ 桌面版 Antigravity 会话支持一键唤起应用，顶部灵动岛支持监听 Antigravity 桌面版、IDE 与 CLI 的运行状态、工具调用、回复完成及异常提醒。
- ✨ 补齐 `gemini-4-helium`、Antigravity 短名别名（`gemini-helium/hydrogen/neon/argon/carbon`）、`gpt-6.3-astra`、`gemini-3.8-flash`、`gemini-3.5-flash(-lite)`、`glm-5(.3-flash)` 定价及 `-xhigh` / `-tiered` 后缀归一化。

## Bug 修复

- 修复无工作区 Antigravity 会话被错误归类为 `logs/transcript_full.jsonl` 目录的问题，并支持通过 `~/.gemini/config/projects/<id>.json` 恢复真实项目路径。
- 修复删除本地 Antigravity 会话时未同步清理同目录 `transcript.jsonl` 与侧车数据库导致的会话复活问题。
