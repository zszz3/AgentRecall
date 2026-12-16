# 不再支持 StepCode 会话来源

## Bug 修复

- AgentRecall 不再把 StepCode 作为会话来源，**设置 → 可选来源** 中的 StepCode 开关和会话右键菜单里的「使用 StepCode 恢复」已移除，也不再从 StepCode 导入模型配置、读取它的指令文件或统计它的 Skill 用量。升级后，已索引的 StepCode 会话会在下一次更新索引时并入对应的 Claude Code 或 Codex 会话，收藏、标签和自定义标题保留；只保存在 StepCode 目录中的会话会从 AgentRecall 的列表和搜索中移除。StepCode 自己的会话文件不会被修改或删除。
