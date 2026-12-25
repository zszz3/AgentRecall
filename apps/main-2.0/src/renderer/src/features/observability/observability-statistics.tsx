import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { ArrowDown, ArrowUp, Download, Search, X } from "lucide-react";
import {
  NEAR_WINDOW_FILL_PERCENT,
  buildObservabilityReport,
  type ObservabilityReport,
} from "../../../../core/agent-observability-report";
import { formatRelativeTime } from "../../../../core/format-session";
import type { ObservabilitySessionRow, SessionStats, SessionTurnSummary } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "../workbench/workbench-economics";
import {
  AgentTable,
  AttributionCard,
  CacheBreaksCard,
  Card,
  KpiGrid,
  PressureCard,
  SubagentCard,
  ToolsCard,
  agentColor,
} from "./observability-sections";

const SESSION_PAGE_SIZE = 20;
const SECTION_SESSIONS = 10;
const SECTION_TOOLS = 8;

type SortKey = "peakFill" | "calls" | "cost" | "errors" | "lastActivity";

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

/** Charts and tables of one period, for looking numbers up rather than for finding problems. */
export function ObservabilityStatistics({ stats, harnessId, onHarnessChange, isIndexing, language, onOpenSession, onOpenFailedTurn, loadSessionTurns }: {
  stats: SessionStats;
  /** Null for every agent. */
  harnessId: string | null;
  onHarnessChange: (harnessId: string | null) => void;
  isIndexing: boolean;
  language: LanguageMode;
  onOpenSession: (sessionKey: string, turn?: SessionTurnSummary) => void;
  onOpenFailedTurn: (sessionKey: string) => void;
  loadSessionTurns: (sessionKey: string) => Promise<SessionTurnSummary[]>;
}): ReactElement | null {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [query, setQuery] = useState("");
  const [nearWindowOnly, setNearWindowOnly] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "peakFill", descending: true });
  const [visibleCount, setVisibleCount] = useState(SESSION_PAGE_SIZE);
  const contentRef = useRef<HTMLDivElement>(null);

  const detail = stats.observability ?? null;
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
  const activeFilter = harnessId !== null && agentOptions.some((option) => option.harnessId === harnessId) ? harnessId : "all";
  const report = useMemo(() => (detail ? buildObservabilityReport(detail, activeFilter) : null), [activeFilter, detail]);

  useEffect(() => {
    setVisibleCount(SESSION_PAGE_SIZE);
  }, [activeFilter, nearWindowOnly, query, sort, stats.range.period]);

  const tableRows = useMemo(() => {
    if (!report) return [];
    const needle = query.trim().toLowerCase();
    const rows = report.sessions.filter((row) => {
      if (nearWindowOnly && row.peakFillPercent < NEAR_WINDOW_FILL_PERCENT) return false;
      if (!needle) return true;
      return (
        row.title.toLowerCase().includes(needle)
        || row.projectPath.toLowerCase().includes(needle)
        || (row.primaryModel ?? "").toLowerCase().includes(needle)
      );
    });
    const direction = sort.descending ? -1 : 1;
    return rows.sort((a, b) => (sortValue(a, sort.key) - sortValue(b, sort.key)) * direction || b.lastActivityAt - a.lastActivityAt);
  }, [nearWindowOnly, query, report, sort]);

  const scrollToSection = (section: number) => {
    contentRef.current?.querySelector(`[data-section="${section}"]`)?.scrollIntoView?.({ block: "start" });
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
    link.download = `agentrecall-observability-${stats.range.period}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const sortHeader = (key: SortKey, label: string, title?: string) => (
    <th aria-sort={sort.key === key ? (sort.descending ? "descending" : "ascending") : "none"}>
      <button type="button" className="obs-sort" title={title} onClick={() => toggleSort(key)}>
        {label}
        {sort.key === key ? (sort.descending ? <ArrowDown size={11} /> : <ArrowUp size={11} />) : null}
      </button>
    </th>
  );


  if (!report || report.sessions.length === 0) {
    if (isIndexing) return null;
    return (
      <div className="obs-page-content">
        <div className="obs-state">
          <strong>{l("No agent activity in this period", "这段时间没有 Agent 调用记录")}</strong>
          <span className="obs-muted">{l("Pick a longer period or check that session indexing has finished.", "换一个更长的时间范围，或等会话索引完成后再看。")}</span>
        </div>
      </div>
    );
  }

  const warnings = coverageWarnings(stats, report, language);
  return (
    <>
      <div className="obs-stats-bar">
        <nav className="obs-jumps" aria-label={l("Report sections", "报告分区")}>
          <button type="button" onClick={() => scrollToSection(1)}>{l("Overview", "概览")}</button>
          {report.agents.length > 1 ? <button type="button" onClick={() => scrollToSection(5)}>{l("Agents", "Agent 对比")}</button> : null}
          <button type="button" onClick={() => scrollToSection(6)}>{l("Context", "上下文")}</button>
          <button type="button" onClick={() => scrollToSection(7)}>{l("Spend", "花费归因")}</button>
          <button type="button" onClick={() => scrollToSection(SECTION_TOOLS)}>{l("Tools & MCP", "工具与 MCP")}</button>
          <button type="button" onClick={() => scrollToSection(SECTION_SESSIONS)}>{l("Sessions", "会话明细")}</button>
        </nav>
        <select className="obs-select" value={activeFilter} aria-label="Agent"
          onChange={(event) => onHarnessChange(event.target.value === "all" ? null : event.target.value)}>
          <option value="all">{l(`All agents (${agentOptions.length})`, `全部 Agent（${agentOptions.length}）`)}</option>
          {agentOptions.map((option) => (
            <option key={option.harnessId} value={option.harnessId}>{option.label}</option>
          ))}
        </select>
        <button type="button" className="obs-button" disabled={tableRows.length === 0} onClick={handleExportCsv}
          title={l("Export the sessions in the table below", "导出下方会话明细")}>
          <Download size={13} aria-hidden="true" />
          {l("Export CSV", "导出 CSV")}
        </button>
      </div>
      <div className="obs-page-content" ref={contentRef}>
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
        <KpiGrid report={report} language={language} />
        <CacheBreaksCard report={report} language={language} onOpenSession={onOpenSession} loadSessionTurns={loadSessionTurns} />
        {report.agents.length > 1 ? <AgentTable report={report} agentOrder={agentOrder} language={language} /> : null}
        <div className="obs-grid-2">
          <PressureCard
            report={report}
            agentOrder={agentOrder}
            language={language}
            onSelectNearWindow={() => {
              setNearWindowOnly(true);
              scrollToSection(SECTION_SESSIONS);
            }}
          />
          <AttributionCard report={report} agentOrder={agentOrder} language={language} />
        </div>
        <div className="obs-grid-wide">
          <ToolsCard report={report} language={language} />
          <SubagentCard report={report} agentOrder={agentOrder} language={language} onOpenSession={onOpenSession} />
        </div>

        <Card
          index={SECTION_SESSIONS}
          title={<>{l("Sessions", "会话明细")}<span className="obs-count">{tableRows.length}</span></>}
          extra={
            <div className="obs-table-tools">
              {nearWindowOnly ? (
                <button type="button" className="obs-filter-chip" onClick={() => setNearWindowOnly(false)}>
                  {l("Peak ≥ 80%", "峰值 ≥80%")}
                  <X size={11} aria-label={l("Clear filter", "清除筛选")} />
                </button>
              ) : null}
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
                    {sortHeader("errors", l("Unanswered turns", "没答完的轮次"), l("Turns that ended in an error without an answer", "出错后没有给出回答的轮次"))}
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
                            <button type="button" className="obs-session-title" onClick={() => onOpenSession(row.sessionKey)} title={row.title}>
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
                              title={l("Open the first turn without an answer", "打开第一个没答完的轮次")}>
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
      </div>
    </>
  );
}
