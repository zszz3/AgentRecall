# 服务商配置

范围：Provider 页面。本模块不改变会话索引与 Resume。

## 使用流程

服务商页左侧是列表、右侧是选中项的详情：「AgentRecall 自己使用」分组列出 AgentRecall 模型和 AI 摘要与搜索，Codex、Claude Code 分组列出官方账号入口和已保存的配置，分组说明显示客户端当前读到的配置。顶部「添加服务商」选择 Codex 或 Claude Code 后在右侧新建；服务模板只填充字段，不代表启用。配置目录和协议放在可展开区域，连接测试仍是用户主动操作。Codex、Claude Code 和摘要表单使用统一的控件高度、圆角、背景与键盘焦点样式，密钥显示按钮嵌入输入框；表单在窄窗口下改为单列。

保存仅保存到 AgentRecall。启用才写入对应客户端配置，写入完成后显示“已写入”，并提示在客户端新建会话。此状态不是对已有运行中会话的路由保证。页面单独读取客户端当前配置；不能用已保存记录推断当前生效状态。

删除须二次确认，只删除应用中的配置，保留客户端当前配置。没有密钥的自定义配置可以保存草稿，但启用和连接测试前须填写密钥，避免误用另一套同名配置的密钥。

AI 摘要与搜索使用独立入口，保留原有来源选择。可复制已保存的 Codex 兼容 API 配置到摘要草稿，保存摘要设置后生效；这是一份独立副本，不会自动跟随服务商编辑。Claude CLI 摘要仍按原有客户端配置目录运行。

## AgentRecall 模型

列表中的 **AgentRecall 模型** 在右侧打开，设置 AgentRecall 自己调用的模型。[经验卡提炼](memory.md)和 [AI Skill 探索](skills.md)使用它；AI 找会话和迁移压缩仍使用「AI 摘要与搜索」。Memory 页和设置中的 Skills 分区可以直接跳到这里。决策见 [ADR 0024](../adr/0024-agentrecall-model.md)。

- 服务商列表来自 [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai) 的内置目录，只列出凭一个 API Key 即可调用、且有对话模型的服务商；需要云账号凭据、资源地址或登录流程的服务商（如 Amazon Bedrock、Azure、Google Vertex、GitHub Copilot）不提供。目录之外的接口选「自定义接口」，填写地址、模型 ID 和接口格式（OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages）。
- API Key 按服务商保存在主进程的服务商密钥表中，设置文件只保存服务商、模型、自定义地址和接口格式。renderer 只能查询某个服务商是否已有 Key，不能读回 Key。所有自定义接口共用一个 Key：修改接口地址后留空 Key，已保存的 Key 会发给新地址。
- **测试** 和 **保存** 前，目录中的服务商必须填写 Key、选择了导入项或已保存 Key，自定义接口可以不填。
- **测试** 使用填写的 Key；未填写时使用所选导入项的 Key，再其次使用已保存的 Key。测试发送一句固定提示，30 秒内没有回答即失败，不保存任何内容。
- **保存** 先保存 Key，再保存设置；设置写入的结果显示在页面底部的设置状态中。

### 从其他 Agent 导入

页面打开时，主进程读取本机其他 Agent 已经在用的模型服务，供 **从 Agent 导入** 选择：

| Agent | 读取内容 |
| --- | --- |
| ZCode | `~/.zcode/v2/provider_config.json` 中启用的服务商；使用内置模板的服务商从 ZCode 缓存的模板补全地址和接口格式。被关闭的模型不导入。 |
| DeepSeek Harness | `$DSH_HOME`（默认 `~/.dsh`）下各配置档的 `cordis.patch.yml` 中的 DeepSeek 和 pi-ai 服务商；Key 先取 `.credentials.yaml`，再取环境变量。 |
| Codex | `config.toml` 当前使用的服务商和模型；Key 取自配置、环境变量、`auth.json` 或 `.env`，不借用其他服务商的 Key。 |
| Claude Code | `settings.json` 和环境变量中的地址、Key 和模型。 |
| CC Switch | `~/.cc-switch/cc-switch.db` 中各应用的服务商：Claude 和 Claude Desktop 的 `env`，Codex 的 `auth` 与 `config`，Gemini 不带自定义地址的 `GEMINI_API_KEY`，以及 OpenCode、OpenClaw、Pi、Hermes 等带地址和 Key 的条目。以 `{env:…}`、`${…}` 或 `!` 开头的 Key 是引用，不导入。 |
| Pi | `$PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）下的 `models.json` 和 `auth.json`；Key 可以是原文或环境变量名，`!` 开头的命令不运行。没有地址、编号又是目录中服务商的条目归到该服务商。 |
| OpenCode | `$XDG_DATA_HOME/opencode/auth.json`（默认 `~/.local/share/opencode`，Windows 相同）中 `opencode auth login` 保存的 Key。文件只记 Key 不记地址，所以只导入地址与目录中服务商一致的编号，例如 `deepseek`、`openai`、`anthropic`。 |

- 只读这些文件，不写入、不运行 Key 命令、不解密加密存储。登录账号、Key 命令或其他接口格式的服务不导入；需要额外请求头或查询参数的服务也不导入，并在页面上说明原因，因为调用不会发送它们。指向 magpie 本机网关（`127.0.0.1:3425`）的条目不导入，因为它的 Key 只对网关有效。PI-Desktop 的 Key 加密保存，暂不导入。
- 地址主机和 Key 都相同的服务合并为一项，列出来源 Agent；同一服务里相同的接口和模型只出现一次。目录中的服务商能提供的模型改用该服务商；同一模型有多个自定义接口时，选项标出接口格式，必要时标出路径。
- 选择导入项会填入服务商、模型和接口。Key 留在主进程，renderer 只拿到服务的编号、名称、主机、来源和可选模型；编号每次启动重新生成，不能用来推断 Key。
- **保存** 把导入的 Key 复制到 AgentRecall 的密钥表，之后其他 Agent 修改或删除 Key 不影响 AgentRecall。导入的 Key 只发给该服务的接口：改了地址或接口格式，或手动选择服务商后，需要重新选择导入项或填写 Key。
- 某个 Agent 的配置无法读取或解析时，页面显示原因，其他 Agent 的结果照常列出。
- ZCode 的 Anthropic 地址去掉末尾 `/v1`，因为调用时会追加 `/v1/messages`。Claude Code 的 `ANTHROPIC_AUTH_TOKEN` 也作为 Key 导入，但调用以 `x-api-key` 请求头发送 Key；只接受 `Authorization` 请求头的网关会在测试时失败。

调用规则：

- 每次调用只发送一条用户消息，5 分钟内没有回答即失败。调用不启动编码 Agent，不产生 Agent 会话，也不写入 Runtime 调用记录。
- 模型报错、回答被输出上限截断或为空时调用失败，错误带上服务商返回的原因。
- 返回的 Token 用量中，输入包含命中缓存的部分；服务商没有返回用量时记为未知，不按零计算。
- 每次调用最多请求 32,768 个输出 Token，且不超过目录中该模型的上限；自定义接口按 8,192 个计算。自定义的 OpenAI Chat Completions 接口用 `max_tokens` 限制输出且不发送 `store`，以兼容常见网关。
- 未设置模型、服务商不受支持或缺少 Key 时，调用方停止并提示到这里设置，不改用其他模型或 Runtime。

旧版本设置中的「AI Skill 探索使用的 Runtime」和「经验卡提炼使用的 Runtime」在加载时忽略，下次保存时不再写出。Runtime 渠道不能对应到 API Key，所以不迁移，需要重新设置。

## 观测中的模型检测

**范围与证据。** 检测独立于 Agent 健康报告。只列出过去 7×24 小时内有本机成功证据、且当前仍能解析到对应账号的「渠道 + 模型」。按协议、地址和凭据区分中转账号，不按显示名合并。经 magpie 的调用按 magpie 自己的请求日志归到实际中转站和 Key，检测直连该中转站；其他本机代理（例如 CC Switch 代理）按代理本身作为一个渠道列出，结果反映代理当前的转发。AgentRecall 自己的网关 Key 不参加。相同账号和模型跨来源去重，优先显示网关名、已保存配置名，再用导入名。禁用项、已知无余额或鉴权失败的渠道不参加。余额只参考近期缓存，列表不发起网络请求。配置时间、默认模型、来源级用量和历史报告都不能证明活跃。

- 本地网关记录实际成功的上游路由，包括备用命中；内置模型调用、摘要与 AI 助手记录可归属的成功调用。测试连接和本功能的检测不会刷新活跃时间。
- [导入读取器](../../apps/main-2.0/src/core/agent-model-imports.ts)只读 CC Switch 的成功请求日志（包括其代理日志和从各 Agent 会话导入的记录）、ZCode 的已完成模型用量，以及 magpie `~/.config/magpie/usage.jsonl` 末尾 16 MiB 内的成功调用。按各自服务商编号及模型核对当前配置；magpie 记录还要求日志中的 Key 指纹与 `providers.json` 当前 Key 一致，换 Key 前的调用不计入。DeepSeek Harness 读取近 7 天有写入的会话日志，按每条回复自带的服务商编号归属；多个 profile 对同一编号的设置不一致时不归属。缺少关键列或服务商编号对不上当前配置时不回填。没有原始凭据版本的外部日志无法识别所有历史换号情况。
- PI-Desktop 只读 `pi.sqlite` 中有输出的模型调用和渠道的名称、地址、协议；它的密钥加密保存，不读取也不解密。检测改用网关、已保存配置或其他 Agent 中协议和地址都相同的 Key（忽略末尾的 `/v1`），界面标明 Key 的来源。同一地址对应多个 Key，或 PI-Desktop 有多个渠道使用同一地址时，还要求名称相同。仍不能唯一确定的渠道列为测不了，并说明原因。借用的 Key 可能与 PI-Desktop 自己的不同。
- Antigravity 从已索引的桌面版和命令行会话取得近期模型，经 `agy` 检测；本机没有 `agy` 时列为测不了。登录信息在系统钥匙串，因此 `agy` 使用用户的真实主目录，在临时工作目录中以 `strict` 权限运行，需要授权的工具一律拒绝，被拒后没有回答的题计为请求失败。`agy` 会把每次提问存为对话，[运行器](../../apps/main-2.0/src/main/services/diagnostic-subscriptions.ts)在每次请求结束、失败或取消后按编号删除自己创建的那一个及其记录目录；会话索引另外跳过来自检测工作目录的对话。`agy` 不提供的模型在首次请求后停止，结果为不支持。
- [订阅读取器](../../apps/main-2.0/src/main/services/diagnostic-subscriptions.ts)仅支持文件授权。Codex 最多读取近 8 个日期目录内最近 64 份本地 rollout 的前 256 KiB，要求创建账号匹配、官方渠道、首轮有输出用量且已完成。续聊、分叉和缺失归属的旧记录不推断。默认 CLI 的内置调用还要求调用前后身份一致，排除已知路由覆盖。Codex 需明确指定模型；Claude Code 需唯一成功返回的模型，OAuth 令牌更新后需重新建立证据。

**操作与生命周期。** 只有主窗口的主框架能通过[检测接口](../../apps/main-2.0/src/shared/ipc/model-diagnostics.ts)提交已确认的目标编号，每批至多 32 个且不重复。主进程校验名单，逐个模型执行，切换目标时重新解析；不接受任意 URL、密钥、命令或试题。中转请求直连选中上游，支持 Chat Completions、Responses、Anthropic Messages，不跟随重定向、不换站，响应体上限 1 MiB。Codex 和 Claude Code 订阅使用临时目录、隔离环境和无会话持久化的本机 CLI。每个模型约 33 次请求，Anthropic 中转查出附加提示词时再加 1 次；同一模型内最多 4 个并发；身份题单次超时 120 秒，能力题 300 秒。429、5xx 和网络错误重试两次，等待可取消；401、402、403 后停止同账号剩余请求。离开、重载、关闭、取消和退出会中止运行，只有已完成的报告保留。

**判定。** 检测采用 vendored 的 [ccfingerprint](../../apps/main-2.0/src/core/ccfingerprint/upstream-manifest.json)（MIT），由 [model-fingerprint.ts](../../apps/main-2.0/src/core/model-fingerprint.ts) 编排，题目和评分都在本地完成，不执行模型生成的代码。每个模型先跑身份快测（自报身份、按月份的知识事件、确定性能力题和 3 个 canary），再跑能力快测（12 道按种子生成的分级推理题，外加 1 次约 8k token 的首中尾召回）。同批共享能力题种子。身份结论综合知识截止与请求型号是否相符、编造答案、返回的 `model` 字段、相同请求的输入 token 数是否漂移、响应 id 格式和 `<think>` 标签，给出 0–100 可信度。能力结论按难度给出正确率和总分，并检查上下文丢失、附加提示词和推理 token。Anthropic 中转的每个请求都多计输入 token 时，再问一次模型收到的系统提示词；开头是官方 Claude Code 身份声明时，报告为请求带有官方 Claude Code 系统提示词（经 Claude Code 订阅转发），只作备注，不拉低能力结论。两者取较差者显示为未发现异常、存疑或疑似掉包或降智；请求大量失败时为无法判断。订阅 CLI 不提供用量数据，不做 token 类检查。没有官方基准，同系列降级和量化不一定能发现；型号未被数据集收录时知识截止判断较弱。

**归属与验证。** [主进程服务](../../apps/main-2.0/src/main/services/model-diagnostics-service.ts)使用本机 `model-diagnostics.json`，活跃记录最多 512 组，按七天窗口过滤并在记录成功时清理，报告最多 128 份。仅保存带盐摘要标识、渠道显示信息、模型名、时间、种子、数据集版本、请求与失败计数、错误类别、等级、分数和检测结论文字，不保存提示、回答、凭据、地址或原始错误；返回的型号含有当前 Key 时丢弃。参见 [ADR 0037](../adr/0037-local-model-diagnostics.md)、[服务测试](../../apps/main-2.0/src/main/services/model-diagnostics-service.test.ts)、[订阅测试](../../apps/main-2.0/src/main/services/diagnostic-subscriptions.test.ts)、[窗口权限测试](../../apps/main-2.0/src/main/ipc/model-diagnostics.test.ts)与[观测交互测试](../../apps/main-2.0/src/renderer/src/features/observability/agent-observability-page.test.tsx)。

## 数据、接口与兼容

主进程 [ProviderService](../../apps/main-2.0/src/main/services/provider-service.ts) 拥有配置库；renderer 只通过[类型化 IPC](../../apps/main-2.0/src/shared/ipc/providers.ts)列举、读取、保存、删除。列表不携带密钥；编辑或启用单条记录时读取该条凭据。

AgentRecall 模型由主进程 [AgentModelService](../../apps/main-2.0/src/main/services/agent-model-service.ts) 调用，模型解析和请求在 [agent-model.ts](../../apps/main-2.0/src/core/agent-model.ts)，读取其他 Agent 在 [agent-model-imports.ts](../../apps/main-2.0/src/core/agent-model-imports.ts)，设置结构在 [agent-model-config.ts](../../apps/main-2.0/src/core/agent-model-config.ts)。renderer 通过[类型化 IPC](../../apps/main-2.0/src/shared/ipc/agent-model.ts)列出服务商和导入项、查询和保存 Key、测试连接。

`providerLibrary` 使用显式版本 1，最多 100 项，记录 UUID、名称、客户端类型、完整配置和凭据引用。凭据保存在既有主进程密钥存储，普通设置中不保存密钥。保存每个修订使用独立凭据引用，元数据写入失败时旧修订仍可读；写入串行化，避免并发保存丢失项目。退出时停止接受配置库操作，等待队列结束后再关闭数据库。通用设置读取和写入排除此库，避免过期设置快照覆盖新记录。不支持的版本或损坏记录报错，不清空重建。

首次读取将原有两套非空自定义配置导入一次，不更改客户端和旧设置。初始化标记保留，因此删除所有项目后不会再次导入。选择服务模板不会自动加载其他同名服务的凭据。设计理由见 [ADR 0009](../adr/0009-named-provider-configurations.md)。

## 失败与验证

保存失败保留编辑草稿；启用失败保留错误和重试入口，不提前展示成功。客户端文件写入与应用设置保存仍属两个步骤；后一步失败不表示客户端文件未写入，需查看当前配置并修复保存错误。

验证入口：[服务与 IPC 测试](../../apps/main-2.0/src/main/services/provider-service.test.ts)、[模型调用测试](../../apps/main-2.0/src/core/agent-model.test.ts)、[导入测试](../../apps/main-2.0/src/core/agent-model-imports.test.ts)、[模型服务测试](../../apps/main-2.0/src/main/services/agent-model-service.test.ts)。测试使用合成配置与隔离环境，导入测试只读取临时目录中的合成 Agent 配置，模型调用测试只连接本机临时端口；不使用开发者真实凭据发起请求。
