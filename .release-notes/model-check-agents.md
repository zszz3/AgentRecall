# 模型检测支持 PI-Desktop、DeepSeek Harness 和 Antigravity

## 新增功能

- 🔍 **观测 → 模型检测** 现在会列出你在 PI-Desktop、DeepSeek Harness 和 Antigravity 里用过的模型，可以直接检测渠道给的是不是你要的模型。
- 🔑 PI-Desktop 的密钥是加密的，检测会改用网关或其他 Agent 里同一渠道的密钥，并标明取自哪里。测不了的渠道会写明原因。
- 🧹 用 Antigravity 检测时不会执行任何命令，产生的对话会自动删除，不会混进你的会话。

## Bug 修复

- 修复模型检测页顶部没有留白、内容紧贴标题栏的问题。
