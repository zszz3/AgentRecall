import { memo, useMemo, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import {
  ExternalLink,
  RefreshCw,
  Route,
  Share2,
} from "lucide-react";
import type { AgentModelImport } from "../../../../core/agent-model-config";
import type {
  RecentAgentObservability,
  SessionDailyTokenUsage,
  ProjectLocation,
  SessionModelFilter,
  SessionSearchResult,
  SessionStats,
  SessionStatsPeriod,
  UsageQuotaSnapshot,
} from "../../../../core/types";
import type { IslandSnapshot, IslandTask } from "../../../../shared/ipc/island";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../../../shared/ipc/providers";
import type { PoolAccountQuotaSnapshot } from "../../../../shared/ipc/quota";
import type { QuotaFeedback, StatsFeedback } from "../../app-types";
import { formatCompactNumber, formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";
import {
  formatUsageDelta,
  statsPeriodLabel,
  usageCacheRate,
  usageDelta,
} from "../../session-ui";
import { AgentIcon } from "../sessions/agent-icon";
import { WorkbenchObservabilityCard } from "./workbench-observability-card";
import { DailyBarChart } from "./daily-bar-chart";
import { TokenTrendChart } from "./token-trend-chart";
import {
  buildQuotaPoolRows,
  buildWorkbenchModelSpendRows,
  buildWorkbenchProjectSpendRows,
  computeDailyCostMultiplier,
  computeWorkbenchEconomics,
  estimateCalibratedUsageCostUsd,
  formatUsd,
  sumDailyTokenUsage,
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

type TrendView = "daily" | "heatmap";
type SpendView = "model" | "project";

export interface WorkbenchPageProps {
  stats: SessionStats | null;
  statsPeriod: SessionStatsPeriod;
  statsRefreshing: boolean;
  statsFeedback: StatsFeedback;
  /** Most recently used agents for the agent card; null while the first request is pending. */
  recentAgents: RecentAgentObservability | null;
  recentAgentsFailed: boolean;
  quotas: UsageQuotaSnapshot;
  quotaLoading: boolean;
  quotaFeedback: QuotaFeedback;
  sessions: SessionSearchResult[];
  language: LanguageMode;
  onStatsPeriodChange: (period: SessionStatsPeriod) => void;
  onRefreshStats: () => void;
  onRefreshQuotas: () => void;
  onShowSessions: (filter: SessionModelFilter) => void;
  onShowProject: (project: ProjectLocation, range: SessionStats["range"]) => void;
  onSelectTrendDay: (day: SessionDailyTokenUsage) => void;
  savedProviders?: SavedProvider[] | null;
  modelImports?: AgentModelImport[] | null;
  poolQuotas?: PoolAccountQuotaSnapshot | null;
  poolQuotaLoading?: boolean;
  islandSnapshot?: IslandSnapshot | null;
  gatewaySnapshot?: GatewaySnapshot | null;
  onShowGateway?: () => void;
  onOpenObservability?: (harnessId?: string) => void;
  onFocusIslandTask?: (taskId: string) => void;
  onOpenIslandTrajectory?: (taskId: string) => void;
  onShareIslandTaskToTeam?: (taskId: string) => void;
}

export const WorkbenchPage = memo(function WorkbenchPage({
  stats,
  statsPeriod,
  statsRefreshing,
  statsFeedback,
  recentAgents,
  recentAgentsFailed,
  quotas,
  quotaLoading,
  quotaFeedback,
  sessions,
  language,
  onStatsPeriodChange,
  onRefreshStats,
  onRefreshQuotas,
  onShowSessions,
  onShowProject,
  onSelectTrendDay,
  savedProviders,
  modelImports,
  poolQuotas,
  poolQuotaLoading,
  islandSnapshot,
  gatewaySnapshot,
  onShowGateway,
  onOpenObservability,
  onFocusIslandTask,
  onOpenIslandTrajectory,
  onShareIslandTaskToTeam,
}: WorkbenchPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [trendView, setTrendView] = useState<TrendView>("daily");
  const [spendView, setSpendView] = useState<SpendView>("model");

  // Numbers collected for another period must not be labelled with the selected one.
  const usageFailed = statsFeedback?.kind === "error" && (stats === null || stats.range.period !== statsPeriod);
  const usageLoading = !usageFailed && (stats === null || stats.range.period !== statsPeriod);
  const usage = stats ?? EMPTY_USAGE_STATS;
  const statsReady = !usageLoading && !usageFailed;

  const spendRows = useMemo(() => {
    if (!statsReady) return [];
    if (spendView === "project") {
      return buildWorkbenchProjectSpendRows(usage.byProject).map((row) => ({
        ...row,
        key: `${row.environmentId}:${row.projectPath}`,
        name: row.label || localize(language, "No project", "没有项目"),
        title: row.projectPath,
        tone: "project" as const,
        count: localize(language, `${row.sessionCount}`, `${row.sessionCount} 会话`),
        // Sessions without a project cannot be listed by it.
        onClick: row.projectPath ? () => onShowProject({ path: row.projectPath, environmentId: row.environmentId }, usage.range) : undefined,
      }));
    }
    return buildWorkbenchModelSpendRows(usage.byModel, gatewaySnapshot).map((row) => ({
      ...row,
      key: row.model,
      name: row.model,
      title: localize(language, `Filter sessions by ${row.model}`, `查看使用 ${row.model} 的会话`),
      count: row.callCount > 0
        ? localize(language, `${row.sessionCount} / ${formatCompactNumber(row.callCount)}`, `${row.sessionCount} 会话 · ${formatCompactNumber(row.callCount)} 次`)
        : localize(language, `${row.sessionCount} / subagent`, `${row.sessionCount} 会话 · 子代理`),
      onClick: () => onShowSessions({ model: row.model, range: usage.range }),
    }));
  }, [gatewaySnapshot, language, onShowProject, onShowSessions, spendView, statsReady, usage]);
  const cacheRate = usageLoading || usageFailed ? null : usageCacheRate(usage.total);

  const economics = useMemo(
    () => (usageLoading || usageFailed ? { costUsd: 0, cacheSavedUsd: 0, previousCostUsd: null } : computeWorkbenchEconomics(usage)),
    [usage, usageFailed, usageLoading],
  );
  const costMultiplier = useMemo(
    () => (statsReady ? computeDailyCostMultiplier(usage, economics.costUsd) : 1),
    [economics.costUsd, statsReady, usage],
  );
  const costDelta = usageLoading || usageFailed
    ? null
    : usageDelta(Math.round(economics.costUsd * 100), economics.previousCostUsd !== null ? Math.round(economics.previousCostUsd * 100) : null);

  const dailySnapshots = useMemo(() => {
    const days = usage.dailyTokenUsage;
    const todayPoint = days.length > 0 ? days[days.length - 1] ?? null : null;
    const yesterdayPoint = days.length > 1 ? days[days.length - 2] ?? null : null;
    const lastSevenUsage = sumDailyTokenUsage(days.slice(-7));
    const todayTokens = statsPeriod === "today" ? usage.total.totalTokens : (todayPoint?.totalTokens ?? 0);
    const todayCostUsd = statsPeriod === "today"
      ? economics.costUsd
      : todayPoint && todayPoint.totalTokens > 0
        ? estimateCalibratedUsageCostUsd(todayPoint, costMultiplier)
        : 0;
    const yesterdayCostUsd = yesterdayPoint && yesterdayPoint.totalTokens > 0
      ? estimateCalibratedUsageCostUsd(yesterdayPoint, costMultiplier)
      : null;
    const todayVsYesterdayDelta = statsPeriod === "today"
      ? costDelta
      : yesterdayCostUsd !== null && yesterdayCostUsd > 0
        ? usageDelta(Math.round(todayCostUsd * 100), Math.round(yesterdayCostUsd * 100))
        : null;
    const sevenDayTokens = statsPeriod === "sevenDay" ? usage.total.totalTokens : lastSevenUsage.totalTokens;
    const sevenDayCostUsd = statsPeriod === "sevenDay"
      ? economics.costUsd
      : lastSevenUsage.totalTokens > 0
        ? estimateCalibratedUsageCostUsd(lastSevenUsage, costMultiplier)
        : 0;
    return {
      todayTokens,
      todayCostUsd,
      todayExact: statsPeriod === "today",
      todayVsYesterdayDelta,
      sevenDayTokens,
      sevenDayCostUsd,
    };
  }, [costDelta, costMultiplier, economics.costUsd, statsPeriod, usage.dailyTokenUsage, usage.total.totalTokens]);

  const latestSessionsSignature = useMemo(() => {
    const bySource = new Map<SessionSearchResult["source"], number>();
    for (const session of sessions) {
      const ts = session.lastActivityAt;
      if (Number.isFinite(ts) && ts > (bySource.get(session.source) ?? 0)) {
        bySource.set(session.source, ts);
      }
    }
    return [...bySource.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([source, ts]) => `${source}:${ts}`)
      .join("\n");
  }, [sessions]);

  const latestSessionsBySource = useMemo<Array<Pick<SessionSearchResult, "source" | "lastActivityAt">>>(() => {
    if (!latestSessionsSignature) return [];
    return latestSessionsSignature.split("\n").map((entry) => {
      const sep = entry.lastIndexOf(":");
      return {
        source: entry.slice(0, sep) as SessionSearchResult["source"],
        lastActivityAt: Number(entry.slice(sep + 1)),
      };
    });
  }, [latestSessionsSignature]);

  const poolRows = useMemo(
    () => buildQuotaPoolRows({
      quotas,
      stats: usageLoading || usageFailed ? null : usage,
      sessions: latestSessionsBySource,
      gatewaySnapshot,
      savedProviders,
      modelImports,
      poolQuotas,
      poolQuotaLoading,
      language,
    }),
    [gatewaySnapshot, language, latestSessionsBySource, modelImports, poolQuotaLoading, poolQuotas, quotas, savedProviders, usage, usageFailed, usageLoading],
  );

  const poolCounts = useMemo(() => {
    const healthy = poolRows.filter((row) => row.tone === "active" || row.tone === "standby").length;
    const attention = poolRows.filter((row) => row.tone === "low" || row.tone === "cooling").length;
    return { all: poolRows.length, healthy, attention };
  }, [poolRows]);

  const visibleIslandTasks = (islandSnapshot?.tasks ?? []).slice(0, 2);
  const primaryIslandTask: IslandTask | null = visibleIslandTasks[0] ?? null;

  const trendSwitcher = useMemo(() => (
    <div className="workbench-pool-tabs" role="tablist" aria-label={localize(language, "Activity view", "活跃视图")}>
      <button
        type="button"
        role="tab"
        aria-selected={trendView === "daily"}
        className={trendView === "daily" ? "is-active" : ""}
        onClick={() => setTrendView("daily")}
      >
        {localize(language, "Daily", "每日")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={trendView === "heatmap"}
        className={trendView === "heatmap" ? "is-active" : ""}
        onClick={() => setTrendView("heatmap")}
      >
        {localize(language, "Heatmap", "热力图")}
      </button>
    </div>
  ), [language, trendView]);

  // When the period selector is already on "today", the second KPI shows recent 7-day usage so Today and Recent stay side by side.
  const recentKpiLabel = statsPeriod === "today"
    ? l("Last 7d", "近 7 天消耗")
    : statsPeriod === "sevenDay"
      ? l("7d spend", "7 天花费")
      : statsPeriod === "thirtyDay"
        ? l("30d spend", "30 天花费")
        : l("Total spend", "累计花费");
  const recentKpiCost = statsPeriod === "today"
    ? (dailySnapshots.sevenDayTokens > 0 ? `≈ ${formatUsd(dailySnapshots.sevenDayCostUsd)}` : "$0.00")
    : formatUsd(economics.costUsd);
  const recentKpiTokens = statsPeriod === "today"
    ? dailySnapshots.sevenDayTokens
    : usage.total.totalTokens;
  const recentKpiDelta = statsPeriod === "today" ? null : costDelta;
  const uncachedTokens = Math.max(0, usage.total.totalTokens - usage.total.cachedInputTokens);

  return (
    <div className="workbench-page">
      <div className="workbench-page-content">
        {/* Live Dynamic Island task, when one is running. */}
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
        ) : null}

        {/* Top KPI strip: Today's usage alongside Recent period spend, Cache savings, and Pool readiness. */}
        <dl className="workbench-kpi-strip" aria-label={l("Usage overview", "用量总览")}>
          {usageFailed ? (
            <div className="workbench-surface-card workbench-kpi-card is-error">
              <dd>{statsFeedback?.message || l("Usage unavailable", "统计暂不可用")}</dd>
            </div>
          ) : (
            <>
              <div className="workbench-surface-card workbench-kpi-card">
                <dt>{dailySnapshots.todayExact ? l("Today spend", "今日花费") : l("Today usage", "今日消耗")}</dt>
                <dd>
                  {statsReady
                    ? (dailySnapshots.todayExact || dailySnapshots.todayTokens <= 0
                        ? formatUsd(dailySnapshots.todayCostUsd)
                        : `≈ ${formatUsd(dailySnapshots.todayCostUsd)}`)
                    : "—"}
                </dd>
                <div className="workbench-kpi-meta">
                  <span>{statsReady ? `${formatTokenCount(dailySnapshots.todayTokens)} Token` : "—"}</span>
                  {dailySnapshots.todayVsYesterdayDelta && dailySnapshots.todayVsYesterdayDelta.kind !== "flat" ? (
                    <em className={`workbench-kpi-delta is-${dailySnapshots.todayVsYesterdayDelta.kind}`}>
                      {formatUsageDelta(dailySnapshots.todayVsYesterdayDelta)}
                    </em>
                  ) : null}
                </div>
              </div>

              <div
                className="workbench-surface-card workbench-kpi-card"
                title={statsReady ? l(`${formatTokenCount(uncachedTokens)} uncached tokens`, `不含缓存读取 ${formatTokenCount(uncachedTokens)}`) : undefined}
              >
                <dt>{recentKpiLabel}</dt>
                <dd>{statsReady ? recentKpiCost : "—"}</dd>
                <div className="workbench-kpi-meta">
                  <span>{statsReady ? `${formatTokenCount(recentKpiTokens)} Token` : "—"}</span>
                  {recentKpiDelta && recentKpiDelta.kind !== "flat" ? (
                    <em className={`workbench-kpi-delta is-${recentKpiDelta.kind}`}>
                      {formatUsageDelta(recentKpiDelta)}
                    </em>
                  ) : null}
                </div>
              </div>

              <div
                className="workbench-surface-card workbench-kpi-card"
                title={statsReady ? l(`Read ${formatTokenCount(usage.total.cachedInputTokens)} · New ${formatTokenCount(usage.total.inputTokens)}`, `命中读取 ${formatTokenCount(usage.total.cachedInputTokens)} · 新增输入 ${formatTokenCount(usage.total.inputTokens)}`) : undefined}
              >
                <dt>{l("Cache saved", "缓存节省")}</dt>
                <dd>{statsReady ? formatUsd(economics.cacheSavedUsd) : "—"}</dd>
                <div className="workbench-kpi-meta">
                  <span>{cacheRate !== null ? l(`${cacheRate}% hit rate`, `命中 ${cacheRate}%`) : "—"}</span>
                </div>
              </div>

              <div className="workbench-surface-card workbench-kpi-card">
                <dt>{l("Quota pool", "可用号池")}</dt>
                <dd>
                  {poolCounts.all > 0
                    ? l(`${poolCounts.healthy} / ${poolCounts.all}`, `${poolCounts.healthy} / ${poolCounts.all} 可用`)
                    : quotaLoading
                      ? "—"
                      : "0"}
                </dd>
                <div className="workbench-kpi-meta">
                  {poolCounts.attention > 0 ? (
                    <span className="workbench-kpi-warn">{l(`${poolCounts.attention} low / depleted`, `${poolCounts.attention} 个低额或欠费`)}</span>
                  ) : poolCounts.all > 0 ? (
                    <span className="workbench-kpi-ok">{l("All healthy", "水位正常")}</span>
                  ) : (
                    <span>{l("No accounts yet", "暂未接入账号")}</span>
                  )}
                </div>
              </div>
            </>
          )}
        </dl>

        {/* Primary decision band: live quota pool right beside per-model spend breakdown. */}
        <section className="workbench-usage-grid" aria-label={l("Quotas and model spend", "配额与模型花费")}>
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

            {poolRows.length > 0 ? (
              <div className="workbench-pool-table">
                <div className="workbench-pool-scroll" role="list" style={{ minHeight: 24 + Math.min(poolRows.length, 6) * 36 }}>
                  <div className="workbench-pool-row is-head" aria-hidden="true">
                    <span>{l("Account / Model", "账号 / 模型")}</span>
                    <span>{l("Status", "状态")}</span>
                    <span>{l("Remaining", "剩余")}</span>
                    <span className="is-end">{l("Used / Weekly", "已用 / 周余")}</span>
                  </div>
                  {poolRows.map((row) => {
                    const primaryTone = row.fiveHourTone ?? row.tone;
                    const rowTooltip = [row.name, row.sublabel, row.paceHint].filter(Boolean).join(" · ");
                    return (
                      <div
                        key={row.id}
                        className="workbench-pool-row"
                        role="listitem"
                        title={rowTooltip}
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
                                className={`tone-${primaryTone}`}
                                style={{ width: `${row.fiveHourPercent}%` } as CSSProperties}
                              />
                            </span>
                            <strong className={`tone-${primaryTone}`}>{row.fiveHourLabel}</strong>
                          </span>
                        ) : row.quotaStyle === "balance" || row.quotaStyle === "unlimited" ? (
                          <span className={`workbench-pool-balance tone-${primaryTone}`} title={row.fiveHourLabel}>
                            {row.fiveHourLabel}
                          </span>
                        ) : (
                          <span className={`workbench-pool-model tone-${primaryTone}`} title={row.fiveHourLabel}>
                            {row.fiveHourLabel}
                          </span>
                        )}

                        <span className={`workbench-pool-cell is-end${row.sevenDayTone ? ` tone-${row.sevenDayTone}` : ""}`}>
                          {row.sevenDayLabel}
                        </span>
                      </div>
                    );
                  })}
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
                {onShowGateway ? (
                  <div className="workbench-pool-empty-actions">
                    <button type="button" className="workbench-inline-btn" onClick={onShowGateway}>
                      {l("Open Gateway", "打开模型网关")}
                    </button>
                  </div>
                ) : null}
              </div>
            )}
          </section>

          <section
            className="workbench-surface-card workbench-model-spend"
            aria-label={l("Spend overview", "花费总览")}
          >
            <header className="workbench-panel-head">
              <div className="workbench-panel-title-group">
                <strong>{l("Spend overview", "花费总览")}</strong>
                <div className="workbench-pool-tabs" role="tablist" aria-label={l("Group spend by", "花费归类")}>
                  {(["model", "project"] as const).map((view) => (
                    <button key={view} type="button" role="tab" aria-selected={spendView === view} className={spendView === view ? "is-active" : ""} onClick={() => setSpendView(view)}>
                      {view === "model" ? l("By model", "按模型") : l("By project", "按项目")}
                    </button>
                  ))}
                </div>
              </div>

              <div className="workbench-panel-actions">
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
                  <RefreshCw size={13} />
                </button>
              </div>
            </header>

            {spendRows.length > 0 ? (
              <>
                <div className="workbench-model-stack-bar" aria-hidden="true">
                  {spendRows.map((row) => (
                    <i
                      key={row.key}
                      data-tone={row.tone}
                      style={{ width: `${Math.max(1.5, row.costSharePercent)}%` } as CSSProperties}
                      title={`${row.name} · ${formatUsd(row.estimatedCostUsd)} (${row.costSharePercent}%)`}
                    />
                  ))}
                </div>

                <div className="workbench-model-table">
                  <div className="workbench-model-scroll" role="list">
                    <div className="workbench-model-row is-head" aria-hidden="true">
                      <span>{spendView === "model" ? l("Model", "模型名称") : l("Project", "项目")}</span>
                      <span>{spendView === "model" ? l("Sess / Prompts", "会话 / 提问") : l("Sessions", "会话")}</span>
                      <span>{l("Tokens (Cache)", "Token (缓存)")}</span>
                      <span>{l("Share", "花费占比")}</span>
                      <span className="is-end">{l("Est. Cost", "估算花费")}</span>
                    </div>
                    {spendRows.map((row) => (
                      <button
                        key={row.key}
                        type="button"
                        className="workbench-model-row is-interactive"
                        role="listitem"
                        disabled={!row.onClick}
                        onClick={row.onClick}
                        title={row.title}
                      >
                        <span className="workbench-model-name">
                          <i className="workbench-model-dot" data-tone={row.tone} aria-hidden="true" />
                          <code>{row.name}</code>
                        </span>

                        <span className="workbench-model-cell">{row.count}</span>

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
                    ? l("Adding up spend…", "正在统计花费…")
                    : l(
                        "No usage recorded in this period yet. Switch the time range or inspect daily usage below.",
                        "这段时间没有模型调用，可切换右上角时间范围或查看下方每日消耗。",
                      )}
                </span>
              </div>
            )}
          </section>
        </section>

        {/* Secondary diagnostic band: last 30 days daily spend & token bars (with optional heatmap toggle) beside agent checkups. */}
        <section className="workbench-health-grid">
          {trendView === "heatmap" ? (
            <TokenTrendChart
              points={usage.dailyTokenUsage}
              language={language}
              onSelectDay={onSelectTrendDay}
              headerAction={trendSwitcher}
            />
          ) : (
            <DailyBarChart
              points={usage.dailyTokenUsage}
              loading={usageLoading}
              failed={usageFailed}
              language={language}
              costMultiplier={statsReady ? costMultiplier : undefined}
              headerAction={trendSwitcher}
              onSelectDay={onSelectTrendDay}
            />
          )}

          <WorkbenchObservabilityCard
            recentAgents={recentAgents}
            loadFailed={recentAgentsFailed && !recentAgents}
            language={language}
            onOpenObservability={onOpenObservability}
          />
        </section>
      </div>
    </div>
  );
});

function islandTaskStatusLabel(task: IslandTask, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (task.status === "completed") return l("Replied", "回复完成");
  if (task.status === "waiting_input") return l("Needs confirmation", "等待确认");
  if (task.status === "error") return l("Failed", "执行异常");
  return task.activeTool ? l(`Running ${task.activeTool}`, `执行 ${task.activeTool}`) : l("Running", "运行中");
}
