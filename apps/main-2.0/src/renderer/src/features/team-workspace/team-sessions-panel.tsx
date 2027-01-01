import { useEffect, useRef, useState } from "react";
import { ArrowDown, Check, ChevronLeft, ChevronRight, Download, FolderOpen, LoaderCircle, MessagesSquare, X } from "lucide-react";
import type { TeamSessionFetchState, TeamSessionSnapshot, TeamSessionTurnsPage, TeamSessionPage, TeamSharedSession } from "../../../../shared/team-sessions";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import type { TeamRequest } from "../../../../shared/ipc/team-workspace";
import type { LanguageMode } from "../../language";
import type { TeamSelection } from "./team-workspace-page";
import { ResizableSplit } from "../../components/resizable-split";
import { teamSessionReadCache } from "./team-session-read-cache";
import { HighlightedSearchText } from "../../search-highlight";
import { SOURCE_LABEL } from "../../session-ui";
import { isSessionSource } from "../../../../core/session-sources";
import { SearchBox } from "../search/search-box";
import { TeamSessionReader } from "./team-session-reader";

const itemKey = (item: { id: number; digest: string }) => `${item.id}:${item.digest}`;
const active = (phase?: TeamSessionFetchState["phase"]) => phase === "queued" || phase === "downloading" || phase === "indexing";

export function TeamSessionsPanel({
  selection,
  language,
  refreshKey = 0,
  api = window.sessionSearch.teamWorkspace,
  onPull,
  pullBusy = false,
  hasBoundDirectories = false,
  onOpenDirectories,
}: {
  selection: TeamSelection;
  language: LanguageMode;
  refreshKey?: number;
  api?: TeamWorkspaceApi;
  onPull?: () => void;
  pullBusy?: boolean;
  hasBoundDirectories?: boolean;
  onOpenDirectories?: () => void;
}) {
  const l = (en: string, zh: string) => language === "zh" ? zh : en;
  const { team, enabled } = selection;
  const cache = teamSessionReadCache(api);
  const scope = { teamId: team.id, repository: team.repository };
  const [list, setList] = useState<TeamSessionPage | null>(null);
  const [page, setPage] = useState(1), [pollVersion, setPollVersion] = useState(0);
  const [selected, setSelected] = useState<TeamSharedSession | null>(null);
  const [snapshot, setSnapshot] = useState<TeamSessionSnapshot | null>(null);
  const [firstPage, setFirstPage] = useState<TeamSessionTurnsPage | null>(null);
  const [states, setStates] = useState<TeamSessionFetchState[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [includeTools, setIncludeTools] = useState(false);
  const searchIncludesTools = searchQuery.length > 0 && includeTools;
  const [loading, setLoading] = useState(false), [opening, setOpening] = useState(false);
  const [error, setError] = useState(""), [feedback, setFeedback] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const inFlight = useRef(new Set<string>()), generation = useRef(0);
  const stateFor = (item: TeamSharedSession): TeamSessionFetchState | undefined => {
    const cached = cache.peek({ action: "session-open", scope, id: item.id, digest: item.digest });
    if (cached?.ok && cached.data.kind === "session-open") return { id: item.id, digest: item.digest, phase: "ready", source: cached.data.value.records[0]?.source ?? states.find(state => itemKey(state) === itemKey(item))?.source };
    return states.find(state => itemKey(state) === itemKey(item));
  };
  const agentLabel = (source?: string) => source ? isSessionSource(source) ? SOURCE_LABEL[source] : source : l("Agent unknown", "Agent 未知");
  const selectedState = selected ? stateFor(selected) : undefined;
  const phaseLabel = (phase?: TeamSessionFetchState["phase"]) => {
    switch (phase) {
      case "queued": return l("Queued", "等待同步");
      case "downloading": return l("Syncing", "同步中");
      case "indexing": return l("Indexing", "建立索引");
      case "ready": return l("Ready", "可阅读");
      case "failed": return l("Failed", "失败");
      case "cancelled": return l("Cancelled", "已取消");
      default: return l("Pull required", "等待 Pull");
    }
  };
  useEffect(() => {
    let live = true;
    generation.current++;
    const request = { action: "session-list" as const, scope, page, query: searchQuery, mode: "turns" as const, includeTools: searchIncludesTools };
    const previous = enabled ? cache.peek(request) : undefined;
    const cachedList = previous?.ok && previous.data.kind === "session-list" ? previous.data.value : null;
    setList(cachedList); setSelected(null); setSnapshot(null); setFirstPage(null); setStates([]); setError(""); setPending([]);
    if (enabled) {
      setLoading(!cachedList);
      void api.request(request).then(reply => {
        if (!live) return;
        if (!reply.ok) setError(reply.error.message);
        else if (reply.data.kind === "session-list") { cache.remember(request, reply); setList(reply.data.value); }
      }).catch(() => { if (live) setError(l("Could not load shared sessions.", "共享会话读取失败，请刷新重试。")); }).finally(() => { if (live) setLoading(false); });
    }
    return () => { live = false; generation.current++; };
  }, [api, team.id, team.repository, enabled, page, refreshKey, searchQuery, searchIncludesTools]);
  useEffect(() => {
    if (!list || !enabled) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const reply = await api.request({ action: "session-status", scope, items: list.items.map(({ id, digest }) => ({ id, digest })) });
        if (!live) return;
        if (!reply.ok) { setError(reply.error.message); return; }
        if (reply.data.kind === "session-status") {
          setStates(reply.data.value);
          if (reply.data.value.some(state => active(state.phase))) timer = setTimeout(() => void poll(), 1000);
        }
      } catch { if (live) setError(l("Could not refresh download status.", "下载状态读取失败，请刷新重试。")); }
    };
    void poll();
    // Only polling belongs to this page. Accepted downloads belong to the app.
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [api, list, team.id, team.repository, enabled, pollVersion]);
  useEffect(() => {
    let live = true;
    if (!selected || selectedState?.phase !== "ready") { setSnapshot(null); setFirstPage(null); setOpening(false); return; }
    const request = { action: "session-open" as const, scope, id: selected.id, digest: selected.digest };
    const turnsRequest = { action: "session-turns" as const, scope, id: selected.id, digest: selected.digest, record: selected.match?.record ?? 0, offset: selected.match?.offset ?? 0 };
    const previous = cache.peek(request), previousTurns = cache.peek(turnsRequest);
    if (previous?.ok && previous.data.kind === "session-open" && previousTurns?.ok && previousTurns.data.kind === "session-turns") {
      setSnapshot(previous.data.value); setFirstPage(previousTurns.data.value); setOpening(false);
    } else {
      setSnapshot(null); setFirstPage(null); setOpening(true);
      void Promise.all([cache.read(request), cache.read(turnsRequest)]).then(([reply, turns]) => {
        if (!live) return;
        if (!reply.ok) setError(reply.error.message);
        else if (!turns.ok) setError(turns.error.message);
        else if (reply.data.kind === "session-open" && turns.data.kind === "session-turns") { setSnapshot(reply.data.value); setFirstPage(turns.data.value); }
      }).catch(() => { if (live) setError(l("Could not open session.", "会话读取失败，请重试。")); }).finally(() => { if (live) setOpening(false); });
    }
    return () => { live = false; };
  }, [api, selected, selectedState?.phase, team.id, team.repository]);
  async function run(request: TeamRequest, item: TeamSharedSession) {
    const current = generation.current, key = `${current}:${itemKey(item)}`;
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key); setPending([...inFlight.current].filter(value => value.startsWith(`${current}:`)).map(value => value.slice(value.indexOf(":") + 1))); setError(""); setFeedback("");
    try {
      const reply = await api.request(request);
      if (current !== generation.current) return;
      if (!reply.ok) setError(reply.error.message);
      else if (reply.data.kind === "session-fetch") {
        const state = reply.data.value;
        setStates(values => [...values.filter(value => itemKey(value) !== itemKey(item)), state]);
      } else if (reply.data.kind === "complete") {
        setFeedback(reply.data.message);
        if (request.action === "session-withdraw") {
          setList((current) => current ? { ...current, items: current.items.filter((entry) => itemKey(entry) !== itemKey(item)) } : current);
          setSelected((current) => current && itemKey(current) === itemKey(item) ? null : current);
        }
      }
      setPollVersion(value => value + 1);
    } catch { if (current === generation.current) setError(l("Request failed. Try again.", "请求未完成，请重试。")); }
    finally { inFlight.current.delete(key); if (current === generation.current) setPending([...inFlight.current].filter(value => value.startsWith(`${current}:`)).map(value => value.slice(value.indexOf(":") + 1))); }
  }
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const visible = list?.items ?? [];
  const locale = language === "zh" ? "zh-CN" : "en-US";
  const isEmptyInitial = !loading && !searchQuery && visible.length === 0 && page === 1;
  const isEmptySearch = !loading && Boolean(searchQuery) && visible.length === 0 && page === 1;
  useEffect(() => { setConfirmWithdraw(false); }, [selected?.id, selected?.digest]);
  return <section className="team-session-browser">
    {!isEmptyInitial ? (
      <header className="team-session-toolbar">
        <SearchBox
          platform={window.sessionSearch?.platform ?? "linux"}
          placeholder={l("Search shared sessions…", "搜索共享会话…")}
          recentLabel={l("Recent searches", "最近搜索")}
          clearRecentLabel={l("Clear", "清空")}
          deleteRecentLabel={l("Delete recent search", "删除最近搜索")}
          submittedValue={searchQuery}
          showResumeShortcut={false}
          onSearch={value => { setSearchQuery(value.trim()); setPage(1); }}
        />
        <label className="team-session-search-option" title={l("Search tool responses as well as conversation text. Does not change the reader.", "将工具返回内容纳入搜索，不影响会话阅读。")}>
          <input type="checkbox" checked={includeTools} disabled={!enabled} onChange={event => { setIncludeTools(event.currentTarget.checked); if (searchQuery) setPage(1); }} />
          <span>{l("Include tool output in search", "搜索包含工具输出")}</span>
        </label>
        <span className="team-session-count" aria-live="polite">{list ? `${list.items.length} ${l("sessions", "条")}` : ""}</span>
      </header>
    ) : null}
    {error && <p role="alert" className="team-workspace-error">{error}</p>}{feedback && <p role="status" className="team-workspace-notice">{feedback}</p>}
    {isEmptyInitial ? (
      <div className="team-session-empty-card">
        <span className="team-avatar"><MessagesSquare size={22} aria-hidden="true" /></span>
        <h3>{enabled ? l("No shared sessions yet", "还没有同步到团队共享会话") : l("Team sync is paused", "团队同步已停用")}</h3>
        <p>{enabled
          ? l("Pull updates from the team repository to read shared conversations, or click \"Share to team\" inside any local session to publish one manually.", "点击下方拉取按钮即可同步成员分享的对话；也可以在任意本地会话详情页点击「分享到团队」手动发布。")
          : l("Re-enable team features in the banner above or in Settings → Team to sync and browse shared sessions.", "请在上方提示条或「设置 → 团队」中重新启用团队功能后，再拉取与浏览共享会话。")}</p>
        {enabled && (onPull || onOpenDirectories) ? (
          <div className="team-session-empty-actions">
            {onPull ? (
              <button type="button" className="team-button is-primary" disabled={!enabled || pullBusy} onClick={onPull}>
                {pullBusy ? <LoaderCircle size={14} className="team-session-spinner" aria-hidden="true" /> : <ArrowDown size={14} aria-hidden="true" />}
                <span>{pullBusy ? l("Pulling…", "拉取中…") : l("Pull team updates", "立即 Pull 同步")}</span>
              </button>
            ) : null}
            {onOpenDirectories ? (
              <button type="button" className="team-button" onClick={onOpenDirectories}>
                <FolderOpen size={14} aria-hidden="true" />
                <span>{hasBoundDirectories ? l("Manage working directories", "管理工作目录") : l("Bind working directory", "绑定本地工作目录")}</span>
              </button>
            ) : null}
          </div>
        ) : null}
        {enabled && !hasBoundDirectories ? (
          <small className="team-session-empty-hint">{l("Tip: bind a local project folder if you also want team Skills, rules, and MCP synced into it.", "提示：如需同时将团队 Skills、规范文档与 MCP 同步到本机项目，请先绑定本地工作目录。")}</small>
        ) : null}
      </div>
    ) : isEmptySearch ? (
      <div className="team-session-empty-card">
        <span className="team-avatar"><MessagesSquare size={22} aria-hidden="true" /></span>
        <h3>{l(`No shared sessions match "${searchQuery}"`, `没有匹配「${searchQuery}」的共享会话`)}</h3>
        <div className="team-session-empty-actions">
          <button type="button" className="team-button" onClick={() => { setSearchQuery(""); setPage(1); }}>
            {l("Clear search", "清空搜索")}
          </button>
        </div>
      </div>
    ) : (
    <ResizableSplit className="team-session-split" label={l("Session list width", "会话列表宽度")} storageKey="agentrecall.team-session-list-width" initialWidth={340} minWidth={250} maxWidth={480} minContentWidth={400}>
      <div className="team-session-list-pane">
        <div className="team-session-list" aria-label={l("Shared session list", "共享会话列表")}>
          {loading ? <p className="team-session-placeholder" role="status">{l("Loading…", "正在读取…")}</p> : visible.map(item => {
            const phase = stateFor(item)?.phase, key = itemKey(item);
            return <div className={`session-row team-session-row ${selected && itemKey(selected) === key && selected.match?.turnId === item.match?.turnId ? "selected" : ""}`} key={`${key}:${item.match?.turnId ?? "session"}`}>
              <button type="button" className="team-session-select session-main" onClick={() => {
                const cached = cache.peek({ action: "session-open", scope, id: item.id, digest: item.digest });
                const turns = cache.peek({ action: "session-turns", scope, id: item.id, digest: item.digest, record: item.match?.record ?? 0, offset: item.match?.offset ?? 0 });
                setSelected(item); setError("");
                setSnapshot(cached?.ok && cached.data.kind === "session-open" && turns?.ok ? cached.data.value : null);
                setFirstPage(turns?.ok && turns.data.kind === "session-turns" ? turns.data.value : null);
              }} aria-pressed={selected?.id === item.id && selected?.match?.turnId === item.match?.turnId}>
                <span className="session-title"><span className="session-name">{item.title}</span></span>
                <span className="session-meta"><span className="team-session-agent">{agentLabel(item.source ?? stateFor(item)?.source)}</span><span>{item.local ? l("Local · pending Push", "本地 · 待上传") : item.author}</span><span>{new Date(item.createdAt).toLocaleDateString(locale)}</span></span>
                {item.match && <span className="team-session-match">Turn {item.match.turnIndex + 1} · <HighlightedSearchText text={item.match.snippet} terms={[searchQuery]}/></span>}
                <span className={`team-session-status ${phase ?? "remote"}`}>{active(phase) ? <LoaderCircle size={12} className="team-session-spinner"/> : phase === "ready" ? <Check size={12}/> : null}{phaseLabel(phase)}</span>
              </button>
            </div>;
          })}
          {!loading && !visible.length && <div className="team-session-placeholder"><MessagesSquare size={24}/><p>{searchQuery ? l("No matching sessions", "没有匹配的会话") : l("No shared sessions yet", "本地没有共享会话，请先 Pull")}</p></div>}
        </div>
        {visible.length > 0 || page > 1 ? (
          <footer className="team-session-pagination"><button type="button" className="icon-button" aria-label={l("Previous page", "上一页会话")} disabled={loading || page === 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={15}/></button><span>{page}</span><button type="button" className="icon-button" aria-label={l("Next page", "下一页会话")} disabled={loading || !list?.hasMore || page >= 100} onClick={() => setPage(value => value + 1)}><ChevronRight size={15}/></button></footer>
        ) : null}
      </div>
      <div className="team-session-detail-pane">
        {selected ? <>
          <header className="detail-header"><div><div className="detail-badges"><span className="source-badge">{agentLabel(selected.source ?? selectedState?.source)}</span><span className="team-session-status">{phaseLabel(selectedState?.phase)}</span></div><h3 className="detail-title-row">{selected.title}</h3><div className="session-meta"><span>{selected.author}</span><span>{new Date(selected.createdAt).toLocaleDateString(locale)}</span></div></div>
            <div className="team-session-detail-actions">
              <button type="button" className="team-button is-primary" disabled={!enabled || !snapshot || opening || pending.includes(itemKey(selected))} onClick={() => void run({ action: "session-restore", scope, id: selected.id, digest: selected.digest }, selected)}><Download size={14}/>{l("Export as Session", "导出为 Session")}</button>
              {(["markdown", "json"] as const).map(format => <button type="button" key={format} className="team-button" disabled={!enabled || !snapshot || opening || pending.includes(itemKey(selected))} onClick={() => void run({ action: "session-export", scope, id: selected.id, digest: selected.digest, format }, selected)}><Download size={14}/>{format === "markdown" ? l("Export MD", "导出 MD") : l("Export JSON", "导出 JSON")}</button>)}
              <button type="button" className="icon-button" aria-label={l("Close reader", "关闭阅读")} onClick={() => setSelected(null)}><X size={16}/></button></div>
          </header>
          <div className="team-session-detail-body">
            {snapshot ? <TeamSessionReader key={`${team.id}:${itemKey(selected)}:${selected.match?.turnId ?? "session"}`} query={searchQuery} snapshot={snapshot} initialPage={firstPage} item={selected} scope={scope} api={api} language={language}/> : <div className="team-session-placeholder">
              {opening || active(selectedState?.phase) ? <LoaderCircle size={26} className="team-session-spinner"/> : <MessagesSquare size={30}/>}
              <h3>{opening ? l("Opening…", "正在打开…") : active(selectedState?.phase) ? phaseLabel(selectedState?.phase) : l("Pull to prepare this session", "请先 Pull 同步这条会话")}</h3>
              <p>{selectedState?.error ?? (active(selectedState?.phase) ? l("You can browse other sessions. This continues in the background.", "可以继续浏览其他会话，任务会在后台继续。") : l("Use Pull above. Searching and reading use only local data.", "点击上方 Pull 完成同步；搜索和阅读仅使用本地数据。"))}</p>

            </div>}
          </div>
          {selected.canWithdraw && (
            <footer className="team-session-reader-footer">
              {confirmWithdraw ? (
                <div className="team-withdraw-confirm" role="group" aria-label={l("Confirm withdrawing share", "确认撤回分享")}>
                  <span>{l("Withdraw this shared session from the team repository? Your local session stays intact.", "从团队仓库撤回这条分享？本地原会话会保留。")}</span>
                  <button
                    type="button"
                    className="team-withdraw-danger"
                    disabled={!enabled || pending.includes(itemKey(selected))}
                    onClick={() => {
                      setConfirmWithdraw(false);
                      void run({ action: "session-withdraw", scope, id: selected.id }, selected);
                    }}
                  >
                    {pending.includes(itemKey(selected)) ? l("Withdrawing…", "撤回中…") : l("Confirm withdraw", "确认撤回")}
                  </button>
                  <button type="button" onClick={() => setConfirmWithdraw(false)}>
                    {l("Cancel", "取消")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!enabled || pending.includes(itemKey(selected))}
                  onClick={() => setConfirmWithdraw(true)}
                >
                  {pending.includes(itemKey(selected)) ? l("Withdrawing…", "撤回中…") : l("Withdraw share", "撤回分享")}
                </button>
              )}
            </footer>
          )}
        </> : <div className="team-session-placeholder"><MessagesSquare size={32}/><h3>{visible.length > 0 ? l("Select a session", "选择一条会话") : l("No shared sessions ready", "暂无可阅读的共享会话")}</h3><p>{visible.length > 0 ? l("Read shared conversations and tool calls here.", "在这里阅读团队共享的对话与工具调用。") : l("Click Pull above to sync shared sessions, then read conversations and tool calls here.", "点击上方「Pull」同步团队共享会话后，即可在此阅读对话与工具调用。")}</p></div>}
      </div>
    </ResizableSplit>
    )}
  </section>;
}
