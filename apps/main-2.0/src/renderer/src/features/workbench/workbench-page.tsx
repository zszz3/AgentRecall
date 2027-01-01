import { memo, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import {
  ArrowRight,
  ExternalLink,
  RefreshCw,
  Route,
  Share2,
} from "lucide-react";
import type { AgentModelImport } from "../../../../core/agent-model-config";
import type { IndexStatus } from "../../../../core/indexer";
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
import { Segmented } from "../../ui/primitives";
import { useAnimatedPresence } from "../../ui/use-animated-presence";
import { AgentIcon } from "../sessions/agent-icon";
import {
  pickTopAgentFinding,
  summarizeRecentAgentRows,
  WorkbenchObservabilityCard,
} from "./workbench-observability-card";
import { DailyBarChart } from "./daily-bar-chart";
import { TokenTrendChart } from "./token-trend-chart";
import { WorkbenchDetailModal, type WorkbenchModalSpendItem } from "./workbench-detail-modal";
import {
  buildQuotaPoolRows,
  buildWorkbenchModelSpendRows,
  buildWorkbenchProjectSpendRows,
  computeDailyCostMultiplier,
  computeWorkbenchEconomics,
  estimateCalibratedUsageCostUsd,
  formatSharePercent,
  formatUsd,
  formatUsdExact,
  shouldCollapseWorkbenchRows,
  sumDailyTokenUsage,
  type QuotaPoolRow,
  type WorkbenchPrimaryMetric,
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
const WORKBENCH_CARD_INLINE_MAX = 7;
const WORKBENCH_CARD_TOP_ROWS = 5;
const KPI_RING_RADIUS = 31;
const KPI_RING_CIRCUMFERENCE = 2 * Math.PI * KPI_RING_RADIUS;

type TrendView = "daily" | "heatmap";
type SpendView = "model" | "project";

const TREND_VIEW_STORAGE_KEY = "agent-recall-workbench-trend-view";
const PRIMARY_METRIC_STORAGE_KEY = "agent-recall-workbench-primary-metric";

function readStoredTrendView(): TrendView {
  try {
    return window.localStorage?.getItem?.(TREND_VIEW_STORAGE_KEY) === "heatmap" ? "heatmap" : "daily";
  } catch {
    return "daily";
  }
}

function readStoredPrimaryMetric(): WorkbenchPrimaryMetric {
  try {
    return window.localStorage?.getItem?.(PRIMARY_METRIC_STORAGE_KEY) === "tokens" ? "tokens" : "cost";
  } catch {
    return "cost";
  }
}

function buildSparklineGeometry(
  values: readonly number[],
): { linePath: string; areaPath: string; endX: number; endY: number } | null {
  if (values.length < 2) return null;
  const clamped = values.map((value) => (Number.isFinite(value) && value > 0 ? value : 0));
  const max = Math.max(...clamped);
  if (max <= 0) return null;
  const width = 104;
  const height = 48;
  const padX = 3;
  const padY = 5;
  const usableW = width - padX * 2;
  const usableH = height - padY * 2;
  const points = clamped.map((value, idx) => ({
    x: padX + (idx / (clamped.length - 1)) * usableW,
    y: padY + (1 - value / max) * usableH,
  }));
  const linePath = points
    .map((pt, idx) => `${idx === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
    .join(" ");
  const last = points[points.length - 1]!;
  const first = points[0]!;
  const areaPath = `${linePath} L${last.x.toFixed(1)},${height} L${first.x.toFixed(1)},${height} Z`;
  return { linePath, areaPath, endX: last.x, endY: last.y };
}

function buildMicroBars(
  days: readonly SessionDailyTokenUsage[],
  period: SessionStatsPeriod,
  metric: WorkbenchPrimaryMetric,
  costMultiplier: number,
): Array<{ heightPercent: number; isPeak: boolean }> {
  const valueOf = (day: SessionDailyTokenUsage | undefined): number => {
    if (!day || day.totalTokens <= 0) return 0;
    return metric === "tokens"
      ? Math.max(0, day.totalTokens)
      : Math.max(0, estimateCalibratedUsageCostUsd(day, costMultiplier));
  };
  let values: number[];
  if (period === "thirtyDay") {
    const slice = days.slice(-30);
    values = [];
    for (let idx = 0; idx < slice.length; idx += 2) {
      values.push(valueOf(slice[idx]) + valueOf(slice[idx + 1]));
    }
  } else if (period === "allTime") {
    values = days.slice(-14).map((day) => valueOf(day));
  } else {
    values = days.slice(-7).map((day) => valueOf(day));
  }
  if (values.length === 0) return [];
  const max = Math.max(...values);
  if (max <= 0) return values.map(() => ({ heightPercent: 12, isPeak: false }));
  const peakIdx = values.indexOf(max);
  return values.map((value, idx) => ({
    heightPercent: value > 0 ? Math.max(18, Math.round((value / max) * 100)) : 10,
    isPeak: idx === peakIdx,
  }));
}

type CacheHitTone = "good" | "neutral" | "low";

function resolveCacheHitTone(options: {
  cacheHitPercent: number | null;
  cachedInputTokens: number;
  isModel: boolean;
  callCount?: number;
  totalTokens: number;
}): CacheHitTone {
  const { cacheHitPercent, cachedInputTokens, isModel, callCount = 0, totalTokens } = options;
  if (cacheHitPercent === null) return "neutral";
  if (cacheHitPercent >= 85) return "good";
  const hasCacheSupport = cachedInputTokens > 0;
  const meetsThreshold = isModel ? callCount >= 15 : totalTokens >= 1_000_000;
  if (cacheHitPercent < 60 && hasCacheSupport && meetsThreshold) return "low";
  return "neutral";
}

function formatPoolSecondaryCell(row: QuotaPoolRow, language: LanguageMode): string {
  const label = row.sevenDayLabel;
  if (label === "—" && row.quotaStyle === "muted") {
    return localize(language, "Pay-as-you-go", "按量");
  }
  if (/^(?:[$¥<]|≈\s*[$¥<])/.test(label)) {
    return localize(language, `Used ${label}`, `已用 ${label}`);
  }
  return label;
}

function chartColorSlot(index: number, isMuted: boolean): string {
  if (isMuted || index >= 6) return "7";
  return String(index + 1);
}

export interface WorkbenchPageProps {
  stats: SessionStats | null;
  statsPeriod: SessionStatsPeriod;
  indexStatus?: IndexStatus | null;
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
  indexStatus,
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
  const sparkGradientId = `wb-spark-${useId().replace(/:/g, "")}`;
  const [trendView, setTrendView] = useState<TrendView>(readStoredTrendView);
  const [primaryMetric, setPrimaryMetric] = useState<WorkbenchPrimaryMetric>(readStoredPrimaryMetric);
  const [spendView, setSpendView] = useState<SpendView>("model");
  const [detailModal, setDetailModal] = useState<"pool" | "spend" | null>(null);
  const detailModalPresence = useAnimatedPresence(detailModal !== null, 130);
  const lastDetailModalRef = useRef<"pool" | "spend" | null>(null);
  if (detailModal !== null) lastDetailModalRef.current = detailModal;
  const renderedDetailModal = detailModal ?? (detailModalPresence.mounted ? lastDetailModalRef.current : null);
  const [scrolled, setScrolled] = useState(false);
  const isTokensMode = primaryMetric === "tokens";

  const chooseTrendView = (next: TrendView) => {
    setTrendView(next);
    try {
      window.localStorage?.setItem?.(TREND_VIEW_STORAGE_KEY, next);
    } catch {
      // Optional UI preference persistence.
    }
  };

  const choosePrimaryMetric = (next: WorkbenchPrimaryMetric) => {
    setPrimaryMetric(next);
    try {
      window.localStorage?.setItem?.(PRIMARY_METRIC_STORAGE_KEY, next);
    } catch {
      // Optional UI preference persistence.
    }
  };

  // Keep displaying the previous period's numbers while a newly selected period loads so switching
  // periods never flickers to empty or zeros. Cold initial load (`stats === null`) still shows pending.
  const usageFailed = statsFeedback?.kind === "error" && (stats === null || stats.range.period !== statsPeriod);
  const usageRevalidating = !usageFailed && stats !== null && stats.range.period !== statsPeriod;
  const usageLoading = !usageFailed && stats === null;
  const usage = stats ?? EMPTY_USAGE_STATS;
  const statsReady = !usageLoading && !usageFailed;
  const displayedPeriod: SessionStatsPeriod = usageRevalidating ? usage.range.period : statsPeriod;

  const spendRows = useMemo(() => {
    if (!statsReady) return [];
    if (spendView === "project") {
      return buildWorkbenchProjectSpendRows(usage.byProject, primaryMetric).map((row) => ({
        ...row,
        key: `${row.environmentId}:${row.projectPath}`,
        name: row.label || localize(language, "No project", "没有项目"),
        fullPath: row.projectPath || localize(language, "No project", "没有项目"),
        title: row.isUnpriced
          ? `${row.projectPath || localize(language, "No project", "没有项目")} · ${localize(language, "Unpriced", "未定价")}`
          : row.projectPath,
        isMutedSlot: !row.projectPath,
        cacheTone: resolveCacheHitTone({
          cacheHitPercent: row.cacheHitPercent,
          cachedInputTokens: row.cachedInputTokens,
          isModel: false,
          totalTokens: row.totalTokens,
        }),
        count: localize(language, `${row.sessionCount}`, `${row.sessionCount} 会话`),
        // Sessions without a project cannot be listed by it.
        onClick: row.projectPath ? () => onShowProject({ path: row.projectPath, environmentId: row.environmentId }, usage.range) : undefined,
      }));
    }
    return buildWorkbenchModelSpendRows(usage.byModel, gatewaySnapshot, primaryMetric).map((row) => ({
      ...row,
      key: row.model,
      name: row.model,
      fullPath: row.model,
      title: row.isUnpriced
        ? localize(language, `Filter sessions by ${row.model} · Unpriced`, `查看使用 ${row.model} 的会话 · 未定价`)
        : localize(language, `Filter sessions by ${row.model}`, `查看使用 ${row.model} 的会话`),
      isMutedSlot: false,
      cacheTone: resolveCacheHitTone({
        cacheHitPercent: row.cacheHitPercent,
        cachedInputTokens: row.cachedInputTokens,
        isModel: true,
        callCount: row.callCount,
        totalTokens: row.totalTokens,
      }),
      count: Number.isFinite(row.sessionCount)
        ? (row.callCount > 0
          ? localize(language, `${row.sessionCount} / ${formatCompactNumber(row.callCount)}`, `${row.sessionCount} 会话 · ${formatCompactNumber(row.callCount)} 次`)
          : localize(language, `${row.sessionCount} / subagent`, `${row.sessionCount} 会话 · 子代理`))
        : (row.callCount > 0
          ? localize(language, `${formatCompactNumber(row.callCount)} calls`, `${formatCompactNumber(row.callCount)} 次`)
          : localize(language, "subagent", "子代理")),
      onClick: () => onShowSessions({ model: row.model, range: usage.range }),
    }));
  }, [gatewaySnapshot, language, onShowProject, onShowSessions, primaryMetric, spendView, statsReady, usage]);
  const totalSpendRowsCostUsd = useMemo(
    () => spendRows.reduce((sum, row) => sum + Math.max(0, row.estimatedCostUsd), 0),
    [spendRows],
  );
  const totalSpendRowsTokens = useMemo(
    () => spendRows.reduce((sum, row) => sum + Math.max(0, row.totalTokens), 0),
    [spendRows],
  );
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

  const periodTokenDelta = usageLoading || usageFailed || !usage.previousTotal
    ? null
    : usageDelta(usage.total.totalTokens, usage.previousTotal.totalTokens);

  const dailySnapshots = useMemo(() => {
    const days = usage.dailyTokenUsage;
    const todayPoint = days.length > 0 ? days[days.length - 1] ?? null : null;
    const yesterdayPoint = days.length > 1 ? days[days.length - 2] ?? null : null;
    const lastSevenUsage = sumDailyTokenUsage(days.slice(-7));
    const prevSevenDays = days.length > 7 ? days.slice(-14, -7) : [];
    const prevSevenUsage = sumDailyTokenUsage(prevSevenDays);
    const todayTokens = displayedPeriod === "today" ? usage.total.totalTokens : (todayPoint?.totalTokens ?? 0);
    const todayCostUsd = displayedPeriod === "today"
      ? economics.costUsd
      : todayPoint && todayPoint.totalTokens > 0
        ? estimateCalibratedUsageCostUsd(todayPoint, costMultiplier)
        : 0;
    const yesterdayCostUsd = yesterdayPoint && yesterdayPoint.totalTokens > 0
      ? estimateCalibratedUsageCostUsd(yesterdayPoint, costMultiplier)
      : null;
    const todayVsYesterdayDelta = displayedPeriod === "today"
      ? costDelta
      : yesterdayCostUsd !== null && yesterdayCostUsd > 0
        ? usageDelta(Math.round(todayCostUsd * 100), Math.round(yesterdayCostUsd * 100))
        : null;
    const todayVsYesterdayTokenDelta = displayedPeriod === "today" && periodTokenDelta
      ? periodTokenDelta
      : yesterdayPoint && yesterdayPoint.totalTokens > 0
        ? usageDelta(todayTokens, yesterdayPoint.totalTokens)
        : null;
    const sevenDayTokens = displayedPeriod === "sevenDay" ? usage.total.totalTokens : lastSevenUsage.totalTokens;
    const sevenDayCostUsd = displayedPeriod === "sevenDay"
      ? economics.costUsd
      : lastSevenUsage.totalTokens > 0
        ? estimateCalibratedUsageCostUsd(lastSevenUsage, costMultiplier)
        : 0;
    const prevSevenCostUsd = prevSevenUsage.totalTokens > 0
      ? estimateCalibratedUsageCostUsd(prevSevenUsage, costMultiplier)
      : null;
    const prevSevenDelta = prevSevenCostUsd !== null && prevSevenCostUsd > 0
      ? usageDelta(Math.round(sevenDayCostUsd * 100), Math.round(prevSevenCostUsd * 100))
      : null;
    const prevSevenTokenDelta = prevSevenUsage.totalTokens > 0
      ? usageDelta(sevenDayTokens, prevSevenUsage.totalTokens)
      : null;
    return {
      todayTokens,
      todayCostUsd,
      todayExact: displayedPeriod === "today",
      todayVsYesterdayDelta,
      todayVsYesterdayTokenDelta,
      sevenDayTokens,
      sevenDayCostUsd,
      prevSevenDelta,
      prevSevenTokenDelta,
    };
  }, [costDelta, costMultiplier, displayedPeriod, economics.costUsd, periodTokenDelta, usage.dailyTokenUsage, usage.total.totalTokens]);

  const sparkline = useMemo(() => {
    if (!statsReady) return null;
    const slice = usage.dailyTokenUsage.slice(-7);
    const values = isTokensMode
      ? slice.map((day) => Math.max(0, day.totalTokens))
      : slice.map((day) => (day.totalTokens > 0 ? estimateCalibratedUsageCostUsd(day, costMultiplier) : 0));
    return buildSparklineGeometry(values);
  }, [costMultiplier, isTokensMode, statsReady, usage.dailyTokenUsage]);
  const microBars = useMemo(
    () => (statsReady ? buildMicroBars(usage.dailyTokenUsage, displayedPeriod, primaryMetric, costMultiplier) : []),
    [costMultiplier, displayedPeriod, primaryMetric, statsReady, usage.dailyTokenUsage],
  );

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
    let healthy = 0;
    let authError = 0;
    let needsRefresh = 0;
    let depleted = 0;
    let low = 0;
    for (const row of poolRows) {
      if (row.issueKind === "auth_error") authError += 1;
      else if (row.issueKind === "needs_refresh") needsRefresh += 1;
      else if (row.issueKind === "depleted") depleted += 1;
      else if (row.issueKind === "low") low += 1;
      else if (!row.isPendingOrClosed && (row.tone === "active" || row.tone === "standby")) healthy += 1;
    }
    const issueTotal = authError + needsRefresh + depleted + low;
    return { all: poolRows.length, healthy, authError, needsRefresh, depleted, low, issueTotal };
  }, [poolRows]);

  const poolIssueSummary = useMemo(() => {
    const parts: string[] = [];
    if (poolCounts.needsRefresh > 0) parts.push(l(`${poolCounts.needsRefresh} check`, `${poolCounts.needsRefresh} 待刷新`));
    if (poolCounts.authError > 0) parts.push(l(`${poolCounts.authError} invalid key`, `${poolCounts.authError} Key 失效`));
    if (poolCounts.depleted > 0) parts.push(l(`${poolCounts.depleted} depleted`, `${poolCounts.depleted} 耗尽`));
    if (poolCounts.low > 0) parts.push(l(`${poolCounts.low} low`, `${poolCounts.low} 低额`));
    return parts.join(" · ");
  }, [language, poolCounts.authError, poolCounts.depleted, poolCounts.low, poolCounts.needsRefresh]);

  const summarizedAgentRows = useMemo(() => summarizeRecentAgentRows(recentAgents), [recentAgents]);
  const topFinding = useMemo(() => pickTopAgentFinding(summarizedAgentRows), [summarizedAgentRows]);

  const visibleIslandTasks = islandSnapshot?.enabled
    ? (islandSnapshot.tasks ?? []).filter((task) => task.status === "running" || task.status === "waiting_input" || task.unread).slice(0, 2)
    : [];
  const primaryIslandTask: IslandTask | null = visibleIslandTasks[0] ?? null;
  const isSyntheticGatewayTask = Boolean(primaryIslandTask?.sessionId?.startsWith("gw-") && !primaryIslandTask.sessionKey);

  const trendSwitcher = useMemo(() => (
    <div className="workbench-pool-tabs" role="tablist" aria-label={localize(language, "Activity view", "活跃视图")}>
      <button
        type="button"
        role="tab"
        aria-selected={trendView === "daily"}
        className={trendView === "daily" ? "is-active" : ""}
        onClick={() => chooseTrendView("daily")}
      >
        {localize(language, "Bars", "柱状图")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={trendView === "heatmap"}
        className={trendView === "heatmap" ? "is-active" : ""}
        onClick={() => chooseTrendView("heatmap")}
      >
        {localize(language, "Heatmap", "热力图")}
      </button>
    </div>
  ), [language, trendView]);

  // When the period selector is already on "today", the second KPI shows recent 7-day usage so Today and Recent stay side by side.
  const recentKpiLabel = isTokensMode
    ? displayedPeriod === "today"
      ? l("Last 7d tokens", "近 7 天用量")
      : displayedPeriod === "sevenDay"
        ? l("7d tokens", "7 天用量")
        : displayedPeriod === "thirtyDay"
          ? l("30d tokens", "30 天用量")
          : l("Total tokens", "累计用量")
    : displayedPeriod === "today"
      ? l("Last 7d", "近 7 天消耗")
      : displayedPeriod === "sevenDay"
        ? l("7d spend", "7 天花费")
        : displayedPeriod === "thirtyDay"
          ? l("30d spend", "30 天花费")
          : l("Total spend", "累计花费");
  const recentKpiCost = displayedPeriod === "today"
    ? (dailySnapshots.sevenDayTokens > 0 ? `≈ ${formatUsd(dailySnapshots.sevenDayCostUsd)}` : "$0.00")
    : formatUsd(economics.costUsd);
  const recentKpiExactCostUsd = displayedPeriod === "today" ? dailySnapshots.sevenDayCostUsd : economics.costUsd;
  const recentKpiTokens = displayedPeriod === "today"
    ? dailySnapshots.sevenDayTokens
    : usage.total.totalTokens;
  const todayKpiDelta = isTokensMode
    ? dailySnapshots.todayVsYesterdayTokenDelta
    : dailySnapshots.todayVsYesterdayDelta;
  const recentKpiDelta = displayedPeriod === "allTime"
    ? null
    : isTokensMode
      ? displayedPeriod === "today"
        ? dailySnapshots.prevSevenTokenDelta
        : periodTokenDelta
      : displayedPeriod === "today"
        ? dailySnapshots.prevSevenDelta
        : costDelta;
  const recentBaselineLabel = displayedPeriod === "thirtyDay"
    ? l("vs prev 30d", "较前30日")
    : l("vs prev 7d", "较前7日");
  const uncachedTokens = Math.max(0, usage.total.totalTokens - usage.total.cachedInputTokens);
  const unattributedCostUsd = Math.max(0, economics.costUsd - totalSpendRowsCostUsd);
  const unattributedTokens = Math.max(0, usage.total.totalTokens - totalSpendRowsTokens);
  const hasCostGap = !isTokensMode && unattributedCostUsd >= 0.05;
  const hasTokenGap = isTokensMode && unattributedTokens > 0 && (
    formatTokenCount(usage.total.totalTokens) !== formatTokenCount(totalSpendRowsTokens)
    || unattributedTokens / Math.max(1, usage.total.totalTokens) >= 0.03
  );
  const showTokenGapTooltip = isTokensMode
    && unattributedTokens > 0
    && unattributedTokens / Math.max(1, usage.total.totalTokens) >= 0.005;
  const spendSummaryText = isTokensMode
    ? hasTokenGap
      ? l(
          `${spendRows.length} items · ${formatTokenCount(totalSpendRowsTokens)} attributed`,
          `共 ${spendRows.length} 项 · 已归因 ${formatTokenCount(totalSpendRowsTokens)} Token`,
        )
      : l(
          `${spendRows.length} items · ${formatTokenCount(totalSpendRowsTokens)} Token`,
          `共 ${spendRows.length} 项 · ${formatTokenCount(totalSpendRowsTokens)} Token`,
        )
    : hasCostGap
      ? l(
          `${spendRows.length} items · ${formatUsdExact(totalSpendRowsCostUsd)} attributed`,
          `共 ${spendRows.length} 项 · 已归因 ${formatUsdExact(totalSpendRowsCostUsd)}`,
        )
      : l(
          `${spendRows.length} items · ${formatUsdExact(totalSpendRowsCostUsd)}`,
          `共 ${spendRows.length} 项 · ${formatUsdExact(totalSpendRowsCostUsd)}`,
        );
  const spendSummaryTitle = showTokenGapTooltip
    ? l(
        `${formatTokenCount(unattributedTokens)} unattributed tokens from events without model names`,
        `另有 ${formatTokenCount(unattributedTokens)} Token 来自未记录模型名的历史事件`,
      )
    : hasCostGap
      ? l(
          `About ${formatUsdExact(unattributedCostUsd)} (${formatTokenCount(unattributedTokens)} tokens) came from events without model names`,
          `另有约 ${formatUsdExact(unattributedCostUsd)}（${formatTokenCount(unattributedTokens)} Token）来自未记录模型名的历史事件`,
        )
      : undefined;
  const stackedSegments = useMemo(() => {
    const visible: Array<{ key: string; chart: string; share: number; title: string }> = [];
    let tailShare = 0;
    let tailCount = 0;
    spendRows.forEach((row, index) => {
      const share = isTokensMode ? row.rawTokenSharePercent : row.rawCostSharePercent;
      if (share >= 0.5) {
        visible.push({
          key: row.key,
          chart: chartColorSlot(index, row.isMutedSlot),
          share,
          title: isTokensMode
            ? `${row.name} · ${formatTokenCount(row.totalTokens)} Token (${formatSharePercent(share)})`
            : row.isUnpriced
              ? `${row.name} · ${l("Unpriced", "未定价")}`
              : `${row.name} · ${formatUsdExact(row.estimatedCostUsd)} (${formatSharePercent(share)})`,
        });
      } else if (share > 0) {
        tailShare += share;
        tailCount += 1;
      }
    });
    if (tailShare >= 0.1) {
      visible.push({
        key: "__tail__",
        chart: "7",
        share: Math.max(0.5, tailShare),
        title: l(`${tailCount} smaller items (${formatSharePercent(tailShare)})`, `其余 ${tailCount} 项 (${formatSharePercent(tailShare)})`),
      });
    }
    const unpricedRows = !isTokensMode ? spendRows.filter((row) => row.isUnpriced) : [];
    if (visible.length === 0 && unpricedRows.length > 0) {
      visible.push({
        key: "__unpriced__",
        chart: "7",
        share: 100,
        title: l(`${unpricedRows.length} unpriced items`, `${unpricedRows.length} 项未定价`),
      });
    }
    return visible;
  }, [isTokensMode, language, spendRows]);
  const cacheDashOffset = KPI_RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(100, cacheRate ?? 0)) / 100);
  const isSyncing = Boolean(indexStatus?.running) || statsRefreshing || quotaLoading || usageRevalidating;
  const hasSyncedOnce = typeof indexStatus?.lastIndexedAt === "number" && indexStatus.lastIndexedAt > 0;
  const collapsePool = shouldCollapseWorkbenchRows(poolRows.length, WORKBENCH_CARD_INLINE_MAX);
  const collapseSpend = shouldCollapseWorkbenchRows(spendRows.length, WORKBENCH_CARD_INLINE_MAX);
  const visiblePoolRows = collapsePool ? poolRows.slice(0, WORKBENCH_CARD_TOP_ROWS) : poolRows;
  const visibleSpendRows = collapseSpend ? spendRows.slice(0, WORKBENCH_CARD_TOP_ROWS) : spendRows;
  const restPoolRows = collapsePool ? poolRows.slice(WORKBENCH_CARD_TOP_ROWS) : [];
  const restSpendRows = collapseSpend ? spendRows.slice(WORKBENCH_CARD_TOP_ROWS) : [];
  const restPoolSummary = useMemo(() => {
    if (restPoolRows.length === 0) return "";
    let ready = 0;
    let attention = 0;
    for (const row of restPoolRows) {
      if (row.issueKind) attention += 1;
      else if (!row.isPendingOrClosed && (row.tone === "active" || row.tone === "standby")) ready += 1;
    }
    if (attention > 0) {
      return l(
        `${restPoolRows.length} more · ${ready} ready · ${attention} attention`,
        `其余 ${restPoolRows.length} 项 · ${ready} 可用 · ${attention} 异常`,
      );
    }
    return l(
      `${restPoolRows.length} more · ${ready} ready`,
      `其余 ${restPoolRows.length} 项 · ${ready} 可用`,
    );
  }, [language, restPoolRows]);
  const restSpendSummary = useMemo(() => {
    if (restSpendRows.length === 0) return "";
    const shareSum = restSpendRows.reduce(
      (sum, row) => sum + (isTokensMode ? row.rawTokenSharePercent : row.rawCostSharePercent),
      0,
    );
    if (isTokensMode) {
      const tokenSum = restSpendRows.reduce((sum, row) => sum + Math.max(0, row.totalTokens), 0);
      return l(
        `${restSpendRows.length} more · ${formatSharePercent(shareSum)} · ${formatTokenCount(tokenSum)} Token`,
        `其余 ${restSpendRows.length} 项 · 合计 ${formatSharePercent(shareSum)} · ${formatTokenCount(tokenSum)} Token`,
      );
    }
    const costSum = restSpendRows.reduce((sum, row) => sum + Math.max(0, row.estimatedCostUsd), 0);
    if (costSum <= 0 && restSpendRows.every((row) => row.isUnpriced)) {
      return l(
        `${restSpendRows.length} more · Unpriced`,
        `其余 ${restSpendRows.length} 项 · 未定价`,
      );
    }
    return l(
      `${restSpendRows.length} more · ${formatSharePercent(shareSum)} · ${formatUsdExact(costSum)}`,
      `其余 ${restSpendRows.length} 项 · 合计 ${formatSharePercent(shareSum)} · ${formatUsdExact(costSum)}`,
    );
  }, [isTokensMode, language, restSpendRows]);
  const modalSpendItems = useMemo<WorkbenchModalSpendItem[]>(
    () => spendRows.map((row, index) => ({
      key: row.key,
      name: row.name,
      fullPath: row.fullPath,
      count: row.count,
      totalTokens: row.totalTokens,
      estimatedCostUsd: row.estimatedCostUsd,
      cacheHitPercent: row.cacheHitPercent,
      cacheTone: row.cacheTone,
      rawCostSharePercent: row.rawCostSharePercent,
      rawTokenSharePercent: row.rawTokenSharePercent,
      isUnpriced: row.isUnpriced,
      isMutedSlot: row.isMutedSlot,
      chartSlot: chartColorSlot(index, row.isMutedSlot),
      onClick: row.onClick,
    })),
    [spendRows],
  );

  const hasSyncError = Boolean(indexStatus?.error) || usageFailed;
  const lastIndexedAt = indexStatus?.lastIndexedAt;
  const formatSyncAge = (ts: number): string => {
    const mins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
    if (mins < 1) return l("just now", "刚刚");
    if (mins < 60) return l(`${mins}m ago`, `${mins} 分钟前`);
    const hours = Math.floor(mins / 60);
    if (hours < 24) return l(`${hours}h ago`, `${hours} 小时前`);
    const days = Math.floor(hours / 24);
    return l(`${days}d ago`, `${days} 天前`);
  };
  const refreshTitle = isSyncing
    ? l("Refreshing usage…", "正在刷新用量…")
    : hasSyncError
      ? l("Refresh usage · Last sync reported an issue", "刷新用量 · 上次同步出现异常")
      : hasSyncedOnce && typeof lastIndexedAt === "number"
        ? l(
            `Refresh usage · Local index ready (updated ${formatSyncAge(lastIndexedAt)})`,
            `刷新用量 · 本地索引已就绪（更新于 ${formatSyncAge(lastIndexedAt)}）`,
          )
        : l("Refresh usage", "刷新用量");

  return (
    <div className="workbench-page">
      {/* Unified sticky L1 page header lifted outside the scroll container. */}
      <header className={`app-page-head workbench-page-head${scrolled ? " is-scrolled" : ""}`}>
        <div className="app-page-head-inner">
          <div className="workbench-page-title-group">
            <h2>{l("Workbench", "工作台")}</h2>
            {isSyncing ? (
              <span className="workbench-sync-pill is-syncing" role="status">
                <i aria-hidden="true" />
                {l("Syncing…", "正在同步…")}
              </span>
            ) : hasSyncError ? (
              <span className="workbench-sync-pill is-error" role="alert">
                <i aria-hidden="true" />
                {l("Sync issue", "同步异常")}
              </span>
            ) : null}
          </div>

          <div className="workbench-head-controls">
            <Segmented<WorkbenchPrimaryMetric>
              mode="group"
              label={l("Primary metric", "主量纲")}
              value={primaryMetric}
              onChange={choosePrimaryMetric}
              options={[
                { value: "cost", label: l("Spend", "花费") },
                { value: "tokens", label: l("Tokens", "Token") },
              ]}
            />
            <span className="workbench-controls-divider" aria-hidden="true" />
            <Segmented<SessionStatsPeriod>
              mode="group"
              label={l("Usage period", "用量周期")}
              value={statsPeriod}
              onChange={onStatsPeriodChange}
              options={PERIODS.map((period) => ({
                value: period,
                label: statsPeriodLabel(period, language),
              }))}
            />
            <button
              type="button"
              className="workbench-icon-button"
              onClick={onRefreshStats}
              disabled={statsRefreshing}
              aria-label={l("Refresh usage", "刷新用量")}
              title={refreshTitle}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
      </header>

      <div
        className="workbench-page-content"
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop > 0;
          setScrolled((cur) => (cur === next ? cur : next));
        }}
      >

        {/* Live Dynamic Island task, when one is running. */}
        {primaryIslandTask ? (
          <section className={`workbench-alert-banner is-live is-${primaryIslandTask.status}`} aria-label={l("Live agent activity", "实时任务状态")}>
            <div className="workbench-alert-copy">
              <AgentIcon source={primaryIslandTask.source} size={15} />
              <span className={`workbench-pill ${primaryIslandTask.status === "error" ? "is-rose" : primaryIslandTask.status === "waiting_input" ? "is-amber" : "is-emerald"}`}>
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
              {!isSyntheticGatewayTask && (primaryIslandTask.sessionKey || primaryIslandTask.sessionId) && onOpenIslandTrajectory ? (
                <button type="button" className="workbench-inline-btn" onClick={() => onOpenIslandTrajectory(primaryIslandTask.id)}>
                  <Route size={12} />
                  <span>{l("Trajectory", "看轨迹")}</span>
                </button>
              ) : null}
              {!isSyntheticGatewayTask && (primaryIslandTask.sessionKey || primaryIslandTask.sessionId) && onShareIslandTaskToTeam ? (
                <button type="button" className="workbench-inline-btn" onClick={() => onShareIslandTaskToTeam(primaryIslandTask.id)}>
                  <Share2 size={12} />
                  <span>{l("Share", "分享")}</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* Top KPI strip: Today's usage alongside Recent period spend, Cache savings, and Pool readiness. */}
        <dl className="workbench-kpi-strip" aria-label={l("Usage overview", "用量总览")} data-revalidating={usageRevalidating || undefined}>
          {usageFailed ? (
            <div className="workbench-surface-card workbench-kpi-card is-error">
              <dd>{statsFeedback?.message || l("Usage unavailable", "统计暂不可用")}</dd>
            </div>
          ) : (
            <>
              <div className="workbench-surface-card workbench-kpi-card">
                <div className="workbench-kpi-copy">
                  <dt>
                    {isTokensMode
                      ? l("Today tokens", "今日用量")
                      : dailySnapshots.todayExact ? l("Today spend", "今日花费") : l("Today usage", "今日消耗")}
                  </dt>
                  <dd>
                    {statsReady
                      ? isTokensMode
                        ? (
                          <>
                            {formatTokenCount(dailySnapshots.todayTokens)}
                            <small>Token</small>
                          </>
                        )
                        : (dailySnapshots.todayExact || dailySnapshots.todayTokens <= 0
                            ? formatUsd(dailySnapshots.todayCostUsd)
                            : (
                              <>
                                <span className="workbench-kpi-approx" aria-hidden="true">≈</span>
                                {formatUsd(dailySnapshots.todayCostUsd)}
                              </>
                            ))
                      : "—"}
                  </dd>
                  <div className="workbench-kpi-meta">
                    <span>
                      {statsReady
                        ? isTokensMode
                          ? (dailySnapshots.todayExact || dailySnapshots.todayTokens <= 0
                              ? formatUsd(dailySnapshots.todayCostUsd)
                              : `≈ ${formatUsd(dailySnapshots.todayCostUsd)}`)
                          : `${formatTokenCount(dailySnapshots.todayTokens)} Token`
                        : "—"}
                    </span>
                    {todayKpiDelta && todayKpiDelta.kind !== "flat" ? (
                      <em className={`workbench-kpi-delta is-${todayKpiDelta.kind}`}>
                        {`${formatUsageDelta(todayKpiDelta)} ${l("vs yesterday", "较昨日")}`}
                      </em>
                    ) : null}
                  </div>
                </div>
                {sparkline ? (
                  <div className="workbench-kpi-visual">
                    <svg
                      className="workbench-kpi-sparkline"
                      data-trend={todayKpiDelta?.kind ?? "flat"}
                      viewBox="0 0 104 48"
                      width="104"
                      height="48"
                      aria-hidden="true"
                    >
                      <title>
                        {isTokensMode
                          ? l("Last 7 days token trend", "近 7 天 Token 走势")
                          : l("Last 7 days spend trend", "近 7 天花费走势")}
                      </title>
                      <defs>
                        <linearGradient id={sparkGradientId} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="currentColor" stopOpacity="0.28" />
                          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
                        </linearGradient>
                      </defs>
                      <path d={sparkline.areaPath} fill={`url(#${sparkGradientId})`} />
                      <path d={sparkline.linePath} className="workbench-kpi-spark-line" />
                      <circle cx={sparkline.endX} cy={sparkline.endY} r="3" className="workbench-kpi-spark-dot" />
                    </svg>
                  </div>
                ) : null}
              </div>

              <div
                className="workbench-surface-card workbench-kpi-card"
                title={statsReady
                  ? l(
                      `${formatUsdExact(recentKpiExactCostUsd)} · ${formatTokenCount(uncachedTokens)} uncached tokens`,
                      `${formatUsdExact(recentKpiExactCostUsd)} · 不含缓存读取 ${formatTokenCount(uncachedTokens)}`,
                    )
                  : undefined}
              >
                <div className="workbench-kpi-copy">
                  <dt>{recentKpiLabel}</dt>
                  <dd>
                    {statsReady
                      ? isTokensMode
                        ? (
                          <>
                            {formatTokenCount(recentKpiTokens)}
                            <small>Token</small>
                          </>
                        )
                        : displayedPeriod === "today" && dailySnapshots.sevenDayTokens > 0
                          ? (
                            <>
                              <span className="workbench-kpi-approx" aria-hidden="true">≈</span>
                              {formatUsd(dailySnapshots.sevenDayCostUsd)}
                            </>
                          )
                          : recentKpiCost
                      : "—"}
                  </dd>
                  <div className="workbench-kpi-meta">
                    <span>
                      {statsReady
                        ? isTokensMode
                          ? recentKpiCost
                          : `${formatTokenCount(recentKpiTokens)} Token`
                        : "—"}
                    </span>
                    {recentKpiDelta && recentKpiDelta.kind !== "flat" ? (
                      <em className={`workbench-kpi-delta is-${recentKpiDelta.kind}`}>
                        {`${formatUsageDelta(recentKpiDelta)} ${recentBaselineLabel}`}
                      </em>
                    ) : null}
                  </div>
                </div>
                {microBars.length > 0 ? (
                  <div className="workbench-kpi-visual">
                    <div className="workbench-kpi-bars" aria-hidden="true">
                      {microBars.map((bar, idx) => (
                        <i
                          key={idx}
                          className={bar.isPeak ? "is-peak" : undefined}
                          style={{ height: `${bar.heightPercent}%` } as CSSProperties}
                        />
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>

              <div
                className="workbench-surface-card workbench-kpi-card"
                title={statsReady ? l(`Read ${formatTokenCount(usage.total.cachedInputTokens)} · New ${formatTokenCount(usage.total.inputTokens)}`, `命中读取 ${formatTokenCount(usage.total.cachedInputTokens)} · 新增输入 ${formatTokenCount(usage.total.inputTokens)}`) : undefined}
              >
                <div className="workbench-kpi-copy">
                  <dt>{isTokensMode ? l("Cache read", "缓存读取") : l("Cache saved", "缓存节省")}</dt>
                  <dd>
                    {statsReady
                      ? isTokensMode
                        ? (
                          <>
                            {formatTokenCount(usage.total.cachedInputTokens)}
                            <small>Token</small>
                          </>
                        )
                        : formatUsd(economics.cacheSavedUsd)
                      : "—"}
                  </dd>
                  <div className="workbench-kpi-meta">
                    <span>
                      {statsReady
                        ? isTokensMode
                          ? uncachedTokens > 0
                            ? l(
                                `Saved ≈ ${formatUsd(economics.cacheSavedUsd)} · Miss ${formatTokenCount(uncachedTokens)}`,
                                `省约 ${formatUsd(economics.cacheSavedUsd)} · 未命中 ${formatTokenCount(uncachedTokens)}`,
                              )
                            : l(`Saved ≈ ${formatUsd(economics.cacheSavedUsd)}`, `省约 ${formatUsd(economics.cacheSavedUsd)}`)
                          : usage.total.cachedInputTokens > 0
                            ? cacheRate !== null
                              ? l(
                                  `Read ${formatTokenCount(usage.total.cachedInputTokens)} · Hit ${cacheRate}%`,
                                  `读取 ${formatTokenCount(usage.total.cachedInputTokens)} · 命中 ${cacheRate}%`,
                                )
                              : l(`Read ${formatTokenCount(usage.total.cachedInputTokens)} tokens`, `读取 ${formatTokenCount(usage.total.cachedInputTokens)} Token`)
                            : cacheRate !== null ? l(`Hit rate ${cacheRate}%`, `命中率 ${cacheRate}%`) : "—"
                        : "—"}
                    </span>
                  </div>
                </div>
                {cacheRate !== null ? (
                  <div className="workbench-kpi-visual">
                    <div className="workbench-kpi-ring" aria-hidden="true">
                      <svg viewBox="0 0 74 74" width="74" height="74">
                        <circle className="workbench-kpi-ring-track" cx="37" cy="37" r={KPI_RING_RADIUS} />
                        <circle
                          className="workbench-kpi-ring-arc"
                          cx="37"
                          cy="37"
                          r={KPI_RING_RADIUS}
                          strokeDasharray={KPI_RING_CIRCUMFERENCE}
                          strokeDashoffset={cacheDashOffset}
                        />
                      </svg>
                      <span className="workbench-kpi-ring-label">{`${cacheRate}%`}</span>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="workbench-surface-card workbench-kpi-card">
                <div className="workbench-kpi-copy">
                  <dt>{l("Quota pool", "可用号池")}</dt>
                  <dd>
                    {poolCounts.all > 0
                      ? (
                        <>
                          {poolCounts.healthy}
                          <span className="workbench-kpi-slash">/</span>
                          {poolCounts.all}
                          <small>{l("ready", "可用")}</small>
                        </>
                      )
                      : quotaLoading
                        ? "—"
                        : "0"}
                  </dd>
                  <div className="workbench-kpi-meta">
                    {poolCounts.issueTotal > 0 ? (
                      <span className="workbench-kpi-warn">{poolIssueSummary}</span>
                    ) : poolCounts.all > 0 ? (
                      <span className="workbench-kpi-ok">{l("All healthy", "水位正常")}</span>
                    ) : (
                      <span>{l("No accounts yet", "暂未接入账号")}</span>
                    )}
                  </div>
                </div>
                {poolRows.length > 0 ? (
                  <div className="workbench-kpi-visual">
                    <div className="workbench-kpi-segments" aria-hidden="true">
                      {poolRows.slice(0, 8).map((row) => (
                        <i key={row.id} className={`tone-${row.tone}`} title={`${row.name} · ${row.statusLabel}`} />
                      ))}
                      {poolRows.length > 8 ? (
                        <span className="workbench-kpi-segments-more">{`+${poolRows.length - 8}`}</span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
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
                {poolCounts.all > 0 ? (
                  <span className={`workbench-pill is-compact ${poolCounts.issueTotal > 0 ? "is-amber" : "is-emerald"}`}>
                    {poolCounts.issueTotal > 0
                      ? l(`${poolCounts.healthy} ready · ${poolCounts.issueTotal} attention`, `${poolCounts.healthy} 可用 · ${poolCounts.issueTotal} 异常`)
                      : l(`${poolCounts.healthy} ready`, `${poolCounts.healthy} 个可用`)}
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
                <div className="workbench-pool-scroll" role="list">
                  <div className="workbench-pool-row is-head" aria-hidden="true">
                    <span>{l("Account / Model", "账号 / 模型")}</span>
                    <span>{l("Status", "状态")}</span>
                    <span>{l("Remaining", "剩余")}</span>
                    <span className="is-end">{l("Weekly / Action", "周余 / 操作")}</span>
                  </div>
                  {visiblePoolRows.map((row) => {
                    const primaryTone = row.fiveHourTone ?? row.tone;
                    const showRawSublabel = Boolean(
                      row.sublabel && !row.name.toLowerCase().includes(row.sublabel.trim().toLowerCase()),
                    );
                    const sublabelText = showRawSublabel
                      ? row.sublabel
                      : row.quotaStyle === "muted" && !row.issueKind
                        ? l("Local config · pay-as-you-go", "本机配置 · 按量计费")
                        : undefined;
                    const rowTooltip = [row.name, sublabelText, row.paceHint].filter(Boolean).join(" · ");
                    return (
                      <div
                        key={row.id}
                        className="workbench-pool-row"
                        role="listitem"
                        title={rowTooltip}
                      >
                        <span className="workbench-pool-identity">
                          <span className="workbench-pool-name">
                            <i className="workbench-pool-dot" data-source={row.dotSource} aria-hidden="true" />
                            <span className="workbench-pool-name-main">{row.name}</span>
                          </span>
                          {sublabelText ? <em className="workbench-pool-sublabel">{sublabelText}</em> : null}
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

                        <span className="workbench-pool-tail is-end">
                          {row.issueKind === "auth_error" && onShowGateway ? (
                            <button
                              type="button"
                              className="workbench-pool-action-btn is-danger"
                              onClick={onShowGateway}
                            >
                              {l("Gateway", "前往网关")}
                            </button>
                          ) : row.issueKind === "needs_refresh" ? (
                            <button
                              type="button"
                              className="workbench-pool-action-btn"
                              disabled={quotaLoading}
                              onClick={onRefreshQuotas}
                            >
                              {l("Refresh", "刷新")}
                            </button>
                          ) : (
                            <span className={`workbench-pool-cell${row.sevenDayTone ? ` tone-${row.sevenDayTone}` : ""}`}>
                              {formatPoolSecondaryCell(row, language)}
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                </div>

                {collapsePool ? (
                  <button
                    type="button"
                    className="workbench-summary-row"
                    onClick={() => setDetailModal("pool")}
                  >
                    <span>{restPoolSummary}</span>
                    <span className="workbench-summary-row-cta">
                      {l("View all", "查看全部")}
                      <ArrowRight size={12} aria-hidden="true" />
                    </span>
                  </button>
                ) : null}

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
            aria-label={isTokensMode ? l("Usage overview", "用量总览") : l("Spend overview", "花费总览")}
            data-revalidating={usageRevalidating || undefined}
          >
            <header className="workbench-panel-head">
              <div className="workbench-panel-title-group">
                <strong>{isTokensMode ? l("Usage overview", "用量总览") : l("Spend overview", "花费总览")}</strong>
                <div className="workbench-pool-tabs" role="tablist" aria-label={l("Group spend by", "花费归类")}>
                  {(["model", "project"] as const).map((view) => (
                    <button key={view} type="button" role="tab" aria-selected={spendView === view} className={spendView === view ? "is-active" : ""} onClick={() => setSpendView(view)}>
                      {view === "model" ? l("By model", "按模型") : l("By project", "按项目")}
                    </button>
                  ))}
                </div>
              </div>

              {spendRows.length > 0 ? (
                <div className="workbench-panel-actions">
                  <span className="workbench-head-caption workbench-spend-summary" title={spendSummaryTitle}>
                    {spendSummaryText}
                  </span>
                </div>
              ) : null}
            </header>

            {spendRows.length > 0 ? (
              <>
                <div className="workbench-model-stack-bar" aria-hidden="true">
                  {stackedSegments.map((seg) => (
                    <i
                      key={seg.key}
                      data-chart={seg.chart}
                      style={{ flex: `${seg.share} 1 0%` } as CSSProperties}
                      title={seg.title}
                    />
                  ))}
                </div>

                <div className="workbench-model-table">
                  <div className="workbench-model-scroll" role="list">
                    <div className="workbench-model-row is-head" aria-hidden="true">
                      <span>{spendView === "model" ? l("Model", "模型名称") : l("Project", "项目")}</span>
                      <span>{spendView === "model" ? l("Sess / Prompts", "会话 / 提问") : l("Sessions", "会话")}</span>
                      <span>{l("Tokens (Cache)", "Token (缓存)")}</span>
                      <span>{l("Share", "占比")}</span>
                      <span className="is-end">{l("Est. Cost", "估算花费")}</span>
                    </div>
                    {visibleSpendRows.map((row, index) => {
                      const slot = chartColorSlot(index, row.isMutedSlot);
                      const activeShare = isTokensMode ? row.rawTokenSharePercent : row.rawCostSharePercent;
                      const showUnpricedShare = !isTokensMode && row.isUnpriced;
                      return (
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
                            <i className="workbench-model-dot" data-chart={slot} aria-hidden="true" />
                            <code>{row.name}</code>
                          </span>

                          <span className="workbench-model-cell">{row.count}</span>

                          <span className={`workbench-model-cell${isTokensMode ? " is-primary-metric" : ""}`}>
                            {formatTokenCount(row.totalTokens)}
                            {row.cacheHitPercent !== null ? (
                              <em className="workbench-model-cache" data-tone={row.cacheTone}>{` (${row.cacheHitPercent}%)`}</em>
                            ) : null}
                          </span>

                          <span className="workbench-model-share">
                            <span className="workbench-model-share-track" aria-hidden="true">
                              <i
                                data-chart={slot}
                                style={{ width: `${!showUnpricedShare && activeShare > 0 ? Math.min(100, Math.max(1.5, activeShare)) : 0}%` } as CSSProperties}
                              />
                            </span>
                            <span>{showUnpricedShare ? "—" : formatSharePercent(activeShare)}</span>
                          </span>

                          <strong className={`workbench-model-cost is-end${row.isUnpriced ? " is-unpriced" : ""}${isTokensMode ? " is-secondary-metric" : ""}`}>
                            {row.isUnpriced ? l("Unpriced", "未定价") : formatUsdExact(row.estimatedCostUsd)}
                          </strong>
                        </button>
                      );
                    })}
                  </div>
                </div>
                {collapseSpend ? (
                  <button
                    type="button"
                    className="workbench-summary-row"
                    onClick={() => setDetailModal("spend")}
                  >
                    <span>{restSpendSummary}</span>
                    <span className="workbench-summary-row-cta">
                      {l("View all", "查看全部")}
                      <ArrowRight size={12} aria-hidden="true" />
                    </span>
                  </button>
                ) : null}
              </>
            ) : (
              <div className="workbench-pool-empty">
                <span>
                  {usageLoading
                    ? l("Adding up spend…", "正在统计花费…")
                    : l(
                        "No usage recorded in this period yet. Switch the time range or inspect the usage chart below.",
                        "这段时间没有模型调用，可切换右上角时间范围或查看下方用量趋势。",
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
              primaryMetric={primaryMetric}
              costMultiplier={statsReady ? costMultiplier : undefined}
              headerAction={trendSwitcher}
              onSelectDay={onSelectTrendDay}
            />
          )}

          <WorkbenchObservabilityCard
            recentAgents={recentAgents}
            summarizedRows={summarizedAgentRows}
            topFinding={topFinding}
            loadFailed={recentAgentsFailed && !recentAgents}
            language={language}
            primaryMetric={primaryMetric}
            onOpenObservability={onOpenObservability}
          />
        </section>
      </div>
      {detailModalPresence.mounted && renderedDetailModal === "pool" ? (
        <WorkbenchDetailModal
          mode="pool"
          animationState={detailModalPresence.state}
          title={l("All quota pool accounts", "全部模型配额与号池")}
          subtitle={poolCounts.issueTotal > 0
            ? l(`${poolCounts.healthy} ready · ${poolCounts.issueTotal} attention`, `${poolCounts.healthy} 可用 · ${poolCounts.issueTotal} 异常`)
            : l(`${poolCounts.healthy} ready`, `${poolCounts.healthy} 个可用`)}
          language={language}
          primaryMetric={primaryMetric}
          poolRows={poolRows}
          quotaLoading={quotaLoading}
          formatSecondaryCell={(row) => formatPoolSecondaryCell(row, language)}
          onRefreshQuotas={onRefreshQuotas}
          onShowGateway={onShowGateway}
          onClose={() => setDetailModal(null)}
        />
      ) : detailModalPresence.mounted && renderedDetailModal === "spend" ? (
        <WorkbenchDetailModal
          mode="spend"
          animationState={detailModalPresence.state}
          title={isTokensMode
            ? (spendView === "model" ? l("All models by tokens", "全部模型用量") : l("All projects by tokens", "全部项目用量"))
            : (spendView === "model" ? l("All models by spend", "全部模型花费") : l("All projects by spend", "全部项目花费"))}
          subtitle={spendSummaryText}
          language={language}
          primaryMetric={primaryMetric}
          spendRows={modalSpendItems}
          onClose={() => setDetailModal(null)}
        />
      ) : null}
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
