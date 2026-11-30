import { useEffect, useState } from "react";
import type { CSSProperties, DragEvent as ReactDragEvent, ReactElement } from "react";
import {
  Activity,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  ExternalLink,
  GitBranch,
  GripVertical,
  KeyRound,
  MessagesSquare,
  PlugZap,
  Radio,
  RefreshCw,
  Route,
  Share2,
  Sparkles,
} from "lucide-react";
import type {
  McpServerDefinition,
} from "../../../../automation/contracts";
import { formatRelativeTime } from "../../../../core/format-session";
import { toolCountLabel } from "../../../../automation/engine/renderer/src/pages/mcp/mcp-tools";
import type { InstalledSkill } from "../../../../core/skill-manager";
import type { IslandSnapshot, IslandTask } from "../../../../shared/ipc/island";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type {
  SessionSearchResult,
  SessionDailyTokenUsage,
  SessionStats,
  SessionStatsPeriod,
  UsageQuota,
  UsageQuotaCard,
  UsageQuotaSnapshot,
} from "../../../../core/types";
import type { QuotaFeedback, StatsFeedback } from "../../app-types";
import { formatCompactNumber, formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";
import { getLiveSessionState } from "../../live-filter";
import { SearchBox } from "../search/search-box";
import { AgentIcon } from "../sessions/agent-icon";
import { TokenTrendChart } from "./token-trend-chart";
import {
  SOURCE_LABEL,
  formatUsageDelta,
  isRemoteSession,
  selectWorkbenchSessions,
  sourceUiFamily,
  usageCacheRate,
  usageDelta,
  usageStatsDisplayRows,
  statsPeriodLabel,
  supportsResumeSource,
  localizedLiveStateLabel,
  WORKBENCH_SESSION_LIMIT,
} from "../../session-ui";
import type { UsageDelta } from "../../session-ui";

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
const WORKBENCH_CARD_ORDER_STORAGE_KEY = "agent-recall.workbench-card-order.v2";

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

function loadWorkbenchCardOrder(): WorkbenchCardId[] {
  if (typeof window === "undefined") return [...DEFAULT_WORKBENCH_CARD_ORDER];
  try {
    return normalizeWorkbenchCardOrder(JSON.parse(
      window.localStorage.getItem(WORKBENCH_CARD_ORDER_STORAGE_KEY) ?? "null",
    ));
  } catch {
    return [...DEFAULT_WORKBENCH_CARD_ORDER];
  }
}

export interface WorkbenchPageProps {
  stats: SessionStats | null;
  statsPeriod: SessionStatsPeriod;
  statsRefreshing: boolean;
  statsFeedback: StatsFeedback;
  quotas: UsageQuotaSnapshot;
  quotaLoading: boolean;
  quotaFeedback: QuotaFeedback;
  sessions: SessionSearchResult[];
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
  onSelectTrendDay: (day: SessionDailyTokenUsage) => void;
  mcpServers: McpServerDefinition[] | null;
  skills: InstalledSkill[];
  skillsLoading: boolean;
  onShowMcp: () => void;
  onShowSkills: () => void;
  islandSnapshot?: IslandSnapshot | null;
  gatewaySnapshot?: GatewaySnapshot | null;
  onShowGateway?: () => void;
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
  onSelectTrendDay,
  mcpServers,
  skills,
  skillsLoading,
  onShowMcp,
  onShowSkills,
  islandSnapshot,
  gatewaySnapshot,
  onShowGateway,
  onFocusIslandTask,
  onOpenIslandTrajectory,
  onShareIslandTaskToTeam,
}: WorkbenchPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  // Numbers collected for another period must not be labelled with the selected one.
  const usageFailed = statsFeedback?.kind === "error" && (stats === null || stats.range.period !== statsPeriod);
  const usageLoading = !usageFailed && (stats === null || stats.range.period !== statsPeriod);
  const usage = stats ?? EMPTY_USAGE_STATS;
  const sourceRows = usageLoading || usageFailed ? [] : usageStatsDisplayRows(usage.bySource);
  const cacheRate = usageLoading || usageFailed ? null : usageCacheRate(usage.total);
  const previousTotal = usageLoading || usageFailed ? null : usage.previousTotal;
  const tokenParts: Array<{ key: string; label: string; value: number; delta: UsageDelta | null }> = [
    {
      key: "input",
      label: l("Input", "新增输入"),
      value: usage.total.inputTokens,
      delta: usageDelta(usage.total.inputTokens, previousTotal?.inputTokens ?? null),
    },
    {
      key: "output",
      label: "Output",
      value: usage.total.outputTokens,
      delta: usageDelta(usage.total.outputTokens, previousTotal?.outputTokens ?? null),
    },
    {
      key: "cache-write",
      label: l("Cache write", "创建"),
      value: usage.total.cacheCreationInputTokens ?? 0,
      delta: usageDelta(usage.total.cacheCreationInputTokens ?? 0, previousTotal ? previousTotal.cacheCreationInputTokens ?? 0 : null),
    },
    {
      key: "cache-read",
      label: l("Cache read", "命中"),
      value: usage.total.cachedInputTokens,
      delta: usageDelta(usage.total.cachedInputTokens, previousTotal?.cachedInputTokens ?? null),
    },
  ];
  const visibleSessions = sessionQuery.trim()
    ? sessions.slice(0, WORKBENCH_SESSION_LIMIT)
    : selectWorkbenchSessions(sessions, liveSessionKeys, liveDetectionFailed);
  // A provider without a subscription (API key or no login) has no quota to
  // show; the card is omitted rather than filled with unavailable notices.
  const visibleQuotaProviders = (["codex", "claude-code"] as const)
    .filter((provider) => !quotas.hiddenProviders?.includes(provider))
    .filter((provider) => {
      const status = quotas.providers.find((item) => item.provider === provider)?.status;
      return status !== "unsupported_api_key" && status !== "not_configured";
    });
  const [layoutEditing, setLayoutEditing] = useState(false);
  const [cardOrder, setCardOrder] = useState<WorkbenchCardId[]>(loadWorkbenchCardOrder);
  const [draggingCard, setDraggingCard] = useState<WorkbenchCardId | null>(null);
  const enabledMcpCount = mcpServers?.filter((server) => server.enabled).length ?? 0;
  const visibleSkills = [...skills]
    .sort((left, right) =>
      (right.usageCount ?? 0) - (left.usageCount ?? 0)
      || (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0)
      || left.name.localeCompare(right.name))
    .slice(0, 3);
  const showLiveStrip = islandSnapshot !== undefined
    || gatewaySnapshot !== undefined
    || onShowGateway !== undefined;
  const visibleIslandTasks = (islandSnapshot?.tasks ?? []).slice(0, 3);
  const wiredGatewayAgentCount = (gatewaySnapshot?.agents ?? []).filter((agent) => agent.wired).length;
  const gatewayRunning = Boolean(gatewaySnapshot?.status.running);
  const gatewayProviders = gatewaySnapshot?.config.providers ?? [];
  const primaryProviderId = gatewaySnapshot?.config.primary?.providerId ?? null;
  const visibleModelProviders = [...gatewayProviders]
    .sort((left, right) =>
      Number(right.id === primaryProviderId) - Number(left.id === primaryProviderId)
      || Number(right.enabled) - Number(left.enabled)
      || left.name.localeCompare(right.name))
    .slice(0, 3);
  const defaultRouteTarget = gatewaySnapshot?.config.agentRecallModel ?? gatewaySnapshot?.config.primary ?? null;
  const defaultRouteProvider = defaultRouteTarget
    ? gatewayProviders.find((provider) => provider.id === defaultRouteTarget.providerId) ?? null
    : null;

  useEffect(() => {
    try {
      window.localStorage.setItem(WORKBENCH_CARD_ORDER_STORAGE_KEY, JSON.stringify(cardOrder));
    } catch {
      // A read-only browser profile should not prevent layout changes for this run.
    }
  }, [cardOrder]);

  const moveCardBy = (cardId: WorkbenchCardId, delta: -1 | 1): void => {
    setCardOrder((current) => {
      const next = normalizeWorkbenchCardOrder(current);
      const index = next.indexOf(cardId);
      const target = index + delta;
      if (index < 0 || target < 0 || target >= next.length) return next;
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
  };

  const layoutCardProps = (cardId: WorkbenchCardId) => ({
    "data-card-id": cardId,
    draggable: layoutEditing,
    style: { order: cardOrder.indexOf(cardId) } as CSSProperties,
    onDragStart: (event: ReactDragEvent<HTMLElement>) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", cardId);
      setDraggingCard(cardId);
    },
    onDragEnd: () => setDraggingCard(null),
    onDragOver: (event: ReactDragEvent<HTMLElement>) => {
      if (layoutEditing && draggingCard && draggingCard !== cardId) event.preventDefault();
    },
    onDrop: (event: ReactDragEvent<HTMLElement>) => {
      event.preventDefault();
      const transferred = event.dataTransfer.getData("text/plain");
      const source = DEFAULT_WORKBENCH_CARD_ORDER.includes(transferred as WorkbenchCardId)
        ? transferred as WorkbenchCardId
        : draggingCard;
      if (!layoutEditing || !source) return;
      setCardOrder((current) => reorderWorkbenchCard(current, source, cardId));
      setDraggingCard(null);
    },
  });

  const layoutControls = (cardId: WorkbenchCardId): ReactElement | null => {
    if (!layoutEditing) return null;
    const index = cardOrder.indexOf(cardId);
    return (
      <div className="workbench-card-layout-controls" aria-label={l("Move card", "移动卡片")}>
        <GripVertical size={14} aria-hidden="true" />
        <button
          type="button"
          disabled={index <= 0}
          onClick={() => moveCardBy(cardId, -1)}
          aria-label={l("Move card left", "向前移动卡片")}
        ><ChevronLeft size={13} /></button>
        <button
          type="button"
          disabled={index < 0 || index >= cardOrder.length - 1}
          onClick={() => moveCardBy(cardId, 1)}
          aria-label={l("Move card right", "向后移动卡片")}
        ><ChevronRight size={13} /></button>
      </div>
    );
  };
  return (
    <div className="workbench-page">
      <header className="app-page-head workbench-page-head">
        <div className="workbench-head-title">
          <h2>{l("Workbench", "工作台")}</h2>
          <p>{l("Your usage overview and recent work.", "用量概览与最近的工作。")}</p>
        </div>
        <button
          type="button"
          className={`workbench-layout-action ${layoutEditing ? "active" : ""}`}
          style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
          aria-pressed={layoutEditing}
          onClick={() => {
            setLayoutEditing((current) => !current);
            setDraggingCard(null);
          }}
        >
          {layoutEditing ? <Check size={13} /> : <GripVertical size={13} />}
          {layoutEditing ? l("Done", "完成") : l("Adjust layout", "调整布局")}
        </button>
      </header>
      <div className="workbench-page-content">
        <section className="workbench-overview" data-quota={visibleQuotaProviders.length > 0 ? undefined : "hidden"} aria-label={l("Agent usage overview", "Agent 使用总览")}>
        <div className="workbench-usage">
          <div className="workbench-usage-head">
            <strong>{l("Usage", "用量")}</strong>
            <div className="workbench-usage-actions">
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
                className="workbench-icon-button"
                onClick={onRefreshStats}
                disabled={statsRefreshing}
                aria-label={l("Refresh usage", "刷新用量")}
              >
                <RefreshCw size={14} />
              </button>
            </div>
          </div>
          <div className="usage-metrics">
            <UsageMetric value={usageLoading || usageFailed ? "—" : formatCompactNumber(usage.total.sessionCount)} label={l("Sessions", "会话")} />
            <UsageMetric value={usageLoading || usageFailed ? "—" : formatCompactNumber(usage.total.messageCount)} label={l("Messages", "消息")} />
            <UsageMetric
              value={usageLoading || usageFailed ? "—" : formatTokenCount(usage.total.totalTokens)}
              label="Token"
              detail={usageLoading || usageFailed || usage.total.cachedInputTokens <= 0
                ? undefined
                : l(
                    `${formatTokenCount(usage.total.totalTokens - usage.total.cachedInputTokens)} without cache reads`,
                    `不含缓存读取 ${formatTokenCount(usage.total.totalTokens - usage.total.cachedInputTokens)}`,
                  )}
            />
          </div>
          <div className="workbench-usage-breakdown" aria-label={l("Token breakdown", "Token 明细")}>
            <div className="workbench-token-parts">
              {tokenParts.map((part) => (
                <div key={part.key} className={`workbench-token-part ${part.key}`}>
                  <span>{part.label}</span>
                  <span className="workbench-token-value">
                    <strong>{usageLoading || usageFailed ? "—" : formatTokenCount(part.value)}</strong>
                    {part.delta && part.delta.kind !== "flat" ? (
                      <em
                        className={`workbench-token-delta is-${part.delta.kind}`}
                        title={part.delta.percent === undefined
                          ? undefined
                          : l(`${part.delta.kind === "up" ? "+" : "-"}${part.delta.percent.toLocaleString()}% vs the previous period`, `较上一周期 ${part.delta.kind === "up" ? "+" : "-"}${part.delta.percent.toLocaleString()}%`)}
                      >
                        {formatUsageDelta(part.delta)}
                      </em>
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
            <div className="workbench-cache-rate">
              <span>{l("Cache hit rate", "缓存命中率")}</span>
              <div
                className="workbench-cache-track"
                aria-label={cacheRate === null
                  ? l("Cache hit rate unavailable", "缓存命中率不可用")
                  : l(`Cache hit rate ${cacheRate}%`, `缓存命中率 ${cacheRate}%`)}
              >
                <i style={{ width: `${cacheRate ?? 0}%` } as CSSProperties} />
              </div>
              <strong>{cacheRate === null ? "—" : `${cacheRate}%`}</strong>
            </div>
          </div>
          <div className="workbench-source-usage" aria-label={l("Token usage by Agent", "按 Agent 查看 Token 用量")}>
            {sourceRows.length > 0 ? sourceRows.map((row) => (
              <div key={row.key} className="workbench-source-row" data-source={row.key}>
                <span><i />{row.label}</span><strong>{formatTokenCount(row.totalTokens)}</strong>
              </div>
            )) : <span className="workbench-source-empty">{usageLoading
              ? l("Collecting usage...", "正在统计…")
              : usageFailed
                ? l("Usage unavailable. Try again.", "用量不可用，请重试。")
                : l("No source data", "暂无来源数据")}</span>}
          </div>
          {statsFeedback ? <p className={`workbench-feedback ${statsFeedback.kind}`}>{statsFeedback.message}</p> : null}
        </div>

        {visibleQuotaProviders.length > 0 ? <section className="workbench-quota-card" aria-label={l("Model quotas", "模型额度")}>
          <div className="workbench-quota-card-head">
            <strong>{l("Model quotas", "模型额度")}</strong>
            <button className="workbench-icon-button" onClick={onRefreshQuotas} disabled={quotaLoading} aria-label={l("Refresh model quotas", "刷新模型额度")}>
              <RefreshCw size={14} />
            </button>
          </div>
          <div className="workbench-quota-pair" data-count={visibleQuotaProviders.length}>
            {visibleQuotaProviders.map((provider) => (
              <WorkbenchQuota
                key={provider}
                card={quotas.providers.find((item) => item.provider === provider) ?? null}
                provider={provider}
                loading={quotaLoading}
                language={language}
                onOpenSettings={onOpenSettings}
              />
            ))}
          </div>
          {quotaFeedback ? <p className={`workbench-feedback quota ${quotaFeedback.kind}`}>{quotaFeedback.message}</p> : null}
        </section> : null}

        <TokenTrendChart points={usage.dailyTokenUsage} language={language} onSelectDay={onSelectTrendDay} />
        </section>

        {showLiveStrip ? (
          <section
            className={`workbench-live-strip${visibleIslandTasks.length === 0 ? " is-quiet" : ""}`}
            aria-label={l("Live tasks and gateway", "实时任务与网关")}
          >
            <div className="workbench-live-strip-head">
              <div className="workbench-live-strip-title">
                <Activity size={14} aria-hidden="true" />
                <span>{l("Live activity & gateway", "实时任务与网关")}</span>
                {visibleIslandTasks.length === 0 ? (
                  <span className="workbench-live-empty">
                    {islandSnapshot?.enabled === false
                      ? l(
                        "Dynamic Island is off. Enable it in Settings → Appearance for reply alerts.",
                        "灵动岛已关闭，可在「设置 → 外观」中开启模型回复提醒。",
                      )
                      : l(
                        "Dynamic Island is listening for DeepSeek Harness Desktop, Claude Code, Codex and Pi reply completions.",
                        "灵动岛监听中 · DSH Desktop、Claude Code、Codex、Pi 回复完成后会自动提醒。",
                      )}
                  </span>
                ) : null}
              </div>
              <div className="workbench-live-strip-actions">
                {onShowGateway ? (
                  <button
                    type="button"
                    className={`workbench-gateway-pill ${gatewayRunning ? "is-running" : ""}`}
                    onClick={onShowGateway}
                  >
                    <span className="workbench-gateway-dot" aria-hidden="true" />
                    <Radio size={12} aria-hidden="true" />
                    <span>
                      {gatewayRunning
                        ? l(
                          `Gateway · ${wiredGatewayAgentCount} wired`,
                          `网关运行中 · ${wiredGatewayAgentCount} 个已接入`,
                        )
                        : l("Local gateway off", "本地网关未启动")}
                    </span>
                    {gatewayRunning && gatewaySnapshot?.status.baseUrl ? (
                      <span className="workbench-gateway-url">{gatewaySnapshot.status.baseUrl}</span>
                    ) : null}
                    <ArrowRight size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            </div>
            {visibleIslandTasks.length > 0 ? (
              <div className="workbench-live-task-list">
                {visibleIslandTasks.map((task) => {
                  const canOpenSession = Boolean(task.sessionKey || task.sessionId);
                  return (
                    <div key={task.id} className="workbench-live-task">
                      <AgentIcon source={task.source} size={16} />
                      <div className="workbench-live-task-copy">
                        <div className="workbench-live-task-head">
                          <strong title={`${task.agentLabel} · ${task.projectName}`}>
                            {task.agentLabel} · {task.projectName}
                          </strong>
                          <span className="workbench-live-task-status" data-status={task.status}>
                            {islandTaskStatusLabel(task, language)}
                          </span>
                        </div>
                        <p className="workbench-live-task-summary" title={task.summary}>
                          {task.summary || task.title}
                        </p>
                      </div>
                      <div className="workbench-live-task-actions">
                        {onFocusIslandTask ? (
                          <button
                            type="button"
                            className="workbench-live-task-btn"
                            onClick={() => onFocusIslandTask(task.id)}
                          >
                            <ExternalLink size={12} aria-hidden="true" />
                            <span>{l("Focus", "切回应用")}</span>
                          </button>
                        ) : null}
                        {canOpenSession && onOpenIslandTrajectory ? (
                          <button
                            type="button"
                            className="workbench-live-task-btn"
                            onClick={() => onOpenIslandTrajectory(task.id)}
                          >
                            <Route size={12} aria-hidden="true" />
                            <span>{l("Trajectory", "看轨迹")}</span>
                          </button>
                        ) : null}
                        {canOpenSession && onShareIslandTaskToTeam ? (
                          <button
                            type="button"
                            className="workbench-live-task-btn"
                            onClick={() => onShareIslandTaskToTeam(task.id)}
                          >
                            <Share2 size={12} aria-hidden="true" />
                            <span>{l("Share", "分享团队")}</span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </section>
        ) : null}

        <div className={`workbench-primary-grid ${layoutEditing ? "is-editing" : ""}`} role="region" aria-label={l("Continue work", "继续工作")}>
        <article
          className={`workbench-card-slot is-secondary ${draggingCard === "sessions" ? "is-dragging" : ""}`}
          {...layoutCardProps("sessions")}
        >
        {layoutControls("sessions")}
        <section className="workbench-panel workbench-sessions">
          <header className="workbench-feature-card-head">
            <span><MessagesSquare size={18} /></span>
            <div>
              <h2>{l("Sessions", "会话")}</h2>
              <small>{sessionQuery.trim()
                ? l(`${visibleSessions.length} matching sessions`, `${visibleSessions.length} 条匹配会话`)
                : l(`${visibleSessions.length} recent sessions`, `${visibleSessions.length} 条最近会话`)}</small>
            </div>
            <button type="button" onClick={() => onShowSessions(sessionQuery)}>
              {l("View all", "查看全部")} <ArrowRight size={13} />
            </button>
          </header>
          <div className="workbench-session-search">
            <SearchBox
              platform={platform}
              placeholder={l("Search sessions, then press Enter", "搜索会话，按 Enter 查询")}
              recentLabel={l("Recent searches", "最近搜索")}
              clearRecentLabel={l("Clear", "清空")}
              deleteRecentLabel={l("Delete recent search", "删除最近搜索")}
              submittedValue={sessionQuery}
              onSearch={onSearchSessions}
            />
          </div>
          <div className="workbench-session-list">
            {visibleSessions.length > 0 ? visibleSessions.map((session) => {
              const canResume = supportsResumeSource(session.source) && !isRemoteSession(session);
              const liveState = getLiveSessionState(session, liveSessionKeys, liveDetectionFailed);
              const live = liveState === "open";
              return (
                <article key={session.sessionKey} className={`workbench-session-row ${live ? "live" : ""}`} data-source={sourceUiFamily(session.source)} onClick={() => onOpenSession(session)}>
                  <i className="session-trajectory" aria-hidden="true" />
                  <div className="workbench-session-copy">
                    <strong title={session.displayTitle}>{session.displayTitle}</strong>
                    <span title={session.projectPath}>
                      <GitBranch size={12} />
                      <span className="workbench-session-meta-text">{projectName(session.projectPath)} · {SOURCE_LABEL[session.source]}</span>
                      <span className={`workbench-session-state ${liveState}`}><i aria-hidden="true" />{localizedLiveStateLabel(liveState, language)}</span>
                    </span>
                  </div>
                  <time><Clock3 size={12} />{formatRelativeTime(session.lastActivityAt, language)}</time>
                  {canResume ? <button className="workbench-resume" onClick={(event) => { event.stopPropagation(); onResumeSession(session); }}>Resume</button> : null}
                </article>
              );
            }) : <div className="workbench-section-empty">{sessionQuery ? l("No matching sessions.", "没有匹配的会话。") : l("No recent sessions.", "暂无最近会话。")}</div>}
          </div>
        </section>
        </article>

        <article
          className={`workbench-card-slot is-compact ${draggingCard === "models" ? "is-dragging" : ""}`}
          {...layoutCardProps("models")}
        >
          {layoutControls("models")}
          <WorkbenchFeatureCard
            icon={<KeyRound size={16} />}
            title={l("Models", "模型")}
            metric={gatewayProviders.length > 0
              ? l(
                `${gatewayProviders.length} services · ${wiredGatewayAgentCount} agents connected`,
                `${gatewayProviders.length} 个服务 · 已接入 ${wiredGatewayAgentCount} 个 Agent`,
              )
              : l("No model services configured", "尚未配置模型服务")}
            description={defaultRouteTarget
              ? l(
                `Default: ${defaultRouteProvider ? `${defaultRouteProvider.name} · ` : ""}${defaultRouteTarget.model}`,
                `默认路由：${defaultRouteProvider ? `${defaultRouteProvider.name} · ` : ""}${defaultRouteTarget.model}`,
              )
              : l(
                "Unified model services and routing for coding agents.",
                "统一管理本机编码 Agent 与内置功能的模型服务。",
              )}
            rows={visibleModelProviders.map((provider) => {
              const isPrimary = provider.id === primaryProviderId;
              const statusText = isPrimary
                ? l("Default", "默认")
                : provider.enabled
                  ? l("Ready", "已启用")
                  : l("Disabled", "已停用");
              return {
                id: provider.id,
                title: provider.name,
                detail: `${provider.defaultModel} · ${statusText}`,
              };
            })}
            empty={l("Open Models to add a provider and connect local agents.", "点击打开模型网关，添加模型服务并一键接入 Agent。")}
            action={l("Open Models", "打开模型")}
            onOpen={() => onShowGateway?.()}
          />
        </article>

        <article
          className={`workbench-card-slot is-compact ${draggingCard === "mcp" ? "is-dragging" : ""}`}
          {...layoutCardProps("mcp")}
        >
          {layoutControls("mcp")}
          <WorkbenchFeatureCard
            icon={<PlugZap size={18} />}
            title="MCP"
            metric={mcpServers === null
              ? l("Loading project MCP servers…", "正在加载项目 MCP…")
              : l(
                `${enabledMcpCount}/${mcpServers.length} servers enabled`,
                `${enabledMcpCount}/${mcpServers.length} 个服务已启用`,
              )}
            description={l(
              "Manage AgentRecall Gateway sources and their exposed tools in one place.",
              "集中管理 AgentRecall Gateway 的工具源和开放工具。",
            )}
            rows={(mcpServers ?? []).slice(0, 3).map((server) => ({
              id: server.id,
              title: server.name,
              detail: `${server.status} · ${toolCountLabel(server, l("tools", "个工具"))}`,
            }))}
            empty={mcpServers === null
              ? l("Loading MCP servers…", "正在加载 MCP…")
              : l("No project MCP servers yet.", "还没有项目 MCP。")}
            action={l("Open MCP", "打开 MCP")}
            onOpen={onShowMcp}
          />
        </article>

        <article
          className={`workbench-card-slot is-compact ${draggingCard === "skills" ? "is-dragging" : ""}`}
          {...layoutCardProps("skills")}
        >
          {layoutControls("skills")}
          <WorkbenchFeatureCard
            icon={<Sparkles size={18} />}
            title="Skills"
            metric={skillsLoading
              ? l("Loading App Skills…", "正在加载本 App Skill…")
              : l(`${skills.length} App Skills`, `${skills.length} 个本 App Skill`)}
            description={l(
              "Review the reusable capabilities installed in AgentRecall.",
              "查看 AgentRecall 中已安装的可复用能力及最近使用情况。",
            )}
            rows={visibleSkills.map((skill) => ({
              id: skill.id,
              title: skill.name,
              detail: `${l(
                `Used ${formatCompactNumber(skill.usageCount ?? 0)} times`,
                `使用 ${formatCompactNumber(skill.usageCount ?? 0)} 次`,
              )} · ${skill.agent}`,
            }))}
            empty={skillsLoading
              ? l("Loading App Skills…", "正在加载本 App Skill…")
              : l("No App Skills yet.", "本 App 还没有 Skill。")}
            action={l("Open Skills", "打开 Skills")}
            onOpen={onShowSkills}
          />
        </article>
        </div>
      </div>
    </div>
  );
}

function WorkbenchFeatureCard({
  icon,
  title,
  metric,
  description,
  rows,
  empty,
  action,
  onOpen,
}: {
  icon: ReactElement;
  title: string;
  metric: string;
  description: string;
  rows: Array<{ id: string; title: string; detail: string; onOpen?: () => void }>;
  empty: string;
  action: string;
  onOpen: () => void;
}): ReactElement {
  return (
    <section className="workbench-panel workbench-feature-card">
      <header className="workbench-feature-card-head">
        <span>{icon}</span>
        <div><h2>{title}</h2><small>{metric}</small></div>
        <button type="button" onClick={onOpen}>{action}<ArrowRight size={13} /></button>
      </header>
      <p>{description}</p>
      <div className="workbench-feature-list">
        {rows.length > 0 ? rows.map((row) => (
          <button key={row.id} type="button" onClick={row.onOpen ?? onOpen}>
            <span><strong>{row.title}</strong><small>{row.detail}</small></span>
            <ArrowRight size={12} />
          </button>
        )) : <span className="workbench-feature-empty">{empty}</span>}
      </div>
    </section>
  );
}

function UsageMetric({ value, label, detail }: { value: string; label: string; detail?: string }): ReactElement {
  return (
    <div className="workbench-metric" aria-label={detail ? `${label}: ${value}, ${detail}` : `${label}: ${value}`}>
      <strong>{value}</strong><span>{label}</span>
      {detail ? <small>{detail}</small> : null}
    </div>
  );
}

function WorkbenchQuota({
  card,
  provider,
  loading,
  language,
  onOpenSettings,
}: {
  card: UsageQuotaCard | null;
  provider: UsageQuotaCard["provider"];
  loading: boolean;
  language: LanguageMode;
  onOpenSettings: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const displayName = provider === "codex" ? "Codex" : "Claude Code";
  const quotas = card?.quotas.filter((quota) => quota.key === "five_hour" || quota.key === "seven_day") ?? [];
  const available = card?.status === "supported" && quotas.length > 0;
  return (
    <div className={`workbench-quota ${provider}`}>
      <div className="quota-identity"><i>{provider === "codex" ? "CX" : "CC"}</i><strong>{displayName}</strong></div>
      {available ? <div className="workbench-quota-windows">{quotas.map((quota) => <WorkbenchQuotaWindow key={quota.key} quota={quota} language={language} />)}</div> : (
        <div className="workbench-quota-empty">
          <span>{loading && !card ? l("Checking quota...", "正在检查额度...") : card?.detail || l("Quota is unavailable.", "额度暂不可用。")}</span>
          {!loading || card ? <button onClick={onOpenSettings}>{l("Open settings", "打开设置")}</button> : null}
        </div>
      )}
    </div>
  );
}

function WorkbenchQuotaWindow({ quota, language }: { quota: UsageQuota; language: LanguageMode }): ReactElement {
  const label = quota.label === "5h" ? localize(language, "5 hours", "5 小时") : localize(language, "7 days", "7 天");
  const detail = quota.stale ? localize(language, "Data expired", "数据已过期") : formatQuotaReset(quota.resetsAt, language);
  return (
    <div className="workbench-quota-window" aria-label={`${label}: ${Math.round(quota.remainingPercent)}%. ${detail}`}>
      <div><span>{label}</span><strong>{Math.round(quota.remainingPercent)}%</strong></div>
      <div className="workbench-quota-track" aria-hidden="true"><i style={{ width: `${quota.remainingPercent}%` } as CSSProperties} /></div>
      <span className="workbench-quota-reset">{detail || "\u00A0"}</span>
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

function formatQuotaReset(resetsAt: string | undefined, language: LanguageMode): string {
  if (!resetsAt) return "";
  const timestamp = Date.parse(resetsAt);
  if (!Number.isFinite(timestamp)) return "";
  const minutes = Math.ceil((timestamp - Date.now()) / 60_000);
  if (minutes <= 0) return localize(language, "Reset due", "应重置");
  if (minutes < 60) return localize(language, `Resets in ${minutes}m`, `${minutes} 分钟后重置`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return localize(language, `Resets in ${hours}h`, `${hours} 小时后重置`);
  const days = Math.ceil(hours / 24);
  return localize(language, `Resets in ${days}d`, `${days} 天后重置`);
}
