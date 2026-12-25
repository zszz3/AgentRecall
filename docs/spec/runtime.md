# Runtime、Agent 与 Eval 的移除

范围：桌面端。Runtime 页（含 Agent 子页）、Eval 页、评估服务和 `agent-recall-eval-mcp` 命令已移除，决策见 [ADR 0034](../adr/0034-remove-runtime-agent-eval.md)。本文描述移除后仍然成立的行为与兼容边界。

## 不再提供

- 创建、测试或删除执行配置与可复用 Agent；按 Agent 运行一次性任务。
- Eval 数据集、评估器、实验、运行与报告；工作台「效能评测」分区；设置中的 Eval 分区。
- `agent-recall-eval-mcp` 命令。客户端中手动注册过它的配置需要用户自行删除。

AgentRecall 自己的 AI 任务（经验卡提炼、AI Skill 探索）使用 [AgentRecall 模型](providers.md#agentrecall-模型)，与本次移除无关。

## 保留的数据与读取

- [SQLite Schema](../../apps/main-2.0/src/core/sqlite/schema.ts) 中的 `runtime_sessions`、`runtime_session_bindings`、`runtime_invocations`、`evaluation_*` 与 `automation_chat*` 表保持原样，迁移只追加，不删除这些表或数据。
- 应用不再写入新的调用记录。[调用记录仓库](../../apps/main-2.0/src/core/sqlite/runtime-invocation-repository.ts)继续读取已有记录：会话页的「AgentRecall 调用」切换项、`workflow`、`evaluation`、`chat` 等历史场景筛选，以及会话详情中的调用用途、状态和时间照常可用。
- 应用设置中的 `evalEnabled`、`evalMcpEnabled` 与 `evalScriptCommandsEnabled` 在加载时忽略，下次保存时不再写出，见 [app-settings.ts](../../apps/main-2.0/src/core/platform/app-settings.ts)。

## 仍保留的 automation 部分

automation 中只保留 MCP 部分：MCP 客户端、内置 MCP 服务、工具源注册表和本机 bridge。执行 Agent 的 AgentHub、各 Agent 驱动、Codex 协议转换路由及其 SDK 依赖已删除；`app_aux_state` 与 `runtime-channels.json` 不再读写，已有内容保持原样。启动时只把旧版遗留的未完成调用记录标为失败。见 [MCP 规格](mcp.md)。Skill 页「表现」分区只读已索引会话中的 Skill 触发记录，不依赖 Eval，见 [Skills 规格](skills.md)。

## 验收场景

| 场景 | 预期 |
| --- | --- |
| 从包含 Eval 数据的版本升级 | 应用正常启动，Eval 表与数据保留，界面中没有 Runtime、Agent 或 Eval 入口 |
| 会话页切换到「AgentRecall 调用」 | 历史调用创建的会话仍可列出、按场景筛选并打开 |
| 设置文件含 `evalEnabled: true` | 加载成功；下一次保存后文件中不再出现该键 |
| 打开 Skill 页「表现」 | 无需开启任何开关即可查看触发统计 |

## 实现与测试入口

[NativeAutomationService](../../apps/main-2.0/src/main/services/automation-service.ts)、[automation IPC](../../apps/main-2.0/src/main/ipc/automation.ts)、[automation preload](../../apps/main-2.0/src/preload/automation.ts)、[设置加载测试](../../apps/main-2.0/src/core/platform.test.ts)、[Skill 表现视图](../../apps/main-2.0/src/renderer/src/features/skills/skill-performance-view.tsx)。
