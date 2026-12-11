import { useMemo, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import {
  ArrowRight,
  ExternalLink,
  RefreshCw,
  Route,
  Share2,
} from "lucide-react";
import type { McpServerDefinition } from "../../../../automation/contracts";
import type { AgentModelImport } from "../../../../core/agent-model-config";
import { formatRelativeTime } from "../../../../core/format-session";
import type { InstalledSkill } from "../../../../core/skill-manager";
import type {
  SessionDailyTokenUsage,
  SessionSearchResult,
  SessionSourceFilter,
  SessionStats,
  SessionStatsPeriod,
  UsageQuotaSnapshot,
} from "../../../../core/types";
import type { ExperienceCardStatus } from "../../../../shared/ipc/experience-cards";
import type { IslandSnapshot, IslandTask } from "../../../../shared/ipc/island";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../../../shared/ipc/providers";
import type { PoolAccountQuotaSnapshot } from "../../../../shared/ipc/quota";
import type { QuotaFeedback, StatsFeedback } from "../../app-types";
import { formatCompactNumber, formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";
import { getLiveSessionState } from "../../live-filter";
import {
  SOURCE_LABEL,
  displayTagName,
  formatUsageDelta,
  isBranchTag,
  isRemoteSession,
  selectWorkbenchSessions,
  sourceUiFamily,
  statsPeriodLabel,
  supportsResumeSource,
  usageCacheRate,
  usageDelta,
  usageStatsDisplayRows,
  WORKBENCH_SESSION_LIMIT,
} from "../../session-ui";
import { SearchBox } from "../search/search-box";
import { AgentIcon } from "../sessions/agent-icon";
import { HarnessObservabilityPanel } from "./harness-observability-panel";
import { DailyBarChart } from "./daily-bar-chart";
import { LocalAgentsCard } from "./local-agents-card";
import { TokenTrendChart } from "./token-trend-chart";
import {
  buildQuotaPoolRows,
  buildWorkbenchModelSpendRows,
  computeWorkbenchEconomics,
  estimateSessionContextPercent,
  estimateSessionCostUsd,
  formatUsd,
  formatWorkbenchSessionModel,
  type QuotaPoolGroup,
  type WorkbenchSessionModelEntry,
} from "./workbench-economics";

// Rendered while usage is being collected, or while it belongs to a previous period.
const EMPTY_USAGE_STATS: SessionStats = {
  total: {
    sessionCount: 0,
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  },
  bySource: [],
  dailyTokenUsage: [],
  previousTotal: null,
  range: { period: "today", since: null, until: 0 },
};

const PERIODS: SessionStatsPeriod[] = ["today", "sevenDay", "thirtyDay", "allTime"];

export const DEFAULT_WORKBENCH_CARD_ORDER = [
  "sessions",
  "models",
  "mcp",
  "skills",
] as const;

export type WorkbenchCardId = typeof DEFAULT_WORKBENCH_CARD_ORDER[number];

export function normalizeWorkbenchCardOrder(value: unknown): WorkbenchCardId[] {
  const known = new Set<WorkbenchCardId>();
  const normalized: WorkbenchCardId[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (
        typeof item === "string"
        && DEFAULT_WORKBENCH_CARD_ORDER.includes(item as WorkbenchCardId)
        && !known.has(item as WorkbenchCardId)
      ) {
        known.add(item as WorkbenchCardId);
        normalized.push(item as WorkbenchCardId);
      }
    }
  }
  for (const item of DEFAULT_WORKBENCH_CARD_ORDER) {
    if (!known.has(item)) normalized.push(item);
  }
  return normalized;
}

export function reorderWorkbenchCard(
  order: readonly WorkbenchCardId[],
  source: WorkbenchCardId,
  target: WorkbenchCardId,
): WorkbenchCardId[] {
  const normalized = normalizeWorkbenchCardOrder(order);
  if (source === target) return normalized;
  const sourceIndex = normalized.indexOf(source);
  const targetIndex = normalized.indexOf(target);
  if (sourceIndex < 0 || targetIndex < 0) return normalized;
  normalized.splice(sourceIndex, 1);
  normalized.splice(normalized.indexOf(target), 0, source);
  return normalized;
}

type PoolFilter = "all" | QuotaPoolGroup;
type AnalyticsTab = "models" | "harness" | "efficiency" | "trend" | "daily";

export interface WorkbenchPageProps {
  stats: SessionStats | null;
  statsPeriod: SessionStatsPeriod;
  statsRefreshing: boolean;
  statsFeedback: StatsFeedback;
  quotas: UsageQuotaSnapshot;
  quotaLoading: boolean;
  quotaFeedback: QuotaFeedback;
  sessions: SessionSearchResult[];
  totalSessionCount?: number;
  sessionQuery: string;
  liveSessionKeys: Set<string>;
  liveDetectionFailed: boolean;
  platform: NodeJS.Platform;
  language: LanguageMode;
  onStatsPeriodChange: (period: SessionStatsPeriod) => void;
  onRefreshStats: () => void;
  onRefreshQuotas: () => void;
  onOpenSettings: () => void;
  onSearchSessions: (query: string) => void;
  onOpenSession: (session: SessionSearchResult) => void;
  onResumeSession: (session: SessionSearchResult) => void;
  onShowSessions: (query: string) => void;
  onFilterSessionsBySource?: (source: SessionSourceFilter) => void;
  onSelectTrendDay: (day: SessionDailyTokenUsage) => void;
  mcpServers: McpServerDefinition[] | null;
  skills: InstalledSkill[];
  skillsLoading: boolean;
  onShowMcp: () => void;
  onShowSkills: () => void;
  onShowMemories?: () => void;
  savedProviders?: SavedProvider[] | null;
  modelImports?: AgentModelImport[] | null;
  poolQuotas?: PoolAccountQuotaSnapshot | null;
  poolQuotaLoading?: boolean;
  experienceCardStatus?: ExperienceCardStatus | null;
  islandSnapshot?: IslandSnapshot | null;
  gatewaySnapshot?: GatewaySnapshot | null;
  gatewaySnapshotError?: string | null;
  onShowGateway?: () => void;
  onOpenObservability?: () => void;
  onFocusIslandTask?: (taskId: string) => void;
  onOpenIslandTrajectory?: (taskId: string) => void;
  onShareIslandTaskToTeam?: (taskId: string) => void;
}

export function WorkbenchPage({
  stats,
  statsPeriod,
  statsRefreshing,
  statsFeedback,
  quotas,
  quotaLoading,
  quotaFeedback,
  sessions,
  totalSessionCount,
  sessionQuery,
  liveSessionKeys,
  liveDetectionFailed,
  platform,
  language,
  onStatsPeriodChange,
  onRefreshStats,
  onRefreshQuotas,
  onOpenSettings,
  onSearchSessions,
  onOpenSession,
  onResumeSession,
  onShowSessions,
  onFilterSessionsBySource,
  onSelectTrendDay,
  mcpServers,
  skills,
  skillsLoading,
  onShowMcp,
  onShowSkills,
  onShowMemories,
  savedProviders,
  modelImports,
  poolQuotas,
  poolQuotaLoading,
  experienceCardStatus,
  islandSnapshot,
  gatewaySnapshot,
  gatewaySnapshotError = null,
  onShowGateway,
  onOpenObservability,
  onFocusIslandTask,
  onOpenIslandTrajectory,
  onShareIslandTaskToTeam,
}: WorkbenchPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [poolFilter, setPoolFilter] = useState<PoolFilter>("all");
  const [analyticsTab, setAnalyticsTab] = useState<AnalyticsTab | null>(null);

  // Numbers collected for another period must not be labelled with the selected one.
  const usageFailed = statsFeedback?.kind === "error" && (stats === null || stats.range.period !== statsPeriod);
  const usageLoading = !usageFailed && (stats === null || stats.range.period !== statsPeriod);
  const usage = stats ?? EMPTY_USAGE_STATS;
  const sourceRows = usageLoading || usageFailed ? [] : usageStatsDisplayRows(usage.bySource);
  const modelSpendRows = useMemo(
    () => (usageLoading || usageFailed ? [] : buildWorkbenchModelSpendRows(usage.byModel, gatewaySnapshot)),
    [gatewaySnapshot, usage.byModel, usageFailed, usageLoading],
  );
  const harnessCards = useMemo(
    () => (usageLoading || usageFailed ? [] : (usage.byHarness ?? [])),
    [usage.byHarness, usageFailed, usageLoading],
  );
  const activeAnalyticsTab: AnalyticsTab =
    analyticsTab ?? (modelSpendRows.length > 0 ? "models" : harnessCards.length > 0 ? "harness" : "trend");
  const cacheRate = usageLoading || usageFailed ? null : usageCacheRate(usage.total);
  const previousTotal = usageLoading || usageFailed ? null : usage.previousTotal;

  const economics = useMemo(
    () => (usageLoading || usageFailed ? { costUsd: 0, cacheSavedUsd: 0, previousCostUsd: null } : computeWorkbenchEconomics(usage)),
    [usage, usageFailed, usageLoading],
  );
  const costDelta = usageLoading || usageFailed
    ? null
    : usageDelta(Math.round(economics.costUsd * 100), economics.previousCostUsd !== null ? Math.round(economics.previousCostUsd * 100) : null);
  const tokenDelta = usageLoading || usageFailed
    ? null
    : usageDelta(usage.total.totalTokens, previousTotal?.totalTokens ?? null);

  const visibleSessions = useMemo(
    () => (sessionQuery.trim()
      ? sessions.slice(0, WORKBENCH_SESSION_LIMIT)
      : selectWorkbenchSessions(sessions, liveSessionKeys, liveDetectionFailed)),
    [liveDetectionFailed, liveSessionKeys, sessionQuery, sessions],
  );

  const recentProjects = useMemo(() => {
    const counts = new Map<string, { name: string; count: number }>();
    for (const session of sessions) {
      if (!session.projectPath) continue;
      const name = projectName(session.projectPath);
      const current = counts.get(name) ?? { name, count: 0 };
      current.count += 1;
      counts.set(name, current);
    }
    return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 4);
  }, [sessions]);

  const poolRows = useMemo(
    () => buildQuotaPoolRows({
      quotas,
      stats: usageLoading || usageFailed ? null : usage,
      sessions,
      gatewaySnapshot,
      savedProviders,
      modelImports,
      poolQuotas,
      poolQuotaLoading,
      language,
    }),
    [gatewaySnapshot, language, modelImports, poolQuotaLoading, poolQuotas, quotas, savedProviders, sessions, usage, usageFailed, usageLoading],
  );

  const poolCounts = useMemo(() => {
    const claude = poolRows.filter((row) => row.group === "claude").length;
    const codex = poolRows.filter((row) => row.group === "codex").length;
    const other = poolRows.filter((row) => row.group === "other").length;
    const healthy = poolRows.filter((row) => row.tone === "active" || row.tone === "standby").length;
    const attention = poolRows.filter((row) => row.tone === "low" || row.tone === "cooling").length;
    return { all: poolRows.length, claude, codex, other, healthy, attention };
  }, [poolRows]);

  const filteredPoolRows = useMemo(
    () => (poolFilter === "all" ? poolRows : poolRows.filter((row) => row.group === poolFilter)),
    [poolFilter, poolRows],
  );

  // Match the quota pool's visible scroll height to the active analytics tab so neither card traps blank vertical space.
  const { poolVisibleRowCap, poolScrollMaxHeight } = useMemo(() => {
    if (activeAnalyticsTab === "harness") {
      return { poolVisibleRowCap: 6, poolScrollMaxHeight: 210 };
    }
    if (activeAnalyticsTab === "trend" || activeAnalyticsTab === "daily") {
      return { poolVisibleRowCap: 5, poolScrollMaxHeight: 176 };
    }
    const modelCount = modelSpendRows.length;
    if (modelCount <= 2) {
      return { poolVisibleRowCap: 3, poolScrollMaxHeight: 106 };
    }
    if (modelCount === 3) {
      return { poolVisibleRowCap: 4, poolScrollMaxHeight: 141 };
    }
    return { poolVisibleRowCap: 5, poolScrollMaxHeight: 176 };
  }, [activeAnalyticsTab, modelSpendRows.length]);

  const bloatedSession = useMemo(() => {
    for (const session of visibleSessions) {
      const pct = estimateSessionContextPercent(session);
      if (pct !== null && pct >= 75) {
        return { session, pct, costUsd: estimateSessionCostUsd(session) };
      }
    }
    return null;
  }, [visibleSessions]);

  const visibleIslandTasks = (islandSnapshot?.tasks ?? []).slice(0, 2);
  const primaryIslandTask: IslandTask | null = visibleIslandTasks[0] ?? null;

  const enabledMcpCount = mcpServers?.filter((server) => server.enabled).length ?? 0;
  const totalMcpTools = (mcpServers ?? []).reduce(
    (sum, server) => sum + (server.enabled ? (server.tools?.length ?? 0) : 0),
    0,
  );
  const totalSkillUses = skills.reduce((sum, skill) => sum + (skill.usageCount ?? 0), 0);
  const wiredGatewayAgentCount = (gatewaySnapshot?.agents ?? []).filter((agent) => agent.wired).length;
  const gatewayProviders = gatewaySnapshot?.config.providers ?? [];
  const defaultRouteTarget = gatewaySnapshot?.config.primary ?? null;
  const defaultRouteProvider = defaultRouteTarget
    ? gatewayProviders.find((provider) => provider.id === defaultRouteTarget.providerId) ?? null
    : null;

  const periodPrefix = statsPeriod === "today"
    ? l("Today's est. cost", "今日估算花费")
    : statsPeriod === "sevenDay"
      ? l("7d est. cost", "7 天估算花费")
      : statsPeriod === "thirtyDay"
        ? l("30d est. cost", "30 天估算花费")
        : l("Total est. cost", "累计估算花费");

  const avgCostPerSession = usage.total.sessionCount > 0 ? economics.costUsd / usage.total.sessionCount : 0;
  const avgTurnsPerSession = usage.total.sessionCount > 0 ? Math.round(usage.total.messageCount / usage.total.sessionCount) : 0;

  return (
    <div className="workbench-page">
      <header className="app-page-head workbench-page-head">
        <div className="workbench-head-title">
          <h2>{l("Workbench", "工作台")}</h2>
          <p>{l("Usage cost, multi-account quota pool, and recent sessions.", "用量花费、配额水位与最近编码会话")}</p>
        </div>
        <div className="workbench-head-controls">
          {onOpenObservability ? (
            <button
              type="button"
              className="workbench-inline-btn"
              onClick={onOpenObservability}
            >
              <span>{l("Observability", "Agent 观测")}</span>
              <ArrowRight size={12} />
            </button>
          ) : null}
          <div
            className="workbench-period-segmented"
            role="group"
            aria-label={l("Usage period", "用量周期")}
          >
            {PERIODS.map((period) => {
              const active = statsPeriod === period;
              return (
                <button
                  key={period}
                  type="button"
                  className={`workbench-period-option${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => onStatsPeriodChange(period)}
                >
                  {statsPeriodLabel(period, language)}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="workbench-icon-button"
            onClick={onRefreshStats}
            disabled={statsRefreshing}
            aria-label={l("Refresh usage", "刷新用量")}
            title={l("Refresh usage", "刷新用量")}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </header>

      <div className="workbench-page-content">
        {/* Band 1: 4 Single-Purpose Period-Bound Metric Cards */}
        <section className="workbench-kpi-grid" aria-label={l("Agent usage overview", "Agent 使用总览")}>
          <article className="workbench-surface-card workbench-kpi-card">
            <div className="workbench-kpi-top">
              <span>{periodPrefix}</span>
              {costDelta && costDelta.kind !== "flat" ? (
                <em className={`workbench-kpi-delta is-${costDelta.kind}`}>{formatUsageDelta(costDelta)}</em>
              ) : null}
            </div>
            <strong className="workbench-kpi-value">
              {usageLoading || usageFailed ? "—" : formatUsd(economics.costUsd)}
            </strong>
            <span className="workbench-kpi-sub">
              {usageLoading
                ? l("Collecting usage…", "正在统计用量…")
                : usageFailed
                  ? (statsFeedback?.message || l("Usage unavailable", "统计暂不可用"))
                  : l(
                      `${formatTokenCount(Math.max(0, usage.total.totalTokens - usage.total.cachedInputTokens))} uncached tokens`,
                      `不含缓存读取 ${formatTokenCount(Math.max(0, usage.total.totalTokens - usage.total.cachedInputTokens))}`,
                    )}
            </span>
          </article>

          <article className="workbench-surface-card workbench-kpi-card">
            <div className="workbench-kpi-top">
              <span>{l("Cache savings", "缓存命中节省")}</span>
              {cacheRate !== null ? (
                <span className="workbench-pill is-emerald">
                  {l(`${cacheRate}% hit`, `命中 ${cacheRate}%`)}
                </span>
              ) : null}
            </div>
            <strong className="workbench-kpi-value">
              {usageLoading || usageFailed ? "—" : formatUsd(economics.cacheSavedUsd)}
            </strong>
            <span className="workbench-kpi-sub">
              {usageLoading || usageFailed
                ? "—"
                : l(
                    `Read ${formatTokenCount(usage.total.cachedInputTokens)} · New ${formatTokenCount(usage.total.inputTokens)}`,
                    `命中读取 ${formatTokenCount(usage.total.cachedInputTokens)} · 新增输入 ${formatTokenCount(usage.total.inputTokens)}`,
                  )}
            </span>
          </article>

          <article className="workbench-surface-card workbench-kpi-card">
            <div className="workbench-kpi-top">
              <span>{l("Total Token", "总 Token 用量")}</span>
              {tokenDelta && tokenDelta.kind !== "flat" ? (
                <em className={`workbench-kpi-delta is-${tokenDelta.kind}`}>{formatUsageDelta(tokenDelta)}</em>
              ) : null}
            </div>
            <strong className="workbench-kpi-value">
              {usageLoading || usageFailed ? "—" : formatTokenCount(usage.total.totalTokens)}
            </strong>
            <span className="workbench-kpi-sub">
              {usageLoading || usageFailed
                ? "—"
                : l(
                    `Input ${formatTokenCount(usage.total.inputTokens)} · Output ${formatTokenCount(usage.total.outputTokens)}`,
                    `新增输入 ${formatTokenCount(usage.total.inputTokens)} · 输出 ${formatTokenCount(usage.total.outputTokens)}`,
                  )}
            </span>
          </article>

          <article className="workbench-surface-card workbench-kpi-card">
            <div className="workbench-kpi-top">
              <span>{l("Sessions & messages", "会话与交互轮次")}</span>
              {recentProjects.length > 0 ? (
                <span className="workbench-kpi-meta">
                  {l(`${recentProjects.length} projects`, `${recentProjects.length} 个项目`)}
                </span>
              ) : null}
            </div>
            <strong className="workbench-kpi-value">
              {usageLoading || usageFailed ? "—" : formatCompactNumber(usage.total.sessionCount)}
              {!usageLoading && !usageFailed ? (
                <small className="workbench-kpi-unit">
                  {" "}/ {formatCompactNumber(usage.total.messageCount)} {l("msgs", "条")}
                </small>
              ) : null}
            </strong>
            <span className="workbench-kpi-sub">
              {usageLoading || usageFailed || usage.total.sessionCount === 0
                ? l("No sessions in this period", "当前周期暂无会话")
                : l(
                    `Avg ${formatUsd(avgCostPerSession)}/session · ${avgTurnsPerSession} msgs`,
                    `单会话均耗 ${formatUsd(avgCostPerSession)} · 平均 ${avgTurnsPerSession} 条`,
                  )}
            </span>
          </article>
        </section>

        {/* Band 2: Global Per-Model Spend Overview (with Heatmap toggle) + Multi-Account Quota Pool */}
        <section className="workbench-mid-grid">
          {(() => {
            const analyticsSwitcher = (
              <div className="workbench-pool-tabs" role="tablist" aria-label={l("Usage breakdown view", "用量分析视图")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAnalyticsTab === "models"}
                  className={activeAnalyticsTab === "models" ? "is-active" : ""}
                  onClick={() => setAnalyticsTab("models")}
                >
                  {l("By model", "按模型账单")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAnalyticsTab === "harness"}
                  className={activeAnalyticsTab === "harness" ? "is-active" : ""}
                  onClick={() => setAnalyticsTab("harness")}
                >
                  {l("Harnesses", "Harness 观测")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAnalyticsTab === "efficiency"}
                  className={activeAnalyticsTab === "efficiency" ? "is-active" : ""}
                  onClick={() => setAnalyticsTab("efficiency")}
                >
                  {l("Efficiency", "效能评测")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAnalyticsTab === "trend"}
                  className={activeAnalyticsTab === "trend" ? "is-active" : ""}
                  onClick={() => setAnalyticsTab("trend")}
                >
                  {l("Heatmap", "活跃热力图")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeAnalyticsTab === "daily"}
                  className={activeAnalyticsTab === "daily" ? "is-active" : ""}
                  onClick={() => setAnalyticsTab("daily")}
                >
                  {l("Daily", "每日用量")}
                </button>
              </div>
            );

            if (activeAnalyticsTab === "harness") {
              return (
                <HarnessObservabilityPanel
                  cards={harnessCards}
                  loading={usageLoading}
                  language={language}
                  headerAction={analyticsSwitcher}
                  onFilterSessionsBySource={onFilterSessionsBySource}
                  onShowSessions={onShowSessions}
                />
              );
            }

            if (activeAnalyticsTab === "trend") {
              return (
                <TokenTrendChart
                  points={usage.dailyTokenUsage}
                  sourceRows={sourceRows}
                  language={language}
                  onSelectDay={onSelectTrendDay}
                  headerAction={analyticsSwitcher}
                />
              );
            }

            if (activeAnalyticsTab === "daily") {
              return (
                <DailyBarChart
                  points={usage.dailyTokenUsage}
                  loading={usageLoading}
                  failed={usageFailed}
                  language={language}
                  headerAction={analyticsSwitcher}
                  onSelectDay={onSelectTrendDay}
                />
              );
            }

            if (activeAnalyticsTab === "efficiency") {
              const totalEvaluated = modelSpendRows.reduce((sum, item) => sum + (item.evaluatedTurnCount ?? 0), 0);
              const totalClean = modelSpendRows.reduce((sum, item) => sum + (item.cleanTurnCount ?? 0), 0);
              const overallCleanPct = totalEvaluated > 0 ? Math.round((totalClean / totalEvaluated) * 100) : null;

              return (
                <section
                  className="workbench-surface-card workbench-model-spend"
                  aria-label={l("Model engineering efficiency", "模型工程效能评测")}
                >
                  <header className="workbench-panel-head">
                    <div className="workbench-panel-title-group">
                      <strong>{l("Model engineering efficiency", "模型工程效能评测")}</strong>
                      {overallCleanPct !== null ? (
                        <span className={`workbench-pill is-compact ${overallCleanPct >= 85 ? "is-emerald" : "is-amber"}`}>
                          {l(`${overallCleanPct}% clean`, `无错率 ${overallCleanPct}%`)}
                        </span>
                      ) : null}
                    </div>
                    <div className="workbench-panel-actions">
                      {analyticsSwitcher}
                    </div>
                  </header>

                  {modelSpendRows.length > 0 ? (
                    <div className="workbench-model-table">
                      <div className="workbench-model-row is-efficiency is-head" aria-hidden="true">
                        <span>{l("Model", "模型名称")}</span>
                        <span>{l("Cost / Prompt", "单问均耗")}</span>
                        <span>{l("Steps / Prompt", "平均步数")}</span>
                        <span>{l("Clean Rate", "一次无错率")}</span>
                        <span className="is-end">{l("Avg Turn", "均耗时 / 速度")}</span>
                      </div>

                      <div
                        className={`workbench-model-scroll${modelSpendRows.length > 5 ? " is-scrollable" : ""}`}
                        role="list"
                      >
                        {modelSpendRows.map((row) => {
                          const healthTone = row.cleanTurnPercent === null
                            ? "muted"
                            : row.cleanTurnPercent >= 85
                              ? "emerald"
                              : row.cleanTurnPercent >= 65
                                ? "amber"
                                : "danger";
                          const avgDurText = formatWorkbenchTurnDuration(row.avgTurnDurationMs);
                          return (
                            <button
                              key={row.model}
                              type="button"
                              className="workbench-model-row is-efficiency is-interactive"
                              role="listitem"
                              onClick={() => onShowSessions(row.model)}
                              title={l(
                                `Filter sessions by ${row.model}`,
                                `查看使用 ${row.model} 的会话`,
                              )}
                            >
                              <span className="workbench-model-name">
                                <i className="workbench-model-dot" data-tone={row.tone} aria-hidden="true" />
                                <code>{row.model}</code>
                              </span>

                              <span className="workbench-model-cell">
                                {row.avgCostPerPromptUsd !== null
                                  ? l(`${formatUsd(row.avgCostPerPromptUsd)}/p`, `${formatUsd(row.avgCostPerPromptUsd)}/问`)
                                  : "—"}
                              </span>

                              <span className="workbench-model-cell">
                                {row.avgStepsPerPrompt !== null
                                  ? l(`${row.avgStepsPerPrompt} steps`, `${row.avgStepsPerPrompt} 步`)
                                  : "—"}
                              </span>

                              <span className="workbench-model-health" data-health={healthTone}>
                                {row.cleanTurnPercent !== null ? (
                                  <>
                                    <span className="workbench-model-share-track" aria-hidden="true">
                                      <i
                                        className="workbench-health-fill"
                                        data-health={healthTone}
                                        style={{ width: `${Math.max(4, row.cleanTurnPercent)}%` } as CSSProperties}
                                      />
                                    </span>
                                    <strong>{`${row.cleanTurnPercent}%`}</strong>
                                  </>
                                ) : (
                                  <span>—</span>
                                )}
                              </span>

                              <span className="workbench-model-cell is-end">
                                {avgDurText ?? "—"}
                                {row.gatewayAvgTokPerSec !== null ? (
                                  <em className="workbench-model-cache">{` · ${row.gatewayAvgTokPerSec}t/s`}</em>
                                ) : null}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="workbench-pool-empty">
                      <span>
                        {usageLoading
                          ? l("Evaluating per-model engineering efficiency…", "正在统计各模型工程效能指标…")
                          : l(
                              "No turn-level model telemetry recorded in this period yet.",
                              "当前统计周期暂无模型轮次效能数据，可切换时间范围查看。",
                            )}
                      </span>
                    </div>
                  )}
                </section>
              );
            }

            return (
              <section
                className="workbench-surface-card workbench-model-spend"
                aria-label={l("Model spend overview", "各模型花费总览")}
              >
                <header className="workbench-panel-head">
                  <div className="workbench-panel-title-group">
                    <strong>{l("Model spend overview", "各模型花费总览")}</strong>
                    {modelSpendRows.length > 0 ? (
                      <span className="workbench-pill is-accent">
                        {l(`${modelSpendRows.length} models`, `${modelSpendRows.length} 个模型`)}
                      </span>
                    ) : null}
                  </div>
                  <div className="workbench-panel-actions">
                    {analyticsSwitcher}
                  </div>
                </header>

                {modelSpendRows.length > 0 ? (
                  <>
                    <div className="workbench-model-stack-bar" aria-hidden="true">
                      {modelSpendRows.map((row) => (
                        <i
                          key={row.model}
                          data-tone={row.tone}
                          style={{ width: `${Math.max(1.5, row.costSharePercent)}%` } as CSSProperties}
                          title={`${row.model} · ${formatUsd(row.estimatedCostUsd)} (${row.costSharePercent}%)`}
                        />
                      ))}
                    </div>

                    <div className="workbench-model-table">
                      <div className="workbench-model-row is-head" aria-hidden="true">
                        <span>{l("Model", "模型名称")}</span>
                        <span>{l("Sess / Prompts", "会话 / 提问")}</span>
                        <span>{l("Tokens (Cache)", "Token (缓存)")}</span>
                        <span>{l("Share", "花费占比")}</span>
                        <span className="is-end">{l("Est. Cost", "估算花费")}</span>
                      </div>

                      <div
                        className={`workbench-model-scroll${modelSpendRows.length > 5 ? " is-scrollable" : ""}`}
                        role="list"
                      >
                        {modelSpendRows.map((row) => (
                          <button
                            key={row.model}
                            type="button"
                            className="workbench-model-row is-interactive"
                            role="listitem"
                            onClick={() => onShowSessions(row.model)}
                            title={l(
                              `Filter sessions by ${row.model}`,
                              `查看使用 ${row.model} 的会话`,
                            )}
                          >
                            <span className="workbench-model-name">
                              <i className="workbench-model-dot" data-tone={row.tone} aria-hidden="true" />
                              <code>{row.model}</code>
                            </span>

                            <span className="workbench-model-cell">
                              {row.callCount > 0
                                ? l(
                                    `${row.sessionCount} / ${formatCompactNumber(row.callCount)}`,
                                    `${row.sessionCount} 会话 · ${formatCompactNumber(row.callCount)} 次`,
                                  )
                                : l(
                                    `${row.sessionCount} / subagent`,
                                    `${row.sessionCount} 会话 · 子代理`,
                                  )}
                            </span>

                            <span className="workbench-model-cell">
                              {formatTokenCount(row.totalTokens)}
                              {row.cacheHitPercent !== null ? (
                                <em className="workbench-model-cache">{` (${row.cacheHitPercent}%)`}</em>
                              ) : null}
                            </span>

                            <span className="workbench-model-share">
                              <span className="workbench-model-share-track" aria-hidden="true">
                                <i
                                  data-tone={row.tone}
                                  style={{ width: `${Math.min(100, Math.max(2, row.costSharePercent))}%` } as CSSProperties}
                                />
                              </span>
                              <span>{`${row.costSharePercent}%`}</span>
                            </span>

                            <strong className="workbench-model-cost is-end">
                              {row.estimatedCostUsd > 0 ? formatUsd(row.estimatedCostUsd) : "—"}
                            </strong>
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="workbench-pool-empty">
                    <span>
                      {usageLoading
                        ? l("Aggregating per-model spend…", "正在统计各模型花费明细…")
                        : l(
                            "No per-model usage recorded in this period yet. Switch periods or view the activity heatmap.",
                            "当前统计周期暂无记录到具体模型名称的调用明细，可切换时间范围或查看活跃热力图。",
                          )}
                    </span>
                  </div>
                )}
              </section>
            );
          })()}

          <section className="workbench-surface-card workbench-quota-card" aria-label={l("Model quotas and pool", "模型配额与号池")}>
            <header className="workbench-panel-head">
              <div className="workbench-panel-title-group">
                <strong>{l("Model quotas & pool", "模型配额与号池")}</strong>
                {poolCounts.attention > 0 ? (
                  <span className="workbench-pill is-compact is-amber">
                    {l(`${poolCounts.attention} low`, `${poolCounts.attention} 低额`)}
                  </span>
                ) : poolCounts.all === 1 ? (
                  <span className="workbench-pill is-compact is-emerald">
                    {l("1 ready", "1 个可用")}
                  </span>
                ) : null}
              </div>

              <div className="workbench-panel-actions">
                {poolCounts.all > 1 ? (
                  <div className="workbench-pool-tabs" role="tablist" aria-label={l("Filter account pool", "筛选账号池")}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={poolFilter === "all"}
                      className={poolFilter === "all" ? "is-active" : ""}
                      onClick={() => setPoolFilter("all")}
                    >
                      {l(`All ${poolCounts.all}`, `全部 ${poolCounts.all}`)}
                    </button>
                    {poolCounts.claude > 0 ? (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={poolFilter === "claude"}
                        className={poolFilter === "claude" ? "is-active" : ""}
                        onClick={() => setPoolFilter("claude")}
                      >
                        Claude {poolCounts.claude}
                      </button>
                    ) : null}
                    {poolCounts.codex > 0 ? (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={poolFilter === "codex"}
                        className={poolFilter === "codex" ? "is-active" : ""}
                        onClick={() => setPoolFilter("codex")}
                      >
                        Codex {poolCounts.codex}
                      </button>
                    ) : null}
                    {poolCounts.other > 0 ? (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={poolFilter === "other"}
                        className={poolFilter === "other" ? "is-active" : ""}
                        onClick={() => setPoolFilter("other")}
                      >
                        {l(`Other ${poolCounts.other}`, `其他 ${poolCounts.other}`)}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <button
                  type="button"
                  className="workbench-icon-button"
                  onClick={onRefreshQuotas}
                  disabled={quotaLoading}
                  aria-label={l("Refresh model quotas", "刷新模型额度")}
                  title={l("Refresh model quotas", "刷新模型额度")}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            </header>

            {filteredPoolRows.length > 0 ? (
              <div className="workbench-pool-table">
                <div className="workbench-pool-row is-head" aria-hidden="true">
                  <span>{l("Account / Model", "账号 / 模型")}</span>
                  <span>{l("Status", "状态")}</span>
                  <span>{l("5h / Balance", "剩余 / 5h")}</span>
                  <span className="is-end">{l("Used / 7d", "已用 / 7天")}</span>
                </div>

                <div
                  className={`workbench-pool-scroll${filteredPoolRows.length > poolVisibleRowCap ? " is-scrollable" : ""}`}
                  style={{ maxHeight: `${poolScrollMaxHeight}px` } as CSSProperties}
                  role="list"
                >
                  {filteredPoolRows.map((row) => (
                    <div
                      key={row.id}
                      className="workbench-pool-row"
                      role="listitem"
                      title={row.sublabel ? `${row.name} · ${row.sublabel}` : row.name}
                    >
                      <span className="workbench-pool-name">
                        <i className="workbench-pool-dot" data-source={row.dotSource} aria-hidden="true" />
                        <span className="workbench-pool-name-main">{row.name}</span>
                        {row.sublabel ? <em className="workbench-pool-sublabel">{row.sublabel}</em> : null}
                      </span>

                      <span>
                        <span className={`workbench-pill is-compact tone-${row.tone}`}>
                          {row.statusLabel}
                        </span>
                      </span>

                      {row.quotaStyle === "meter" && row.fiveHourPercent !== null ? (
                        <span className="workbench-pool-meter">
                          <span className="workbench-pool-track" aria-hidden="true">
                            <i
                              className={`tone-${row.tone}`}
                              style={{ width: `${row.fiveHourPercent}%` } as CSSProperties}
                            />
                          </span>
                          <strong className={`tone-${row.tone}`}>{row.fiveHourLabel}</strong>
                        </span>
                      ) : row.quotaStyle === "balance" || row.quotaStyle === "unlimited" ? (
                        <span className={`workbench-pool-balance tone-${row.tone}`} title={row.fiveHourLabel}>
                          {row.fiveHourLabel}
                        </span>
                      ) : (
                        <span className={`workbench-pool-model tone-${row.tone}`} title={row.fiveHourLabel}>
                          {row.fiveHourLabel}
                        </span>
                      )}

                      <span className="workbench-pool-cell is-end">{row.sevenDayLabel}</span>
                    </div>
                  ))}
                </div>

                {quotaFeedback ? (
                  <footer className="workbench-pool-foot">
                    <span>{quotaFeedback.message}</span>
                  </footer>
                ) : null}
              </div>
            ) : (
              <div className="workbench-pool-empty">
                <span>
                  {quotaLoading
                    ? l("Checking local subscriptions and model services…", "正在检测本机订阅额度与模型服务…")
                    : l("Sign in to Codex / Claude Code or add services in Gateway to view your pool.", "登录 Codex / Claude Code 或在模型网关中添加账号后，这里会汇总全部配额水位。")}
                </span>
                <div className="workbench-pool-empty-actions">
                  {onShowGateway ? (
                    <button type="button" className="workbench-inline-btn" onClick={onShowGateway}>
                      {l("Open Gateway", "打开模型网关")}
                    </button>
                  ) : null}
                  <button type="button" className="workbench-inline-btn" onClick={onOpenSettings}>
                    {l("Quota settings", "额度设置")}
                  </button>
                </div>
              </div>
            )}
          </section>
        </section>

        {/* Band 3: Calm Single-Line Context Warning or Live Island Task Banner */}
        {primaryIslandTask ? (
          <section className="workbench-alert-banner is-live" aria-label={l("Live agent activity", "实时任务状态")}>
            <div className="workbench-alert-copy">
              <AgentIcon source={primaryIslandTask.source} size={15} />
              <span className="workbench-pill is-emerald">
                {islandTaskStatusLabel(primaryIslandTask, language)}
              </span>
              <span className="workbench-alert-text" title={primaryIslandTask.summary || primaryIslandTask.title}>
                <strong>{primaryIslandTask.agentLabel} · {primaryIslandTask.projectName}</strong>
                {" — "}
                {primaryIslandTask.summary || primaryIslandTask.title}
              </span>
            </div>
            <div className="workbench-alert-actions">
              {onFocusIslandTask ? (
                <button type="button" className="workbench-inline-btn" onClick={() => onFocusIslandTask(primaryIslandTask.id)}>
                  <ExternalLink size={12} />
                  <span>{l("Focus", "切回应用")}</span>
                </button>
              ) : null}
              {(primaryIslandTask.sessionKey || primaryIslandTask.sessionId) && onOpenIslandTrajectory ? (
                <button type="button" className="workbench-inline-btn" onClick={() => onOpenIslandTrajectory(primaryIslandTask.id)}>
                  <Route size={12} />
                  <span>{l("Trajectory", "看轨迹")}</span>
                </button>
              ) : null}
              {(primaryIslandTask.sessionKey || primaryIslandTask.sessionId) && onShareIslandTaskToTeam ? (
                <button type="button" className="workbench-inline-btn" onClick={() => onShareIslandTaskToTeam(primaryIslandTask.id)}>
                  <Share2 size={12} />
                  <span>{l("Share", "分享")}</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : bloatedSession ? (
          <section className="workbench-alert-banner is-warning" aria-label={l("Context window warning", "上下文水位预警")}>
            <div className="workbench-alert-copy">
              <span className="workbench-pill is-amber">
                {l(`Context warning · ${bloatedSession.pct}%`, `上下文预警 · ${bloatedSession.pct}%`)}
              </span>
              <span className="workbench-alert-text" title={bloatedSession.session.displayTitle}>
                <strong>{SOURCE_LABEL[bloatedSession.session.source]} · {projectName(bloatedSession.session.projectPath)}</strong>
                {" "}
                {l(
                  `(${bloatedSession.session.messageCount} msgs · ${formatUsd(bloatedSession.costUsd)}) is nearing the 200k degradation zone.`,
                  `（${bloatedSession.session.messageCount} 条交互 · 已耗 ${formatUsd(bloatedSession.costUsd)}）接近 200k 降智阈值，建议查看轨迹或迁移续接`,
                )}
              </span>
            </div>
            <div className="workbench-alert-actions">
              <button
                type="button"
                className="workbench-inline-btn is-amber"
                onClick={() => onOpenSession(bloatedSession.session)}
              >
                {l("Inspect & handoff", "查看轨迹与迁移")}
              </button>
            </div>
          </section>
        ) : null}

        {/* Band 4: Spacious Recent Sessions + Unified Resource & Project Overview */}
        <section className="workbench-bottom-grid" aria-label={l("Continue work", "继续工作")}>
          <section className="workbench-surface-card workbench-sessions">
            <header className="workbench-panel-head">
              <div className="workbench-panel-title-group">
                <strong>{l("Recent sessions", "最近会话")}</strong>
              </div>
              <div className="workbench-sessions-toolbar">
                <div className="workbench-session-search">
                  <SearchBox
                    platform={platform}
                    placeholder={l("Search sessions or project…", "搜索会话标题或项目路径…")}
                    recentLabel={l("Recent searches", "最近搜索")}
                    clearRecentLabel={l("Clear", "清空")}
                    deleteRecentLabel={l("Delete recent search", "删除最近搜索")}
                    submittedValue={sessionQuery}
                    onSearch={onSearchSessions}
                  />
                </div>
                <button
                  type="button"
                  className="workbench-inline-btn"
                  onClick={() => onShowSessions(sessionQuery)}
                >
                  {totalSessionCount && totalSessionCount > 0
                    ? l(`All ${formatCompactNumber(totalSessionCount)}`, `全部 ${totalSessionCount.toLocaleString()}`)
                    : l("View all", "查看全部")}
                  <ArrowRight size={12} />
                </button>
              </div>
            </header>

            <div className="workbench-session-list">
              {visibleSessions.length > 0 ? visibleSessions.slice(0, 8).map((session) => {
                const canResume = supportsResumeSource(session.source) && !isRemoteSession(session);
                const liveState = getLiveSessionState(session, liveSessionKeys, liveDetectionFailed);
                const live = liveState === "open";
                const branchTag = session.tags.find(isBranchTag);
                const branchName = branchTag ? displayTagName(branchTag) : null;
                const sessionModels = (session as { models?: readonly WorkbenchSessionModelEntry[] }).models;
                const modelBadge = formatWorkbenchSessionModel(sessionModels, language);
                const ctxPercent = estimateSessionContextPercent(session);
                const sessionCost = estimateSessionCostUsd(session);
                const ctxTone = ctxPercent === null
                  ? "neutral"
                  : ctxPercent >= 75
                    ? "is-amber"
                    : ctxPercent <= 45
                      ? "is-emerald"
                      : "is-neutral";

                return (
                  <article
                    key={session.sessionKey}
                    className={`workbench-session-row${live ? " live" : ""}`}
                    data-source={sourceUiFamily(session.source)}
                    onClick={() => onOpenSession(session)}
                  >
                    <i className="session-trajectory" aria-hidden="true" />
                    <div className="workbench-session-copy">
                      <strong title={session.displayTitle}>{session.displayTitle}</strong>
                      <span title={session.projectPath}>
                        <span className="workbench-session-meta-text">
                          {SOURCE_LABEL[session.source] ?? session.source} · {projectName(session.projectPath)}
                        </span>
                        {modelBadge ? (
                          <code className="workbench-session-model" title={modelBadge.tooltip}>
                            {modelBadge.label}
                            {modelBadge.extraCount > 0 ? ` +${modelBadge.extraCount}` : ""}
                          </code>
                        ) : null}
                        {branchName ? <code className="workbench-session-branch">{branchName}</code> : null}
                        <span>· {formatRelativeTime(session.lastActivityAt, language)}</span>
                        {live ? (
                          <span className="workbench-session-live-tag">
                            <i aria-hidden="true" />
                            {l("Live", "运行中")}
                          </span>
                        ) : null}
                      </span>
                    </div>

                    {ctxPercent !== null ? (
                      <span className={`workbench-pill is-compact ${ctxTone}`}>
                        Ctx {ctxPercent}%
                      </span>
                    ) : <span />}

                    <span className="workbench-session-cost">
                      {sessionCost > 0 ? formatUsd(sessionCost) : "—"}
                    </span>

                    {canResume ? (
                      <button
                        type="button"
                        className="workbench-resume"
                        onClick={(event) => {
                          event.stopPropagation();
                          onResumeSession(session);
                        }}
                      >
                        Resume
                      </button>
                    ) : <span />}
                  </article>
                );
              }) : (
                <div className="workbench-section-empty">
                  {sessionQuery
                    ? l("No matching sessions.", "没有匹配的会话。")
                    : l("No recent sessions yet.", "暂无最近会话。")}
                </div>
              )}
            </div>
          </section>

          <div className="workbench-side-stack">
            <LocalAgentsCard gatewaySnapshot={gatewaySnapshot ?? null} loadError={gatewaySnapshotError} language={language} onShowGateway={onShowGateway} />
            <section className="workbench-surface-card workbench-overview-card" aria-label={l("Resources and projects", "资源与项目概览")}>
              <header className="workbench-panel-head">
                <strong>{l("Resources & projects", "资源与项目概览")}</strong>
                <span className="workbench-head-caption">{l("Quick access", "快速直达")}</span>
              </header>

              <div className="workbench-resource-list">
                <button type="button" className="workbench-resource-row" onClick={onShowMcp}>
                  <div>
                    <strong>{l("MCP Hub", "MCP 工具枢纽")}</strong>
                    <small>
                      {mcpServers === null
                        ? l("Loading MCP servers…", "正在加载 MCP 服务…")
                        : l(
                            `${enabledMcpCount} / ${mcpServers.length} enabled · ${totalMcpTools} ${totalMcpTools === 1 ? "tool" : "tools"}`,
                            `${enabledMcpCount} / ${mcpServers.length} 服务已启用 · ${totalMcpTools} 个工具在线`,
                          )}
                    </small>
                  </div>
                  <span className="workbench-resource-go">{l("Manage", "管理")} →</span>
                </button>

                <button type="button" className="workbench-resource-row" onClick={onShowSkills}>
                  <div>
                    <strong>{l("Managed Skills", "托管 Skills 技能库")}</strong>
                    <small>
                      {skillsLoading
                        ? l("Loading Skills…", "正在加载 Skills…")
                        : l(
                            `${skills.length} installed · ${formatCompactNumber(totalSkillUses)} uses`,
                            `已安装 ${skills.length} 个 · 累计触发 ${formatCompactNumber(totalSkillUses)} 次`,
                          )}
                    </small>
                  </div>
                  <span className="workbench-resource-go">{l("Open", "查看")} →</span>
                </button>

                {onShowMemories ? (
                  <button type="button" className="workbench-resource-row" onClick={onShowMemories}>
                    <div>
                      <strong>{l("Memory cards", "Memory 项目经验卡")}</strong>
                      <small>
                        {experienceCardStatus
                          ? l(
                              `${experienceCardStatus.activeCards} active cards across projects`,
                              `累计提炼 ${experienceCardStatus.activeCards} 张有效项目经验卡`,
                            )
                          : l("Reusable lessons distilled from sessions", "从历史会话自动提炼的项目踩坑与规范")}
                      </small>
                    </div>
                    {experienceCardStatus && experienceCardStatus.processedToday > 0 ? (
                      <span className="workbench-pill is-accent">
                        {l(`${experienceCardStatus.processedToday} today`, `今日处理 ${experienceCardStatus.processedToday}`)}
                      </span>
                    ) : (
                      <span className="workbench-resource-go">{l("Browse", "浏览")} →</span>
                    )}
                  </button>
                ) : null}

                {onShowGateway ? (
                  <button type="button" className="workbench-resource-row" onClick={onShowGateway}>
                    <div>
                      <strong>{l("Model Gateway", "模型网关路由")}</strong>
                      <small>
                        {defaultRouteTarget
                          ? l(
                              `Default: ${defaultRouteProvider ? `${defaultRouteProvider.name} · ` : ""}${defaultRouteTarget.model}`,
                              `默认路由：${defaultRouteProvider ? `${defaultRouteProvider.name} · ` : ""}${defaultRouteTarget.model}`,
                            )
                          : l(
                              `${gatewayProviders.length} services · ${wiredGatewayAgentCount} agents connected`,
                              `${gatewayProviders.length} 个服务 · 已接管 ${wiredGatewayAgentCount} 个客户端`,
                            )}
                      </small>
                    </div>
                    <span className="workbench-resource-go">{l("Route", "配置")} →</span>
                  </button>
                ) : null}
              </div>

              {recentProjects.length > 0 ? (
                <div className="workbench-project-trace">
                  <span className="workbench-project-trace-label">
                    {l("Recent active projects", "近期高频活跃项目")}
                  </span>
                  <div className="workbench-project-chips">
                    {recentProjects.map((proj) => (
                      <button
                        key={proj.name}
                        type="button"
                        className="workbench-project-chip"
                        onClick={() => onShowSessions(proj.name)}
                      >
                        <span>{proj.name}</span>
                        <b>{proj.count}</b>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>
          </div>
        </section>
      </div>
    </div>
  );
}

function islandTaskStatusLabel(task: IslandTask, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (task.status === "completed") return l("Replied", "回复完成");
  if (task.status === "waiting_input") return l("Needs confirmation", "等待确认");
  if (task.status === "error") return l("Failed", "执行异常");
  return task.activeTool ? l(`Running ${task.activeTool}`, `执行 ${task.activeTool}`) : l("Running", "运行中");
}

function projectName(projectPath: string): string {
  const normalized = projectPath.replace(/[\\/]+$/, "");
  return normalized.split(/[\\/]/).pop() || projectPath;
}

function formatWorkbenchTurnDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}
