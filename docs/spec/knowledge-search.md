# 会话与资源检索契约

范围：`KnowledgeSearchService`、CLI 查询入口与 MCP 直接工具。本文描述当前实现，不表示所有来源已提供相同搜索语义。使用示例见[Agent 检索指南](../v2/agent-search.md)，设计取舍见 [ADR 0011](../adr/0011-separate-agent-search.md)。

## 调用链与所有权

```mermaid
flowchart LR
    CLI[CLI session / resource] --> Bridge[桌面认证桥接]
    CLI -->|本机会话或资源，桌面未运行| Backend[常驻 Node 搜索后台]
    MCP[Gateway MCP] -->|本机会话| Backend
    MCP -->|团队会话、Skill 与资源| Bridge
    MCP -->|Skill 与资源，桌面未运行| Backend
    Bridge --> Gate[当前来源和工具权限]
    Gate --> Search[KnowledgeSearchService]
    Gate --> Resources[ResourceSearchService]
    Search -->|本机会话| Backend
    Search --> Team[团队本地会话服务]
    Resources --> Assets[托管 Skill / 团队工作副本]
    Backend --> Resources
    Backend --> Local[现有索引与本机会话 store]
```

CLI 不直接打开本地数据库，也不解析原始 Agent 日志。本机会话后台按已有解析器刷新索引；服务复用已有数据库和工作副本，不新建搜索数据库，不在查询过程中隐式 Pull 或补全远端正文。后续模型如何使用返回内容属于调用方行为。

| 所有者 | 责任 |
| --- | --- |
| [CLI 命令解析](../../apps/main-2.0/src/cli/index.ts) | 校验命令支持的参数，转换为请求，检查最终终端输出大小 |
| [CLI 传输](../../apps/main-2.0/src/cli/search-client.ts) | 使用桌面桥接；本机且桌面不可达时进程内调用会话后台客户端，限制完整回复 |
| [搜索后台](../../apps/main-2.0/src/main/session-backend-core.ts) | 当前来源和工具权限检查、本地增量索引、搜索与读取；生命周期见 [对应规格](desktop-lifecycle.md#常驻搜索后台) |
| [Automation 服务](../../apps/main-2.0/src/main/services/automation-service.ts) | 将查询接入桥接并执行来源和工具开关检查 |
| [会话检索路由](../../apps/main-2.0/src/main/services/knowledge-search-service.ts) | 严格解析输入、选择范围、验证团队引用、限制完整回复 |
| [资源检索](../../apps/main-2.0/src/main/services/resource-search-service.ts) | 桌面与搜索后台共用；读取托管 Skill 和团队工作副本，匹配、分页并限制回复 |
| 会话 store / 团队服务 / workspace-core | 保有原数据和领域规则；检索层不直接维护另一份副本 |

## 范围与返回模型

| 操作 | 本机范围 | 团队范围 |
| --- | --- | --- |
| searchSessions | 按 query、source、project、limit 查询，返回 cards、sessions 和可选 indexVersion。最多 5 张有效经验卡。每个会话带命中轮次数和最多 3 个正文片段，保留原始消息序号和可用的轮次位置 | 调用指定团队的本地分享搜索，返回 page、hasMore、pageSize、items |
| getSession | 按 sessionKey、offset、maxMessages 读取消息。有 turnIndex 时从该轮开始计 offset。MCP 可传回 indexVersion | 按分享版本选择 record，再读取轮次目录或指定 turnId，不接受 indexVersion |
| searchResources | 本机托管 Skill 条目 | 团队工作副本里的 Skill、文档、共享指令 |
| getResource | 用 id 与 type 定位正文 | 同时用团队范围、id 与 type 定位正文 |

本机会话和经验卡采用相同的[中文关键词规则](session-indexing.md#中文关键词)。本机会话的多个查询词无需出现在同一轮次。会话的对话正文合起来覆盖全部词即算正文命中，覆盖词最多的轮次作为最佳命中。只有标题、项目等元数据覆盖全部词时不返回部分命中的轮次。工具输出不参与本机正文匹配。

本机 Agent 搜索在截取结果前，优先匹配标题或正文中的连续短语，再依次考虑同一条消息、同一轮问答和跨轮命中。同级沿用原有智能排序。单个含大写字母、下划线或数字的 ASCII 标识符优先完整匹配，保留子串命中。标题分散包含全部查询词时，与同一条消息命中同级。此排序不改变桌面会话列表。

包含全部词的会话不到 5 个时，后面补上[部分命中](session-indexing.md#部分命中)的会话，每条带 `missingTerms`。全部命中的会话不带此字段。调用方应核对补充的会话是否相关。

本机 `project` 可填文件夹名或完整路径，忽略大小写、斜杠方向和 Windows `\\?\` 前缀。文件夹名匹配路径中任意一级同名目录，因此也包含其下的工作树；带斜杠的值必须与完整路径一致。经验卡使用同一规则。

MCP 调用方的会话 ID 可识别时，当前会话排在其他会话之后，不会被隐藏。Codex 使用随调用传入的会话 ID，Claude Code 使用启动 MCP 进程时的 `CLAUDE_CODE_SESSION_ID`；执行 `/clear` 后该值可能仍指向上一会话。无法识别时保持原排序。

单词查询优先展示不同轮次的不同片段。多词查询优先补齐片段中尚未显示的词，覆盖全部词后结束。命中词分布在同一轮的问答或长消息的两端时，可以返回同一轮甚至同一条消息的不同片段。调用方应使用原始消息序号和轮次位置核对，不能把片段数当成命中轮次数。

### 本机搜索与索引刷新

本机搜索先查现有索引，搜到包含全部词的会话就立即返回，不等待刷新。返回后，若没有正在进行的刷新，且上次刷新开始已超过 5 秒，则在后台刷新一次。结果中的 `indexUpdatedAt` 是所用索引的刷新开始时间，之后写入的内容可能尚未收录。以下情况等待刷新完成：现有索引没有搜到包含全部词的会话、后台启动后还没有成功刷新过、上次刷新失败、来源开关已改变。读取会话始终等待刷新，除非有效复用了最近一次搜索。

### 复用最近一次本机搜索

[搜索后台](../../apps/main-2.0/src/main/session-backend-core.ts)在索引无警告且有会话结果时可返回不透明的 `indexVersion`。它只适用于最近一次搜索返回的会话，最多保留 30 秒。每次读取都检查当前权限和来源开关。仅当调用方主动传回该版本、期间没有发起该次搜索自身后台刷新以外的刷新、数据库及来源配置未变、可用的本机独立文件大小与修改时间仍匹配时，才可跳过本次扫描。失效时按默认流程刷新，权限拒绝直接报错。版本只表示索引状态，无法证明所有关联文件都没有变化。需要最新内容时省略版本。

本机搜索在会话结果前返回匹配的[经验卡](memory.md)：查询非空时，按项目筛选后在问题、做法、无效做法和关键词中匹配查询词，只返回 `active` 卡片。卡片至少包含一半查询词才返回，因此查询里多写了卡片没有的细节也能找到；包含的词越多越靠前，相同时最近被会话创建、修改或确认的卡片在前。每张卡片含 id、kind、problem、solution、failedAttempts、keywords、project、updatedAt 和 sources（sessionKey、firstTurnIndex、lastTurnIndex、lastTurnAt），调用方可用 get_session 的 turnIndex 读取来源原文，用 lastTurnAt 判断结论的新旧。团队搜索不返回经验卡。

读取会话时，分页参数是 `maxMessages`；Agent 常把搜索用的 `limit` 带过来，读取接口也接受它。参数不对时，报错写明是哪个参数以及有哪些可用参数，因为 Agent 只能看到这段文字。实现见 [session-read-request.ts](../../apps/main-2.0/src/core/session-read-request.ts)。

会话与资源不混排；会话的本机响应沿用已有查询接口，不能假定它与团队 items 具有同样封装。团队搜索的一项是一份分享，match 可指向其中某个子会话的轮次；不得把它拆成多份虚构分享。

默认 scope 为 local。team 必须指定 teamId；local 带 teamId 会拒绝。团队会话不接受 source/project 筛选；本机会话不接受团队分页或 includeTools。分页方式与数值上限由 [CLI 参考](../v2/cli.md#分开搜索会话与资源)维护，调用方不能混用。

## 资源匹配与分页

资源查询 trim 后按空白分词，对标题、说明和完整正文拼接结果进行大小写不敏感的包含判断，所有词都必须匹配。它不是向量检索，不计算统一相关性分数；结果顺序沿用资源枚举顺序，调用方不能宣称第一项一定最相关。

搜索只返回 id、type、title、scope、teamId、description、snippet 以及 nextOffset，不直接返回完整 content。snippet 从正文中第一个查询词附近取片段；若命中只在标题或说明，正文片段不一定包含命中词。调用方应继续读取原文确认。

读取返回 content、totalChars、nextOffset。offset 按 JavaScript 字符串切片位置解释，不是 UTF-8 字节偏移或用户可见字形数量。后续分页使用返回的 nextOffset，不能用终端显示宽度自行推算。

当前分页没有冻结资源快照。分页期间内容变化时，调用方需要重新搜索和读取；不能将多次请求拼接后视为同一版本的强一致快照。资源大小、结果条数和回复字节数是不同边界。

## 团队会话引用

团队搜索返回的 sessionKey 使用 `shared:` 前缀，编码团队 ID、仓库、分享 ID 和摘要。它是定位信息，不是访问令牌，也不是可执行路径。

读取时重新解析引用并验证当前团队配置。仓库改变时拒绝旧引用；分享版本或本地准备状态由团队服务进一步校验。调用方应保留服务返回的完整键，不用标题、作者或列表序号替换。

record 默认为主会话。未提供 turnId 时读取对应记录的轮次目录；提供 turnId 时读取具体轮次。普通本机会话不接受 record/turnId 的团队定位语义；团队会话不接受 turnIndex。超大单轮仍受完整回复上限约束，没有以静默截断工具输出绕过限制的路径。

## 权限与传输

会话查询受会话工具源及搜索/读取工具开关控制；资源查询还需满足 Skills 来源及对应基础工具和资源工具的开关。CLI 复用服务端验证，不能因它不是 MCP 客户端而跳过权限。

CLI 读取桌面端的桥接发现文件，只接受 `127.0.0.1`、有效端口和规定格式的 token；不接受远程主机或 HTTP 重定向。本机且发现文件不存在或明确拒绝连接时可调用已安装包的按需后台；资源检索遵循同一规则，由后台按相同的来源和工具开关检查权限；团队会话及 shared: 引用仍要求桌面。发现文件损坏、认证/业务失败和超时均返回错误，不据此绕过当前连接。不要将该发现文件或 token 放入共享仓库。

检索不会列出 MCP/Env 配置，但文档、Skill 和会话正文自身可能包含敏感信息。限定资源类型不是通用脱敏器，也不构成对正文安全性的保证。

## 失败与兼容

| 条件 | 行为 |
| --- | --- |
| 未知字段、非法类型或分页参数 | schema 拒绝，不猜测用户意图 |
| 团队关闭、缺少团队 ID 或范围不匹配 | 拒绝对应查询，不自动切换到默认团队 |
| 分享未整理或版本不匹配 | 返回本地读取错误，由用户主动 Pull 或重新搜索 |
| 资源已删除 | 报资源不存在，要求重新搜索 |
| 完整回复超过限制 | 报错，不截掉尾部后标记成功 |
| 本机只有部分会话索引失败 | 搜索和读取仍返回可用结果，附加 `warning` 提示失败数量和结果可能不完整，诊断路径只留在索引状态中 |
| 本机会话全部索引失败、刷新抛错或错误原因不明 | 返回错误，不将失败伪装成空结果 |
| 桌面未运行，或异常退出后残留发现文件 | 本机会话、Skill 与资源按需启动后台；团队会话和第三方工具提示启动桌面端，并列出仍可用的工具 |
| 发现文件无效、后台版本不符或旧桌面仍运行 | 明确报错，先修复配置或退出旧进程 |

当前没有跨本机与多个团队的聚合搜索、资源语义排序、搜索驱动的自动安装。搜索后台属于 `agent-recall` 包，支持完全退出桌面后检索本机会话、托管 Skill 和团队工作副本里的资源；不提供团队会话或向量记忆的独立运行模式。

## 验证入口

[会话检索测试](../../apps/main-2.0/src/main/services/knowledge-search-service.test.ts)覆盖团队范围、旧仓库引用及完整回复字节限制；[资源检索测试](../../apps/main-2.0/src/main/services/resource-search-service.test.ts)覆盖关键词匹配、正文分页、团队范围和非法参数；[后台测试](../../apps/main-2.0/src/main/session-backend-host.test.ts)覆盖无桌面时的权限开关。[CLI 传输测试](../../apps/main-2.0/tests/cli/search-client.test.ts)覆盖连接边界。服务测试存在不等于每个 Agent 客户端已经完成真实联调。

修改时优先保护：查询不联网同步、团队不可串读、关闭工具后不能通过 CLI 绕过、正文超限明确报错、分页参数不在本机与团队之间混用。示例和测试均使用合成内容，不读取开发者真实会话或凭据。
