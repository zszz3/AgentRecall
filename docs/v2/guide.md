# AgentRecall v2 使用指南

[返回项目首页](../../README.md)

AgentRecall v2 是预览版，提供会话搜索和整理，也包含 MCP Gateway、Memory 经验卡和 Skill 库。

v2 使用独立的启动命令、应用数据和数据库，可以和 v1 同时运行，默认不会自动读取 v1 数据；如需迁移，可在 **设置 → 关于 → V1 数据迁移** 中手动导入。

专题阅读：[会话从索引到继续工作](session-lifecycle.md) · [团队协作流程](team-collaboration.md) · [Agent 检索会话与资源](agent-search.md)。

Codex 迁移到新版分页历史的本地会话也会参与索引。更新索引后即可搜索、查看和按会话导出；这类原始记录保持只读，如需删除请在 Codex 中操作。支持范围和数据限制见[会话索引规格](../spec/session-indexing.md)。

## 1. 安装与快速开始

AgentRecall v2 支持 macOS 和 Windows，需要 Node.js 22.13 或更高版本。安装最新的 v2 Release：

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/download/v2-latest/agent-recall-v2.tgz
agent-recall-v2
```

后续在任意终端运行即可启动：

```bash
agent-recall-v2
```

应用会自动准备本地数据服务，不需要另外安装 PostgreSQL。

macOS 上不想每次从终端启动时，可以生成一个本地启动器，之后从 Launchpad、Spotlight 或 Dock 打开：

```bash
agent-recall-v2 install-app
```

启动时会自动检查更新，也可以主动检查或直接更新，App 内还可以在 **设置 → 关于** 检查并安装：

```bash
agent-recall-v2 --check-update
agent-recall-v2 --update
```

完整的安装、更新、回滚、卸载和国内镜像说明见 [Install.md](../../Install.md)。参与开发请看 [CONTRIBUTING.md](../../CONTRIBUTING.md)。

首次打开后，只需完成与你相关的步骤：

1. 如果只想搜索历史会话，打开 **Session**，点击 **更新索引**。Claude Code、Codex、Gemini CLI、DeepSeek Harness、Pi 和 ZCode 默认启用。
2. 如果还使用其他编码 Agent，在 **设置 → 可选来源** 中开启对应来源，再更新索引。
3. 如果要从 Codex 或 Claude Code 使用 AgentRecall 工具，打开 **MCP** 连接客户端。
4. 如果要使用 AI 找会话、Memory 经验卡或 AI 探索 Skill，在 **网关 → 模型网关** 中导入或添加一个模型服务（无需开启本地网关端口即可直接供 AgentRecall 内置功能使用）。

应用启动后会常驻菜单栏或系统托盘。默认终端、全局快捷键、主题和语言都可以在设置中调整。

## 2. 工作台与灵动岛

工作台从上到下分为三层：

- **用量指标**：所选时段的估算花费、缓存节省、总 Token 用量，以及会话与交互轮次。Token 总量包含子 Agent 自己的模型调用，并另外显示不含缓存读取的用量，同时显示缓存命中率与环比。
- **Agent 健康**：
  - 灵动岛捕获到正在运行的任务时，顶部显示一条实时任务提示，可以切回原应用、查看轨迹或分享到团队。
  - 左侧是 **Agent 观测** 摘要，与顶部时段一致：健康分、模型调用数、轮次失败率、峰值逼近上下文窗口的会话占比，最多三条「值得处理」的问题，以及上下文峰值占用最高的五个会话（附压缩次数和估算花费）。点击会话打开详情，点击问题或 **完整报告** 进入观测页。最近会话请在 Session 页查看，或按 `Cmd+K` / `Ctrl+K` 快捷跳转。
  - 右侧是 **本机 Agent** 和 **共用配置**。本机 Agent 列出本机检测到的编码 Agent，可以单独把某个 Agent 接入或撤出本地模型网关、为它指定模型路由；网关未启动时可以直接启动。尚未添加模型服务时无法接入。共用配置汇总各 Agent 共用的模型与网关、Skills、MCP 和 Memory 经验卡，点击进入对应页面。
- **用量与额度**：
  - 左侧是用量分析，可以切换按模型账单、Harness 观测、活跃热力图和每日用量。
  - 右侧是 Claude Code、Codex、Antigravity 的订阅额度，以及号池中各账号的余额或套餐额度。订阅类账号在一行里上下两条显示 5 小时与每周窗口的剩余比例；Antigravity 只显示 Gemini 组，额度从运行中的 Antigravity 桌面应用读取，应用未打开时该行显示「未运行」。智谱、Kimi Code、MiniMax 的编程套餐账号会显示 5 小时与每周窗口的剩余比例。同一把 API Key 只显示一行；同一服务地址下的不同 Key 查到完全相同的非零钱包余额时，会被视为同一账号合并为一行，列出各 Key 对应的模型，已用金额为这些 Key 之和。

顶部 **灵动岛** 会通过本地模型网关实时推送与系统文件事件监听（macOS FSEvents / Windows 目录变更监听）追踪 DeepSeek Harness Desktop、Claude Code、Codex、Pi 等 Agent 的运行状态，在等待确认、回复完成或出错时以非抢焦点悬浮条提醒；目标桌面应用已处于系统前台时默认自动静默，避免打扰。可在 **设置 → 外观** 或菜单栏/托盘中开关灵动岛、调整提示音、前台防打扰和自动收起时间。

工作台统一统计普通会话和 AgentRecall 会话，不单独筛选来源。用量可以切换今天、7 天、30 天和全部时间。用量分析中的 **每日用量** 以柱状图显示最近 30 天每天的新增与缓存读取 Token。点击趋势图或柱状图中的某一天，会进入 Session 页面并只显示当天的会话；点击日期标签旁的关闭按钮可以取消单日筛选。

用量和最近 Agent 分析会在后台分别加载，等待期间可以继续操作。重新打开工作台时会优先复用仍有效的统计结果。需要立即重新计算时，点击工作台顶部的刷新按钮。

## 3. 搜索、查看和整理 Session

Session 页面用于索引、搜索、查看和整理不同编码 Agent 的历史会话。

本地会话采用[增量索引](../v1/guide.md#2-安装与首次使用)：未变化的文件会跳过，Codex 标题单独更新，内容变化时保留未变化的历史记录。长会话仍需要合并历史内容并计算差异，因此更新耗时也会受到单个会话大小的影响。

### 会话来源

会话列表在来源名称前显示对应图标。Oh My Pi 使用自己的图标，PI-Desktop 沿用 Pi 图标；TClaude 和 TCodex 分别沿用 Claude Code 和 Codex 图标。没有可用图标的来源显示名称首字母。

| 类型 | 包含的来源 |
| --- | --- |
| 默认来源 | Claude Code CLI、Claude Desktop、Codex CLI、Codex Desktop |
| 默认开启的可选来源 | Gemini CLI、DeepSeek Harness、Pi、ZCode |
| 默认关闭的可选来源 | CodeBuddy、WorkBuddy、CodeWiz、TClaude、TCodex、OpenClaw、Hermes、OpenCode、Cursor Agent、Trae、Qoder（含旧版 Qoder IDE 的对话）、Kimi Code、Qwen Code、Antigravity、Antigravity CLI、Oh My Pi、PI-Desktop |
| 扩展环境 | SSH 远程环境、Windows WSL |

Claude Code 和 Codex 始终启用。Gemini CLI、DeepSeek Harness、Pi 和 ZCode 在新安装时默认开启，可以在 **设置 → 可选来源** 中关闭；其他可选来源需要在这里手动开启。已经保存过来源设置的安装保留原来的选择。V1 仍然只默认启用 Claude Code 和 Codex。不同来源支持的 Resume、迁移、删除、同步和用量统计能力不同，页面只会显示当前可执行的操作。

WorkBuddy 首版是只读本地来源，可搜索、查看和导出会话中的消息、工具轨迹、标题及用量信息；暂不支持实时跟踪、Resume、迁移、同步或从 AgentRecall 打开 WorkBuddy。

Oh My Pi（omp）是可选来源，从 `~/.omp/agent/sessions` 索引当前分支的消息、工具轨迹、标题及用量（含标题生成、压缩等附带模型调用），子代理转录挂到发起它的会话下。支持实时运行状态与灵动岛提醒、终端 Resume（`omp --resume <id>`，跳过权限时追加 `--auto-approve`）、与其他 Agent 双向迁移、云端同步与恢复、本地删除（连同会话产物目录），以及 SSH/WSL 环境采集。omp 没有桌面应用，因此不提供"在应用中打开"。限制：不读取 gzip 压缩的子代理转录；不跟随 `PI_CODING_AGENT_DIR`、`--profile`、`--session-dir` 等自定义会话目录；远程环境中的 omp 不显示实时状态；恢复到 SSH/WSL 时子代理会话不写入；已有云端数据库需重新执行 Supabase 初始化 SQL 才接受 omp 上传。

PI-Desktop 是默认关闭的只读可选来源，读取 PI-Desktop 正式版的数据目录：优先使用 `PI_DESKTOP_DATA_DIR`（须为绝对路径），其次是 PI-Desktop 在应用数据目录 `storage-location.json` 中记录的迁移位置，否则为 `~/.pi-desktop`；不读取开发版的 `~/.pi-desktop-dev`。会话目录来自 `pi.sqlite`，正文、思考过程和工具轨迹来自 `sessions/<id>.jsonl`；转录文件缺失时只显示数据库中保存的消息文本和每轮用量。PI-Desktop 从 Claude Code、Codex、OpenCode、Pi 导入的会话不重复索引（请索引原始来源）；已删除和空会话不显示；协作创建的会话挂到发起会话下。会话内嵌的 Task 子代理消息不进入对话正文，但其用量计入该会话。限制：不支持 Resume、迁移、同步、删除、实时状态或"在应用中打开"；不显示附件；不采集 SSH/WSL 环境。

### AgentRecall 发起的历史会话

Runtime、Agent 与 Eval 已移除，应用不再发起新的调用。早期版本中由 Eval、Agent 和配置测试调用的 Runtime 被记录为 AgentRecall 调用，这些记录和 Session 升级后保留。Runtime 曾返回可靠 Session 引用的，由这些调用新建的 Session 可通过 **普通会话**右侧的 **AgentRecall 调用**切换项单独查看，不会挤占普通会话列表；切换项会显示当前搜索条件下的匹配数量。Runtime 没有提供 Session 引用时，AgentRecall 保留调用记录并说明原因，不会根据目录变化、标题、路径或时间猜测归属。

选择 **AgentRecall 调用**后，可以查看全部 AgentRecall Session；点击数量右侧的倒三角，可以从折叠菜单继续按 `workflow`、`eval`、`chat`、`agent`、`skill` 和 `system` 类型筛选。切换到 **全部**会同时显示普通 Session 与 AgentRecall 创建的 Session。Workbench 用量和项目计数可按相同口径切换。收藏、标签、隐藏和批量操作仍按原有规则工作，调用分类不会修改这些状态。

Session 详情会显示关联调用的用途、状态和时间。如果调用没有 Session 引用、Session 仍在等待索引，或业务记录没有可追溯的调用，页面会分别显示原因。

多人 Chat 已移除，应用不再创建房间、发送消息或恢复待处理的聊天任务。升级会保留已有聊天数据及其关联的 Runtime 调用和 Session，历史 `chat` 分类仍可用于筛选；对应 Session 详情中的聊天来源入口不可再打开。

V2 不提供 Workflow。升级时已有 Workflow、运行记录和产物会被删除；由 Workflow 发起的 Session 及其调用记录保留，仍可用历史 `workflow` 分类筛选，详情显示 Workflow 来源但不提供打开入口。

### 搜索和筛选

在 Session 页面按 `Cmd+F`（macOS）或 `Ctrl+F`（Windows）聚焦搜索框，输入关键词后按 Enter。

在任意页面按 `Cmd+K` 或 `Ctrl+K`（也可点击侧栏的搜索按钮）打开快捷跳转：输入关键词筛选最近会话和各个页面，用方向键选择、Enter 打开，Esc 关闭。

还可以用这些条件缩小范围：

- 左侧的环境、项目和项目标签。
- 来源列表。
- 收藏和隐藏视图。
- 顶部的全部、进行中和已结束状态。
- 今天、7 天、30 天或全部时间。
- 最近搜索记录。
- 普通会话、AgentRecall 调用、全部会话及 AgentRecall 调用类型。
- **AI 找会话**，用自然语言描述要寻找的内容。

选中的环境、项目、标签或单日范围会显示在搜索框附近，点击对应条件即可清除。

### 查看完整会话

点击会话行从对话顶部打开详情；点击行内的消息命中可直接跳到对应消息。详情显示消息、Markdown、代码块、工具调用、附件、会话状态和来源信息。

在详情页可以：

- 只看全部、用户或助手消息。
- 显示或隐藏工具调用。
- 查看命中关键词附近的上下文。
- 查看关联的主会话和子 Agent 会话。

在详情页按 `Cmd+F` 或 `Ctrl+F` 会打开会话内查找。Enter 跳到下一个匹配，Shift+Enter 返回上一个，Esc 关闭查找。

### 整理、继续和导出

可以重命名会话、添加标签或收藏。隐藏会话位于右键菜单，隐藏后可以从左侧 **隐藏**视图中找回。

根据会话来源，详情页还会提供：

- **Resume**：使用设置中的默认终端继续原会话。
- **复制命令**：复制 Resume 命令后手动运行。
- **迁移到**：为支持的目标编码 Agent 创建一个新会话，不覆盖原会话。
- **导出 MD / JSON / 纯文本**：保存会话内容；JSON 的具体结构取决于原始会话来源。
- **保存到远程**：把当前会话上传到自己的 Supabase 项目。
- **删除**：删除选中的会话或缓存；具体影响会在确认窗口中说明。

模型请求 JSON 可能包含完整提示词、工具参数和回复，请保存在可信目录中。

SSH 环境中的 Claude Code 和 Codex 会话可以在同一台远程主机上互相迁移。迁移完成后，AgentRecall 会打开一个新终端，重新连接原 SSH 主机并自动 Resume 新会话。

本地 ZCode 会话支持迁移到 Claude Code、Codex 等 Agent，也可将其他 Agent 的会话迁入 ZCode。操作入口、初始化要求、子代理行为和迁移范围见 [ZCode 迁移说明](../v1/guide.md#迁移会话)。迁入 ZCode 后重启 ZCode，在任务列表中继续。

### SSH、WSL 和跨设备同步

SSH 环境同步完成后，可直接在全局搜索中查找出现在用户或助手正文里的词，包括“卸载”这样的两字词。已同步的文字在主机离线时仍可搜索。历史会话在首次同步时补齐，后续追加的消息增量传输。查看完整工具轨迹可能需要重新连接主机。

Codex 压缩后的历史日志也支持搜索和分页。使用较旧 Python 的主机需要能使用 `zstd`、`libzstd` 或 Python 的 `zstandard` 模块。在设置中的会话来源里分别开启 **Antigravity** 和 **Antigravity CLI**，再同步 SSH 主机，即可按各自来源查看会话。

在 **设置 → 连接** 中添加 SSH 主机；Windows 用户还可以添加 WSL 发行版。连接成功后，对应环境和项目会显示在 Session 左侧。SSH 中的 Claude Code 和 Codex 会话支持在原主机上互相迁移；WSL 中的 Claude Code、Codex、TClaude、TCodex 和 CodeBuddy 支持搜索、详情、Resume、手动云备份，以及选择本地或 WSL 目标创建会话副本。迁移到 WSL 时必须输入 Linux 项目目录或明确选择无项目路径，CodeWiz 共享数据库暂不作为 WSL/SSH 目标。

点击 Session 右上角的云朵按钮打开远程会话：

1. 在 **设置 → 远程同步** 中填写自己的 Supabase 项目信息并完成首次配置。
2. 手动上传会话，或为 Claude Code、Codex 安装自动同步 Hook。
3. 在另一台设备使用相同配置，搜索、查看并恢复云端会话。

本地和云端都发生变化时会显示内容冲突。可以选择用本地版本更新云端，也可以把云端版本恢复成新的本地副本。删除云端副本不会删除本地会话。

## 4. 通过 MCP Gateway 使用工具

MCP 页面右上角在两个视图之间切换：**工具源** 管理 AgentRecall Gateway 开放的工具；**Agent 与团队** 列出各个 Agent 自己配置的 MCP 服务和团队 MCP（见下文）。AgentRecall 为 Codex 和 Claude Code 各维护一个名为 `agent-recall` 的 Gateway 配置。AgentRecall 需要保持运行，Gateway 才能访问页面中已启用的工具。

点击页面右上角的 **连接客户端**，可以在弹窗中查看 Codex、Claude Code 的检测状态、配置文件路径，并单独连接或断开。连接即表示信任 AgentRecall Gateway：Codex 和 Claude Code 调用它开放的工具时不会重复请求批准；断开时会同时移除 Gateway 和这项信任。应用启动时会修复已启用且已检测到的客户端配置；手动断开后不会在下次启动时自动重连。修改连接后需重启对应客户端。

### 两层工具入口

Gateway 对外固定开放七个工具：

- `list_skills`、`get_skill`、`search_sessions`、`get_session` 是高频直接工具。
- `search_tools` 返回紧凑、可分页的工具列表，也可以用 `sourceId` 只查看一个工具源；它不做语义匹配。
- `get_tool` 根据稳定的 `toolRef` 返回完整说明和输入 Schema。
- `call_tool` 根据同一个 `toolRef` 调用已启用的实际工具。

四个直接工具和三个 Gateway 工具不会重复出现在通用索引中。

### 管理工具源

点击 **新建 MCP Server** 可以添加 STDIO 或 HTTP 工具源。保存新连接或修改连接配置时，AgentRecall 会自动读取并保存工具目录；也可以随时手动测试。刷新失败时保留上一次成功目录，同时显示本次错误。

页面中的工具源开关和单个工具开关是 Gateway 的开放边界：关闭后配置仍保留，但外部客户端无法再通过索引或直接工具调用它。内置 Session、Skill 工具源与自定义工具源都在同一页面管理。

### 查看 Agent 与团队的 MCP

**Agent 与团队** 视图读取 Claude Code、Codex、Gemini CLI、Qwen Code、OpenCode、Cursor 和 ZCode 的用户级配置，以及有会话记录的本机项目里的 `.mcp.json`、`.codex/config.toml` 等项目配置；同一个服务在多处配置时只列一次，详情里列出所有配置位置。页面只读：点 **用编辑器打开** 修改配置文件。环境变量和请求头只显示名称，疑似密钥的参数值显示为 `[redacted]`。团队 MCP 也列在这里，可以 **加为工具源**，编辑请到团队空间。

## 5. Memory 经验卡

Memory 页从会话中提炼「以后遇到同类问题值得知道的做法」，按项目保存成经验卡。卡片只记录从代码和文档里读不到的内容：根因、试过无效的做法、环境问题和你做过的决定。Agent 通过 MCP 的 `search_sessions` 搜索时，会先看到匹配的卡片，再看到会话；Agent 连接时也会收到提示，在排查报错或改动代码前先搜索。规则详见 [Memory 规格](../spec/memory.md)。

### 开启提炼

1. 打开 **Memory** 页。顶部的模型按钮显示「设置模型」时点击它，在 **网关 → 模型网关** 中导入或添加一个模型服务（也可在步骤 2 为「AgentRecall 内置功能」单独指定模型）。提炼会消耗所选模型服务的 API 用量，不占用 Codex、Claude Code 的订阅额度。
2. 打开顶部的 **提炼** 开关。

提炼默认关闭，只处理开启之后完成的轮次。桌面应用每次刷新索引后，最多处理 3 个内容已稳定的会话；应用未运行时不提炼。发送给模型的内容会先替换常见的密钥格式，包括 JSON 和 YAML 配置中带引号的 Key。

顶部下方一行显示提炼状态、今日与累计处理的会话数和 Token 用量；模型没有返回用量时显示为「未知」。处理失败的会话会自动退避重试，连续失败后停止，展开「N 个会话处理失败」可以单独或全部重试。

### 查看卡片

卡片按项目分组列在左侧，选中后右侧显示做法、试过无效的做法和来源。卡片由提炼维护，页面不提供编辑；不需要的卡片可以删除。点击某个来源会打开对应会话并定位到该轮次。每个来源显示轮次和日期；后来的会话证实卡片仍然成立时，只追加一条新的来源，卡片内容不变，日期可用来判断结论是否过时。新的做法取代旧卡片后，旧卡片默认隐藏，在 **更多** 菜单中选择 **显示已被取代的卡片** 可以查看。来源会话全部从索引中移除后，卡片也会删除。

确认有用的卡片可以点详情右上角的 **提升为 Skill**：详情中会打开 Skill 草稿，可修改标识、说明和内容，确认后加入 Skill 库，之后可以从 **团队 Skill** 分享给团队。

### 旧记忆数据

早期版本的目录 Memory 已移除。应用启动时会自动移除早期版本为 Claude Code、Codex 和 OpenCode 写入的记忆 Hook，只删除 AgentRecall 自己写入的条目。

早期版本下载的运行组件、向量模型和记忆内容不会自动删除。存在这些数据时，**设置 → AI** 会显示 **旧记忆数据** 及其占用空间；点击 **删除** 并确认后才会永久删除。删除失败时可以再次尝试。

## 6. 指令

**指令** 页列出这台机器上 Agent 会读取的所有指令文件：各 Agent 的用户级指令（例如 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`）、有会话的项目根目录里的 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、Cursor 规则等，以及已连接团队的共享指令。

1. 左侧按「Agent 用户级」、项目和团队分组，顶部可以按文件名、Agent 或项目搜索。
2. 选中一项，右侧显示路径、读取它的 Agent、大小、修改时间和正文预览。
3. 要修改时点 **用编辑器打开**，或 **在文件夹中显示**。团队指令点 **去团队空间编辑**。

AgentRecall 不修改这些文件。早期版本写入的 `<!-- agentrecall:library begin -->` 区块不再维护，会作为普通文本显示，需要时用编辑器删掉。规则详见 [指令规格](../spec/instructions.md)。

## 7. 管理 Skills

Skills 页把找到的所有 Skill 列成一份清单：AgentRecall 的 **Skill 库**、**只在 Agent 中**（各个 Agent 目录里、还没加入库的 Skill）、团队和云端。同名 Skill 只列一次，说明行写出它还出现在哪些地方。顶部可以搜索名称、说明或位置；**重新查找** 会重新扫描本机 Agent 目录。

### 把 Skill 加入 Skill 库

- 选中「只在 Agent 中」或团队里的 Skill，点 **加入 Skill 库**。
- 点击 **发现 Skill**，浏览 skills.sh 榜单、按关键词搜索，或描述需求让 AI 匹配公共 Skill。

加入 Skill 库不会自动安装到任何编码 Agent。

### 选择安装目标

选中 Skill 库里的 Skill，点击 **安装到 Agent…**，选择 Codex、Claude Code、CodeBuddy、Qoder、Trae 或 Pi。

这里的安装目标是本机编码 Agent。除了 Codex 私有目录外，还可以选择 **Codex shared (`~/.agents/skills`)**，适合让多个 Codex 工作区共用同一份 Skill；Windows 下对应用户目录中的 `.agents\skills`。如果目标目录已有同名内容，页面会显示冲突，普通安装不会覆盖；只有对该目标明确选择 **强制安装**后，保存时才会替换已有内容。

### 查看 Skill 表现

Skills 页的 **表现** 视图根据已索引的会话统计每个 Skill 的触发次数和最近触发，标出已安装但从未使用的 Skill，并对比触发轮次的 Token、耗时和错误占比与全库中位数。点击最近触发可以打开对应会话。安装使用统计 Hook 后记录更完整；未安装时页面会提示安装，已索引会话中的触发仍会显示。

### 跨设备同步 Skill

在 **设置 → Skills** 中配置自己的 Supabase 项目并启用同步后，可以：

- 上传符合条件的 Skill 库中的 Skill。
- 保存多个云端版本。
- 比较本地与云端文件差异。
- 在另一台设备把云端 Skill 加入 Skill 库。
- 恢复指定历史版本。

只在云端的 Skill 列在「云端」分组，选中后可以直接预览任意版本，再加入 Skill 库，不需要先找到一个同名的本地 Skill。

系统、项目或插件管理的 Skill 不一定支持上传。AI 探索公共 Skill 时，由 **网关** 中为「AgentRecall 内置功能」分配的模型（默认跟随网关主模型）理解需求并挑选结果。

## 8. 网关、同步与常用设置

### 网关

侧栏 **网关** 页面统一管理本机模型服务，同时驱动外部编码 Agent 与 AgentRecall 自己的内置 AI 功能：

- **步骤 1 · 模型服务（上游 API）**：支持一键从本机已配置的 Agent / CC Switch 导入模型与密钥，或手动添加 DeepSeek、Anthropic、OpenAI、Moonshot、OpenRouter、Ollama 等 OpenAI Chat / OpenAI Responses / Anthropic Messages 服务，并配置默认主模型、429/5xx 故障自动切换与一键连通性测试。
- **步骤 2 · 分配模型与接入**：
  - **AgentRecall 内置功能**：Memory 经验卡、AI 找会话、长会话压缩与 AI Skill 探索自动复用步骤 1 的模型服务（可单独指定模型，且无需开启本地网关端口）。
  - **外部编码 Agent 一键接入与还原**：开启本地网关后监听 `127.0.0.1:4325`（端口可配）并支持 3×3 协议互转；支持检测并为 Claude Code、Codex、DeepSeek Harness、Pi、OpenCode 一键写入网关配置，写入前自动备份原配置，点击 **还原** 即可无损恢复。
- **请求日志与灵动岛联动**：实时记录经过网关的请求状态、TTFT、总耗时与 Token 用量，并即时驱动灵动岛状态更新。

### 远程同步

会话同步与 Skill 同步分别在 **设置 → 远程同步**和**设置 → Skills**中配置，都使用你自己的 Supabase 项目。

- 会话同步支持手动上传、Claude Code / Codex Hook、附件同步、云端查看和恢复。
- Skill 同步保存 Skill 库中 Skill 的云端版本。
- Rules 和 Memories 同步使用 Skill 同步区域配置的 Supabase 项目，可按需分别开启。

这些同步功能默认关闭。关闭同步不会自动删除已经保存的云端数据。

### 常用设置

- **默认终端**：选择 Resume 使用的终端。
- **全局快捷键**：修改系统级打开窗口快捷键，并查看应用内快捷键。
- **连接**：添加和诊断 SSH、WSL 环境。
- **可选来源**：开启或关闭 Claude Code、Codex 之外的会话来源。
- **剩余额度**：隐藏不使用的 Claude Code、Codex 或 Antigravity 额度。
- **AI**：设置迁移压缩和会话检索 MCP，并删除早期版本留下的旧记忆数据。
- **Skills**：查看 AI 探索使用的模型，并配置 Skills、Rules 和 Memories 同步。
- **外观**：切换主题、语言、macOS Dock 显示方式，以及配置灵动岛开关、提示音、前台防打扰、自动收起时间和测试提醒。

v2 仍是预览版。执行 `agent-recall-v2 --update`，或在 **设置 → 关于** 中检查并安装更新。

## 本地与团队范围

V2 各功能页顶部区分「本地 / 团队」。默认关闭的团队功能在「设置 → 团队」中启用，并连接资产仓库；进入「团队」范围后先选团队、再选项目，在项目的 Skills 页手动同步、预览并安装 Skill 和工作配置。其他页面的团队能力尚未开放。开关、项目归属及版本管理与独立 CLI 共用；不会自动上传 Session。配置、确认与失败恢复见[团队工作区指南](team-workspace.md)。

## 界面与窗口宽度

V2 的浅色和深色界面使用中性底色，浅色主内容保持白底、侧栏与卡片使用轻底色，并以少量蓝紫色标识主操作、当前选择和焦点；状态和 Agent 来源仍保留各自的语义颜色。主导航是一列图标栏，图标下方显示名称：Skills、MCP、指令和 Memory 合并为 **资产库**，进入后由页面顶部的分区切换栏切换，再次点击会回到上次打开的分区；Agent 观测、网关状态、实时会话数、主题和更新提示保留在图标栏中。按钮保留名称提示和键盘可访问标签。暖色主题继续保留。在 macOS 上，窗口框架和图标栏使用半透明的系统侧栏材质，页面卡片保持不透明；窗口材质、标题栏和系统菜单跟随应用内选择的主题，而不只是系统外观。
