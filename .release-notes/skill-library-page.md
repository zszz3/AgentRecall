# 全新的 Skill 页

## 新增功能

- 📚 **资产库 → Skill** 重新设计：左边是名单，用过的排在最前并显示近 90 天的触发次数；右边是选中的 Skill。
- 📈 每个 Skill 都能看到什么时候触发过：每天的次数分布，以及每一次的时间、会话和你当时说的话，点一下就回到会话里的那一步。
- 🧩 直接看到 Skill 装在哪些 Agent，一键装到其他 Agent 或移除。新增支持 PI-Desktop、DeepSeek Harness 和 ZCode。

## Bug 修复

- 触发次数现在包含 PI-Desktop、DeepSeek Harness、Antigravity 和 ZCode，不再把用过的 Skill 标成没用过；子代理复制的记录不会重复计数。统计不再需要 Hook，之前装的会自动移除。
- 通过链接安装的 Skill 不再漏掉，同时装在多个 Agent 里的 Skill 会列出每一处。
- 装到 Antigravity 的 Skill 现在放进它实际读取的目录；之前装过的需要重新装一次。
- 修复同一页出现多个 Antigravity 图标时显示成彩色方块的问题。
