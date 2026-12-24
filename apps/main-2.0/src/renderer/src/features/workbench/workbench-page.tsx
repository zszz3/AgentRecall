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
  computeWorkbenchEconomics,
  formatUsd,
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

type TrendView = "heatmap" | "daily";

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
  onOpenSettings: () => void;
  onShowSessions: (query: string) => void;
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
  onOpenSettings,
  onShowSessions,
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
  const [trendView, setTrendView] = useState<TrendView>("heatmap");

  // Numbers collected for another period must not be labelled with the selected one.
  const usageFailed = statsFeedback?.kind === "error" && (stats === null || stats.range.period !== statsPeriod);
  const usageLoading = !usageFailed && (stats === null || stats.range.period !== statsPeriod);
  const usage = stats ?? EMPTY_USAGE_STATS;
  const modelSpendRows = useMemo(
    () => (usageLoading || usageFailed ? [] : buildWorkbenchModelSpendRows(usage.byModel, gatewaySnapshot)),
    [gatewaySnapshot, usage.byModel, usageFailed, usageLoading],
  );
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
        aria-selected={trendView === "heatmap"}
        className={trendView === "heatmap" ? "is-active" : ""}
        onClick={() => setTrendView("heatmap")}
      >
        {localize(language, "Heatmap", "热力图")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={trendView === "daily"}
        className={trendView === "daily" ? "is-active" : ""}
        onClick={() => setTrendView("daily")}
      >
        {localize(language, "Daily", "每日")}
      </button>
    </div>
  ), [language, trendView]);

  const periodPrefix = statsPeriod === "today"
    ? l("Today", "今日花费")
    : statsPeriod === "sevenDay"
      ? l("7d", "7 天花费")
      : statsPeriod === "thirtyDay"
        ? l("30d", "30 天花费")
        : l("Total", "累计花费");

  const statsReady = !usageLoading && !usageFailed;
  const uncachedTokens = Math.max(0, usage.total.totalTokens - usage.total.cachedInputTokens);

  const usageSummary = useMemo(() => (
    <dl className="workbench-usage-summary" aria-label={localize(language, "Usage overview", "用量总览")}>
      {usageFailed ? (
        <div className="is-error"><dd>{statsFeedback?.message || localize(language, "Usage unavailable", "统计暂不可用")}</dd></div>
      ) : (
        <>
          <div title={statsReady ? localize(language, `${formatTokenCount(uncachedTokens)} uncached tokens`, `不含缓存读取 ${formatTokenCount(uncachedTokens)}`) : undefined}>
            <dt>{periodPrefix}</dt>
            <dd>{statsReady ? formatUsd(economics.costUsd) : "—"}</dd>
            {costDelta && costDelta.kind !== "flat" ? <em className={`workbench-kpi-delta is-${costDelta.kind}`}>{formatUsageDelta(costDelta)}</em> : null}
          </div>
          <div title={statsReady ? localize(language, `Read ${formatTokenCount(usage.total.cachedInputTokens)} · New ${formatTokenCount(usage.total.inputTokens)}`, `命中读取 ${formatTokenCount(usage.total.cachedInputTokens)} · 新增输入 ${formatTokenCount(usage.total.inputTokens)}`) : undefined}>
            <dt>{localize(language, "Cache saved", "缓存节省")}</dt>
            <dd>{statsReady ? formatUsd(economics.cacheSavedUsd) : "—"}</dd>
            {cacheRate !== null ? <em>{localize(language, `${cacheRate}% hit`, `命中 ${cacheRate}%`)}</em> : null}
          </div>
          <div title={statsReady ? localize(language, `Input ${formatTokenCount(usage.total.inputTokens)} · Output ${formatTokenCount(usage.total.outputTokens)}`, `新增输入 ${formatTokenCount(usage.total.inputTokens)} · 输出 ${formatTokenCount(usage.total.outputTokens)}`) : undefined}>
            <dt>Token</dt>
            <dd>{statsReady ? formatTokenCount(usage.total.totalTokens) : "—"}</dd>
            {tokenDelta && tokenDelta.kind !== "flat" ? <em className={`workbench-kpi-delta is-${tokenDelta.kind}`}>{formatUsageDelta(tokenDelta)}</em> : null}
          </div>
        </>
      )}
    </dl>
  ), [
    cacheRate,
    costDelta,
    economics.cacheSavedUsd,
    economics.costUsd,
    language,
    periodPrefix,
    statsFeedback?.message,
    statsReady,
    tokenDelta,
    uncachedTokens,
    usage.total.cachedInputTokens,
    usage.total.inputTokens,
    usage.total.outputTokens,
    usage.total.totalTokens,
    usageFailed,
  ]);

  return (
    <div className="workbench-page">
      <header className="app-page-head workbench-page-head">
        <div className="workbench-head-title">
          <h2>{l("Workbench", "工作台")}</h2>
          <p>{l("Usage cost, agent health, and quota pool.", "用量花费、Agent 健康与配额水位")}</p>
        </div>
        <div className="workbench-head-controls">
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

        {/* Activity and period totals beside per-model spend; the account pool follows. */}
        <section className="workbench-usage-grid" aria-label={l("Usage and quotas", "用量与额度")}>
          {trendView === "daily" ? (
            <DailyBarChart
              points={usage.dailyTokenUsage}
              loading={usageLoading}
              failed={usageFailed}
              language={language}
              headerAction={trendSwitcher}
              summary={usageSummary}
              onSelectDay={onSelectTrendDay}
            />
          ) : (
            <TokenTrendChart
              points={usage.dailyTokenUsage}
              language={language}
              onSelectDay={onSelectTrendDay}
              headerAction={trendSwitcher}
              summary={usageSummary}
            />
          )}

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

                  <div className="workbench-model-scroll" role="list">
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
        </section>

        {/* Agent health beside the account pool. */}
        <section className="workbench-health-grid">
          <WorkbenchObservabilityCard
            recentAgents={recentAgents}
            loadFailed={recentAgentsFailed && !recentAgents}
            language={language}
            onOpenObservability={onOpenObservability}
          />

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
                <div className="workbench-pool-row is-head" aria-hidden="true">
                  <span>{l("Account / Model", "账号 / 模型")}</span>
                  <span>{l("Status", "状态")}</span>
                  <span>{l("5h / Balance", "剩余 / 5h")}</span>
                  <span className="is-end">{l("Used / 7d", "已用 / 7天")}</span>
                </div>

                <div className="workbench-pool-scroll" role="list" style={{ minHeight: Math.min(poolRows.length, 6) * 36 }}>
                  {poolRows.map((row) => (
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

                      {row.quotaStyle === "windows" && row.windows ? (
                        <span className="workbench-pool-windows">
                          {row.windows.map((window) => (
                            <span key={window.label} className="workbench-pool-meter">
                              <span className="workbench-pool-track" aria-hidden="true">
                                <i
                                  className={`tone-${window.tone}`}
                                  style={{ width: `${window.percent ?? 0}%` } as CSSProperties}
                                />
                              </span>
                              <strong className={`tone-${window.tone}`}>{window.label}</strong>
                            </span>
                          ))}
                        </span>
                      ) : row.quotaStyle === "meter" && row.fiveHourPercent !== null ? (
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

                      {row.quotaStyle === "windows" ? null : (
                        <span className="workbench-pool-cell is-end">{row.sevenDayLabel}</span>
                      )}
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
