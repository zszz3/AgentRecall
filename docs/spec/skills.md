# Skill 库、安装与 Skill 页

范围：统一桌面端管理的 Skill 库、本机多 Agent 分发、团队浏览与可选个人云端同步（架构决策见 [ADR 0028](../adr/0028-streamlined-team-space-and-skills.md)）。团队目录内的 Git Pull/Push 另见 [团队资产](team-assets.md)。

## 四个不同的副本

| 位置 | 含义 | 发生变化的动作 |
| --- | --- | --- |
| 本机发现的 Skill | 用户、项目、插件或系统已有内容 | 来源工具或用户维护 |
| Skill 库 | AgentRecall 管理的源副本及来源信息 | 导入、新建、编辑、删除 |
| 编码客户端安装目标 | 客户端可发现的安装入口（支持 Codex、`codex-shared`、Claude Code、Antigravity、DeepSeek Harness、ZCode、Cursor、CodeBuddy、Qoder、Trae、Pi，定义见 [agent-skill-registry.ts](../../apps/main-2.0/src/core/agent-skill-registry.ts)） | 明确切换目标开关或授权覆盖 |
| 个人云端版本 | Supabase 中的版本化副本（默认收起，仅在已配置或从更多操作开启时显示） | 明确上传、恢复或加入库 |

「加入 Skill 库」不自动安装到其他编码客户端，「安装到 Agent」不等同于分享给团队。

## Skill 页

左边是 Skill 名单，右边是选中的一个。名单只有名字和近 90 天的触发次数，分区一次展开一个，搜索时跨所有分区：

| 分区 | 内容 |
| --- | --- |
| 用过的 | 近 90 天触发过的本机 Skill 和项目 Skill，次数多的在前 |
| 没用过 | 全局可用但近 90 天没触发过的，包括系统和插件自带的 |
| 项目自带 | 按项目列出所有项目 Skill；同一个 Skill 在多个项目里时，打开和删除都针对所选项目的那一份 |
| 团队、只在云端 | 接入团队或配置个人云端后出现 |

同名 Skill（不区分大小写，按名称、目录名和库标识匹配）合并成一条，库里的副本优先。右边依次是：

- **装在哪**：每个能用它的 Agent 一个标签，点开可以在文件夹中显示，由 AgentRecall 安装的还可以移除。「装到其他 Agent」只列本机已有、并且不会让任何 Agent 得到第二份的目录。
- **触发分布**：近 90 天每天的触发次数。
- **触发记录**：按天列出时间、Agent、会话、当时的提问和项目；点一行打开会话并定位到触发的那一步。子代理的提示词由 Agent 编写，不当作用户提问显示。
- **内容**：`SKILL.md` 和附属文件；库里的 Skill 可以直接编辑。

「+」里有从 skills.sh 查找、从本地目录导入、新建和重新查找。实现见 [skills-page.tsx](../../apps/main-2.0/src/renderer/src/features/skills/skills-page.tsx)，合并与安装位置的规则在 [skill-entries.ts](../../apps/main-2.0/src/renderer/src/features/skills/skill-entries.ts)。

**无感纳管**：把还没入库的 Skill 装到别的 Agent 时，先复制进库并核对内容，再把原目录换成指向库的链接。原来就是链接或单个文件的 Skill 保持原样。

## 触发记录从哪里来

触发直接从已索引的会话步骤里查，不另外扫描会话文件，也不需要安装 Hook；早期版本写进 Claude Code 设置的统计 Hook 在启动时移除。规则在 [skill-triggers.ts](../../apps/main-2.0/src/core/skill-triggers.ts)：

- 有 Skill 工具的 Agent（Claude Code、PI-Desktop、DeepSeek Harness、ZCode 等）：每次成功调用算一次。它们读 `SKILL.md` 只算处理文件。
- 没有 Skill 工具的 Agent（Codex、Antigravity、Cursor、OpenClaw、Pi、Oh My Pi）：读一次 `SKILL.md` 算一次；命令行只认单纯显示该文件的命令。
- Codex 里用 `$名称` 触发的 Skill 按它插入的消息识别。
- DeepSeek Harness 创建子代理时会把父会话的记录复制过去，同一次调用只算一次，归父会话。

## 各 Agent 的 Skill 目录

除了自己的目录，Codex、Antigravity、DeepSeek Harness 和 PI-Desktop 还读共用的 `~/.agents/skills`，其中 DeepSeek Harness 和 PI-Desktop 也认放在那里的单个 `.md` 文件。Antigravity 自己的目录是 `~/.gemini/config/skills`；它会沿项目的上级目录查找 `.agents/skills`，所以用户主目录下的项目都能用到共用目录。目录里的符号链接会跟随，但不会继续往链接内部查找。

「重新查找」刷新 Skill 库、强制重新扫描本机 Agent 目录并重读团队目录；打开页面默认读取缓存的本机扫描结果，不会每次重扫。团队 Skill 的新增和发布流程另见 [团队资产](team-assets.md)。

## 数据模型

[ManagedSkill](../../apps/main-2.0/src/core/managed-skill-library.ts)包含 managedId、origin、categoryId 和 installations。origin 区分 local、skills-sh、remote、builtin；每个安装目标有 path 和 installed/not-installed/conflict 状态。

管理元数据目前使用 schemaVersion 1。Skill 内容不只有 SKILL.md，还可能有脚本与附件；导入、更新和同步必须保留必要文件内容，不能只复制首页后报告完成。

## 导入与发现

本地候选由 [skill-manager](../../apps/main-2.0/src/core/skill-manager.ts)按受支持来源发现。系统/项目/插件来源的管理权限不同，不能仅因可以读取就允许删除或云端恢复覆盖。

经验卡可以在 Memory 页提升为 Skill：主进程用用户确认的标识、说明和内容写出 SKILL.md（`name` 为标识，`description` 为单行说明），以 `local` 来源、标签「经验卡」导入管理库；同标识的不同 Skill 不会被替换，返回冲突由界面提示换标识。

公共仓库 Skill 先导入管理库，保留来源信息。导入结果区分 imported、existing、updated，重复操作不应产生难以区分的副本。公共发现服务可失败，网络失败不意味着本地库不可用。

AI 探索先由 [AgentRecall 模型](providers.md#agentrecall-模型)把自然语言需求转成 skills.sh 搜索词，搜索后再由模型阅读候选的 SKILL.md，最多推荐 5 个并说明理由。候选内容只作为参考数据，模型只能推荐候选中的 id。未设置模型时显示错误并提示设置，不改用 Runtime。实现见 [skill-ai-search.ts](../../apps/main-2.0/src/core/skill-ai-search.ts)。

## 安装和冲突

用户选择 Codex、Claude Code 等实际客户端目标后，管理库计算目标状态。多个客户端别名可能对应同一个物理位置，写入和删除不能重复执行。

普通安装遇到同名不属于当前安装的内容时报告冲突；只有对该目标明确授权强制安装才能替换。强制集合必须属于所选且已知的目标，不能把一个目标的确认扩展成所有目标的覆盖权限。

安装操作先准备和校验，失败时保留或恢复原内容。发生需要人工清理的备份时，结果返回 retainedBackupPaths，不把清理失败伪装成全程无异常。

## 删除与恢复

删除管理库源会影响它的受管安装入口，所以需要核对目标归属并分阶段处理。不能删除插件/系统文件来“清理同名 Skill”，也不能因为一个目标无法检查就继续破坏其他目标。

若后续阶段失败，按已执行阶段尝试恢复；无法完整恢复时报告保留源、安装入口或备份的具体情况。删除成功与备份清理成功是两件事。

## 个人云端

可移植来源才支持相应云端安装；来源路径不能直接作为另一台机器的目标路径。远端相对路径需规范化，拒绝逃出受管目录的输入。

安装到本机客户端和分享到团队是独立动作，不能相互隐式触发。云端版本操作见[使用指南](../v2/guide.md)。

## 验收场景

| 场景 | 期望结果 |
| --- | --- |
| 从本地加入 App | 库中可见，未选择的客户端不被安装 |
| 普通安装遇到冲突 | 拒绝覆盖，其他目标不因失败被部分误改 |
| 多个别名指向同一路径 | 只管理一份物理入口 |
| 只授权一个冲突目标强制安装 | 其他冲突目标仍需明确授权 |
| 安装链接创建失败 | 原冲突内容被恢复或给出恢复信息 |
| 删除时后续目标失败 | 已处理的目标按阶段恢复 |
| 删除系统 Skill | 拒绝操作 |
| 删除链接或单文件 Skill | 只删链接或该文件，不动链接指向的目录和其他 Skill |
| 子代理复制了父会话的调用 | 只算一次，点开是父会话 |
| 云端路径包含越界段 | 不在受管根目录外写入 |

## 验证入口

[Skills 页测试](../../apps/main-2.0/src/renderer/src/features/skills/skills-page.test.tsx)覆盖名单、触发记录、装上与移除、编辑、分享、删除确认和团队 Skill；[合并规则测试](../../apps/main-2.0/src/renderer/src/features/skills/skill-entries.test.ts)覆盖同名合并、项目命名和安装位置；[管理库测试](../../apps/main-2.0/src/core/managed-skill-library.test.ts)覆盖安装别名、逐目标强制授权及删除恢复；[发现与基础操作测试](../../apps/main-2.0/src/core/skill-manager.test.ts)覆盖候选和系统 Skill 保护。

上述测试应使用临时目录。不能用开发者真实 Skill 库验证卸载、覆盖或清理，也不能把成功导入视作 Skill 本身质量或脚本安全性的保证。
