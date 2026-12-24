import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { ArrowDown, ArrowUp, Download, RefreshCw, Search, X } from "lucide-react";
import {
  HEALTH_MIN_TURNS,
  NEAR_WINDOW_FILL_PERCENT,
  buildObservabilityReport,
  judgeSessionDimension,
  type FindingAction,
  type HealthDimensionKey,
  type ObservabilityReport,
} from "../../../../core/agent-observability-report";
import { formatRelativeTime } from "../../../../core/format-session";
import type { IndexStatus } from "../../../../core/indexer";
import type { ObservabilitySessionRow, SessionStats, SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { statsPeriodLabel } from "../../session-ui";
import { formatUsd } from "../workbench/workbench-economics";
import { AgentDiagnostics, groupDiagnostics } from "./agent-diagnostics";
import { ModelDiagnostics } from "./model-diagnostics";
import {
  AgentTable,
  AttributionCard,
  CacheBreaksCard,
  Card,
  FindingsCard,
  HealthCard,
  KpiGrid,
  PressureCard,
  SubagentCard,
  ToolsCard,
  agentColor,
  type ToolsTab,
} from "./observability-sections";

const PERIODS: SessionStatsPeriod[] = ["today", "sevenDay", "thirtyDay", "allTime"];
const SESSION_PAGE_SIZE = 20;
const SECTION_SESSIONS = 10;
const SECTION_TOOLS = 8;
const SECTION_CACHE_BREAKS = 11;

export interface AgentObservabilityPageProps {
  active?: boolean;
  language: LanguageMode;
  indexStatus?: IndexStatus | null;
  /** Opens a session, focused on `focus` (span IDs or a specific turn) when a finding points at one. */
  onOpenSessionByKey: (sessionKey: string, focus?: readonly string[] | SessionTurnSummary) => void;
  /** Opens the Session focused on its first failed Turn. */
  onOpenFailedTurn: (sessionKey: string) => void;
  loadStats?: (period: SessionStatsPeriod) => Promise<SessionStats>;
  loadSessionTurns?: (sessionKey: string) => Promise<SessionTurnSummary[]>;
  focusRequest?: { harnessId: string; requestId: number };
}

type LoadState = { status: "loading" } | { status: "ready" } | { status: "error"; message: string };
type SortKey = "peakFill" | "calls" | "cost" | "errors" | "lastActivity";
interface DimensionFilter {
  harnessId: string | null;
  dimension: HealthDimensionKey;
}

function sortValue(row: ObservabilitySessionRow, key: SortKey): number {
  switch (key) {
    case "peakFill":
      return row.peakFillPercent;
    case "calls":
      return row.callCount;
    case "cost":
      return row.estimatedCostUsd + row.subagentCostUsd;
    case "errors":
      return row.errorTurnCount;
    case "lastActivity":
      return row.lastActivityAt;
  }
}

function projectName(projectPath: string): string {
  const normalized = projectPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function formatDay(ms: number, language: LanguageMode): string {
  const date = new Date(ms);
  return language === "zh"
    ? `${date.getMonth() + 1}月${date.getDate()}日`
    : date.toLocaleDateString("en", { month: "short", day: "numeric" });
}

function dimensionName(key: HealthDimensionKey, language: LanguageMode): string {
  switch (key) {
    case "stability":
      return localize(language, "stability", "稳定");
    case "redundancy":
      return localize(language, "redundancy", "冗余");
    case "cache":
      return localize(language, "cache", "缓存");
  }
}

function coverageWarnings(stats: SessionStats, report: ObservabilityReport, language: LanguageMode): string[] {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const warnings: string[] = [];
  if (stats.observability?.callLimitReached) {
    warnings.push(l("Too many calls: only the most recent 250K were analyzed", "调用过多，只分析了最近 25 万次"));
  }
  for (const agent of report.agents) {
    if (!agent.hasToolData) warnings.push(l(`${agent.label} records no tool calls`, `${agent.label} 没有工具调用数据`));
    else if (!agent.hasToolDurations) warnings.push(l(`${agent.label} records no tool durations`, `${agent.label} 没有工具耗时数据`));
    if (agent.cacheHitPercent === null) warnings.push(l(`${agent.label} records no cache reads`, `${agent.label} 没有缓存数据`));
  }
  return warnings;
}

export function AgentObservabilityPage({
  active = true,
  language,
  indexStatus,
  onOpenSessionByKey,
  onOpenFailedTurn,
  loadStats,
  loadSessionTurns = (sessionKey) => window.sessionSearch.listSessionTurns(sessionKey),
  focusRequest,
}: AgentObservabilityPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [period, setPeriod] = useState<SessionStatsPeriod>("sevenDay");
  const [view, setView] = useState<"overview" | "issues" | "models">("overview");
  const [harnessFilter, setHarnessFilter] = useState(focusRequest?.harnessId ?? "all");
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [toolsTab, setToolsTab] = useState<ToolsTab>("tools");
  const [query, setQuery] = useState("");
  const [nearWindowOnly, setNearWindowOnly] = useState(false);
  const [dimensionFilter, setDimensionFilter] = useState<DimensionFilter | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "peakFill", descending: true });
  const [visibleCount, setVisibleCount] = useState(SESSION_PAGE_SIZE);
  const requestIdRef = useRef(0);
  const pageRef = useRef<HTMLDivElement | null>(null);

  const fetchStats = useCallback(
    async (targetPeriod: SessionStatsPeriod) => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      setLoadState({ status: "loading" });
      try {
        const loaded = loadStats
          ? await loadStats(targetPeriod)
          : await window.sessionSearch.getStats({
              period: targetPeriod,
              origin: "ordinary",
              includeObservability: true,
            });
        if (requestIdRef.current !== requestId) return;
        setStats(loaded);
        setLoadState({ status: "ready" });
      } catch (error) {
        if (requestIdRef.current !== requestId) return;
        setLoadState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      }
    },
    [loadStats],
  );

  const lastIndexedAt = indexStatus?.lastIndexedAt ?? null;
  useEffect(() => {
    void fetchStats(period);
  }, [fetchStats, period, lastIndexedAt]);

  useEffect(() => () => {
    // Results of a request that outlives the page are ignored.
    requestIdRef.current += 1;
  }, []);

  const changePeriod = (next: SessionStatsPeriod) => {
    if (next === period) return;
    // Rows from the previous period must not be shown under the new period's label.
    setStats(null);
    setPeriod(next);
  };

  const detail = stats?.observability ?? null;
  const agentOptions = useMemo(() => {
    const seen = new Map<string, { harnessId: string; label: string; callCount: number }>();
    for (const row of detail?.sessions ?? []) {
      const entry = seen.get(row.harnessId) ?? { harnessId: row.harnessId, label: row.harnessLabel, callCount: 0 };
      entry.callCount += row.callCount;
      seen.set(row.harnessId, entry);
    }
    return [...seen.values()].sort((a, b) => b.callCount - a.callCount);
  }, [detail]);
  const agentOrder = useMemo(() => agentOptions.map((option) => option.harnessId), [agentOptions]);
  const activeFilter = harnessFilter !== "all" && agentOptions.some((option) => option.harnessId === harnessFilter)
    ? harnessFilter
    : "all";

  const allReport = useMemo(() => (detail ? buildObservabilityReport(detail, "all") : null), [detail]);
  const report = useMemo(
    () => (detail && activeFilter !== "all" ? buildObservabilityReport(detail, activeFilter) : allReport),
    [activeFilter, allReport, detail],
  );

  useEffect(() => {
    if (!focusRequest) return;
    setView("overview");
    setHarnessFilter(focusRequest.harnessId);
    setDimensionFilter(null);
    setNearWindowOnly(false);
  }, [focusRequest]);

  useEffect(() => {
    setVisibleCount(SESSION_PAGE_SIZE);
  }, [activeFilter, dimensionFilter, nearWindowOnly, query, sort, period]);

  const tableRows = useMemo(() => {
    if (!report) return [];
    const needle = query.trim().toLowerCase();
    const rows = report.sessions.filter((row) => {
      if (nearWindowOnly && row.peakFillPercent < NEAR_WINDOW_FILL_PERCENT) return false;
      if (dimensionFilter) {
        if (dimensionFilter.harnessId && row.harnessId !== dimensionFilter.harnessId) return false;
        if (row.turnCount < HEALTH_MIN_TURNS || judgeSessionDimension(row, dimensionFilter.dimension) !== "problem") {
          return false;
        }
      }
      if (!needle) return true;
      return (
        row.title.toLowerCase().includes(needle)
        || row.projectPath.toLowerCase().includes(needle)
        || (row.primaryModel ?? "").toLowerCase().includes(needle)
      );
    });
    const direction = sort.descending ? -1 : 1;
    return rows.sort((a, b) => (sortValue(a, sort.key) - sortValue(b, sort.key)) * direction || b.lastActivityAt - a.lastActivityAt);
  }, [dimensionFilter, nearWindowOnly, query, report, sort]);

  const scrollToSection = (section: number) => {
    pageRef.current?.querySelector(`[data-section="${section}"]`)?.scrollIntoView?.({ block: "start" });
  };

  const handleFindingAction = (action: FindingAction) => {
    switch (action.kind) {
      case "filter-dimension":
        setNearWindowOnly(false);
        setDimensionFilter({ harnessId: action.harnessId, dimension: action.dimension });
        scrollToSection(SECTION_SESSIONS);
        return;
      case "show-tools":
        setToolsTab(action.tab);
        scrollToSection(SECTION_TOOLS);
        return;
      case "open-session":
        onOpenSessionByKey(action.sessionKey);
        return;
      case "show-cache-breaks":
        scrollToSection(SECTION_CACHE_BREAKS);
        return;
    }
  };

  const toggleSort = (key: SortKey) => {
    setSort((current) => (current.key === key ? { key, descending: !current.descending } : { key, descending: true }));
  };

  const handleExportCsv = () => {
    const header = [
      "agent", "session_key", "title", "project", "primary_model", "calls", "peak_prompt_tokens", "window_tokens",
      "peak_fill_pct", "cache_hit_pct", "compactions", "turns", "failed_turns", "tool_calls", "tool_errors",
      "repeated_tool_calls", "subagents", "main_cost_usd", "subagent_cost_usd",
    ];
    const escapeCsv = (value: string | number | null): string => {
      const text = value === null ? "" : String(value);
      return /[",\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text;
    };
    const lines = [
      header.join(","),
      ...tableRows.map((row) =>
        [
          row.harnessLabel, row.sessionKey, row.title, row.projectPath, row.primaryModel, row.callCount,
          row.peakPromptTokens, row.windowTokens, row.peakFillPercent, row.steadyCacheHitPercent, row.compactionCount,
          row.turnCount, row.errorTurnCount, row.toolCallCount, row.toolErrorCount, row.repeatedToolCallCount,
          row.subagentCount, row.estimatedCostUsd.toFixed(4), row.subagentCostUsd.toFixed(4),
        ].map(escapeCsv).join(","),
      ),
    ];
    const url = URL.createObjectURL(new Blob([`\uFEFF${lines.join("\n")}`], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `agentrecall-observability-${period}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const loading = loadState.status === "loading";
  const sortHeader = (key: SortKey, label: string) => (
    <th aria-sort={sort.key === key ? (sort.descending ? "descending" : "ascending") : "none"}>
      <button type="button" className="obs-sort" onClick={() => toggleSort(key)}>
        {label}
        {sort.key === key ? (sort.descending ? <ArrowDown size={11} /> : <ArrowUp size={11} />) : null}
      </button>
    </th>
  );

  const groups = useMemo(() => groupDiagnostics(report?.sessions ?? []), [report]);
  const issueCount = groups.length;
  const occurrenceCount = groups.reduce((sum, group) => sum + group.episodes.length, 0);
  const renderBody = (): ReactElement | null => {
    if (!stats || !report) {
      if (loadState.status === "error") {
        return (
          <div className="obs-state" role="alert">
            <strong>{l("Couldn't load observability data", "观测数据加载失败")}</strong>
            <span className="obs-muted">{loadState.message}</span>
            <button type="button" className="obs-button" onClick={() => void fetchStats(period)}>{l("Retry", "重试")}</button>
          </div>
        );
      }
      return (
        <div className="obs-skeleton" aria-busy="true" aria-label={l("Loading", "加载中")}>
          <span /><span /><span /><span />
        </div>
      );
    }
    if (report.sessions.length === 0 && indexStatus?.running) return null;
    if (report.sessions.length === 0) {
      return (
        <div className="obs-state">
          <strong>{l("No agent activity in this period", "这段时间没有 Agent 调用记录")}</strong>
          <span className="obs-muted">{l("Pick a longer period or check that session indexing has finished.", "换一个更长的时间范围，或等会话索引完成后再看。")}</span>
        </div>
      );
    }

    const warnings = coverageWarnings(stats, report, language);
    const activeFilterChips: Array<{ key: string; label: string; clear: () => void }> = [];
    if (nearWindowOnly) {
      activeFilterChips.push({ key: "near", label: l("Peak ≥ 80%", "峰值 ≥80%"), clear: () => setNearWindowOnly(false) });
    }
    if (dimensionFilter) {
      const agentLabel = dimensionFilter.harnessId
        ? agentOptions.find((option) => option.harnessId === dimensionFilter.harnessId)?.label ?? ""
        : "";
      activeFilterChips.push({
        key: "dimension",
        label: `${agentLabel ? `${agentLabel} · ` : ""}${l(`${dimensionName(dimensionFilter.dimension, language)} problems`, `${dimensionName(dimensionFilter.dimension, language)}有问题`)}`,
        clear: () => setDimensionFilter(null),
      });
    }

    return (
      <>
        <div className="obs-coverage" data-section={1}>
          <span>
            {stats.range.since === null
              ? l("All time", "全部时间")
              : `${formatDay(stats.range.since, language)} — ${formatDay(stats.range.until, language)}`}
          </span>
          <span>{l(`${report.totals.sessionCount} main sessions`, `${report.totals.sessionCount} 个主会话`)}</span>
          <span>{l(`${report.totals.subagentCount} subagent sessions`, `${report.totals.subagentCount} 个子代理会话`)}</span>
          <span>{l(`${report.totals.callCount.toLocaleString()} model calls`, `${report.totals.callCount.toLocaleString()} 次模型调用`)}</span>
          {warnings.length > 0 ? (
            <span className="obs-coverage-warn" title={warnings.join("\n")}>
              {warnings.slice(0, 2).join(" · ")}
              {warnings.length > 2 ? l(` +${warnings.length - 2} more`, ` 等 ${warnings.length} 项`) : ""}
            </span>
          ) : null}
        </div>

        {view === "issues" ? (
          <AgentDiagnostics key={activeFilter} range={stats.range} groups={groups} sessions={report.sessions} language={language} onOpen={onOpenSessionByKey} />
        ) : <>
        {issueCount > 0 && <button type="button" className="diag-summary" onClick={() => setView("issues")}>
          {l("Review " + issueCount + " problems · " + occurrenceCount + " occurrences →", "发现 " + issueCount + " 个问题，发生 " + occurrenceCount + " 次，查看诊断 →")}
        </button>}
        <KpiGrid report={report} language={language} />
        <FindingsCard findings={report.findings} language={language} onAction={handleFindingAction} />
        <HealthCard
          agents={report.agents}
          agentOrder={agentOrder}
          language={language}
          onShowProblems={(harnessId, dimension) => {
            setNearWindowOnly(false);
            setDimensionFilter({ harnessId, dimension });
            scrollToSection(SECTION_SESSIONS);
          }}
        />
        <CacheBreaksCard report={report} language={language} onOpenSession={onOpenSessionByKey} loadSessionTurns={loadSessionTurns} />
        {report.agents.length > 1 ? <AgentTable report={report} agentOrder={agentOrder} language={language} /> : null}
        <div className="obs-grid-2">
          <PressureCard
            report={report}
            agentOrder={agentOrder}
            language={language}
            onSelectNearWindow={() => {
              setDimensionFilter(null);
              setNearWindowOnly(true);
              scrollToSection(SECTION_SESSIONS);
            }}
          />
          <AttributionCard report={report} agentOrder={agentOrder} language={language} />
        </div>
        <div className="obs-grid-wide">
          <ToolsCard report={report} language={language} tab={toolsTab} onTabChange={setToolsTab} />
          <SubagentCard report={report} agentOrder={agentOrder} language={language} onOpenSession={onOpenSessionByKey} />
        </div>

        <Card
          index={SECTION_SESSIONS}
          title={<>{l("Sessions", "会话明细")}<span className="obs-count">{tableRows.length}</span></>}
          extra={
            <div className="obs-table-tools">
              {activeFilterChips.map((chip) => (
                <button key={chip.key} type="button" className="obs-filter-chip" onClick={chip.clear}>
                  {chip.label}
                  <X size={11} aria-label={l("Clear filter", "清除筛选")} />
                </button>
              ))}
              <label className="obs-search">
                <Search size={12} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  placeholder={l("Search title, project, model", "搜索标题、项目、模型")}
                  aria-label={l("Search sessions", "搜索会话")}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
            </div>
          }
        >
          {tableRows.length === 0 ? (
            <p className="obs-empty-line">{l("No sessions match these filters.", "没有符合筛选条件的会话。")}</p>
          ) : (
            <div className="obs-table-wrap">
              <table className="obs-table obs-session-table">
                <thead>
                  <tr>
                    <th>{l("Session", "会话")}</th>
                    <th>{l("Model", "模型")}</th>
                    {sortHeader("calls", l("Calls", "调用"))}
                    {sortHeader("peakFill", l("Peak fill", "峰值填充"))}
                    <th>{l("Compactions", "压缩")}</th>
                    {sortHeader("errors", l("Failed turns", "失败轮次"))}
                    <th>{l("Subagents", "子代理")}</th>
                    {sortHeader("cost", l("Spend", "花费"))}
                    {sortHeader("lastActivity", l("Last active", "最后活动"))}
                  </tr>
                </thead>
                <tbody>
                  {tableRows.slice(0, visibleCount).map((row) => {
                    const fillTone = row.peakFillPercent >= NEAR_WINDOW_FILL_PERCENT ? "danger" : row.peakFillPercent >= 60 ? "warn" : undefined;
                    return (
                      <tr key={row.sessionKey}>
                        <td>
                          <div className="obs-session-cell">
                            <button type="button" className="obs-session-title" onClick={() => onOpenSessionByKey(row.sessionKey)} title={row.title}>
                              {row.title}
                            </button>
                            <span className="obs-muted">{projectName(row.projectPath)}</span>
                          </div>
                        </td>
                        <td>
                          <span className="obs-agent-name is-plain" title={row.harnessLabel}>
                            <i className="obs-dot" style={{ background: agentColor(row.harnessId, agentOrder) }} />
                            {row.primaryModel ?? "—"}
                          </span>
                        </td>
                        <td>{row.callCount.toLocaleString()}</td>
                        <td>
                          <span className="obs-fill" data-tone={fillTone}>
                            <span className="obs-fill-track"><i style={{ width: `${row.peakFillPercent}%` }} /></span>
                            <strong>{`${row.peakFillPercent}%`}</strong>
                          </span>
                        </td>
                        <td>{row.compactionCount}</td>
                        <td data-tone={row.errorTurnCount > 0 ? "danger" : undefined}>
                          {row.errorTurnCount > 0 ? (
                            <button type="button" className="obs-failed-turns" onClick={() => onOpenFailedTurn(row.sessionKey)}
                              title={l("Open the first failed turn", "打开第一个失败轮次")}>
                              {row.errorTurnCount}
                            </button>
                          ) : row.errorTurnCount}
                        </td>
                        <td>{row.subagentCount > 0 ? row.subagentCount : <span className="obs-muted">—</span>}</td>
                        <td>{formatUsd(row.estimatedCostUsd + row.subagentCostUsd)}</td>
                        <td>{formatRelativeTime(row.lastActivityAt, language === "zh" ? "zh" : "en")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {tableRows.length > 0 ? (
            <div className="obs-card-foot">
              <span>{`${Math.min(visibleCount, tableRows.length)} / ${tableRows.length}`}</span>
              {visibleCount < tableRows.length ? (
                <button type="button" className="obs-link" onClick={() => setVisibleCount((count) => count + SESSION_PAGE_SIZE)}>
                  {l("Load more", "加载更多")}
                </button>
              ) : null}
            </div>
          ) : null}
        </Card>
      </>}
      </>
    );
  };

  return (
    <div className="obs-page" ref={pageRef}>
      <header className="app-page-head obs-page-head">
        <section className="obs-head-controls">
          <h2>{l("Observability", "观测")}</h2>
          <div className="workbench-period-segmented" role="group" aria-label={l("Observability view", "观测视图")}>
            {(["overview", "issues", "models"] as const).map((tab) => (
              <button key={tab} type="button" className={view === tab ? "workbench-period-option is-active" : "workbench-period-option"}
                aria-pressed={view === tab} onClick={() => setView(tab)}>
                {tab === "overview" ? l("Agent overview", "Agent 概览") : tab === "models" ? l("Model checks", "模型检测") :
                  l("Diagnostics", "智能诊断") + (issueCount ? " · " + issueCount : "")}
              </button>
            ))}
          </div>
        </section>
        {view !== "models" && <div className="obs-head-controls">
          <div className="workbench-period-segmented" role="group" aria-label={l("Period", "时间范围")}>
            {PERIODS.map((value) => (
              <button
                key={value}
                type="button"
                className={`workbench-period-option${period === value ? " is-active" : ""}`}
                aria-pressed={period === value}
                onClick={() => changePeriod(value)}
              >
                {statsPeriodLabel(value, language)}
              </button>
            ))}
          </div>
          <select
            className="obs-select"
            value={activeFilter}
            aria-label={l("Agent", "Agent")}
            disabled={agentOptions.length === 0}
            onChange={(event) => {
              setHarnessFilter(event.target.value);
              setDimensionFilter(null);
            }}
          >
            <option value="all">{l(`All agents (${agentOptions.length})`, `全部 Agent（${agentOptions.length}）`)}</option>
            {agentOptions.map((option) => (
              <option key={option.harnessId} value={option.harnessId}>{option.label}</option>
            ))}
          </select>
          {view === "overview" && <button
            type="button"
            className="obs-button"
            disabled={tableRows.length === 0}
            onClick={handleExportCsv}
            title={l("Export the sessions in the table below", "导出下方会话明细")}
          >
            <Download size={13} aria-hidden="true" />
            {l("Export CSV", "导出 CSV")}
          </button>}
          <button
            type="button"
            className="workbench-icon-button"
            disabled={loading}
            onClick={() => void fetchStats(period)}
            aria-label={l("Refresh", "刷新")}
            title={l("Refresh", "刷新")}
          >
            <RefreshCw size={14} className={loading ? "obs-spin" : undefined} />
          </button>
        </div>}
      </header>

      {view === "overview" && report && report.sessions.length > 0 && (
        <nav className="obs-jumps" aria-label={l("Report sections", "报告分区")}>
          <button type="button" onClick={() => scrollToSection(1)}>{l("Overview", "概览")}</button>
          <button type="button" onClick={() => scrollToSection(4)}>{l("Health", "运行健康")}</button>
          <button type="button" onClick={() => scrollToSection(5)}>{l("Agents", "Agent 对比")}</button>
          <button type="button" onClick={() => scrollToSection(6)}>{l("Context", "上下文")}</button>
          <button type="button" onClick={() => scrollToSection(7)}>{l("Spend", "花费归因")}</button>
          <button type="button" onClick={() => scrollToSection(SECTION_TOOLS)}>{l("Tools & MCP", "工具与 MCP")}</button>
          <button type="button" onClick={() => scrollToSection(SECTION_SESSIONS)}>{l("Sessions", "会话明细")}</button>
        </nav>
      )}
      {view === "models" ? active && <ModelDiagnostics language={language} /> : <div className="obs-page-content">
        {indexStatus?.running ? (
          <div role="status" className="diag-index">
            <RefreshCw className="obs-spin" size={14} aria-hidden="true" />
            {l("Indexing sessions", "正在索引会话")}
            {indexStatus.total > 0 && l(" · " + indexStatus.total + " processed", " · 已处理 " + indexStatus.total + " 条")}
            {l(". Counts are provisional and will refresh when indexing finishes.", "，当前统计尚不完整，索引完成后自动更新。")}
          </div>
        ) : indexStatus?.error || indexStatus?.failedSessions ? (
          <div role="status" className="diag-index">
            {l("Indexing was incomplete. Retry indexing from Sessions.", "索引未完整更新，统计可能不全。请在会话页重新索引。")}
          </div>
        ) : stats && loading && <div role="status" className="diag-index">
          {l("Updating statistics…", "正在更新统计…")}
        </div>}
        {stats && loadState.status === "error" ? (
          <div className="obs-banner" role="alert">
            <span>{l(`Refresh failed: ${loadState.message}`, `刷新失败：${loadState.message}`)}</span>
            <button type="button" className="obs-link" onClick={() => void fetchStats(period)}>{l("Retry", "重试")}</button>
          </div>
        ) : null}
        {renderBody()}
      </div>}
    </div>
  );
}
