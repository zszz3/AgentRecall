<p align="center">
  <img src="../assets/logo.png" alt="AgentRecall Logo" width="860">
</p>

<h1 align="center">AgentRecall</h1>

<p align="center">A local desktop app for searching, viewing, and resuming AI coding-agent sessions</p>

<p align="center">
  <a href="../README.md">简体中文</a> ｜ English
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Ubuntu%20x86__64-555555" alt="platform">
  <img src="https://img.shields.io/badge/Electron-42-47848F?logo=electron&logoColor=white" alt="Electron">
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React">
  <img src="https://img.shields.io/badge/Node-%E2%89%A5%2022.13-339933?logo=nodedotjs&logoColor=white" alt="Node">
  <a href="https://github.com/zszz3/AgentRecall/stargazers"><img src="https://img.shields.io/github/stars/zszz3/AgentRecall?style=flat&logo=github" alt="GitHub Stars"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  <img src="../assets/show.png" alt="AgentRecall preview" width="860">
</p>

AgentRecall brings together sessions scattered across different AI coding agents and provides, in one local workbench, session trajectory and context analysis, a local model gateway, Dynamic Island alerts, a Skills library, an MCP Gateway, Memory experience cards, and team collaboration.

## Features

- **Search and organize sessions**: Index Claude Code, Codex, DeepSeek Harness, Gemini CLI, Pi, and enabled optional sources in one place. Filter by keyword, environment, project, source, tag, favorite, hidden state, or time range, and save frequently used searches.
- **View full context**: Read messages, Markdown, code blocks, tool events, and attachments on the detail page. Search within a session and narrow matches to user or assistant messages.
- **Resume, migrate, and export**: Resume the original session from a search result, migrate between supported local agents, or export as Markdown, plain text, or JSON in common model-request formats.
- **Add more session sources**: Claude Code and Codex are enabled by default. Enable CodeBuddy, WorkBuddy, CodeWiz, TClaude, TCodex, OpenClaw, Hermes, OpenCode, ZCode, Cursor Agent, Trae, Qoder, Antigravity, Antigravity CLI, and other optional adapters under **Settings → Optional Sources**. WorkBuddy and both Antigravity sources support read-only search, viewing, and export, but not live tracking, sync, or opening the source app. Antigravity CLI sessions can be resumed with `agy --resume`; WorkBuddy and Antigravity desktop sessions cannot. Both Antigravity sources also support outbound local migration. Enable Antigravity CLI to continue another session in `agy` using a handoff document. Windows WSL and SSH environments can be added separately.
- **AI-assisted retrieval**: Generate session summaries or describe what you want to find in natural language. Summaries and AI session search use the Codex, Claude Code, or custom endpoint selected under Provider.
- **Sync across devices**: Use your own Supabase project to upload sessions manually, or install sync Hooks for Claude Code and Codex. Search, view, and restore cloud sessions on another device.
- **Skills, instructions, and digital assets**: View and manage local Skills, the managed Skill library, and team / cloud Skills together, distribute them to coding agents with conflict detection, and preview local and project-level instruction files such as `AGENTS.md` / `CLAUDE.md` read-only. Sync Skills, Rules, and Memories across devices; cloud versions can be previewed, installed, or restored.
- **Skill performance and experience cards**: Measure how each Skill is triggered and how it performs across indexed sessions, and, once enabled, distill project experience cards from sessions automatically.
- **MCP, usage, quota, and local gateway**: Let Claude Code, Codex, CodeBuddy, and other agents search and organize session history through MCP. The optional local model gateway converts between OpenAI Chat / Responses and Anthropic Messages protocols, falls back across upstreams, records requests live, and connects or restores common coding agents. Workbench also tracks token usage and displays Claude Code and Codex quota status.
- **Dynamic Island alerts**: Live status alerts for desktop and terminal agents with one-click access to the trajectory (off by default; turn it on under **Settings → Appearance**).
- **Team workspace and unified CLI**: Manage shared sessions, Skills, and documents per team, with manifest Diff review on Push and conflict protection on Pull. The package ships the `agent-recall` / `agentrecall` CLI, which configures teams, diagnoses the environment, and searches local sessions without opening a window.

## Install and Launch

Install Node.js 22.13 or later, then install the unified AgentRecall package from GitHub Latest:

```bash
npm install -g https://github.com/zszz3/AgentRecall/releases/latest/download/agent-recall.tgz --registry=https://registry.npmjs.org/
agent-recall
```

| System | Launch command | Default shortcut |
| --- | --- | --- |
| macOS | `agent-recall` | `⌥ Option + Space` |
| Windows | `agent-recall` | `Ctrl + Alt + Space` |
| Ubuntu x86_64 (experimental) | `agent-recall` | `Ctrl + Alt + Space` |

After launch, the app stays in the menu bar or system tray and prepares its local SQLite storage automatically (no separate database to install). On macOS, run `agent-recall install-app` to create a local `AgentRecall.app` that opens from Launchpad, Spotlight, or the Dock. Run `agent-recall --update` to update, or check for updates from **Settings → About** inside the app.

Ubuntu x86_64 desktop support is experimental. In verified desktop environments, run `agent-recall` again to reopen the window; tray and global shortcut availability depend on the desktop environment. Under the default Ubuntu 26.04.1 AppArmor user-namespace policy, global npm installs have been verified to be blocked by the Electron sandbox (the launcher prints the error with troubleshooting links and exits non-zero). See the [Ubuntu installation notes](../Install.md#ubuntu-x86_64-桌面) for details.

Updating keeps your existing local data. See [Install.md](../Install.md) for complete installation, update, rollback, uninstall, and troubleshooting instructions, and the [user guide](./v2/guide.md) (Chinese) for detailed usage.

## Workbench, MCP, Memory, and Skills

- **Workbench and Sessions**: View usage, model quotas, daily Token trends over the last 7, 30, or 90 days, and recent activity. Search, filter, and organize sessions from different sources. The detail page supports in-session search, Resume, migration, export, AI summaries, and remote restore.
- **MCP**: Register and test STDIO or HTTP MCP Servers, inspect their tool lists, and expose them to Codex and Claude Code through the AgentRecall Gateway.
- **Directory Memory**: Create isolated long-term memory for each project directory you select. Import past sessions, maintain manual memories, and enable automatic recall for Codex, Claude Code, or OpenCode.
- **Skills and Provider**: View local Skills or discover Skills from public repositories, add them to the Skill library, and install them for coding agents such as Codex and Claude Code. The Provider page separately manages the services used by local Codex, Claude Code, and session AI features.

## Local and Team

AgentRecall provides a separate [team workspace](./v2/team-workspace.md) that manages shared sessions, Skills, and documents per team, and lets you choose clients and on/off state for each working directory. Team features are off by default; connections and switches are managed in Settings and share configuration with the CLI.

## Unified CLI

Installing `agent-recall` provides two equivalent commands, `agent-recall` and `agentrecall`. Besides launching and updating the desktop app, they support windowless local session search, environment diagnostics (`doctor`), team asset repository initialization, and working-directory sync. See the [CLI guide](./v2/cli.md) for commands and configuration, and the [team Skill guide](./v2/team-assets.md) for the team asset workflow.

## Privacy and Security

- Session indexes and metadata are stored locally and do not pass through any third-party service provided by AgentRecall.
- Each agent's original session files are used only as read sources. Restore and migration create new copies.
- Cross-device sync is fully optional and uses your own Supabase project.
- AI summaries, AI search, and automatic memory send relevant content to the Provider you select. You decide whether to enable these features.
- AgentRecall does not collect telemetry or usage data, and the project source code is public in this repository.

## Contributing

Issues and PRs are welcome. For local development:

```bash
git clone https://github.com/zszz3/AgentRecall.git
cd AgentRecall
npm run setup
npm run dev
```

On Windows, run `npm run setup` and `npm run dev` from a normal terminal, not a low-integrity (sandboxed) one: `npm run dev` checks the integrity level of the terminal and the checkout first and prints a fix command when the check fails. The desktop app lives in `apps/main-2.0`; root-level commands handle installation, tests, type checks, and builds.

Before submitting, read [CONTRIBUTING.md](../CONTRIBUTING.md) and make sure `npm test`, `npm run typecheck`, and `npm run release-note:check` pass.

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

## Star History

<a href="https://www.star-history.com/?repos=zszz3%2FAgentRecall&type=date&legend=top-left">
  <img src="../assets/star-history.svg" alt="AgentRecall Star History Chart" width="900" />
</a>

## License

This project is open source under the [MIT License](../LICENSE).

> [!NOTE]
> AgentRecall is an independent open-source project and is not affiliated with Anthropic, OpenAI, Cursor, or any other company. Claude, Codex, and other names and trademarks belong to their respective owners.

If you have any questions, please open an Issue. If the project helps you, a Star is appreciated.

## Developer Docs

[Documentation index](README.md) · [Specs](spec/README.md) · [Architecture decisions](adr/README.md) · [Contributing](../CONTRIBUTING.md)
