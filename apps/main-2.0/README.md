<p align="center">
  <img src="https://raw.githubusercontent.com/zszz3/AgentRecall/main/apps/main-2.0/assets/logo.png" alt="AgentRecall Logo" width="860">
</p>

<h1 align="center">AgentRecall</h1>

<p align="center">本地桌面工具 · 搜索、查看、恢复 AI Coding Agent 会话</p>

<p align="center">
  简体中文 ｜ <a href="../../docs/README.en.md">English</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-555555" alt="platform">
  <img src="https://img.shields.io/badge/Electron-42-47848F?logo=electron&logoColor=white" alt="Electron">
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React">
  <img src="https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933?logo=nodedotjs&logoColor=white" alt="Node">
  <a href="https://github.com/zszz3/AgentRecall/stargazers"><img src="https://img.shields.io/github/stars/zszz3/AgentRecall?style=flat&logo=github" alt="GitHub Stars"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/zszz3/AgentRecall/main/apps/main-2.0/assets/show.png" alt="AgentRecall 界面预览" width="860">
</p>

`agent-recall` 是 AgentRecall 的桌面应用与 CLI 安装包，同时提供 `agent-recall` 和 `agentrecall` 两个等价命令。完整的产品介绍见[项目首页](../../README.md)。

## 快速开始

准备 **Node.js 22.13+**，安装最新的 Release：

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz --registry=https://registry.npmjs.org/
agent-recall
```

应用使用本地 SQLite 保存索引和设置，不需要另外安装数据库。执行 `agent-recall --update` 可以升级到最新版本。完整的安装、更新、回滚和卸载说明见[安装指南](../../Install.md)，详细使用说明见[使用指南](../../docs/v2/guide.md)。

## 核心能力

- **统一搜索会话**：索引 Claude Code、Codex 以及可选的 CodeBuddy、WorkBuddy、CodeWiz、Cursor Agent、Qoder、Trae、WSL、SSH 等来源，支持关键词、标签、收藏、隐藏、时间范围和来源筛选，收藏的会话会优先展示。
- **查看完整上下文**：在详情页查看消息、工具调用、Markdown、代码块、附件和 AI 摘要，并可导出 Markdown 或常见模型请求 JSON。
- **继续和迁移会话**：从搜索结果快速启动原 Agent，也可在支持的本地 Agent 之间迁移会话。
- **跨设备恢复**：可使用自己的 Supabase 项目同步会话快照，在另一台设备搜索、查看并恢复会话。
- **用量与额度概览**：统计各 Agent token 使用量，并查看 Claude Code / Codex 的额度状态。

## 支持的数据源

默认索引 Claude Code、Codex 和全部可选来源；不需要的来源可在 Settings -> Optional sources 中关闭。

| 类型 | 来源 |
| --- | --- |
| 默认来源 | Claude Code CLI、Claude Desktop app、Codex CLI、Codex Desktop |
| 可选本地来源 | CodeBuddy、WorkBuddy、CodeWiz、TClaude、TCodex、OpenClaw、Hermes、OpenCode、ZCode、Cursor Agent、Trae、Qoder |
| 扩展环境 | Windows WSL、SSH 远程环境 |

不同来源的可用能力略有差异；应用会在界面中按来源展示可用的查看、恢复、迁移和统计操作。

WorkBuddy 首版是只读本地来源，可搜索、查看和导出会话中的消息、工具轨迹、标题及用量信息；暂不支持实时跟踪、Resume、迁移、同步或从 AgentRecall 打开 WorkBuddy。

## 远程同步

远程同步使用你自己的 Supabase 项目保存会话快照和附件。配置同一个 Supabase URL 与 anon key 后，另一台设备可以：

- 搜索和查看云端会话；
- 恢复到 Claude Code、Codex、CodeBuddy、CodeWiz 或 Cursor；
- 手动上传，或安装 Claude Code / Codex Hook 后自动记录待同步会话。

同步按个人项目设计，不提供多用户隔离。删除云端副本不会删除本地会话，恢复也会创建新的本地副本。

## MCP 工具

应用为 Codex 和 Claude Code 提供统一的 `agent-recall` MCP Gateway，内置会话与 Skill 检索，并按需代理外部 STDIO / HTTP MCP 服务；连接方式见[使用指南](../../docs/v2/guide.md#4-通过-mcp-gateway-使用工具)。安装包还附带独立的 stdio MCP 服务器 `agent-recall-mcp`，可搜索、读取历史会话，并管理标签、收藏、可见性和跨 Agent 迁移。应用首次打开后会写入权限受限的连接指针（`~/.agent-recall-v2/database-url`），独立服务据此使用同一个本地 SQLite 数据库，搜索和读取会话时与 Gateway 共用搜索后台；也可用 `AGENT_RECALL_DATABASE_URL` 环境变量指定。

## Skills 与数字资产

AgentRecall 也提供轻量的 Skills、Rules 和 Memories 管理能力：

- 查看、筛选和管理本机 Codex / Claude Code Skills；
- 使用 Supabase 在多台机器间同步用户 Skills；
- 同步 Rules（如 `CLAUDE.md`、Qoder rules）和 Memories（Qoder / Codex 记忆）。

这些能力复用应用内的 Supabase 配置，适合个人跨设备使用。

## Skill 表现

Skills 页的「表现」视图按 Skill 回看真实使用情况，安装使用统计 Hook 后记录更完整：

- Skill 列表即体检总表：触发次数、近 7 天趋势、最近触发时间，已装未用的 Skill 直接标出；
- 实况报告展示触发轮次的 token 消耗、耗时、出错占比（与全库中位数对照），并按 Skill 内容版本切分触发分布；
- 每次触发可直接打开所在会话；Codex 会话中的触发自动关联，早期没有关联信息的记录会如实标注为"未关联"；
- 所有结论标注证据强度与样本量：样本不足如实提示，Hook 未安装时显示"观测不到"而不是"没用过"；
- 所有分析只读取本机已索引的数据。

## 开发者本地运行

```bash
git clone https://github.com/zszz3/AgentRecall.git
cd AgentRecall
npm run setup
npm run dev
```

常用命令（在仓库根目录运行）：

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 从源码启动桌面应用 |
| `npm test` | 运行仓库与应用自动化测试 |
| `npm run typecheck` | 检查 TypeScript 类型与源码入口 |
| `npm run build` | 构建桌面应用、CLI 与 MCP 产物 |
| `npm run package:smoke` | 构建后在临时目录安装生成的包并验证 |
| `npm run release-note:check` | 检查当前分支的用户更新说明 |

本地开发环境和数据目录见 [本地开发说明](./Install.md)，贡献流程见 [CONTRIBUTING.md](../../CONTRIBUTING.md)。

## 仓库文档

- [安装指南](../../Install.md)：安装、更新、回滚和卸载。
- [文档入口](../../docs/README.md)：使用指南、功能规格与架构决策。
- [English README](../../docs/README.en.md)：英文说明。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

随包附带的第三方组件保留各自的上游许可，详情见 [第三方许可说明](./THIRD_PARTY_NOTICES.md)。

## 贡献者

### Collaborators

<!-- readme: collaborators -start -->
<table>
	<tbody>
		<tr>
            <td align="center">
                <a href="https://github.com/Blue-Berrys">
                    <img src="https://avatars.githubusercontent.com/u/75206464?v=4" width="80;" alt="Blue-Berrys"/>
                    <br />
                    <sub><b>Blue-Berrys</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/G-Pegasus">
                    <img src="https://avatars.githubusercontent.com/u/87853009?v=4" width="80;" alt="G-Pegasus"/>
                    <br />
                    <sub><b>G-Pegasus</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/zszz3">
                    <img src="https://avatars.githubusercontent.com/u/91608029?v=4" width="80;" alt="zszz3"/>
                    <br />
                    <sub><b>zszz3</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/mesakurax">
                    <img src="https://avatars.githubusercontent.com/u/140772694?v=4" width="80;" alt="mesakurax"/>
                    <br />
                    <sub><b>mesakurax</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/LANSGANBS">
                    <img src="https://avatars.githubusercontent.com/u/144577410?v=4" width="80;" alt="LANSGANBS"/>
                    <br />
                    <sub><b>LANSGANBS</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/forbbiden1">
                    <img src="https://avatars.githubusercontent.com/u/153357541?v=4" width="80;" alt="forbbiden1"/>
                    <br />
                    <sub><b>forbbiden1</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/MeloMei">
                    <img src="https://avatars.githubusercontent.com/u/225048942?v=4" width="80;" alt="MeloMei"/>
                    <br />
                    <sub><b>MeloMei</b></sub>
                </a>
            </td>
		</tr>
	<tbody>
</table>
<!-- readme: collaborators -end -->

### Contributors

<!-- readme: contributors -start -->
<table>
	<tbody>
		<tr>
            <td align="center">
                <a href="https://github.com/Blue-Berrys">
                    <img src="https://avatars.githubusercontent.com/u/75206464?v=4" width="80;" alt="Blue-Berrys"/>
                    <br />
                    <sub><b>Blue-Berrys</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/zszz3">
                    <img src="https://avatars.githubusercontent.com/u/91608029?v=4" width="80;" alt="zszz3"/>
                    <br />
                    <sub><b>zszz3</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/mesakurax">
                    <img src="https://avatars.githubusercontent.com/u/140772694?v=4" width="80;" alt="mesakurax"/>
                    <br />
                    <sub><b>mesakurax</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/LANSGANBS">
                    <img src="https://avatars.githubusercontent.com/u/144577410?v=4" width="80;" alt="LANSGANBS"/>
                    <br />
                    <sub><b>LANSGANBS</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/MeloMei">
                    <img src="https://avatars.githubusercontent.com/u/225048942?v=4" width="80;" alt="MeloMei"/>
                    <br />
                    <sub><b>MeloMei</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/G-Pegasus">
                    <img src="https://avatars.githubusercontent.com/u/87853009?v=4" width="80;" alt="G-Pegasus"/>
                    <br />
                    <sub><b>G-Pegasus</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/MSHLD">
                    <img src="https://avatars.githubusercontent.com/u/102949095?v=4" width="80;" alt="MSHLD"/>
                    <br />
                    <sub><b>MSHLD</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/275145">
                    <img src="https://avatars.githubusercontent.com/u/79244504?v=4" width="80;" alt="275145"/>
                    <br />
                    <sub><b>275145</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/wlh26">
                    <img src="https://avatars.githubusercontent.com/u/145627315?v=4" width="80;" alt="wlh26"/>
                    <br />
                    <sub><b>wlh26</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/CuSO41108">
                    <img src="https://avatars.githubusercontent.com/u/177388097?v=4" width="80;" alt="CuSO41108"/>
                    <br />
                    <sub><b>CuSO41108</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/vinkiYu">
                    <img src="https://avatars.githubusercontent.com/u/239156258?v=4" width="80;" alt="vinkiYu"/>
                    <br />
                    <sub><b>vinkiYu</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/wanglongze123">
                    <img src="https://avatars.githubusercontent.com/u/278380769?v=4" width="80;" alt="wanglongze123"/>
                    <br />
                    <sub><b>wanglongze123</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/forbbiden1">
                    <img src="https://avatars.githubusercontent.com/u/153357541?v=4" width="80;" alt="forbbiden1"/>
                    <br />
                    <sub><b>forbbiden1</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/puppyben1">
                    <img src="https://avatars.githubusercontent.com/u/136492871?v=4" width="80;" alt="puppyben1"/>
                    <br />
                    <sub><b>puppyben1</b></sub>
                </a>
            </td>
		</tr>
	<tbody>
</table>
<!-- readme: contributors -end -->

## Star History

<a href="https://www.star-history.com/?repos=zszz3%2FAgentRecall&type=date&legend=top-left">
  <img src="https://raw.githubusercontent.com/zszz3/AgentRecall/main/apps/main-2.0/assets/star-history.svg" alt="AgentRecall Star History Chart" width="900" />
</a>

有任何问题，请提交issue。如果觉得我们的项目还不错，欢迎star✨。
