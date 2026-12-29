import { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Copy, ExternalLink, FileJson, FolderOpen, MoreHorizontal, Plus, Radio, RefreshCw } from "lucide-react";
import type { ConfigurationChange } from "@agentrecall/workspace-core";
import type { McpServerDefinition } from "../../../../automation/contracts";
import { McpClientConnectionsDialog } from "../../../../automation/engine/renderer/src/pages/mcp/McpClientConnectionsDialog";
import { McpJsonImport } from "../../../../automation/engine/renderer/src/pages/mcp/McpJsonImport";
import { McpSourceEditor } from "../../../../automation/engine/renderer/src/pages/mcp/McpSourceEditor";
import { useMcpRegistry } from "../../../../automation/engine/renderer/src/pages/mcp/useMcpRegistry";
import type { SessionSource } from "../../../../core/types";
import type { AgentMcpCatalog, AgentMcpServer, McpServerUsage } from "../../../../shared/ipc/agent-mcp";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import { LIBRARY_DAYS } from "../../components/day-chart";
import { SectionList, SectionListRow } from "../../components/section-list";
import { localize, type LanguageMode } from "../../language";
import { MenuButton, type MenuItem } from "../../ui/menu";
import { Button, buttonClass, EmptyState, Notice, Segmented, Switch } from "../../ui/primitives";
import { AgentIcon } from "../sessions/agent-icon";
import { ipcErrorText } from "../status/status-messages";
import { useTeamMcpActions } from "../team-workspace/team-mcp-actions";
import { useTeamCatalogs } from "../team-workspace/use-team-catalogs";
import { AGENT_RECALL_KEY, buildMcpEntries, commandLine, gatewaySourceFrom, type McpEntry } from "./mcp-entries";
import { McpProblemList, McpSessionList, McpUsageChart } from "./mcp-usage-view";

type TeamMcpServer = Extract<ConfigurationChange, { kind: "mcp" }>["value"];
interface TeamMcp { key: string; team: { id: string; name: string }; server: TeamMcpServer }
/** `sourceId` keeps a gateway source selected while it is renamed. */
type Selection = { kind: "server"; key: string; sourceId?: string } | { kind: "team"; key: string };
type Tab = "problems" | "sessions" | "tools" | "config";

const AGENT_SOURCE: Record<string, SessionSource> = {
  "Claude Code": "claude-cli", Codex: "codex-cli", "Oh My Pi": "omp-cli", "Gemini CLI": "gemini-cli", "Qwen Code": "qwen-code", OpenCode: "opencode-cli",
  Cursor: "cursor-agent", ZCode: "zcode-cli", Antigravity: "antigravity", "DeepSeek Harness": "deepseek-cli", "PI-Desktop": "pi-desktop",
};
/** Fewer failures than this are not worth a mark in the list. */
const MARKED_FAILURES = 3;

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function McpPage({ active, language, revealLabel, initialServers, onOpenStep, onOpenTeamSpace, teamApi = window.sessionSearch.teamWorkspace }: {
  /** Whether the page is the one shown; settings and calls are read again each time it is opened. */
  active: boolean;
  language: LanguageMode;
  revealLabel: string;
  initialServers?: readonly McpServerDefinition[] | null;
  onOpenStep(sessionKey: string, spanId: string): void;
  onOpenTeamSpace?(): void;
  teamApi?: TeamWorkspaceApi;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const api = window.sessionSearch;
  const model = useMcpRegistry(initialServers);
  const [catalog, setCatalog] = useState<AgentMcpCatalog | null>(null);
  const [usage, setUsage] = useState<McpServerUsage[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [clientsOpen, setClientsOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const team = useTeamCatalogs(teamApi, refreshKey);
  const { copy } = useTeamMcpActions(language, false);

  useEffect(() => {
    if (!active) return;
    let current = true;
    void Promise.allSettled([api.listAgentMcpServers(), api.getMcpUsage(LIBRARY_DAYS)]).then(([nextCatalog, nextUsage]) => {
      if (!current) return;
      setCatalog((previous) => nextCatalog.status === "fulfilled" ? nextCatalog.value : previous ?? { servers: [], problems: [] });
      setUsage((previous) => nextUsage.status === "fulfilled" ? nextUsage.value : previous ?? []);
      setErrors([nextCatalog, nextUsage].flatMap((result) => result.status === "rejected" ? [ipcErrorText(result.reason)] : []));
    });
    return () => { current = false; };
  }, [active, api, refreshKey]);

  const entries = useMemo(
    () => buildMcpEntries({ servers: catalog?.servers ?? [], usage: usage ?? [], sources: model.servers }),
    [catalog, usage, model.servers],
  );
  const teamItems = useMemo<TeamMcp[]>(() => (team.teams ?? []).flatMap(({ team: owner, catalog: teamCatalog }) =>
    (teamCatalog.assets?.configuration?.mcpServers ?? []).map((server) => ({ key: `${owner.id}:${server.id}`, team: { id: owner.id, name: owner.name }, server: server as TeamMcpServer }))), [team.teams]);

  const isReady = catalog !== null && usage !== null;
  const teamItem = selection?.kind === "team" ? teamItems.find(({ key }) => key === selection.key) ?? null : null;
  const entry = teamItem || !isReady ? null : (selection?.kind === "server"
    ? entries.find((item) => selection.sourceId ? item.source?.id === selection.sourceId : item.key === selection.key) : undefined) ?? entries[0] ?? null;

  const { select: selectSource, setDirty } = model;
  const sourceId = entry?.source?.id;
  useEffect(() => { if (sourceId) selectSource(sourceId); }, [sourceId, selectSource]);

  /** Leaving an edited connection drops the edits, so the user decides. */
  const mayLeave = useCallback((): boolean => {
    if (!model.dirty) return true;
    if (!window.confirm(localize(language, "Unsaved MCP changes will be lost. Continue?", "当前 MCP 修改尚未保存，确定离开吗？"))) return false;
    setDirty(false);
    return true;
  }, [language, model.dirty, setDirty]);
  function select(next: Selection, nextTab: Tab | null = null): void {
    if (!mayLeave()) return;
    setSelection(next);
    setTab(nextTab);
    setNotice(null);
  }

  async function run(action: () => Promise<string | void>) {
    setNotice(null);
    setBusy(true);
    try {
      const text = await action();
      if (text) setNotice({ kind: "success", text });
    } catch (cause) {
      setNotice({ kind: "error", text: ipcErrorText(cause) });
    } finally {
      setBusy(false);
    }
  }
  const openFile = (file: string) => void run(() => api.openAgentMcpFile(file));
  const revealFile = (file: string) => void run(() => api.revealAgentMcpFile(file));

  function shareThroughGateway(item: McpEntry): Promise<string | void> {
    const source = gatewaySourceFrom(item.configs[0]!, Date.now());
    if (!source) throw new Error(l("This server has no command or address to copy.", "这个 MCP 没有启动命令或地址，加不进去。"));
    return model.importServers([source]).then(() => {
      setSelection({ kind: "server", key: item.key, sourceId: source.id });
      setTab("config");
      return l(
        "Added to the AgentRecall gateway, turned off. Check the connection below, then turn it on; every agent connected to AgentRecall can use it.",
        "已加进 AgentRecall 网关，现在是关闭的。在下面核对并测试连接后打开，连了 AgentRecall 的 Agent 就都能用。",
      );
    });
  }

  const row = (item: McpEntry) => {
    const failures = item.usage?.failures ?? 0;
    return (
      <SectionListRow
        key={item.key} name={item.name} count={item.usage?.calls} selected={entry?.key === item.key}
        alert={failures >= MARKED_FAILURES ? l(`${failures} failed`, `${failures} 失败`) : undefined}
        onSelect={() => select({ kind: "server", key: item.key })}
      />
    );
  };
  const teamRow = (item: TeamMcp) => (
    <SectionListRow key={item.key} name={item.server.name} hint={item.team.name} selected={teamItem?.key === item.key} onSelect={() => select({ kind: "team", key: item.key })} />
  );
  const used = entries.filter((item) => item.usage?.calls);
  const unused = entries.filter((item) => !item.usage?.calls);

  const header = (title: string, description: ReactNode, actions: ReactNode) => (
    <header className="skill-head">
      <div><h2>{title}</h2><p>{description}</p></div>
      <div className="skill-head-actions">{actions}</div>
    </header>
  );
  const noticeLine = notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : null;

  const renderPlaces = (item: McpEntry) => {
    const places = item.configs.flatMap((config) => config.locations.map((location) => ({ ...location, disabled: config.disabled })));
    const agents = [...new Set(places.map(({ agent }) => agent))];
    const { source } = item;
    return (
      <div className="skill-places" role="group" aria-label={l("Agents that have it", "装在哪")}>
        {agents.map((agent) => {
          const own = places.filter((place) => place.agent === agent);
          const isOff = own.every(({ disabled }) => disabled);
          return (
            <MenuButton
              key={agent} label={agent} text={isOff ? l(`${agent} (off)`, `${agent}（已关闭）`) : agent} className={`skill-place${isOff ? " is-off" : ""}`}
              icon={<AgentIcon source={AGENT_SOURCE[agent]!} size={14} decorative />}
              items={own.map((place) => ({
                key: `${place.file}:${place.project ?? ""}`, label: l("Open its settings", "打开配置"),
                hint: place.project ? `${folderName(place.project)} · ${place.file}` : place.file, icon: <ExternalLink size={14} />, onSelect: () => openFile(place.file),
              }))}
            />
          );
        })}
        {source ? (
          <MenuButton
            label={l("AgentRecall gateway", "AgentRecall 网关")} icon={<Radio size={13} />} disabled={Boolean(model.busy)}
            text={source.enabled ? l("AgentRecall gateway", "AgentRecall 网关") : l("AgentRecall gateway (off)", "AgentRecall 网关（已关闭）")}
            className={`skill-place${source.enabled ? "" : " is-off"}`}
            items={[{
              key: "toggle", label: source.enabled ? l("Turn off", "关闭") : l("Turn on", "打开"),
              hint: l("For every agent connected to AgentRecall", "对所有连了 AgentRecall 的 Agent 生效"), onSelect: () => void model.toggleServer(source.id),
            }]}
          />
        ) : null}
        {item.builtin.length ? (
          <button type="button" className="skill-place is-add" onClick={() => setClientsOpen(true)}><Plus size={13} />{l("Connect agents", "连接其他 Agent")}</button>
        ) : !source && item.configs.length ? (
          <button type="button" className="skill-place is-add" disabled={busy} onClick={() => void run(async () => shareThroughGateway(item))}>
            <Plus size={13} />{busy ? l("Adding and connecting…", "正在加入并连接…") : l("Let other agents use it", "给其他 Agent 用")}
          </button>
        ) : null}
      </div>
    );
  };

  const renderTools = (item: McpEntry) => {
    const used = new Map(item.usage?.tools.map((tool) => [tool.name, tool]));
    const sources = item.source ? [item.source] : item.builtin;
    const listed = new Set(sources.flatMap(({ tools }) => tools.map(({ name }) => name)));
    const calls = (name: string) => {
      const count = used.get(name);
      return <>
        {count?.failures ? <span className="mcp-failed">{l(`${count.failures} failed`, `${count.failures} 失败`)}</span> : null}
        <span className="mcp-count">{count ? l(`${count.calls}×`, `${count.calls} 次`) : ""}</span>
      </>;
    };
    return (
      <div className="mcp-tool-list">
        {sources.map((source) => (
          <section key={source.id}>
            {item.builtin.length ? (
              <h4>
                {source.id === "agent-recall-skills" ? l("Skills", "Skill") : l("Sessions", "历史会话")}
                <Switch checked={source.enabled} disabled={Boolean(model.busy)} label={l("Offer these tools", "开放这组工具")} onChange={() => void model.toggleServer(source.id)} />
              </h4>
            ) : null}
            {source.tools.length === 0 ? <p className="skill-empty-note">{l("Test the connection to read its tools.", "测试连接后会列出它的工具。")}</p> : null}
            <ul>
              {source.tools.map((tool) => (
                <li key={tool.name}>
                  <Switch
                    checked={source.enabled && !source.disabledTools?.includes(tool.name)} disabled={Boolean(model.busy) || !source.enabled}
                    label={tool.name} onChange={() => void model.toggleTool(source.id, tool.name)}
                  />
                  <code>{tool.name}</code>
                  <span title={tool.description}>{tool.description}</span>
                  {calls(tool.name)}
                </li>
              ))}
            </ul>
          </section>
        ))}
        {[...used.keys()].some((name) => !listed.has(name)) ? (
          <section>
            {listed.size ? <h4>{l("Also called", "还调用过")}</h4> : null}
            <ul>{[...used.keys()].filter((name) => !listed.has(name)).map((name) => <li key={name}><code>{name}</code><span />{calls(name)}</li>)}</ul>
          </section>
        ) : null}
      </div>
    );
  };

  const renderConfig = (config: AgentMcpServer) => (
    <section key={`${config.name}:${config.locations.map(({ file, project }) => `${file}:${project ?? ""}`).join("|")}`} className="mcp-config">
      <pre className="catalog-code">{config.command ? [config.command, ...config.args].join(" ") : config.url}</pre>
      {config.envNames.length ? <p>{l("Environment variables: ", "环境变量：")}<code>{config.envNames.join("  ")}</code></p> : null}
      {config.headerNames.length ? <p>{l("Request headers: ", "请求头：")}<code>{config.headerNames.join("  ")}</code></p> : null}
      <ul>
        {config.locations.map(({ agent, file, project }) => (
          <li key={`${agent}:${file}:${project ?? ""}`}>
            <AgentIcon source={AGENT_SOURCE[agent]!} size={15} decorative />
            <strong>{agent}</strong>
            {project ? <span>{l(`Only in ${folderName(project)}`, `只在 ${folderName(project)} 项目`)}</span> : null}
            <code title={file}>{file}</code>
            <Button size="sm" variant="ghost" icon={<ExternalLink size={13} />} onClick={() => openFile(file)}>{l("Open", "打开")}</Button>
          </li>
        ))}
      </ul>
    </section>
  );

  const renderEntry = (item: McpEntry) => {
    const first = item.configs[0];
    const problems = item.usage?.problems ?? [];
    const hasTools = Boolean(item.usage || item.source || item.builtin.length);
    const tabs: Array<{ value: Tab; label: string }> = [
      ...(problems.length ? [{ value: "problems" as const, label: l("Why it failed", "失败原因") }] : []),
      ...(item.usage ? [{ value: "sessions" as const, label: l("Sessions", "用在哪些会话") }] : []),
      ...(hasTools ? [{ value: "tools" as const, label: l("Tools", "工具") }] : []),
      ...(item.configs.length || item.source ? [{ value: "config" as const, label: l("Settings", "配置") }] : []),
    ];
    const shownTab = tabs.some(({ value }) => value === tab) ? tab! : tabs[0]?.value;
    const files = [...new Set(item.configs.flatMap(({ locations }) => locations.map(({ file }) => file)))];
    const description = item.key === AGENT_RECALL_KEY && item.builtin.length
      ? l("Built into AgentRecall: lets agents search past Sessions and Skills", "AgentRecall 自带：让 Agent 搜索历史会话和 Skill")
      : first ? <code>{commandLine(first)}</code>
        : item.source ? <code>{commandLine({ command: item.source.command ?? null, args: item.source.args, url: item.source.url ?? null })}</code>
          : l("No agent on this machine has it any more", "已经不在任何 Agent 里了");
    const more: MenuItem[] = files.flatMap((file) => [
      { key: `reveal:${file}`, label: revealLabel, hint: file, icon: <FolderOpen size={14} />, onSelect: () => revealFile(file) },
    ]);
    return (
      <>
        {header(item.name, description, <>
          {files.length === 1 ? <Button size="sm" icon={<ExternalLink size={14} />} onClick={() => openFile(files[0]!)}>{l("Open settings", "打开配置")}</Button> : null}
          {more.length ? <MenuButton label={l("More actions", "更多操作")} icon={<MoreHorizontal size={15} />} className={buttonClass("secondary", "sm", true)} items={more} /> : null}
        </>)}
        {noticeLine}
        {renderPlaces(item)}
        {item.usage ? <McpUsageChart usage={item.usage} language={language} /> : null}
        {shownTab ? (
          <section className="skill-card skill-body">
            <Segmented<Tab> label={l("Server details", "MCP 详情")} value={shownTab} options={tabs} onChange={(next) => { if (mayLeave()) setTab(next); }} />
            {shownTab === "problems" ? <McpProblemList key={item.key} problems={problems} command={first ? commandLine(first) : null} language={language} onOpen={onOpenStep} />
              : shownTab === "sessions" ? <McpSessionList key={item.key} sessions={item.usage!.sessions} language={language} showFailures onOpen={onOpenStep} />
                : shownTab === "tools" ? renderTools(item)
                  : (
                    <div className="mcp-configs">
                      {item.source && model.draft?.id === item.source.id ? <div className="automation-page is-inline"><McpSourceEditor language={language} model={model} /></div> : null}
                      {item.configs.map(renderConfig)}
                      {item.configs.length ? <p className="mcp-config-note">{l("Values of variables, headers and arguments that look like keys are not shown.", "环境变量、请求头和像密钥的参数值不会显示。")}</p> : null}
                    </div>
                  )}
          </section>
        ) : null}
      </>
    );
  };

  const renderTeamItem = ({ team: owner, server }: TeamMcp) => {
    const variables = server.transport === "stdio" ? Object.keys(server.env) : Object.keys(server.headers);
    return (
      <>
        {header(server.name, l(`Shared by team ${owner.name}`, `团队 ${owner.name} 共享`), <>
          <Button size="sm" variant="primary" icon={<Copy size={14} />} disabled={busy} onClick={() => void run(() => copy.run({ kind: "mcp", operation: "update", value: server }, owner))}>{copy.label}</Button>
          {onOpenTeamSpace ? <Button size="sm" onClick={onOpenTeamSpace}>{l("Edit in Team Space", "去团队空间编辑")}</Button> : null}
        </>)}
        {noticeLine}
        <section className="skill-card skill-body"><div className="mcp-configs"><section className="mcp-config">
          <pre className="catalog-code">{server.transport === "stdio" ? [server.command, ...server.args].join(" ") : server.url}</pre>
          {variables.length ? <p>{l("Variables: ", "变量：")}<code>{variables.join("  ")}</code></p> : null}
        </section></div></section>
      </>
    );
  };

  const addItems: MenuItem[] = [
    { key: "new", label: l("Add an MCP server…", "新建 MCP…"), icon: <Plus size={14} />, onSelect: () => { if (!mayLeave()) return; setSelection({ kind: "server", key: "", sourceId: model.create() }); setTab("config"); setNotice(null); } },
    { key: "json", label: l("Import from JSON…", "从 JSON 导入…"), icon: <FileJson size={14} />, onSelect: () => { if (mayLeave()) setImportOpen(true); } },
    { key: "refresh", label: l("Look again", "重新查找"), icon: <RefreshCw size={14} />, onSelect: () => setRefreshKey((value) => value + 1) },
  ];

  return (
    <section className="skill-page mcp-page" aria-label="MCP">
      <SectionList
        label={l("MCP servers", "MCP 列表")} searchLabel={l("Search MCP servers", "搜索 MCP")} language={language}
        action={<MenuButton label={l("Add an MCP server", "添加 MCP")} icon={<Plus size={15} />} className={buttonClass("secondary", "sm", true)} items={addItems} />}
        emptyText={isReady ? l("No MCP servers yet.", "还没有 MCP。") : l("Looking for MCP servers…", "正在查找 MCP…")}
        sections={isReady ? [
          { id: "used", title: l("Used", "用过的"), count: used.length, unit: l(`calls in ${LIBRARY_DAYS} days`, `近 ${LIBRARY_DAYS} 天调用`), content: <ul>{used.map(row)}</ul> },
          { id: "unused", title: l("Not used", "没用过"), count: unused.length, content: <ul>{unused.map(row)}</ul> },
          { id: "team", title: l("Team", "团队"), count: teamItems.length, content: <ul>{teamItems.map(teamRow)}</ul> },
        ] : []}
        search={(needle) => [
          ...entries.filter((item) => [item.name, ...item.configs.flatMap((config) => [commandLine(config), ...config.locations.map(({ agent }) => agent)])].some((text) => text.toLowerCase().includes(needle))).map(row),
          ...teamItems.filter((item) => `${item.server.name} ${item.team.name}`.toLowerCase().includes(needle)).map(teamRow),
        ]}
      />
      <div className="skill-detail">
        {errors.map((message) => <Notice key={message} kind="error">{message}</Notice>)}
        {(catalog?.problems ?? []).map((problem) => <Notice key={problem.file} kind="error">{problem.message}</Notice>)}
        {team.problems.map((problem) => <Notice key={problem.team} kind="error">{problem.team ? `${problem.team}: ` : ""}{problem.message}</Notice>)}
        {model.error && !entry?.source ? <Notice kind="error">{model.error}</Notice> : null}
        {teamItem ? renderTeamItem(teamItem) : entry ? renderEntry(entry) : isReady ? (
          <EmptyState title={l("No MCP servers yet", "还没有 MCP")} description={l("Servers set up in your agents show up here.", "在 Agent 里配置的 MCP 会显示在这里。")} />
        ) : <p className="skill-empty-note">{l("Looking for MCP servers…", "正在查找 MCP…")}</p>}
      </div>
      <div className="automation-page is-inline">
        {importOpen ? <McpJsonImport language={language} onClose={() => setImportOpen(false)} onImport={model.importServers} /> : null}
        {clientsOpen ? <McpClientConnectionsDialog language={language} servers={model.servers} onClose={() => { setClientsOpen(false); setRefreshKey((value) => value + 1); }} /> : null}
      </div>
    </section>
  );
}
