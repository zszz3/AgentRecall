# 模型网关与模型服务

范围：`模型网关`（Models & Gateway）页面与本地代理网关服务（`ModelGatewayService`）。本模块不改变会话索引与 Resume；同时为 AgentRecall 内置 AI（经验卡提炼、AI 找会话、迁移压缩、Skill 探索）与本机外部编码 Agent 提供统一模型配置。

## 页面结构与概念边界

- **页头（L1 `.app-page-head`）**：仅保留标题 `模型网关`、模型服务计数、只读代理状态胶囊（运行中显示可点击复制的 `127.0.0.1:<port>`，未启动显示 `本地代理未启动`），以及 `网关配置 | 请求日志` 统一分段切换器。
- **本地代理网关控制条**（`网关配置` 顶部）：明确区分「模型服务（AgentRecall 内置 AI 直连可用，无需开代理）」与「本地代理网关（供本机外部 Agent 代理与实时日志使用）」。聚合启停开关、监听地址、已接入 Agent 计数，以及可展开的端口配置、curl 测试命令与本地密钥复制入口。
  - 若当前没有已启用的模型服务，禁止开启空壳代理（提示先添加并启用至少 1 个模型服务）。
  - 关闭代理时若仍有已接入 Agent，提供「关闭并还原 Agent」「仅关闭代理」「取消」三选确认。
  - 代理未启动时修改端口并点击「应用端口」会持久化新端口并明确提示「下次启动生效」；下次启动代理时自动将新端口同步到已接入 Agent 配置。
  - 停止代理或保存端口使用可关闭的短时中性提示，不显示常驻大面积成功横幅；错误与告警保持可见直至用户处理或关闭。

## 模型服务（Model services）

- **新增与编辑弹窗**：使用居中标准 Modal 弹窗（`添加模型服务` / `编辑：<名称>`），支持 Escape 与点击遮罩关闭并恢复焦点。无服务时页面空态直接展示本机导入入口；已有服务后，本机快捷导入收编进「添加模型服务」弹窗顶部。
- **协议与地址防呆**：实时预览按 `buildUpstreamUrl` 规则拼接后的实际请求地址；当 `api.anthropic.com` 搭配非 `anthropic` 协议，或 `api.openai.com` 搭配 `anthropic` 协议时，展示内联警告及一键切换按钮。
- **启用 / 停用控制（`enabled`）**：列表行提供启用开关。停用服务显示「已停用」徽章且不可设为默认；停用或删除默认服务时，主进程会自动清理 `fallbacks`、`agentRecallModel` 与 `agentModels` 对该服务的引用，并优先晋升下一个已启用的服务（而非停用服务）。
- **连接测试与删除**：测试连接主动触发并脱敏返回错误；删除需行内二次确认，密钥存储在主进程密钥表中，Renderer 不可读回明文密钥。

## 模型路由与多级备用（Fallback）

- **默认模型**：决定跟随默认路由的请求优先发往哪个已启用服务与模型。
- **多级备用链（最多 8 级）**：遇到 HTTP `429` 或 `5xx`（或网络失败）时按顺序切换。主进程 `setRouting` 会过滤不可用/已停用目标、去重、排除默认模型并截断至最多 8 级。仅有一个可用模型时置灰提示原因；多个模型时支持逐级增删且不会静默清空后续备用项。
- **AgentRecall 内置功能**：可跟随默认模型或单独指定，直连已启用的模型服务，无需开启本地代理网关。无密钥的远端服务拒绝调用并提示补全密钥；本机回环地址服务允许无密钥调用。

## 本机 Agent 接入与备份安全

- 主列表展示已检测或已接入的 Agent，不支持代理重写的 `Antigravity`（Google 官方语言服务直连）置底并以只读说明与 `配置 MCP →` 入口呈现。未检测且未接入的其他 Agent 默认折叠于底部「未检测到的本机 Agent」中。
- 「一键接入」降级为次级轮廓按钮；接入、还原或无备份时的「重新同步」操作均先展示行内确认，明确目标配置文件路径及备份策略。
- **备份防覆盖规则**：`wireAgentToGateway` 在没有既有备份且检测到目标文件已指向本地网关时（以及所有 `resyncWiredAgents` 自动同步中），禁止把已接入网关的配置误存为「接入前原始备份」。
- 右侧复制按钮文案与实际剪贴板内容严格一致：环境变量命令标 `Env`，多行 `Base URL / API Key` 标 `凭据`，空片段（复制配置文件路径）标 `路径`。

## 实时请求日志（Request log）

- 展示本地代理网关捕获的最近 **100 条内存记录（重启后清空）**，绝不落盘原始提示词与 API Key。
- 统计首字延迟 P50/P95、平均流式速率（tok/s）、前缀缓存命中率与故障切备次数，并支持按来源 Agent 筛选和「仅看错误与切备」筛选。

## 从其他 Agent 导入

主进程只读扫描本机已安装的 ZCode、DeepSeek Harness、Codex、Claude Code、CC Switch、Pi 与 OpenCode 配置（不写入、不运行 `!` 命令、不解密加密存储），相同主机与密钥合并去重，密钥留在主进程，Renderer 仅拿到展示元数据与临时 `importId`。

## 观测中的模型检测

模型检测独立于 Agent 健康报告，位于 `观测 → 模型检测`，仅列出过去 7×24 小时有本机成功调用证据且可唯一解析账号的渠道与模型。主进程 [ModelDiagnosticsService](../../apps/main-2.0/src/main/services/model-diagnostics-service.ts) 与 [ADR 0037](../adr/0037-local-model-diagnostics.md) 拥有其状态、隔离运行与脱敏落盘协议，不通过本地代理网关 Key 发起检测。

## 实现与验证入口

- 核心网关与协议：[model-gateway.ts](../../apps/main-2.0/src/core/model-gateway.ts)、[gateway-protocol.ts](../../apps/main-2.0/src/core/gateway-protocol.ts)、[gateway-agent-wiring.ts](../../apps/main-2.0/src/core/gateway-agent-wiring.ts)
- 主进程服务与 IPC：[model-gateway-service.ts](../../apps/main-2.0/src/main/services/model-gateway-service.ts)、[model-gateway.ts](../../apps/main-2.0/src/shared/ipc/model-gateway.ts)
- 界面组件：[provider-page.tsx](../../apps/main-2.0/src/renderer/src/features/providers/provider-page.tsx)、[gateway-panel.tsx](../../apps/main-2.0/src/renderer/src/features/providers/gateway-panel.tsx)、[providers.css](../../apps/main-2.0/src/renderer/src/styles/providers.css)
- 测试：[model-gateway-service.test.ts](../../apps/main-2.0/src/main/services/model-gateway-service.test.ts)、[gateway-agent-wiring.test.ts](../../apps/main-2.0/src/core/gateway-agent-wiring.test.ts)、[gateway-panel.test.tsx](../../apps/main-2.0/src/renderer/src/features/providers/gateway-panel.test.tsx)
