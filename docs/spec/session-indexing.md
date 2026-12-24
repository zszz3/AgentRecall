# 会话索引

范围：V1 和 V2 的本地历史会话索引。SSH、WSL、云端同步各有独立入口；本文不把本地 Codex 的增量能力推广为所有来源的保证。使用方式见 [V1 指南](../v1/guide.md)和 [V2 指南](../v2/guide.md)。

## 行为与数据流

1. 来源加载器发现启用的来源，解析为统一的 Session、消息、工具轨迹和用量记录；默认来源与可选来源由产品设置决定。
2. 默认扫描结合已索引文件状态判断是否需要重读。未变化文件可以跳过正文解析；解析或派生规则失效时可以触发重建，不能只以文件时间判断永久有效。
3. 公共 JSONL 读取入口按块读取文件，避免同时保留整份文件字符串及拆行副本；合法的无换行末条记录仍可读取，未完成末条记录留待下一次。记录处理失败会中止读取，不会被当作 JSON 语法错误吞掉。这只是分块读取，不等同于所有来源已支持增量解析。
4. Codex 保存增量解析状态。满足追加读取条件时从已保存位置继续；不满足条件时从头解析。跨扫描的工具调用、轮次生命周期和用量去重仍须保留。
   V2 对 legacy 格式的纯文本会话提供更窄的持久化尾部更新：从数据库读取最后一个 Turn，源文件只解析追加部分，只重建该 Turn 及新 Turn。前提是历史原始事件全部为消息、最后一个 Turn 的消息与原始事件顺序一致，新增消息没有记录 id、显式 Turn 归属或附件，且时间不倒退。出现工具、用量、生命周期、回滚、分页替换或文件缩短时回退完整解析，不把未知事件略过后推进游标。其他来源以及普通 Codex 工具会话仍有全历史派生开销。
   该尾部写入针对 V2 的 PostgreSQL Turn 存储；V1 使用平铺 SQLite 消息记录，没有这套 Turn 派生表，仍沿用现有追加读取和消息写入路径。两版解析结果契约相同，不引入跨版本数据读取。
5. Codex 标题目录变化可单独刷新标题等元数据，不要求重写每条会话正文。后台目录遍历为异步；跳过未变化文件的路径也会按时间片让出事件循环。
6. 索引器分批写入并报告进度。V1 使用同步 SQLite store，V2 使用异步 PostgreSQL store；两者不能机械复制调用方式。
7. Renderer 经 preload/IPC 查询索引。两版会话目录查询均使用请求队列合并连续刷新。V2 会话页面还校验活动状态和查询代次，过期结果不能覆盖新的筛选状态；离开页面后不继续消费待执行的列表查询。这不等同于取消已经发出的数据库查询。

V2 的会话列表和检索（含本机 CLI/MCP 检索）不返回索引消息数为零的 Codex 格式会话。过滤在同一会话的多来源去重及分页之前进行；不删除索引记录或源文件，不影响按已知标识读取会话，也不改变用量统计。

在会话侧栏选择项目或项目标签时，已选的环境随项目切换；从“全部会话”进入时仅限定项目及其所属环境。关闭自定义日期弹层不会应用或丢弃草稿；应用或清除已生效的自定义范围后，日期输入与新范围同步。

V2 普通打开会话时从对话顶部开始；只有显式选中检索命中或指定轮次时才跳转到对应位置。
子会话详情中的「父会话」标签和会话标题属于同一个可点击入口，打开父会话详情。

## 接口与所有权

| 层 | 责任 | 实现入口 |
| --- | --- | --- |
| Loader | 源格式、文件发现、标准化及 Codex 增量状态 | [V1 loader](../../apps/main-1.0/src/core/session-loader.ts)、[V2 loader](../../apps/main-2.0/src/core/session-loader.ts) |
| Indexer | 新鲜度、批量写入、失败隔离及进度 | [V1 indexer](../../apps/main-1.0/src/core/indexer.ts)、[V2 indexer](../../apps/main-2.0/src/core/indexer.ts) |
| Store | 持久化、查询与数据版本兼容 | [V1 store](../../apps/main-1.0/src/core/session-store.ts)、[V2 store](../../apps/main-2.0/src/core/session-store.ts) |

数据库和缓存按产品隔离，见 [ADR 0001](../adr/0001-product-data-isolation.md)。前端展示标签和折叠方式不应改变已存储的源含义。

V2 的本地索引执行归属独立常驻 Node 后台，桌面与 CLI/Gateway MCP 共用现有数据库和游标。搜索与读取前等待增量刷新，刷新报告失败时不把旧索引当作本次完整成功。它不改变源文件或搬迁历史数据。桌面未连接时每十分钟自动扫描。进程、租约和明确停止见 [生命周期规格](desktop-lifecycle.md#v2-常驻搜索后台)。V1 继续由原桌面与 SQLite 路径持有索引；这项 V2 PostgreSQL 生命周期改造不适用于 V1。

## 失败和兼容

- 本地 Codex 同时发现旧的 JSONL 和同一 Codex 目录下的 `thread_history_1.sqlite`、`state_5.sqlite`。分页会话从状态库取得身份、标题和项目，从历史库按原始 ordinal 读取 Turn 与条目快照，再复用 Codex 解析器；即使没有 `sessions/` 或原始 JSONL，也能索引。两库均以只读方式打开，每个线程在一个读事务内取得 Turn 和条目，释放事务后才向索引器交付。
- 同一会话在 JSONL 与 SQLite 中同时存在时只交付一次，按原始条目 ID 更新消息；保留尚存 JSONL 的用量、附件和额外轨迹，已投影部分采用数据库状态；JSONL 比投影游标更新时，再重放尚未投影的尾部，避免旧快照覆盖新消息或回退结果。新鲜度包含数据库、WAL 及尚存 JSONL 的大小、修改时间，并按线程身份匹配已索引版本；版本未变化时跳过正文读取，变化后完整读取线程投影。归档线程的残留 JSONL 不再回退为普通会话；归档或移除的线程在完整扫描成功后按身份清理索引，不因共享库仍存在而保留过期记录。Codex 内置自动安全审查线程（如 `subagent.other = "guardian"` 或内部 `guardian` 来源的 `Guardian review`）不进入本地 SQLite/JSONL 与远程索引，也不解析上下文/源导出，已有历史记录及对应 WSL 过期摘要会在扫描或同步时自动清理，而用户主动派生的 `thread_spawn` 子代理会话保持正常索引。未完成投影且没有条目的线程继续使用 JSONL，未知表结构、损坏 JSON 和未知 Turn 状态明确报错。
- Guardian 过滤也识别只标记 `thread_source: "guardian_review"` 的记录。SSH/WSL 采集器仅回报被排除记录的身份和文件路径，清理该环境中与路径匹配的旧索引，不删除源文件，也不根据 `parent_thread_id` 排除其他未知线程。
- SQLite 分页来源在 AgentRecall 中只读，禁止用单文件删除操作移除共享历史库；单会话源快照导出只读取对应线程，并在尚有同线程 JSONL 时一起保留。当前覆盖默认本地 Codex 目录内 schema 1 的已投影、未归档线程；SSH/WSL 及自定义 SQLite 目录仍按原有入口处理。上下文、原始模型请求重建和旧迁移会话的 Resume 兼容处理只读取身份核验通过的对应 JSONL；没有该文件时返回上下文不可用或回退规范化消息导出，不把 SQLite 二进制当作 JSONL。数据库未保存的模型输入、用量或附件信息不能凭空重建，也不将未投影的祖先历史推定为已完整读取。
- V2 分享 Codex SQLite 来源时，单会话大小按选中的线程快照校验，不以共享数据库体积拒绝小会话；逐文件和完整包上限继续生效。团队分享契约见[团队资产规格](team-assets.md)。
- SQLite 来源回归见 [V1 测试](../../apps/main-1.0/src/core/session-loader-codex-history.test.ts)和 [V2 测试](../../apps/main-2.0/src/core/session-loader-codex-history.test.ts)，覆盖数据库独有会话、JSONL 并存及投影滞后、WAL 更新与入库、未变化版本跳过、归档清理、用户收藏保留、原始轮次状态、上下文/请求源映射，以及单线程导出与共享库删除保护；V2 分享体积边界见[分享测试](../../apps/main-2.0/src/main/services/team-session-sharing.test.ts)。

- DeepSeek Harness 发现 `session.v1.jsonl.zstd` 至 `session.v4.jsonl.zstd`，并兼容旧的 `session.jsonl.zstd`。同一会话目录只读取最高支持版本，避免旧副本覆盖当前内容；新版 `role: tool` 结果和旧版嵌套工具结果均保留调用关联、正文与失败状态。
- V2 的本地 DeepSeek Harness Resume 优先前置已运行的桌面窗口；此分支不启动桌面应用、不打开指定会话，也不更新该会话的最近恢复时间。前置失败时沿用 DSH Web 路径。SSH 和 WSL 路由不变。见 [Resume 路由测试](../../apps/main-2.0/src/main/services/session-command-service.test.ts)及[使用说明](../v2/session-lifecycle.md#继续迁移与共享恢复如何选择)。
- Oh My Pi（omp）沿用 Pi 的 JSONL 树形格式，复用 Pi 解析：去掉文件开头固定宽度的 `title` 槽位后再读取会话头，标题依次取标题槽位、最后一条 `title_change`、会话头 `title`；用量同时统计助手消息和 `model_usage` 附带调用。`<会话>/<AgentId>.jsonl` 形式的子代理转录以同名父文件的会话头 id 作为父会话，只读取父文件开头而不解析全文。删除会话时同时移除其 `<会话>/` 产物目录（溢出文件与子代理转录），文件名不以 `_<rawId>` 结尾时不认领目录；删除子代理只移除它自己的文件和嵌套目录。迁移到 omp 与云端恢复总是以独占方式新建会话文件，写入后经 omp 加载器回读校验，不覆盖已有会话。SSH/WSL 消息分页与本地一样只取当前分支。SSH 同步该分支的可搜索正文，流程见下文。
- 本机 Oh My Pi 的图片内容引用从本机附件目录读取，受单文件和会话总附件大小限制，并校验内容摘要。图片不存在或与摘要不符时显示为不可用；远程会话不能用本机目录解析此类引用。升级后，包含图片的已有本机会话会重新索引附件，不改写会话源文件。
- PI-Desktop 仅以只读方式打开 `<数据目录>/pi.sqlite`，数据目录依次取绝对路径的 `PI_DESKTOP_DATA_DIR`、PI-Desktop `<userData>/storage-location.json` 的 `roots.data`、`~/.pi-desktop`（测试或指定 `homeDir` 时不读取环境变量）；不发现开发版 `~/.pi-desktop-dev`。按列存在性而非 `user_version` 判断兼容；跳过 `deleted_at` 非空、`source` 非空或出现在 `session_import_origins` 中的导入会话，以及 `last_seq = 0` 的空会话。正文取自 `sessions/<id>.jsonl`：丢弃 schema 2 的 `binaryStorage` 信封、未知记录类型、半写入的末行、`meta.modelSystem` 系统行和流式中的行，重复消息 id 以最后一行为准；`thinking` 块记为推理轨迹，`tool_call` 块记为工具轨迹。带 `meta.agentName` 与 `meta.parentToolCallId` 的内嵌子代理行不进入正文和轨迹，但用量计入；用量按 `operationId`（或 `operations` 列表中的每条请求）去重，输出扣除推理 token，`costStatus` 非 `unknown` 时采用上报费用。每个会话以自身转录文件和目录行的 `updated_at` 判断是否重新索引；转录缺失时回退到 `messages` 文本与 `turns` 用量，并以数据库文件作为来源路径。`session_collaboration_links` 提供父会话。该来源不支持删除、Resume、迁移、同步和远程采集。见 [PI-Desktop 加载器测试](../../apps/main-2.0/src/core/session-loader-pi-desktop.test.ts)。
- V2 文本尾部写入在同一事务内锁定会话，核对正文游标的大小和修改时间，再写消息、Turn 和源文件游标；过期写入失败并等待重试。它复用现有持久化字段，不新增磁盘格式。旧记录的派生版本、格式或尾部条件不满足时使用完整解析，不把旧记录当作有效增量检查点。
- 批量写入中一条会话失败时，其他会话继续处理；失败会计入最终状态并保留诊断信息，不应将整轮显示为完全成功。
- 失败退避、源版本变化和手动重试分别处理。完整扫描完成后才能据此清理已消失来源的失败记录；未完成扫描不能视为文件被删除。
- 文件删除处理依来源而异：独立 Codex 源文件消失与共享数据库中某条 Cursor 记录消失并非同一语义，后者可保留索引缓存。不要新增统一的“扫描未见即删”逻辑。
- Codex 元数据首行按块读取并有上限；后台扫描仍存在同步 stat 和标题目录读取。当前优化不保证所有来源或单个超大 Turn 都无阻塞。基准条件和结果见 [性能说明](../v2/performance.md)。
- 用量记录按去重键只计一次，因此每个来源的去重键必须区分不同会话里的不同模型调用，同时让同一次调用的副本落在同一个键上：Antigravity 由会话 ID 和步骤序号组成；DeepSeek Harness 由轮次、步骤、调用时间和各项用量组成，分叉会话开头原样复制的父会话调用与父会话同键，只计一次，父会话已删除时也仍计一次；单个会话的用量仍按它自己日志里的全部调用显示。子 Agent 重复父会话的同一调用时同样沿用父会话的键。用量统计包含子 Agent 自己的调用，会话数和消息数仍只统计主会话。

## 修改约束

- 原始编码 Agent 会话文件默认是只读来源。Resume 由原 Agent 执行；迁移和恢复创建新副本。编辑或删除源数据必须有明确产品契约和确认界面。
- Antigravity 桌面版和 CLI 均支持只读迁出。迁入 CLI 时写入 Markdown 交接文件，不创建索引记录；`indexed: false` 在此表示预期跳过，不是迁移失败。由 CLI 创建的原生会话沿用常规发现流程，见[本地迁移契约](../designs/2026-10-14-antigravity-session-source-design.md#本地迁移)。
- 保留源数据的可还原性：模型可见消息、工具事件、附件、用量、压缩标记及父子关系必须能从源或持久化索引重建。
- 解析与展示分离。Loader 规范化源格式；renderer 决定标签、分组和视觉密度，不改写存储语义。
- 修改数据库或磁盘格式时，明确兼容、迁移或拒绝行为，使用合成的新旧记录验证，不能静默重新解释已有数据。
- 大小限制作用于完整保留或输出值，包括封装和元数据。验证空值、恰好达到限制、超大单项、多项合计溢出及多字节文本。

## 验证入口

[V1 索引器测试](../../apps/main-1.0/src/core/indexer.test.ts)和 [V2 索引器测试](../../apps/main-2.0/src/core/indexer.test.ts)覆盖跳过未变化文件、Codex 追加读取、重建、标题刷新和来源删除差异；对应 [V1 loader 测试](../../apps/main-1.0/src/core/session-loader.test.ts)和 [V2 loader 测试](../../apps/main-2.0/src/core/session-loader.test.ts)覆盖格式与读取边界；[V1 Antigravity 测试](../../apps/main-1.0/src/core/session-loader-antigravity.test.ts)和 [V2 Antigravity 测试](../../apps/main-2.0/src/core/session-loader-antigravity.test.ts)覆盖该来源的转录顺序、工具配对、参数摘要、媒体附件物化、元数据依赖重读与父子关系。新增来源或修改增量逻辑时检查两个版本，按风险选择相关测试。测试数据必须隔离真实用户目录。

## 索引对象与身份

| 对象 | 需要保留的含义 | 常见错误 |
| --- | --- | --- |
| IndexedSession | 来源、原生 id、sessionKey、文件与环境归属 | 用展示标题当身份 |
| SessionMessage | 顺序、角色、正文及相关附件 | 为 UI 截断而覆盖正文 |
| TraceEvent | 工具与生命周期事件 | 只保留最终答案导致调用关系丢失 |
| TokenUsageEvent | 来源报告的用量 | 追加扫描重复累计同一事件 |
| SessionTurnSummary | 原轮次身份、顺序、状态及派生摘要 | 把合成轮次当作源文件中的真实轮次 |
| IndexedSessionFileState | 文件观察值、正文已索引值、派生版本状态 | 把观察到的新时间戳当成正文已成功写入 |

[V2 类型](../../apps/main-2.0/src/core/types.ts)中，文件状态分别保存 fileMtimeMs/fileSize 和 contentIndexedMtimeMs/contentIndexedSize，并带 turnDerivationCurrent。字段定义变化时还需检查 [V1 类型](../../apps/main-1.0/src/core/types.ts)，不能只更新前端声明。

源会话的执行环境与存储环境可能不同。例如保存在本机的远程会话可以带 SSH 执行提示。发现提示不等于用户已经授权启用 SSH 环境；环境解析失败应定位到对应会话。

## 新鲜度与重建决策

| 输入情况 | 索引行为 | 必须保护的数据 |
| --- | --- | --- |
| 文件未变化、派生规则仍有效 | 跳过不必要正文读取/重建 | 已有会话和用户整理信息 |
| Codex 文件追加且增量基线可用 | 读取追加部分并携带解析状态 | 未完成工具调用、活动 Turn、用量去重 |
| 同一 Codex 会话有多个本地 JSONL rollout | 优先读取文件名中分段时间最新的可解析 rollout；无分段时间时使用文件修改时间 | 正文、文件路径和增量游标来自同一文件；已有 SQLite 投影优先 |
| 派生规则失效或需要完整重建 | 从源重新推导 | 来源身份及已有用户状态 |
| 仅 Codex 标题目录变化 | 刷新来源元数据 | 消息正文和工具记录 |
| 一条记录失败 | 记录失败并继续可处理项 | 失败不可被无变化计数掩盖 |
| 来源扫描未完整结束 | 不据此认定未见条目已消失 | 原索引与可恢复状态 |

不能将这些决策推广为“任何格式都支持尾部增量”。新增 Loader 必须明确自身完整读取、增量和删除语义。

## 调用和结果

`syncLoadedSessionsInBatches` 消费同步或异步 LoadedSession 序列，接收批量大小、时间预算、强制重建、失败状态和进度回调等选项，返回 IndexStatus。indexed 是写入项数，skipped 可能包含未变化或失败退避项，不能只看 skipped 判断失败数量。

IndexStatus 的 running、indexed、skipped、total、lastIndexedAt 和 error 是一次索引过程状态；total 是本次处理范围，不保证等于所有历史会话总量。进度回调中的无错误不代替最终错误报告。页面应保留最终状态，不因最后一次刷新成功就抹去索引失败。

源格式解析、持久化以及 UI 搜索失败是不同层次：解析出消息不代表提交成功；提交成功也不表示当前筛选下一定可见。

## 性能约束

后台 Codex 发现路径读取元数据首行时按 4 KiB 分块，最多 256 KiB，并先拼接字节再解码，避免跨块 UTF-8 损坏。遍历跳过文件时也按约 8 ms 预算主动让出事件循环；这个预算不保证任何一次同步文件调用都少于 8 ms。

前端列表查询合并与后台索引增量是两项优化：前者减少重复查询，后者减少源文件读取和重写。优化不能通过丢弃大消息、工具输出或附件引用来换取表面流畅。

## 验收场景

| 场景 | 预期结果 |
| --- | --- |
| 同一批文件连续扫描两次 | 第二次不重新写入未变化正文 |
| Codex 追加工具输出 | 与之前工具调用正确关联，不重复用量 |
| 只修改一个会话标题 | 不重写所有会话正文 |
| 一个超大 Turn 重复索引并搜索 | 保留完整内容，可检索 |
| 元数据中文字跨越读取块 | 原字符和会话身份不损坏 |
| 全部文件都被跳过 | 仍给事件循环处理机会 |
| 连续切换 V2 筛选与搜索 | 最终展示最新条件，过期响应不覆盖 |
| 一条会话写入失败 | 其他会话继续，最终状态包含失败 |
| 恢复用户原始会话 | 创建或使用契约规定的副本，不借索引修改源文件 |

前八项可从本页列出的索引器/Loader 测试及 [V2 查询 Hook](../../apps/main-2.0/src/renderer/src/features/sessions/use-session-catalog.ts)追踪；恢复/迁移还需检查所属操作的单独实现和测试，索引器测试不能代替它们。

## SSH/WSL 环境采集限制

### SSH 正文搜索

SSH 采集器按消息分页使用的可见分支规则提取用户与助手文本。首次同步按会话和页补齐正文，已有摘要在下一次同步时自动补齐。采集器计算有序消息文本的 SHA-256 摘要。已提交的摘要相同就跳过正文传输。发生变化时，远端核对本机已保存的消息数及前缀摘要，前缀一致就仅回传压缩后的新增文本。回滚、截断或改写导致前缀失配时，只替换受影响会话的文本。远端仍需读取日志以核验内容。

多个会话共用一次 SSH 往返，并在本次采集的缓冲上限内分页。单条消息超出批次份额时可单独传输，超过单次上限时同步报错。每条会话的搜索文本、定位序号和进度一起提交。传输中断或两次读取间内容变化时保留上次已提交版本；下次同步重试该会话。已同步的文字可在 SSH 断开时检索。搜索正文独立于完整轨迹的新鲜度，打开详情或导出仍可获取原会话的工具记录和附件信息。

Codex 在会话目录中同时发现 `.jsonl` 和 `.jsonl.zst`，按来源与原生会话 ID 去重。同一 ID 优先采用普通文件。索引里的普通文件消失后，分页和完整读取可打开同名压缩文件，并校验原生 ID。远端支持 Python 3.8，可使用 Python 的 Zstandard 模块、系统 `zstd` 命令或 `libzstd`。缺少解码器或文件损坏会反馈同步错误。SSH 和 WSL 共用这套 Codex 读取规则。

SSH 上的 Antigravity 和 Antigravity CLI 分别受对应的会话来源开关控制。每个来源优先使用 `transcript_full.jsonl`，缺失时采用 `transcript.jsonl`。转录、标题注解、会话数据库及其 WAL 参与版本检查，有变化时按会话传输。两种来源沿用本机转录与元数据解析规则，保留独立身份、步骤顺序、标题、项目及可用的工具和用量信息。远端文件型附件显示名称和不可用状态，内联附件遵循已有缓存限制。

验证见 [SSH 采集集成测试](../../apps/main-2.0/src/core/remote-sync.test.ts)及 [MCP 读取测试](../../apps/main-2.0/src/core/mcp-server.test.ts)。

### 执行限制

统一应用的每个 SSH/WSL 环境可在添加连接时或“设置 → 连接 → 同步设置”中配置整轮采集命令的执行上限：

| 字段 | 单位 | 默认值 | 可接受的整数范围 |
| --- | --- | --- | --- |
| collectionTimeoutSeconds | 秒 | 90 | 10–3600 |
| collectionMaxBufferMiB | MiB | 128 | 1–256 |

这些设置适用于手动、启动和后台环境刷新，以及远端恢复/迁移后的索引刷新；系统 SSH、密码认证 SSH 和 WSL 均使用本次环境配置。这里的超时是采集命令的总执行上限，并非 SSH 空闲写入超时。大型环境可先尝试 600 秒；只有收到缓冲超限提示时才提高缓冲上限。采集器会在本机将整份输出解码成字符串，缓冲上限不是实际内存用量上限。

环境仓储在保存前校验整数与范围，SQLite 迁移为已有环境补上默认值。更新请求省略字段时保留已有设置；在 SSH 配置主机列表重新启用连接时，保留未编辑的限制。凭据保存失败时连同其他连接配置恢复原值。采集进行中保存新限制时，当前命令继续使用启动时的值，完成或失败后使用最新设置再采集；仅调整限制不会删除已有会话索引。

SSH 正文回填的每次批量请求使用该环境的采集限制。按需从远端读取消息页和单文件、连接诊断和监听使用各自的执行限制。超时错误显示本次实际使用的秒数，缓冲超限错误显示本次 MiB 上限；整轮采集失败时不回显命令或原始输出。设置保存失败时保留输入供重试，保存进行中禁止重复提交。

实现见 [环境仓储](../../apps/main-2.0/src/core/sqlite/environment-repository.ts)、[采集执行](../../apps/main-2.0/src/core/remote-sync.ts)和 [SSH 服务](../../apps/main-2.0/src/main/services/ssh-command-service.ts)。验证见 [持久化契约](../../apps/main-2.0/src/core/sqlite/lightweight-contract.test.ts)、[数据库升级](../../apps/main-2.0/src/core/sqlite/database.test.ts)、[执行限制](../../apps/main-2.0/src/core/remote-collection.test.ts)、[环境生命周期](../../apps/main-2.0/src/core/remote-environment-lifecycle.test.ts)、[桌面注入](../../apps/main-2.0/src/main/services/session-indexing-runtime.test.ts)和 [设置交互](../../apps/main-2.0/src/renderer/src/features/settings/environment-collection-settings.test.tsx)。

## 工作台统计快照

桌面工作台的用量和最近 Agent 分析由[统计服务](../../apps/main-2.0/src/main/services/session-stats-service.ts)分别按需启动线程计算。两张卡片独立显示结果，切换用量周期复用当前的 Agent 分析。隐藏窗口或切换页面会忽略过期响应，返回时重新核对快照。手动刷新和索引写入后的刷新直接请求新结果。

每个线程持有独立 SQLite 连接，按本地日期、时区偏移和连接上的 `PRAGMA data_version` 核对内存快照，最多复用 60 秒。其他连接的提交会使快照失效。工作台按周期分别缓存用量，完整可观测性报告不进入缓存。关闭窗口可保留快照，退出桌面应用会释放线程和快照。线程异常退出时本次请求失败，下次请求可重新启动。

验证见[快照测试](../../apps/main-2.0/src/main/services/session-stats-snapshots.test.ts)、[线程生命周期测试](../../apps/main-2.0/src/main/services/session-stats-service.test.ts)和[工作台加载测试](../../apps/main-2.0/src/renderer/src/features/workbench/use-workbench-overview.test.tsx)。

## V2 会话阅读缓存

V2 在当前窗口内保留最近打开的普通会话摘要、Turn 目录和读取过的 Turn 正文。重新打开时先呈现与文件版本匹配的缓存，再从本地索引确认最新内容；刷新失败保留可读内容并显示原有错误反馈，会话不存在则关闭旧内容。相同读取合并进行，关闭或切换会话后的过期响应不覆盖当前页面。

摘要/目录最多保留 20 项、估算 8 MiB，Turn 正文最多 128 项、估算 32 MiB，均在 60 秒后不再命中。内存估算包含字符串、字段和容器开销，超过预算的完整值仍返回给当前读者，但不进入缓存；不截断原始内容。窗口关闭即释放，不写入新的持久化副本。索引实际写入、会话管理操作和执行环境更新使阅读缓存失效。列表查询、团队空间以及 V1 保持原有行为。

验证见 [阅读缓存测试](../../apps/main-2.0/src/renderer/src/features/sessions/session-read-cache.test.ts)和 [详情交互测试](../../apps/main-2.0/src/renderer/src/features/sessions/use-session-detail.test.tsx)。

## 会话与轮次估算费用

会话索引会提取用量事件中的模型标识以及源日志自带的费用字段，并在持久化时按离线内置的标准公开 API 费率（[模型费率表](../../apps/main-2.0/src/core/model-pricing.ts)）按互斥 token 桶（未缓存输入、输出与思考输出、缓存读取、缓存写入）计算单次调用估算费用，进而汇总保存会话与 Turn 的估算费用以及按模型聚合的调用次数、token 与费用统计。对于源日志已经记录明确费用的事件优先保留源费用；未知模型或 `:free` 模型不伪造 `$0`，保持未估算状态（`null`），界面自动隐藏。

数据库升级时仅对已有本地且 `total_tokens > 0` 的会话触发一次重新索引回填模型与估算费用，保留全部用户标题、标签、收藏和 AI 摘要，不改写原始日志文件。验证见 [模型费率测试](../../apps/main-2.0/src/core/model-pricing.test.ts)、[数据库升级测试](../../apps/main-2.0/src/core/sqlite/database.test.ts)与 [会话契约测试](../../apps/main-2.0/src/core/sqlite/session-contract.test.ts)。
