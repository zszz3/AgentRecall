# 适配新版 OpenCode 会话数据库格式

## Bug 修复

- 修复新版 OpenCode 升级 SQLite 表结构（`session_v2` / `session_message`）后无法索引本机及远程会话、实时运行状态与 Skill 调用记录的问题，并自动过滤仅切换模型但未发送消息的空草稿会话。
