import { useCallback, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { AlertTriangle, Copy, ExternalLink, FileJson, FolderOpen, MoreHorizontal, Plus, Radio, RefreshCw } from "lucide-react";
import type { ConfigurationChange } from "@agentrecall/workspace-core";
import type { McpServerDefinition } from "../../../../automation/contracts";
import { McpClientConnectionsDialog } from "../../../../automation/engine/renderer/src/pages/mcp/McpClientConnectionsDialog";
import { McpJsonImport } from "../../../../automation/engine/renderer/src/pages/mcp/McpJsonImport";
import { McpSourceEditor } from "../../../../automation/engine/renderer/src/pages/mcp/McpSourceEditor";
import { useMcpRegistry } from "../../../../automation/engine/renderer/src/pages/mcp/useMcpRegistry";
import type { SessionSource } from "../../../../core/types";
import type { AgentMcpCatalog, AgentMcpRef, AgentMcpServer, AgentMcpTool, McpServerUsage } from "../../../../shared/ipc/agent-mcp";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import { LIBRARY_DAYS } from "../../components/day-chart";
import { ResizableSplit } from "../../components/resizable-split";
import { localize, type LanguageMode } from "../../language";
import { CatalogSearch } from "../../ui/catalog";
import { MenuButton, type MenuItem } from "../../ui/menu";
import { Button, buttonClass, EmptyState, Notice, Segmented, Switch } from "../../ui/primitives";
import { AgentIcon } from "../sessions/agent-icon";
import { ipcErrorText } from "../status/status-messages";
import { useTeamMcpActions } from "../team-workspace/team-mcp-actions";
import { useTeamCatalogs } from "../team-workspace/use-team-catalogs";
import { AGENT_RECALL_KEY, askableRef, buildMcpEntries, commandLine, entryAgents, entrySwitch, gatewaySourceFrom, isEntryGone, isEntryOn, missingProgram, type EntryAgent, type McpEntry } from "./mcp-entries";
import { McpProblemList, McpSessionList } from "./mcp-usage-view";

type TeamMcpServer = Extract<ConfigurationChange, { kind: "mcp" }>["value"];
interface TeamMcp { key: string; team: { id: string; name: string }; server: TeamMcpServer }
/** `sourceId` keeps a gateway source selected while it is renamed. */
type Selection = { kind: "server"; key: string; sourceId?: string } | { kind: "team"; key: string };
type Tab = "tools" | "calls" | "config";
/** What a server answered when asked for its tools. `unasked` waits for the user, because asking starts the server. */
type Answer = { state: "asking" } | { state: "unasked" } | { state: "failed"; message: string } | { state: "known"; tools: AgentMcpTool[] };

const AGENT_SOURCE: Record<string, SessionSource> = {
  "Claude Code": "claude-cli", Codex: "codex-cli", "Oh My Pi": "omp-cli", "Gemini CLI": "gemini-cli", "Qwen Code": "qwen-code", OpenCode: "opencode-cli",
  Cursor: "cursor-agent", ZCode: "zcode-cli", Antigravity: "antigravity", "DeepSeek Harness": "deepseek-cli", "PI-Desktop": "pi-desktop",
};

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function McpPage({ active, sidebarCollapsed = false, language, revealLabel, initialServers, onOpenStep, onOpenTeamSpace, teamApi = window.sessionSearch.teamWorkspace }: {
  /** Whether the page is the one shown; settings and calls are read again each time it is opened. */
  active: boolean;
  sidebarCollapsed?: boolean;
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
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [clientsOpen, setClientsOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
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

  const ask = useCallback(async (key: string, ref: AgentMcpRef, start: boolean) => {
    const set = (answer: Answer) => setAnswers((previous) => ({ ...previous, [key]: answer }));
    set({ state: "asking" });
    try {
      const known = await api.getAgentMcpTools(ref, start);
      set(known ? { state: "known", tools: known.tools } : { state: "unasked" });
    } catch (cause) {
      set({ state: "failed", message: ipcErrorText(cause) });
    }
  }, [api]);
  const entryRef = useMemo(() => entry ? askableRef(entry) : null, [entry]);
  // The list says what every server can do. They are asked one after another, the chosen one first.
  const nextToAsk = useMemo(() => {
    if (!active || !isReady) return null;
    const isOpen = (item: McpEntry) => !answers[item.key] && askableRef(item) !== null;
    if (entry && isOpen(entry)) return entry;
    return Object.values(answers).some(({ state }) => state === "asking") ? null : entries.find(isOpen) ?? null;
  }, [active, isReady, answers, entry, entries]);
  useEffect(() => { if (nextToAsk) void ask(nextToAsk.key, askableRef(nextToAsk)!, false); }, [nextToAsk, ask]);

  const { select: selectSource, discard: discardSourceDraft, reload: reloadSources } = model;
  const sourceId = entry?.source?.id;
  useEffect(() => { if (sourceId && !model.dirty) selectSource(sourceId); }, [sourceId, model.dirty, selectSource]);

  useEffect(() => {
    if (!active || model.dirty) return;
    void reloadSources();
  }, [active, model.dirty, refreshKey, reloadSources]);

  useEffect(() => {
    if (!model.dirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [model.dirty]);

  /** Leaving an edited connection drops the edits, so the user decides. */
  const mayLeave = useCallback((): boolean => {
    if (!model.dirty) return true;
    if (!window.confirm(localize(language, "Unsaved MCP changes will be lost. Continue?", "当前 MCP 修改尚未保存，确定离开吗？"))) return false;
    discardSourceDraft();
    return true;
  }, [discardSourceDraft, language, model.dirty]);
  function select(next: Selection, nextTab: Tab | null = null): void {
    if (!mayLeave()) return;
    setSelection(next);
    setTab(nextTab);
    setOnlyFailed(false);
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

  /** The agents that reach the servers in the gateway, because they are connected to AgentRecall. */
  const gatewayAgents = entries.filter(({ builtin }) => builtin.length > 0).flatMap(entryAgents).filter(({ isOn }) => isOn).map(({ agent }) => agent);

  /** Turns the server on or off everywhere the given agents declare it. */
  async function switchAgents(agents: readonly EntryAgent[], enabled: boolean): Promise<string> {
    const succeeded: string[] = [];
    const failed: Array<{ agent: string; reason: string }> = [];
    for (const entryAgent of agents) {
      let agentOk = true;
      let agentError = "";
      for (const ref of entryAgent.switchable) {
        try {
          setCatalog(await api.setAgentMcpEnabled(ref, enabled));
        } catch (cause) {
          agentOk = false;
          agentError = ipcErrorText(cause);
        }
      }
      if (agentOk) succeeded.push(entryAgent.agent);
      else failed.push({ agent: entryAgent.agent, reason: agentError });
    }
    if (failed.length > 0) {
      const failedList = failed.map(({ agent, reason }) => `${agent} (${reason})`).join(l("; ", "；"));
      const succeededList = succeeded.join(l(", ", "、"));
      if (succeeded.length > 0) {
        throw new Error(l(
          `Updated ${succeededList}, but failed for ${failedList}.`,
          `已更新 ${succeededList}，但以下客户端失败：${failedList}。`,
        ));
      }
      throw new Error(l(`Failed for ${failedList}.`, `以下客户端更新失败：${failedList}。`));
    }
    const names = succeeded.join(l(", ", "、"));
    return enabled
      ? l(`Turned on. Restart ${names} for it to take effect.`, `已打开，重启 ${names} 后生效。`)
      : l(`Turned off. Restart ${names} for it to take effect.`, `已关闭，重启 ${names} 后生效。`);
  }

  /** The switch in the list stands for every agent that can be switched from here. */
  async function switchEntry(item: McpEntry, enabled: boolean): Promise<string | void> {
    const agents = entryAgents(item);
    if (item.builtin.length || !agents.some(({ switchable }) => switchable.length)) {
      for (const source of item.builtin.length ? item.builtin : [item.source!]) if (source.enabled !== enabled) await model.toggleServer(source.id);
      return;
    }
    // Turning it on leaves the shared copy alone: it may be off because something is still missing.
    if (!enabled && item.source?.enabled) await model.toggleServer(item.source.id);
    const changed = agents.filter(({ switchable, isOn }) => switchable.length && isOn !== enabled);
    const text = changed.length ? await switchAgents(changed, enabled) : l("Turned off.", "已关闭。");
    const others = enabled ? [] : agents.filter(({ switchable, isOn }) => !switchable.length && isOn).map(({ agent }) => agent);
    if (!others.length) return text;
    const names = others.join(l(", ", "、"));
    return `${text}${l(` ${names} still has it and can only turn it off in its own settings.`, `${names} 里还开着，只能在它自己的设置里关。`)}`;
  }

  /** Adds the server to the gateway and turns it on when it works as it is; otherwise it stays off and the message says what is missing. */
  async function shareThroughGateway(item: McpEntry): Promise<string> {
    const config = item.configs[0]!;
    const source = gatewaySourceFrom(config, Date.now());
    if (!source) throw new Error(l("This server has no command or address to copy.", "这个 MCP 没有启动命令或地址，加不进去。"));
    const [saved] = await model.importServers([source]);
    setSelection({ kind: "server", key: item.key, sourceId: source.id });
    // The values stay with the agent. Without them a server may start all the same and work on other data.
    const variables = [...config.envNames, ...config.headerNames];
    if (saved!.status !== "connected" || variables.length) {
      setTab("config");
      throw new Error(saved!.status === "connected"
        ? l(`Added, but not turned on: fill in ${variables.join(", ")} below first.`, `已加入，还没打开：先在右边「配置」里填好 ${variables.join("、")}。`)
        : l(`Added, but not turned on: it did not start. ${saved!.lastError ?? ""}`, `已加入，还没打开：它没有正常启动。${saved!.lastError ?? ""}`));
    }
    await model.importServers([{ ...saved!, enabled: true, updatedAt: Date.now() }]);
    const names = gatewayAgents.filter((agent) => !entryAgents(item).some((own) => own.agent === agent));
    return names.length
      ? l(`${names.join(", ")} can use it now.`, `${names.join("、")} 现在都能用它了。`)
      : l("Added. Agents can use it once they are connected to AgentRecall.", "已加入。其他 Agent 连接 AgentRecall 后就能用它。");
  }

  const toolNames = (item: McpEntry): string[] => {
    const answer = answers[item.key];
    const tools = answer?.state === "known" ? answer.tools : (item.source?.tools.length ? [item.source] : item.builtin).flatMap((source) => source.tools);
    return tools.map(({ name }) => name);
  };
  /** How much there is to a server and how much it is used; the tools themselves are listed at the right. */
  const summary = (item: McpEntry): string => {
    if (missingProgram(item)) return l("Cannot start: its program is gone", "启动不了：程序已经不在了");
    const tools = toolNames(item).length;
    const calls = item.usage?.calls ?? 0;
    return [
      ...(tools ? [l(`${tools} ${tools === 1 ? "tool" : "tools"}`, `${tools} 个工具`)] : []),
      calls ? l(`${calls.toLocaleString()} ${calls === 1 ? "call" : "calls"} in ${LIBRARY_DAYS} days`, `近 ${LIBRARY_DAYS} 天 ${calls.toLocaleString()} 次`) : l("Not used", "没用过"),
    ].join(" · ");
  };
  const row = (item: McpEntry) => {
    const isGone = isEntryGone(item);
    const isMissing = missingProgram(item) !== null;
    const state = isGone ? null : entrySwitch(item);
    const isOn = isEntryOn(item);
    return (
      <li key={item.key} className={`mcp-row${entry?.key === item.key ? " is-selected" : ""}${isOn ? "" : " is-off"}${isMissing ? " is-missing" : ""}`}>
        <button type="button" className="mcp-row-main" aria-current={entry?.key === item.key ? "true" : undefined} onClick={() => select({ kind: "server", key: item.key })}>
          <span className="mcp-row-name"><strong>{item.name}</strong>{entryAgents(item).map(({ agent }) => <AgentIcon key={agent} source={AGENT_SOURCE[agent]!} size={15} />)}</span>
          <span className={`mcp-row-summary${isMissing ? " is-bad" : ""}`}>
            {isMissing ? <AlertTriangle size={12} aria-hidden="true" /> : null}
            <span>{summary(item)}</span>
          </span>
        </button>
        {isGone ? null : state === null ? <span className="mcp-row-state" title={l("Turn it on or off in the agent's own settings", "只能在这个 Agent 自己的设置里开关")}>{isOn ? l("On", "已开启") : l("Off", "已关闭")}</span>
          : <Switch checked={state} disabled={busy || Boolean(model.busy)} label={item.name} onChange={(enabled) => void run(() => switchEntry(item, enabled))} />}
      </li>
    );
  };
  const teamRow = (item: TeamMcp) => (
    <li key={item.key} className={`mcp-row${teamItem?.key === item.key ? " is-selected" : ""}`}>
      <button type="button" className="mcp-row-main" aria-current={teamItem?.key === item.key ? "true" : undefined} onClick={() => select({ kind: "team", key: item.key })}>
        <span className="mcp-row-name"><strong>{item.server.name}</strong></span>
        <span className="mcp-row-summary">{l(`Shared by team ${item.team.name}`, `团队 ${item.team.name} 共享`)}</span>
      </button>
    </li>
  );
  const needle = query.trim().toLowerCase();
  const matches = (texts: readonly string[]) => !needle || texts.some((text) => text.toLowerCase().includes(needle));
  const shown = entries.filter((item) => matches([item.name, ...toolNames(item), ...item.configs.flatMap((config) => [commandLine(config), ...config.locations.map(({ agent }) => agent)])]));
  const sections = isReady ? [
    { title: l("Installed", "已安装"), rows: shown.filter((item) => !isEntryGone(item)).map(row) },
    { title: l("Removed", "已移除"), rows: shown.filter(isEntryGone).map(row) },
    { title: l("Team", "团队"), rows: teamItems.filter((item) => matches([item.server.name, item.team.name])).map(teamRow) },
  ].filter(({ rows }) => rows.length > 0) : [];

  const header = (title: string, description: ReactNode, actions: ReactNode) => (
    <header className="skill-head">
      <div><h2>{title}</h2><p>{description}</p></div>
      <div className="skill-head-actions">{actions}</div>
    </header>
  );

  /** Each agent with its own switch, and the way to give the server to more agents. */
  const renderPlaces = (item: McpEntry) => {
    const agents = entryAgents(item);
    const { source } = item;
    if (isEntryGone(item)) return null;
    const others = gatewayAgents.filter((agent) => !agents.some((own) => own.agent === agent));
    return (
      <ul className="mcp-places" aria-label={l("Agents that have it", "装在哪")}>
        {agents.map((place) => (
          <li key={place.agent} className="mcp-place">
            <AgentIcon source={AGENT_SOURCE[place.agent]!} size={15} decorative />
            <span>{place.agent}</span>
            {place.switchable.length ? (
              <Switch
                checked={place.isOn} disabled={busy} label={l(`${item.name} in ${place.agent}`, `${place.agent} 里的 ${item.name}`)}
                onChange={(enabled) => void run(() => switchAgents([place], enabled))}
              />
            ) : <em>{place.isOn ? l("On", "已开启") : l("Off", "已关闭")}</em>}
          </li>
        ))}
        {source ? (
          <li className="mcp-place" title={l("Agents connected to AgentRecall reach it through AgentRecall", "连了 AgentRecall 的 Agent 通过 AgentRecall 使用它")}>
            <Radio size={15} aria-hidden="true" />
            <span>{l("Other agents", "其他 Agent")}</span>
            {others.map((agent) => <AgentIcon key={agent} source={AGENT_SOURCE[agent]!} size={14} />)}
            <Switch checked={source.enabled} disabled={busy || Boolean(model.busy)} label={l(`${item.name} for other agents`, `其他 Agent 使用 ${item.name}`)} onChange={() => void run(() => model.toggleServer(source.id))} />
          </li>
        ) : (
          <li className="mcp-place is-add">
            {item.builtin.length ? <Button size="sm" icon={<Plus size={14} />} onClick={() => setClientsOpen(true)}>{l("Connect other agents", "连接其他 Agent")}</Button>
              : <Button size="sm" icon={<Plus size={14} />} disabled={busy || missingProgram(item) !== null} onClick={() => { setSharing(true); void run(() => shareThroughGateway(item)).finally(() => setSharing(false)); }}>{sharing ? l("Starting it…", "正在启动它…") : l("Let other agents use it", "给其他 Agent 用")}</Button>}
          </li>
        )}
      </ul>
    );
  };

  const renderTools = (item: McpEntry) => {
    const used = new Map(item.usage?.tools.map((tool) => [tool.name, tool]));
    const sources = item.source?.tools.length ? [item.source] : item.builtin;
    const answer = entryRef ? answers[item.key] : undefined;
    const known = answer?.state === "known" ? answer.tools : [];
    const listed = new Set([...known, ...sources.flatMap(({ tools }) => tools)].map(({ name }) => name));
    const others = [...used.keys()].filter((name) => !listed.has(name)).map((name) => ({ name, description: "" }));
    const byUse = <T extends { name: string }>(tools: readonly T[]) => [...tools].sort((left, right) => (used.get(right.name)?.calls ?? 0) - (used.get(left.name)?.calls ?? 0));
    const row = (tool: { name: string; description?: string }, control?: ReactNode) => {
      const count = used.get(tool.name);
      return (
        <li key={tool.name}>
          {control}
          <div><code>{tool.name}</code>{tool.description ? <p title={tool.description}>{tool.description}</p> : null}</div>
          {count ? <span className="mcp-count">{l(`${count.calls}×`, `${count.calls} 次`)}</span> : null}
        </li>
      );
    };
    const askAgain = (label: string) => <Button size="sm" onClick={() => void ask(item.key, entryRef!, true)}>{label}</Button>;
    return (
      <div className="mcp-tool-list">
        {sources.map((source) => (
          <section key={source.id}>
            {item.builtin.length ? (
              <h4>
                {source.id === "agent-recall-skills" ? l("Skills", "Skill") : l("Sessions", "历史会话")}
                <Switch checked={source.enabled} disabled={Boolean(model.busy)} label={l("Offer these tools", "开放这组工具")} onChange={() => void run(() => model.toggleServer(source.id))} />
              </h4>
            ) : null}
            <ul>
              {byUse(source.tools).map((tool) => row(tool, (
                <Switch
                  checked={source.enabled && !source.disabledTools?.includes(tool.name)} disabled={Boolean(model.busy) || !source.enabled}
                  label={tool.name} onChange={() => void run(() => model.toggleTool(source.id, tool.name))}
                />
              )))}
            </ul>
          </section>
        ))}
        {missingProgram(item) && !entryRef && listed.size === 0 ? <p className="skill-empty-note">{l("It has to start before it can say what it can do.", "它能启动之后，才能读到有哪些能力。")}</p> : null}
        {answer?.state === "asking" ? <p className="skill-empty-note" role="status">{l("Asking it what it can do…", "正在问它有哪些能力…")}</p> : null}
        {answer?.state === "unasked" ? (
          <div className="mcp-ask"><p>{l("Its tools are not known yet. Asking starts it once and stops it again.", "还不知道它有哪些能力。读取时会启动它一次，读完就关掉。")}</p>{askAgain(l("Ask it", "读取它的能力"))}</div>
        ) : null}
        {answer?.state === "failed" ? (
          <div className="mcp-ask"><Notice kind="error">{l(`It did not answer: ${answer.message}`, `没有读到，它没有正常启动：${answer.message}`)}</Notice>{askAgain(l("Try again", "再试一次"))}</div>
        ) : null}
        {known.length ? <ul>{byUse(known).map((tool) => row(tool))}</ul> : null}
        {answer?.state === "known" && known.length === 0 ? <p className="skill-empty-note">{l("It offers no tools.", "它没有提供任何工具。")}</p> : null}
        {others.length ? (
          <section>
            <h4>{listed.size ? l("Called, but not offered now", "调用过，但现在没有") : l("Tools that were called", "调用过的工具")}</h4>
            <ul>{others.map((tool) => row(tool))}</ul>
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
    const missing = missingProgram(item);
    const tabs: Array<{ value: Tab; label: string }> = [
      { value: "tools" as const, label: l("Tools", "工具") },
      ...(item.usage ? [{ value: "calls" as const, label: l("Calls", "调用记录") }] : []),
      ...(item.configs.length || item.source ? [{ value: "config" as const, label: l("Settings", "配置") }] : []),
    ];
    const shownTab = tabs.some(({ value }) => value === tab) ? tab! : "tools";
    const files = [...new Set(item.configs.flatMap(({ locations }) => locations.map(({ file }) => file)))];
    const description = item.key === AGENT_RECALL_KEY && item.builtin.length
      ? l("Built into AgentRecall: lets agents search past Sessions and Skills", "AgentRecall 自带：让 Agent 搜索历史会话和 Skill")
      : first ? <code>{commandLine(first)}</code>
        : item.source ? <code>{commandLine({ command: item.source.command ?? null, args: item.source.args, url: item.source.url ?? null })}</code>
          : l("No agent on this machine has it any more", "已经不在任何 Agent 里了");
    const more: MenuItem[] = files.map((file) => ({ key: `reveal:${file}`, label: revealLabel, hint: file, icon: <FolderOpen size={14} />, onSelect: () => revealFile(file) }));
    return (
      <>
        {header(item.name, description, <>
          {files.length === 1 ? <Button size="sm" icon={<ExternalLink size={14} />} onClick={() => openFile(files[0]!)}>{l("Open settings", "打开配置")}</Button> : null}
          {more.length ? <MenuButton label={l("More actions", "更多操作")} icon={<MoreHorizontal size={15} />} className={buttonClass("secondary", "sm", true)} items={more} /> : null}
        </>)}
        {missing ? <Notice kind="error">{l(`Its program does not exist: ${missing}. Install it again, or correct the path in its settings.`, `找不到它的启动程序：${missing}。重新安装它，或在配置里改成正确的路径。`)}</Notice> : null}
        {renderPlaces(item)}
        <section className="skill-body">
          <Segmented<Tab> label={l("Server details", "MCP 详情")} value={shownTab} options={tabs} onChange={(next) => { if (mayLeave()) setTab(next); }} />
          {shownTab === "tools" ? renderTools(item)
            : shownTab === "calls" ? (
              <div className="mcp-calls-pane">
                {problems.length ? (
                  <Button
                    size="sm"
                    variant={onlyFailed ? "primary" : "secondary"}
                    aria-pressed={onlyFailed}
                    onClick={() => setOnlyFailed(!onlyFailed)}
                  >
                    {onlyFailed ? l("Show all calls", "显示全部调用") : l(`Only failed (${problems.length})`, `仅看失败 (${problems.length})`)}
                  </Button>
                ) : null}
                {onlyFailed ? <McpProblemList key={item.key} problems={problems} command={first ? commandLine(first) : null} language={language} onOpen={onOpenStep} />
                  : <McpSessionList key={item.key} sessions={item.usage!.sessions} language={language} onOpen={onOpenStep} />}
              </div>
            )
                  : (
                    <div className="mcp-configs">
                      {item.source && model.draft?.id === item.source.id ? <div className="automation-page is-inline"><McpSourceEditor language={language} model={model} /></div> : null}
                      {item.configs.map(renderConfig)}
                      {item.configs.length ? <p className="mcp-config-note">{l("Values of variables, headers and arguments that look like keys are not shown.", "环境变量、请求头和像密钥的参数值不会显示。")}</p> : null}
                    </div>
                  )}
        </section>
      </>
    );
  };

  const renderTeamItem = ({ team: owner, server }: TeamMcp) => {
    const variables = server.transport === "stdio" ? Object.keys(server.env) : Object.keys(server.headers);
    return (
      <>
        {header(server.name, l(`Shared by team ${owner.name}`, `团队 ${owner.name} 共享`), <>
          <Button size="sm" variant="primary" icon={<Copy size={14} />} disabled={busy} onClick={() => void run(async () => {
            const msg = await copy.run({ kind: "mcp", operation: "update", value: server }, owner);
            await reloadSources();
            return msg;
          })}>{copy.label}</Button>
          {onOpenTeamSpace ? <Button size="sm" onClick={onOpenTeamSpace}>{l("Edit in Team Space", "去团队空间编辑")}</Button> : null}
        </>)}
        <section className="skill-body"><div className="mcp-configs"><section className="mcp-config">
          <pre className="catalog-code">{server.transport === "stdio" ? [server.command, ...server.args].join(" ") : server.url}</pre>
          {variables.length ? <p>{l("Variables: ", "变量：")}<code>{variables.join("  ")}</code></p> : null}
        </section></div></section>
      </>
    );
  };

  const addItems: MenuItem[] = [
    { key: "new", label: l("Add an MCP server…", "新建 MCP…"), icon: <Plus size={14} />, onSelect: () => { if (!mayLeave()) return; setSelection({ kind: "server", key: "", sourceId: model.create() }); setTab("config"); setNotice(null); } },
    { key: "json", label: l("Import from JSON…", "从 JSON 导入…"), icon: <FileJson size={14} />, onSelect: () => { if (mayLeave()) setImportOpen(true); } },
    { key: "refresh", label: l("Look again", "重新查找"), icon: <RefreshCw size={14} />, onSelect: () => { setAnswers({}); setRefreshKey((value) => value + 1); } },
    { key: "clients", label: l("Connect agents…", "连接客户端…"), icon: <Radio size={14} />, onSelect: () => { if (mayLeave()) setClientsOpen(true); } },
  ];

  return (
    <section className="mcp-page" aria-label="MCP">
      <ResizableSplit
        className="mcp-split"
        label={l("Resize the MCP list", "调整 MCP 列表宽度")}
        storageKey="agent-recall-library-split"
        initialWidth={280}
        minWidth={220}
        maxWidth={380}
        collapsed={sidebarCollapsed}
      >
        <div className="mcp-list">
          <div className="mcp-list-head">
            <CatalogSearch value={query} onChange={setQuery} placeholder={l("Search", "搜索")} label={l("Search MCP servers", "搜索 MCP")} />
            <MenuButton label={l("Add an MCP server", "添加 MCP")} text={l("Add", "添加")} icon={<Plus size={14} />} className={buttonClass("secondary", "sm")} items={addItems} />
          </div>
          {sections.map(({ title, rows }) => (
            <section key={title} aria-label={title}>
              <h3>{title}</h3>
              <ul>{rows}</ul>
            </section>
          ))}
          {sections.length === 0 ? <p className="skill-empty-note">{!isReady ? l("Looking for MCP servers…", "正在查找 MCP…") : needle ? l("Nothing matches.", "没有匹配的结果。") : l("No MCP servers yet.", "还没有 MCP。")}</p> : null}
        </div>
        <div className="mcp-detail">
          {notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : null}
          {errors.map((message) => <Notice key={message} kind="error">{message}</Notice>)}
          {(catalog?.problems ?? []).map((problem) => <Notice key={problem.file} kind="error">{problem.message}</Notice>)}
          {team.problems.map((problem) => <Notice key={problem.team} kind="error">{problem.team ? `${problem.team}: ` : ""}{problem.message}</Notice>)}
          {model.error && model.error !== notice?.text && !(entry?.source && model.draft?.id === entry.source.id && tab === "config") ? <Notice kind="error">{model.error}</Notice> : null}
          {teamItem ? renderTeamItem(teamItem) : entry ? renderEntry(entry) : isReady ? (
            <EmptyState title={l("No MCP servers yet", "还没有 MCP")} description={l("Servers set up in your agents show up here.", "在 Agent 里配置的 MCP 会显示在这里。")} />
          ) : null}
        </div>
      </ResizableSplit>
      <div className="automation-page is-inline">
        {importOpen ? <McpJsonImport language={language} onClose={() => setImportOpen(false)} onImport={model.importServers} /> : null}
        {clientsOpen ? <McpClientConnectionsDialog language={language} servers={model.servers} onChanged={() => setRefreshKey((value) => value + 1)} onClose={() => { setClientsOpen(false); setRefreshKey((value) => value + 1); }} /> : null}
      </div>
    </section>
  );
}
