# MCP Gateway 与工具源

范围：MCP Gateway、工具源注册及外部客户端连接。使用步骤见[使用指南](../v2/guide.md)。

## 两层接口与双暴露模式

Gateway 的内置直接工具是 `list_skills`、`get_skill`、`search_sessions`、`get_session`、`search_resources`、`get_resource`。自定义第三方工具源支持按源选择两种暴露模式（`exposureMode`，详见 [ADR 0032](../adr/0032-streamable-http-mcp-hub-and-exposure-modes.md)）：

- **`indexed`（默认）**：通过 `search_tools`、`get_tool`、`call_tool` 按需发现和调用，适合工具数庞大的来源以节省上下文。
- **`direct`**：将该源已启用工具以 `<sourceSlug>__<toolName>` 直接暴露在 Streamable HTTP Hub 的 `tools/list` 中，便于客户端单工具权限审批与原生 Deferred Tool Loading；同时自动从 `search_tools` 中排除以避免重复暴露。

| 接口 | 输入/输出语义 | 不能推断的能力 |
| --- | --- | --- |
| search_tools | 可选 query、sourceId、cursor、limit；支持多词关键词按工具名/来源名/说明加权匹配与分页，返回精简工具项和 nextCursor | 当前为本地关键词匹配排序，不做外部向量语义搜索 |
| get_tool | toolRef；返回完整说明和 inputSchema | Schema 可读不代表远端服务健康 |
| call_tool | toolRef、arguments；通过常驻连接池复用下游会话并返回底层执行结果 | 目录中存在不代表调用一定成功 |
| 直接工具 | 固定高频会话/Skill 操作 | 不绕过来源和单工具启用开关 |

search_tools 默认页长 20，上限 50；cursor 是非负安全整数的字符串。toolRef 由编码后的 sourceId 和工具名组成，不能把列表位置当成稳定身份。精确实现见 [MCP 服务](../../apps/main-2.0/src/main/services/mcp-automation-module.ts)。

## 注册、发现与缓存

保存新工具源或改变连接字段时尝试发现工具目录。发现成功保存新目录；失败保留上次成功目录并记录错误。仅开关变化不应被当成修改了连接配置。

手动测试内置工具源使用内置启动配置，不能使用 renderer 提交的替代命令绕过约束。内置工具源不能删除，可停用；删除自定义源时一并清理它的连接、密钥与授权。

目录缓存、最近测试状态和实时调用状态分别表达不同事实。页面必须允许用户看到“目录仍在，但本次刷新失败”。

## 调用权限

每次 get/call 都从当前启用目录解析 toolRef；之前发现过但后来停用、删除或改名的工具不能继续调用。直接工具也要检查对应来源和工具开关。

通用索引排除直接工具，避免重复暴露。只在某次运行上下文中有效的临时能力只在所属上下文开放，不得为方便调用放进全局 Gateway。

## 连接客户端与 Streamable HTTP Hub

主进程启动独立 loopback **Streamable HTTP MCP Hub**（默认 `127.0.0.1:4326`，持久化随机 32-byte Bearer Token 鉴权），暴露：

- `/mcp`：全局 Hub 端点；
- `/mcp/<clientId>`：按客户端隔离的路由端点，遵循该客户端配置的允许工具源列表（`allowedServerIds`）。

Hub 声明 `tools.listChanged = true`，在工具源保存、测试、删除、重启或客户端工具源过滤变化时自动广播 `notifications/tools/list_changed`。若端口被占用，应用继续正常启动并在客户端连接面板中报告错误。

AgentRecall 支持为 **Codex、Claude Code、Oh My Pi、Cursor、Gemini CLI、OpenCode、Qwen Code、ZCode** 管理名为 `agent-recall` 的入口：

- Codex、Claude Code 与 Oh My Pi 支持在 **STDIO**（默认，桌面未运行时仍可检索本机会话、Skill 与资源）与 **HTTP Hub** 之间切换；其余 5 个客户端只写入各自原生的 Streamable HTTP 配置格式。除 Codex 与 Claude Code 外都默认 opt-in。
- Oh My Pi 写入 `$PI_CODING_AGENT_DIR/mcp.json` 或 `~/.omp/agent/mcp.json`，不处理命名 profile。连接时会把 `agent-recall` 移出该文件的 `disabledServers`；在 omp 中停用后，连接面板显示为未连接。工具审批沿用 omp 自己的设置。
- 客户端连接与工具源开关是两个维度：连接成功只表示客户端配置写入，工具是否开放仍由服务器端当前状态与客户端允许列表实时决定。
- 连接动作同时授权 Claude Code / Codex 的客户端信任配置，断开时移除对应配置与信任。应用启动修复已启用且检测到的客户端连接；手动断开不能在下次启动被无条件恢复。客户端可能需要重启才能读取新配置，AgentRecall 需要运行才能提供 HTTP Hub 与第三方工具调用。

## 传输、连接池和环境变量

自定义工具源支持 STDIO 或 HTTP。STDIO 子进程与网络连接由主进程 [mcp-client](../../apps/main-2.0/src/automation/engine/main/mcp-client.ts) 中的 `McpConnectionPool` 统一拥有，不由 React 创建。

- **连接复用与有状态会话**：同一工具源在连接配置不变时复用单个 STDIO 子进程或 HTTP/SSE 会话（并发首次连接自动去重），使 Playwright、数据库会话等有状态 MCP 跨调用保持状态。
- **确定性回收**：连接默认空闲 10 分钟自动关闭释放资源；工具源修改连接字段、停用、删除、手动点击「重启连接」、传输中断或应用退出时立即关闭对应进程与会话。仅工具级错误（`isError: true`）或参数校验类 JSON-RPC 错误不销毁健康连接。
- **HTTP → SSE 降级**：HTTP 工具源优先尝试 Streamable HTTP；遇到 404/405/406/415/501 等协议不兼容响应时自动降级到 Legacy SSE（401/403 认证错误与超时不触发降级）。

[mcp-client](../../apps/main-2.0/src/automation/engine/main/mcp-client.ts)默认把配置中的 env/headers 值作为宿主环境变量名解析，同时也支持通过 [McpCredentialService](../../apps/main-2.0/src/main/services/mcp-credential-service.ts)（基于 `electron.safeStorage`）把敏感环境变量、请求头和 OAuth 2.1 令牌加密保存在本机（本地数据库绝不保存明文密钥，渲染进程仅看到键名与授权状态）。

- **缺失变量提示**：引用的宿主环境变量若未设置（且无同名本机加密密钥覆盖），界面会提示缺失变量名，连接失败时错误消息也会附加缺失变量列表。
- **集中 OAuth 2.1 授权**：HTTP 工具源可通过 [McpOAuthService](../../apps/main-2.0/src/main/services/mcp-oauth-service.ts) 发起一次临时 loopback 回调 + 浏览器授权流程，完成后令牌加密持久化并自动刷新，所有接入的编码客户端免登共享；删除工具源或点击「清除授权」时立即清理对应加密状态并关闭活跃连接。

团队 Pull 写入编码客户端的 MCP 配置，与此处 AgentRecall Gateway 注册是不同操作，见 [团队资产](team-assets.md)。

## 调用统计

MCP 页的次数和失败原因来自已索引的会话，不经过 Gateway 的调用也算；Gateway 自己不另外记录调用。近 90 天的 MCP 步骤由 [mcp-call-repository.ts](../../apps/main-2.0/src/core/sqlite/mcp-call-repository.ts) 读取，再由 [mcp-usage.ts](../../apps/main-2.0/src/core/mcp-usage.ts) 汇总：

- 工具名写法各不相同：`mcp__<服务>__<工具>` 直接拆开；PI-Desktop 和 Antigravity 的 `mcp_<服务>_<工具>` 按已配置的服务名取最长匹配；DeepSeek Harness 的 `mcp_bridge_call` 从参数里取服务和工具。服务名忽略大小写和 `-`、`_` 的差别。
- Agent 没发出去的调用（被新消息跳过、PI-Desktop 还没激活工具）不计入。用户或 Agent 中止的调用计入次数，不算失败。
- 失败原因由固定规则从报错文字判断，不调用模型：沿用观测页的分类，另加「调用了不存在的工具」和 MCP 特有的超时、参数错误写法；认不出的显示报错原文，按文字归并。套在 JSON、Gateway 或会话后台前缀里的报错先取出正文。
- 只有知道该改什么时才给出改法：拒绝访问目录时指出允许的目录和要改的位置，Playwright 给出对应的启动参数。MCP 已不在任何 Agent 里时不给改法。
- 子代理从父会话复制的调用只算一次。

## MCP 页

一个 MCP 一条，不论它装在哪些 Agent、各自怎么写名字。条目由三部分合并：各 Agent 的配置、调用统计，以及 AgentRecall 运行的工具源。内置工具源合并为 `agent-recall`。「给其他 Agent 用」把该服务的配置加为工具源，不写入任何 Agent 的配置：能正常启动且不需要环境变量或请求头时直接打开，连了 AgentRecall 的 Agent 随即可用；否则保持关闭，说明启动错误或缺少的变量名。变量的值不会复制，因为缺了它服务也可能照常启动，却用到另一份数据。名单每行显示名称、所在 Agent、工具数、近 90 天调用次数和一个开关；没有任何配置、只剩调用记录的列在「已移除」，没有开关。启动程序是绝对路径但文件不存在时标为「启动不了」。失败次数不在名单和工具列表里显示，只在「调用记录」中选「只看失败的」时按原因列出。实现见 [mcp-page.tsx](../../apps/main-2.0/src/renderer/src/features/mcp/mcp-page.tsx) 和 [mcp-entries.ts](../../apps/main-2.0/src/renderer/src/features/mcp/mcp-entries.ts)。

### 能做什么

工具名和说明由 MCP 自己给出：[agent-mcp-tool-reader.ts](../../apps/main-2.0/src/main/services/agent-mcp-tool-reader.ts) 按 Agent 的配置启动它，只列出工具，不调用，随后关闭。

- 用户级、已开启的 MCP 在第一次打开页面时逐个读取，先读选中的；已关闭的，以及来自项目目录的（可能是别人的代码），要用户点「读取它的能力」才启动。
- 结果按名称、传输方式、命令、参数和地址记在应用数据目录的 `mcp-tools.json`，不含变量、请求头和未遮盖的参数值，之后不再启动。读取失败时保留上次结果并显示原因，可以重试。
- 变量、请求头和参数的真实值只在主进程内使用，不发给页面。启动时让 npx 优先使用本机已有的包，避免每次联网检查。

### 开关

[agent-mcp-switch.ts](../../apps/main-2.0/src/core/agent-mcp-switch.ts) 只改 Agent 自己提供的单个 MCP 开关，不改其他内容；写入后重新读取核对，不一致就恢复原文件并报错。Agent 重启后生效。

| Agent | 开关位置 |
| --- | --- |
| Codex | `config.toml` 中该服务表的 `enabled`，保留其他行和注释；写成行内表时不修改并报错 |
| ZCode、OpenCode、DeepSeek Harness | 该服务配置里的 `enabled` |
| PI-Desktop（用户级） | `<数据目录>/agent-capabilities/mcp.json`。PI-Desktop 只在启动时读取，运行中在它自己的界面再改开关会覆盖这里的改动 |
| 其他 | 没有可靠的单个开关（Claude Code 只能按项目关闭），页面不提供 |

名单里的开关作用于所有能在这里控制的 Agent，关闭时也关闭共享给其他 Agent 的那一份；提示中写明哪些 Agent 还开着、只能在自己的设置里关；装在多个 Agent 里的，可以在详情中分别开关。`agent-recall` 的名单开关直接停用或恢复它的两组内置工具，对所有 Agent 立即生效。`agent-recall` 在 Codex 里的连接由「连接其他 Agent」管理，不提供开关。

## 验收场景

| 场景 | 期望结果 |
| --- | --- |
| 来源或单工具停用后使用旧 toolRef | 调用被拒绝 |
| 直接 Session 工具被停用 | 不能绕过开关调用 |
| 新源发现失败 | 保留配置和错误，不声称已连接 |
| 已有源刷新失败 | 上次工具目录仍可查看，错误可见 |
| 手动测试内置源携带替代命令 | 使用内置实际配置 |
| 分页 cursor 非法 | 拒绝输入，不静默跳到未知页 |
| 修改客户端连接 | 结果说明配置状态，不假称客户端已重载 |

## Agent 与团队中的 MCP

MCP 页列出各个 Agent 自己配置的 MCP 服务和团队 MCP，不经过 Gateway。除了上面的开关，不写入任何 Agent 的配置（[ADR 0026](../adr/0026-v2-resource-catalogs.md)）。主进程读取以下文件（[agent-mcp-servers.ts](../../apps/main-2.0/src/core/agent-mcp-servers.ts)）：

| Agent | 用户级 | 项目（有会话记录的本机项目） |
| --- | --- | --- |
| Claude Code | `$CLAUDE_CONFIG_DIR/.claude.json` 或 `~/.claude.json` 的 `mcpServers`，以及其中按项目记录的 `projects.<目录>.mcpServers` | `.mcp.json` |
| Codex | `$CODEX_HOME/config.toml` 的 `mcp_servers` | `.codex/config.toml` |
| Oh My Pi | `$PI_CODING_AGENT_DIR/mcp.json` 或 `~/.omp/agent/mcp.json` | `.omp/mcp.json` |
| Gemini CLI | `~/.gemini/settings.json` | `.gemini/settings.json` |
| Qwen Code | `$QWEN_HOME/settings.json` | `.qwen/settings.json` |
| OpenCode | `$XDG_CONFIG_HOME/opencode/opencode.json` 的 `mcp` | `opencode.json` |
| Cursor | `~/.cursor/mcp.json` | `.cursor/mcp.json` |
| ZCode | `~/.zcode/cli/config.json` 的 `mcp.servers` | — |
| PI-Desktop | `~/.agents/servers/*.json`，每个文件一个服务；是否启用由 PI-Desktop 另存，见[开关](#开关) | `.agents/servers/*.json` |
| DeepSeek Harness | `$DSH_HOME/mcp-registry/registry.json` 的 `connectors` | — |
| Antigravity | `~/.gemini/config/mcp_config.json`，空文件视为没有服务（支持一键接入 Gateway，默认 STDIO，卸载时仅清理 `agent-recall` 条目） | — |

- 名称、传输方式、命令、参数和地址都相同的配置只列一次，并列出全部位置；项目目录就是主目录时，用户级文件只读一次。
- 环境变量和请求头只返回名称。名称像密钥的参数值、`NAME=value` 形式的参数、地址中的查询参数和用户信息替换为 `[redacted]`，再经过经验卡使用的同一套密钥打码。
- 文件不存在时跳过；存在但无法读取或解析时显示原因，其他文件照常列出。
- 「用编辑器打开」「在文件夹中显示」只接受最近一次列出的配置文件；文件已不在列表中时先重新读取一次，仍不在就拒绝。
- 团队 MCP 来自团队工作副本的目录，详情可以「加为工具源」或回到团队空间编辑。

## 验证入口

[服务测试](../../apps/main-2.0/src/main/services/mcp-automation-module.test.ts)覆盖目录分页、旧引用、开关与发现失败；[HTTP Hub 测试](../../apps/main-2.0/src/main/services/mcp-http-hub.test.ts)覆盖 Streamable HTTP 直出、按客户端路由；[MCP 页测试](../../apps/main-2.0/src/renderer/src/features/mcp/mcp-page.test.tsx)与[统计测试](../../apps/main-2.0/src/core/mcp-usage.test.ts)覆盖失败原因、改法、跳转、工具开关和共用；[客户端测试](../../apps/main-2.0/src/automation/engine/main/mcp-client.test.ts)覆盖环境变量解析；[Gateway 入口](../../apps/main-2.0/src/mcp/gateway-entry.ts)负责外部工具暴露，[Gateway 测试](../../apps/main-2.0/src/automation/engine/mcp/server.test.ts)覆盖直接工具列表和初始化说明；[Agent MCP 读取测试](../../apps/main-2.0/src/core/agent-mcp-servers.test.ts)与[目录服务测试](../../apps/main-2.0/src/main/services/agent-mcp-catalog-service.test.ts)覆盖合并、打码、读取失败和打开文件。

新增工具仍需实现端到端权限和执行边界，不能仅增加 Schema 或依赖调用方提示词限制。


## 会话与资源搜索

查询分流、引用身份、分页一致性和传输失败的完整契约见[检索规格](knowledge-search.md)，操作示例见[Agent 检索指南](../v2/agent-search.md)。

Gateway 的 search_sessions/get_session 和 search_resources/get_resource 分别处理历史过程与可复用资源，不合并排名。本机 search_sessions 的结果先列出匹配的经验卡（cards），再列出会话（sessions），格式见[会话搜索规格](knowledge-search.md#范围与返回模型)。Gateway 在初始化响应的 instructions 中提示 Agent 在排查报错、改动不熟悉的代码或做技术取舍前先调用 search_sessions，并对较旧的结论先核对再用；是否把这段说明加入系统提示由客户端决定。Gateway 本机会话工具使用按需 Node 搜索后台；CLI 优先桌面桥接，桌面不可达时本机会话可转入后台，团队和资源仍使用桌面桥接；范围、分页、限制由 [CLI 指南](../v2/cli.md#分开搜索会话与资源)维护。

[搜索服务](../../apps/main-2.0/src/main/services/knowledge-search-service.ts)校验所有请求，复用本机会话 store、团队会话服务和团队资产工作副本。团队引用包含仓库及分享摘要，每次读取重新验证配置；团队关闭或仓库改变后拒绝旧引用。资源不包含 MCP/Env。没有额外磁盘索引或数据库迁移。

资源工具沿用 Skills 来源开关，并分别检查 list_skills/get_skill 和 search_resources/get_resource 的禁用状态；CLI 不绕过 MCP 权限。接口只读，不调用远程会话补全或 Pull。普通会话按消息分页，可用搜索命中的 turnIndex 从该轮开始读；团队会话按轮次定位读取。每次完整回复最多 1 MiB，资源正文可以继续分页；过大单轮明确报错。

验证：[搜索服务测试](../../apps/main-2.0/src/main/services/knowledge-search-service.test.ts)、[CLI 传输测试](../../apps/main-2.0/tests/cli/search-client.test.ts)、桥接与 MCP 工具定义测试。
