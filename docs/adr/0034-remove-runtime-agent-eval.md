# ADR 0034：移除 Runtime、Agent 与 Eval，保留历史数据

## 状态

已采用。修订 [ADR 0004](0004-runtime-invocation-ledger.md)：调用记录不再新增，已有记录只读保留；修订 [ADR 0021](0021-remove-v2-workflow.md) 中「一次性执行场景继续供 Eval、Skill 探索和配置测试使用」的部分。

## 背景

Runtime 页（含 Agent 子页）保存执行配置和可复用 Agent，主要服务于 Eval：Eval 用数据集、评估器和实验重复运行 Agent，再由 LLM Judge 等评估器打分。两者合计包括页面、评估服务与执行图、独立的 `agent-recall-eval-mcp` 命令、工作台「效能评测」分区、设置中的 Eval 分区，以及对应的 IPC、preload 与 Renderer 类型，是 automation 中仅次于已移除的 Workflow 的维护面。

AI Skill 探索与经验卡已经改用 [AgentRecall 模型](0024-agentrecall-model.md)，MCP Gateway 也不再把工具服务绑定到 Runtime Agent，Runtime 只剩 Eval 一个消费者。维护者本机数据库中 Runtime 会话与调用均为 0 条，所有 `evaluation_*` 表为 0 行，只有 1 个空的 automation 对话；Claude Code、Codex 和 DeepSeek Harness 中都没有注册 Eval MCP。用户确认不使用这些功能。

Skill 页「表现」分区中的触发统计（哪些 Skill 在哪些会话中触发、次数和最近时间）来自已索引会话中的 Skill 触发记录，不依赖 Eval 运行。

## 决策

- 删除 Runtime 页及其 Agent 子页、Eval 页、评估服务与执行图、Eval 产物文件读写、`agent-recall-eval-mcp` 命令及其 MCP 打包入口、工作台「效能评测」分区、设置中的 Eval 分区，以及 Runtime、Agent、Eval 的 IPC 通道、preload 方法和 Renderer 类型。automation 中只被这些入口使用的代码一并删除。
- 保留 MCP 所需的 automation 部分：MCP 模块、HTTP Hub、凭据与 OAuth、已配置 MCP 目录、MCP 页与调用日志、团队 MCP 工具源，以及承载 MCP 服务列表与本机 MCP bridge 的 AgentHub。
- Skill 触发统计移到 Skills 功能下，作为 Skill 页「表现」分区，不再需要开启 Eval；评分、发现（finding）、Eval 角标和「在 Eval 中评测 / 查看发现」入口删除。
- 数据库迁移只追加：`runtime_*`、`evaluation_*` 与 `automation_chat*` 表及其数据保持原样，不新增删除迁移。会话页继续读取已有调用记录，`workflow`、`evaluation`、`chat` 等历史场景仍可筛选和查看。
- 设置文件中的 `evalEnabled`、`evalMcpEnabled` 在加载时忽略，下次保存时不再写出。

## 影响

- 升级后不能再创建或运行执行配置、Agent、数据集、评估器和实验；已有 Eval 数据仍在本机数据库中，但应用不再提供查看入口。
- 已在客户端中手动注册的 `agent-recall-eval-mcp` 命令在升级后不存在，客户端会报告该 MCP 无法启动，需要用户自行删除该配置。
- 由历史 Runtime、Eval 或 Chat 调用创建的会话与调用记录保留，会话详情仍显示调用的用途、状态和时间。
- 降级到移除前的版本时，数据表和数据仍在，旧版本可以继续读取。

## 后续：移除 AgentHub

本次曾保留 AgentHub 来承载 MCP 服务列表。它维护的执行配置和 Agent 状态已没有读取方，MCP 模块直接使用工具源注册表即可，因此后续删除了 AgentHub、各 Agent 驱动、Codex 协议转换路由，以及只被它们使用的 `@anthropic-ai/claude-agent-sdk` 与 `@agentclientprotocol/sdk`。历史数据的保留方式不变，不需要替代的状态存储。

## 考虑的替代方案

- 用功能开关隐藏入口：服务、执行图、IPC 与 MCP 命令仍需随每次改动维护和测试，未采用。
- 同时删除数据表：表中可能有用户数据，删除不可恢复且失去降级能力；保留空表的代价很小，未采用。
- 连同 Skill 表现统计一起删除：触发统计只读已索引会话，与 Eval 无关，且用户仍在使用，未采用。

## 关联

[Runtime、Agent 与 Eval 的移除规格](../spec/runtime.md)、[Skills 规格](../spec/skills.md)、[MCP 规格](../spec/mcp.md)、[SQLite Schema](../../apps/main-2.0/src/core/sqlite/schema.ts)、[调用记录仓库](../../apps/main-2.0/src/core/sqlite/runtime-invocation-repository.ts)、[应用设置](../../apps/main-2.0/src/core/platform/app-settings.ts)。
