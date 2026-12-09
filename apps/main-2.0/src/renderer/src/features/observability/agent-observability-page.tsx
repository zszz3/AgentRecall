import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import {
  Activity,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  RefreshCw,
  Search,
  Sliders,
} from "lucide-react";
import { formatRelativeTime } from "../../../../core/format-session";
import type { SessionContextComponents } from "../../../../core/session-context-components";
import type {
  HarnessCompactionTune,
  HarnessDiagnosticTag,
  HarnessObservabilityCard,
  HarnessScorePart,
  SessionContextSample,
  SessionSourceFilter,
  SessionStats,
  SessionStatsPeriod,
  SessionTurnDetail,
} from "../../../../core/types";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import { formatCompactNumber, formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { statsPeriodLabel } from "../../session-ui";
import { AgentIcon } from "../sessions/agent-icon";
import {
  buildWorkbenchModelSpendRows,
  computeWorkbenchEconomics,
  formatUsd,
} from "../workbench/workbench-economics";
import { ObservabilitySessionInspector } from "./observability-session-inspector";
import {
  ObservabilityModelsAndGatewayTab,
  ObservabilityToolsAndSubagentsTab,
} from "./observability-tools-tab";

const PERIODS: SessionStatsPeriod[] = ["today", "sevenDay", "thirtyDay", "allTime"];

export interface AgentObservabilityPageProps {
  language: LanguageMode;
  gatewaySnapshot?: GatewaySnapshot | null;
  refreshTrigger?: string | number;
  onOpenSessionByKey: (sessionKey: string) => void;
  onFilterSessionsBySource: (source: SessionSourceFilter) => void;
  onFilterSessionsByQuery: (query: string) => void;
  onOpenGateway?: () => void;
  loadStats?: (period: SessionStatsPeriod) => Promise<SessionStats>;
  loadSessionContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
  loadSessionTrajectory?: (sessionKey: string) => Promise<SessionTurnDetail[]>;
  loadSessionContextComponents?: (sessionKey: string) => Promise<SessionContextComponents | null>;
}

function harnessToSourceFilter(card: Pick<HarnessObservabilityCard, "harnessId" | "iconSource">): SessionSourceFilter {
  if (card.harnessId === "claude-code") return "claude";
  if (card.harnessId === "codex") return "codex";
  if (card.harnessId === "stepcode") return "stepcode";
  return card.iconSource;
}

function gradeOfScore(score: number, language: LanguageMode): { tone: "great" | "good" | "fair" | "poor"; word: string } {
  if (score >= 85) return { tone: "great", word: localize(language, "Excellent", "优秀") };
  if (score >= 70) return { tone: "good", word: localize(language, "Good", "良好") };
  if (score >= 52) return { tone: "fair", word: localize(language, "Fair", "一般") };
  return { tone: "poor", word: localize(language, "Needs care", "需优化") };
}

function subScoreTitle(key: HarnessScorePart["key"], language: LanguageMode): string {
  switch (key) {
    case "cache":
      return localize(language, "Cache hit", "缓存复用");
    case "lean":
      return localize(language, "Lean start", "冷启动精简");
    case "pace":
      return localize(language, "Growth pace", "膨胀克制");
    case "reliable":
      return localize(language, "Reliability", "执行可靠度");
  }
}

function tagLabel(tag: HarnessDiagnosticTag, language: LanguageMode): string {
  switch (tag.key) {
    case "cache-friendly":
      return localize(language, `Cache-friendly ${tag.value}%`, `缓存高复用 ${tag.value}%`);
    case "cache-misses":
      return localize(language, `Cache misses ${tag.value}%`, `缓存命中偏低 ${tag.value}%`);
    case "lean-start":
      return localize(language, `Lean start ${formatTokenCount(tag.value)}`, `冷启动极简 ${formatTokenCount(tag.value)}`);
    case "heavy-baseline":
      return localize(language, `Heavy start ${formatTokenCount(tag.value)}`, `首轮底座偏重 ${formatTokenCount(tag.value)}`);
    case "fast-bloat":
      return localize(language, `Fills fast +${formatTokenCount(tag.value)}`, `单步膨胀快 +${formatTokenCount(tag.value)}`);
    case "pause-5m-window":
      return localize(language, `${tag.value}% pauses 5m–1h`, `5m–1h 停顿易丢缓存 (${tag.value}%)`);
    case "frequent-compact":
      return localize(language, `Compacted ×${tag.value}`, `自动压缩 ${tag.value} 次`);
  }
}

function projectBasename(projectPath: string): string {
  const normalized = projectPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function ScoreRing({ score }: { score: number }): ReactElement {
  const radius = 24;
  const circ = 2 * Math.PI * radius;
  const dashOffset = circ * (1 - Math.max(0, Math.min(100, score)) / 100);
  const tone = score >= 78 ? "good" : score >= 55 ? "warn" : "danger";
  return (
    <div className="obs-score-ring" data-tone={tone}>
      <svg viewBox="0 0 58 58" width="54" height="54" aria-hidden="true">
        <circle cx="29" cy="29" r={radius} className="obs-ring-track" />
        <circle
          cx="29"
          cy="29"
          r={radius}
          className="obs-ring-arc"
          strokeDasharray={circ.toFixed(2)}
          strokeDashoffset={dashOffset.toFixed(2)}
        />
      </svg>
      <strong>{score}</strong>
    </div>
  );
}

function TuneWasteChart({
  tune,
  language,
}: {
  tune: HarnessCompactionTune;
  language: LanguageMode;
}): ReactElement | null {
  if (tune.curve.length < 2) return null;
  const l = (en: string, zh: string) => localize(language, en, zh);
  const W = 280;
  const H = 86;
  const topPad = 16;
  const base = 70;
  const pts = tune.curve;
  const minCost = Math.min(...pts.map((p) => p.estimatedCostUsd));
  const maxExtra = Math.max(0.0001, ...pts.map((p) => Math.max(0, p.estimatedCostUsd - minCost)));

  const xOf = (idx: number) => 12 + (idx / Math.max(1, pts.length - 1)) * (W - 24);
  const yOf = (cost: number) => base - (Math.max(0, cost - minCost) / maxExtra) * (base - topPad);

  const coords = pts.map((p, idx) => ({ x: xOf(idx), y: yOf(p.estimatedCostUsd), pt: p }));
  let pathD = `M${coords[0]!.x.toFixed(1)} ${coords[0]!.y.toFixed(1)}`;
  for (let i = 1; i < coords.length; i += 1) {
    const prev = coords[i - 1]!;
    const curr = coords[i]!;
    const midX = (prev.x + curr.x) / 2;
    pathD += ` C${midX.toFixed(1)} ${prev.y.toFixed(1)} ${midX.toFixed(1)} ${curr.y.toFixed(1)} ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`;
  }
  const areaD = `${pathD} L${coords.at(-1)!.x.toFixed(1)} ${base} L${coords[0]!.x.toFixed(1)} ${base} Z`;

  const bestNode = coords.find((c) => c.pt.thresholdTokens === tune.recommendedThresholdTokens) ?? coords[0]!;
  const curNode = coords.find((c) => c.pt.thresholdTokens === tune.currentThresholdTokens) ?? coords.at(-1)!;

  return (
    <div className="obs-tune-chart" title={l("Simulated spend across auto-compact thresholds on your real calls", "基于真实调用序列在不同自动压缩水位下的回放花费曲线")}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" aria-hidden="true">
        <line x1={12} x2={W - 12} y1={base} y2={base} className="obs-tune-baseline" />
        <path d={areaD} className="obs-tune-area" />
        <path d={pathD} fill="none" className="obs-tune-line" />
        {curNode.pt.thresholdTokens !== bestNode.pt.thresholdTokens ? (
          <circle cx={curNode.x} cy={curNode.y} r="3.6" className="obs-tune-dot-now" />
        ) : null}
        <circle cx={bestNode.x} cy={bestNode.y} r="4.2" className="obs-tune-dot-best" />
      </svg>
      <div className="obs-tune-axis">
        <span>{formatTokenCount(pts[0]!.thresholdTokens)}</span>
        {bestNode.pt.thresholdTokens !== pts[0]!.thresholdTokens && bestNode.pt.thresholdTokens !== pts.at(-1)!.thresholdTokens ? (
          <strong className="is-best">{`${l("Optimal", "最优")} ${formatTokenCount(bestNode.pt.thresholdTokens)}`}</strong>
        ) : null}
        <span>{formatTokenCount(pts.at(-1)!.thresholdTokens)}</span>
      </div>
    </div>
  );
}

function SessionPromptSparkline({
  points,
  windowTokens,
}: {
  points: readonly number[];
  windowTokens: number;
}): ReactElement {
  const W = 180;
  const H = 28;
  const pad = 3;
  if (points.length === 0) {
    return <span className="obs-spark-empty">—</span>;
  }
  const peak = Math.max(...points, 1);
  const top = windowTokens > 0 && peak > windowTokens * 0.55
    ? Math.max(windowTokens, peak)
    : peak * 1.18;
  const xOf = (idx: number) =>
    points.length < 2 ? W / 2 : pad + (idx / (points.length - 1)) * (W - pad * 2);
  const yOf = (val: number) => H - pad - (Math.min(top, Math.max(0, val)) / top) * (H - pad * 2);

  const coords = points.map((val, idx) => `${xOf(idx).toFixed(1)},${yOf(val).toFixed(1)}`);
  const lastX = xOf(points.length - 1);
  const lastY = yOf(points.at(-1)!);

  return (
    <span className="obs-spark" aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} preserveAspectRatio="none">
        {windowTokens > 0 && windowTokens <= top ? (
          <line
            x1={0}
            x2={W}
            y1={yOf(windowTokens)}
            y2={yOf(windowTokens)}
            className="obs-spark-win"
          />
        ) : null}
        {points.length > 1 ? (
          <>
            <path
              d={`M${coords[0]} L${coords.slice(1).join(" L")} L${lastX.toFixed(1)},${H} L${xOf(0).toFixed(1)},${H} Z`}
              className="obs-spark-area"
            />
            <polyline points={coords.join(" ")} fill="none" className="obs-spark-line" />
          </>
        ) : null}
        <circle cx={lastX} cy={lastY} r="2.6" className="obs-spark-dot" />
      </svg>
    </span>
  );
}

export function AgentObservabilityPage({
  language,
  gatewaySnapshot,
  refreshTrigger,
  onOpenSessionByKey,
  onFilterSessionsBySource,
  onFilterSessionsByQuery,
  onOpenGateway,
  loadStats,
  loadSessionContext,
  loadSessionTrajectory,
  loadSessionContextComponents,
}: AgentObservabilityPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [period, setPeriod] = useState<SessionStatsPeriod>("sevenDay");
  const [selectedHarnessId, setSelectedHarnessId] = useState<string>("all");
  const [subTab, setSubTab] = useState<"context" | "tools" | "models">("context");
  const [sessionFilterQuery, setSessionFilterQuery] = useState("");
  const [expandedSessionKey, setExpandedSessionKey] = useState<string | null>(null);
  const [stats, setStats] = useState<SessionStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [copiedSnippet, setCopiedSnippet] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const fetchObservability = useCallback(
    async (targetPeriod: SessionStatsPeriod) => {
      setLoading(true);
      try {
        const loaded = loadStats
          ? await loadStats(targetPeriod)
          : await window.sessionSearch.getStats({
              period: targetPeriod,
              origin: "ordinary",
              dailyHistoryDays: 30,
              includeObservability: true,
            });
        setStats(loaded);
      } catch {
        // Keep prior snapshot if refresh fails transiently.
      } finally {
        setLoading(false);
      }
    },
    [loadStats],
  );

  useEffect(() => {
    void fetchObservability(period);
  }, [fetchObservability, period, refreshTrigger]);

  const allHarnesses = useMemo(() => stats?.byHarness ?? [], [stats?.byHarness]);
  const activeHarnessFilter = useMemo(() => {
    if (selectedHarnessId === "all") return "all";
    return allHarnesses.some((c) => c.harnessId === selectedHarnessId) ? selectedHarnessId : "all";
  }, [allHarnesses, selectedHarnessId]);

  const visibleHarnesses = useMemo(
    () =>
      activeHarnessFilter === "all"
        ? allHarnesses
        : allHarnesses.filter((c) => c.harnessId === activeHarnessFilter),
    [activeHarnessFilter, allHarnesses],
  );

  const allSessions = useMemo(
    () => stats?.observability?.sessions ?? [],
    [stats?.observability?.sessions],
  );
  const filteredSessions = useMemo(() => {
    const q = sessionFilterQuery.trim().toLowerCase();
    return allSessions.filter((s) => {
      if (activeHarnessFilter !== "all" && s.harnessId !== activeHarnessFilter) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q)
        || s.projectPath.toLowerCase().includes(q)
        || (s.primaryModel ?? "").toLowerCase().includes(q)
        || s.harnessLabel.toLowerCase().includes(q)
      );
    });
  }, [activeHarnessFilter, allSessions, sessionFilterQuery]);

  const filteredTools = useMemo(() => {
    const rawTools = stats?.observability?.tools ?? [];
    if (activeHarnessFilter === "all") return rawTools;
    const targetCard = allHarnesses.find((h) => h.harnessId === activeHarnessFilter);
    if (!targetCard) return rawTools;
    return rawTools.filter((t) => t.harnesses.includes(targetCard.label));
  }, [activeHarnessFilter, allHarnesses, stats?.observability?.tools]);

  const modelSpendRows = useMemo(
    () => buildWorkbenchModelSpendRows(stats?.byModel, gatewaySnapshot),
    [gatewaySnapshot, stats?.byModel],
  );

  const scopedSummary = useMemo(() => {
    if (!stats) {
      return {
        costUsd: 0,
        savedUsd: 0,
        avgScore: null as number | null,
        medianBaseline: 0,
        sessionCount: 0,
        callCount: 0,
        subagentCount: 0,
      };
    }
    const econ = computeWorkbenchEconomics(stats);
    const cards = visibleHarnesses;
    let weightedScore = 0;
    let weightTotal = 0;
    let costSum = 0;
    let savedSum = 0;
    let callSum = 0;
    let sessSum = 0;
    const baselines: number[] = [];

    for (const c of cards) {
      const w = Math.max(1, c.callCount);
      weightedScore += c.score * w;
      weightTotal += w;
      costSum += c.estimatedCostUsd ?? 0;
      savedSum += c.cacheSavingsUsd ?? 0;
      callSum += c.callCount;
      sessSum += c.sessionCount;
      if (c.baselineTokens > 0) baselines.push(c.baselineTokens);
    }
    baselines.sort((a, b) => a - b);
    const subCount = allSessions
      .filter((s) => activeHarnessFilter === "all" || s.harnessId === activeHarnessFilter)
      .reduce((sum, s) => sum + s.subagentCount, 0);

    return {
      costUsd: activeHarnessFilter === "all" ? Math.max(econ.costUsd, costSum) : costSum,
      savedUsd: activeHarnessFilter === "all" ? Math.max(econ.cacheSavedUsd, savedSum) : savedSum,
      avgScore: weightTotal > 0 ? Math.round(weightedScore / weightTotal) : null,
      medianBaseline: baselines.length > 0 ? baselines[Math.floor(baselines.length / 2)]! : 0,
      sessionCount: activeHarnessFilter === "all" ? Math.max(stats.total.sessionCount, sessSum) : sessSum,
      callCount: callSum,
      subagentCount: subCount,
    };
  }, [activeHarnessFilter, allSessions, stats, visibleHarnesses]);

  const tunableHarnesses = useMemo(
    () => visibleHarnesses.filter((c) => c.compactionTune !== null || c.cacheTtlTune !== null),
    [visibleHarnesses],
  );

  const handleCopySnippet = (snippet: string) => {
    void navigator.clipboard?.writeText(snippet);
    setCopiedSnippet(snippet);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedSnippet(null);
    }, 1_800);
  };

  const handleExportCsv = () => {
    const header = [
      "harness",
      "session_key",
      "title",
      "project",
      "primary_model",
      "calls",
      "peak_prompt_tokens",
      "window_tokens",
      "peak_fill_pct",
      "cache_hit_pct",
      "compactions",
      "subagents",
      "error_turns",
      "estimated_cost_usd",
    ];
    const escapeCsv = (val: string | number | null | undefined): string => {
      const str = val === null || val === undefined ? "" : String(val);
      return /[",\n]/u.test(str) ? `"${str.replace(/"/gu, '""')}"` : str;
    };
    const lines = [
      header.join(","),
      ...filteredSessions.map((s) =>
        [
          s.harnessLabel,
          s.sessionKey,
          s.title,
          s.projectPath,
          s.primaryModel ?? "",
          s.callCount,
          s.peakPromptTokens,
          s.windowTokens,
          s.peakFillPercent,
          s.cacheHitPercent ?? "",
          s.compactionCount,
          s.subagentCount,
          s.errorTurnCount,
          s.estimatedCostUsd.toFixed(4),
        ]
          .map(escapeCsv)
          .join(","),
      ),
    ];
    const blob = new Blob([`\uFEFF${lines.join("\n")}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `agentrecall-observability-${period}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="obs-page">
      <header className="app-page-head obs-page-head">
        <div className="obs-head-title">
          <h2>{l("Agent Observability", "Agent 观测")}</h2>
          <p>
            {l(
              "Cross-agent Harness scorecards, counterfactual replay tuning, interactive context treemaps, and tool/subagent telemetry.",
              "跨 Agent 架构健康体检、反事实历史回放调优、会话上下文空间树图与工具/子代理协同剖析",
            )}
          </p>
        </div>

        <div className="obs-head-controls">
          <div className="workbench-period-segmented" role="group" aria-label={l("Observability period", "观测时间范围")}>
            {PERIODS.map((p) => (
              <button
                key={p}
                type="button"
                className={`workbench-period-option${period === p ? " is-active" : ""}`}
                aria-pressed={period === p}
                onClick={() => setPeriod(p)}
              >
                {statsPeriodLabel(p, language)}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="obs-action-btn"
            disabled={filteredSessions.length === 0}
            onClick={handleExportCsv}
            title={l("Export filtered session telemetry as CSV", "导出当前筛选的会话观测明细 CSV")}
          >
            <Download size={13} />
            <span>{l("Export CSV", "导出 CSV")}</span>
          </button>

          <button
            type="button"
            className="workbench-icon-button"
            disabled={loading}
            onClick={() => void fetchObservability(period)}
            aria-label={l("Refresh observability", "刷新观测数据")}
            title={l("Refresh observability", "刷新观测数据")}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </header>

      <div className="obs-page-content">
        {/* Agent / Harness Filter Strip */}
        {allHarnesses.length > 0 ? (
          <div className="obs-agent-filter-bar" role="tablist" aria-label={l("Filter by Agent Harness", "按编码 Agent 筛选")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeHarnessFilter === "all"}
              className={`obs-agent-chip${activeHarnessFilter === "all" ? " is-active" : ""}`}
              onClick={() => setSelectedHarnessId("all")}
            >
              <Activity size={13} />
              <span>{l(`All Agents (${allHarnesses.length})`, `全部 Agent (${allHarnesses.length})`)}</span>
            </button>
            {allHarnesses.map((card) => {
              const active = activeHarnessFilter === card.harnessId;
              const scoreTone = card.score >= 78 ? "good" : card.score >= 55 ? "warn" : "danger";
              return (
                <button
                  key={card.harnessId}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`obs-agent-chip${active ? " is-active" : ""}`}
                  onClick={() => setSelectedHarnessId(card.harnessId)}
                >
                  <AgentIcon source={card.iconSource} size={13} />
                  <span>{card.label}</span>
                  <em className="obs-chip-score" data-tone={scoreTone}>
                    {card.score}
                  </em>
                </button>
              );
            })}
          </div>
        ) : null}

        {/* 4 Scoped KPI Summary Cards */}
        <section className="obs-kpi-grid" aria-label={l("Agent observability summary", "Agent 观测核心指标")}>
          <article className="obs-kpi-card">
            <span>{l("Est. spend & cache saved", "区间估算花费与缓存节省")}</span>
            <strong>{loading && !stats ? "—" : formatUsd(scopedSummary.costUsd)}</strong>
            <small className="is-emerald">
              {l(
                `Prompt Cache saved ${formatUsd(scopedSummary.savedUsd)}`,
                `缓存命中累计省下 ${formatUsd(scopedSummary.savedUsd)}`,
              )}
            </small>
          </article>

          <article className="obs-kpi-card">
            <span>{l("Harness health score", "Harness 架构健康均分")}</span>
            <strong>
              {scopedSummary.avgScore !== null ? `${scopedSummary.avgScore}` : "—"}
              {scopedSummary.avgScore !== null ? <em className="obs-kpi-unit"> / 100</em> : null}
            </strong>
            <small>
              {scopedSummary.avgScore !== null
                ? `${gradeOfScore(scopedSummary.avgScore, language).word} · ${l("Cache + Lean + Pace + Reliable", "缓存 · 冷启动 · 膨胀克制 · 可靠度")}`
                : l("Waiting for prompt samples", "等待上下文调用样本")}
            </small>
          </article>

          <article className="obs-kpi-card">
            <span>{l("Turn-1 cold-start baseline", "首轮冷启动底座税 (中位)")}</span>
            <strong>
              {scopedSummary.medianBaseline > 0 ? formatTokenCount(scopedSummary.medianBaseline) : "—"}
            </strong>
            <small>
              {l(
                "System prompt + CLAUDE.md/AGENTS.md + MCP & tools",
                "未对话前固定携带的规范、工具与 MCP 定义",
              )}
            </small>
          </article>

          <article className="obs-kpi-card">
            <span>{l("Active sessions & subagents", "活跃会话与子代理派发")}</span>
            <strong>
              {formatCompactNumber(scopedSummary.sessionCount)}
              <em className="obs-kpi-unit">
                {` · ${formatCompactNumber(scopedSummary.callCount)} ${l("calls", "次调用")}`}
              </em>
            </strong>
            <small>
              {scopedSummary.subagentCount > 0
                ? l(
                    `Includes ${scopedSummary.subagentCount} spawned subagent sessions`,
                    `共协同派发 ${scopedSummary.subagentCount} 个子 Agent 会话`,
                  )
                : l("Main agent sessions in range", "当前筛选周期内的主会话")}
            </small>
          </article>
        </section>

        {/* Main Sub-View Navigation */}
        <div className="obs-subtab-bar" role="tablist" aria-label={l("Observability views", "观测维度切换")}>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "context"}
            className={`obs-subtab${subTab === "context" ? " is-active" : ""}`}
            onClick={() => setSubTab("context")}
          >
            {l("Harnesses, Tune & Context Explorer", "架构体检、回放调优与上下文空间透视")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "tools"}
            className={`obs-subtab${subTab === "tools" ? " is-active" : ""}`}
            onClick={() => setSubTab("tools")}
          >
            {l("Tools, MCP & Subagent Swarms", "工具 / MCP 剖析与多子代理雷达")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "models"}
            className={`obs-subtab${subTab === "models" ? " is-active" : ""}`}
            onClick={() => setSubTab("models")}
          >
            {l("Model Efficiency & Gateway Wire", "模型工程效能与网关报文遥测")}
          </button>
        </div>

        {subTab === "tools" ? (
          <ObservabilityToolsAndSubagentsTab
            sessions={filteredSessions}
            tools={filteredTools}
            language={language}
            onOpenFullSession={onOpenSessionByKey}
          />
        ) : subTab === "models" ? (
          <ObservabilityModelsAndGatewayTab
            modelRows={modelSpendRows}
            gatewaySnapshot={gatewaySnapshot}
            language={language}
            onFilterByModel={onFilterSessionsByQuery}
            onOpenGateway={onOpenGateway}
          />
        ) : (
          <div className="obs-section-stack">
            {/* 1. Tuned for You — Counterfactual Replay Tuning */}
            {tunableHarnesses.length > 0 ? (
              <section className="obs-panel-card" aria-label={l("Tuned for you", "为你定制的历史回放调优")}>
                <header className="obs-panel-head">
                  <div className="obs-panel-title">
                    <Sliders size={14} />
                    <strong>{l("Tuned for you · Counterfactual Replay", "为你定制 · 基于真实历史会话的反事实回放调优")}</strong>
                  </div>
                  <span className="obs-panel-caption">
                    {l(
                      "Replays your actual call deltas & pause timestamps across settings (cache read = 0.1×)",
                      "在你的真实单步增长与思考停顿序列上逐档重放计费（缓存读取按 0.1× 折算）",
                    )}
                  </span>
                </header>

                <div className="obs-tune-grid">
                  {tunableHarnesses.map((card) => (
                    <article key={`tune-${card.harnessId}`} className="obs-tune-card">
                      <div className="obs-tune-card-head">
                        <span className="obs-agent-identity">
                          <AgentIcon source={card.iconSource} size={15} />
                          <strong>{card.label}</strong>
                          <small>{l(`${card.callCount} calls`, `${card.callCount} 次调用`)}</small>
                        </span>
                        {card.compactionTune && card.compactionTune.estimatedSavingsPercent >= 3 ? (
                          <span className="obs-tag" data-tone="good">
                            {l(
                              `Save ~${card.compactionTune.estimatedSavingsPercent}% (${formatUsd(card.compactionTune.estimatedSavingsUsd)})`,
                              `可省 ~${card.compactionTune.estimatedSavingsPercent}% (${formatUsd(card.compactionTune.estimatedSavingsUsd)})`,
                            )}
                          </span>
                        ) : (
                          <span className="obs-tag" data-tone="good">
                            {l("Optimal range", "已处最优区间")}
                          </span>
                        )}
                      </div>

                      {card.compactionTune ? (
                        <div className="obs-tune-knob-block">
                          <div className="obs-tune-vals">
                            <div>
                              <span>{l("Current auto-compact", "当前自动压缩水位")}</span>
                              <strong>{formatTokenCount(card.compactionTune.currentThresholdTokens)}</strong>
                            </div>
                            {card.compactionTune.recommendedThresholdTokens !== card.compactionTune.currentThresholdTokens ? (
                              <>
                                <span className="obs-tune-arrow">→</span>
                                <div className="is-best">
                                  <span>{l("Leanest spend", "回放最省水位")}</span>
                                  <strong>{formatTokenCount(card.compactionTune.recommendedThresholdTokens)}</strong>
                                </div>
                              </>
                            ) : null}
                          </div>

                          <TuneWasteChart tune={card.compactionTune} language={language} />

                          <p className="obs-tune-why">
                            {l(
                              `Conversations grow +${formatTokenCount(card.medianGrowthTokens)}/call (Turn-1 baseline ${formatTokenCount(card.baselineTokens)}). ${
                                card.compactionTune.estimatedSavingsPercent >= 3
                                  ? `Compacting earlier at ${formatTokenCount(card.compactionTune.recommendedThresholdTokens)} avoids carrying bloated history across cache expirations.`
                                  : "Your current compaction threshold already minimizes total token spend."
                              }`,
                              `该客户端单步中位增长 +${formatTokenCount(card.medianGrowthTokens)}（首轮底座 ${formatTokenCount(card.baselineTokens)}）。${
                                card.compactionTune.estimatedSavingsPercent >= 3
                                  ? `提前在 ${formatTokenCount(card.compactionTune.recommendedThresholdTokens)} 自动压缩可显著减少跨 5m 停顿时的巨型前缀重写成本。`
                                  : "当前自动压缩水位在你的工作流下已经是综合成本最优解。"
                              }`,
                            )}
                          </p>

                          {card.compactionTune.configSnippet ? (
                            <button
                              type="button"
                              className="obs-snippet-btn"
                              onClick={() => handleCopySnippet(card.compactionTune!.configSnippet!)}
                            >
                              <code>{card.compactionTune.configSnippet}</code>
                              {copiedSnippet === card.compactionTune.configSnippet ? (
                                <Check size={12} />
                              ) : (
                                <Copy size={12} />
                              )}
                            </button>
                          ) : null}
                        </div>
                      ) : null}

                      {card.cacheTtlTune ? (
                        <div className="obs-ttl-block">
                          <div className="obs-ttl-top">
                            <strong>{l("Prompt Cache TTL Replay (5m vs 1h)", "提示词缓存保活时长回放 (5m vs 1h)")}</strong>
                            <span className="obs-tag" data-tone={card.cacheTtlTune.recommendedTtl === "1h" ? "info" : "good"}>
                              {card.cacheTtlTune.recommendedTtl === "1h"
                                ? l(`1h saves ${formatUsd(card.cacheTtlTune.estimatedSavingsUsd)}`, `1h 缓存省 ${formatUsd(card.cacheTtlTune.estimatedSavingsUsd)}`)
                                : l(`5m saves ${formatUsd(card.cacheTtlTune.estimatedSavingsUsd)}`, `默认 5m 更省 ${formatUsd(card.cacheTtlTune.estimatedSavingsUsd)}`)}
                            </span>
                          </div>
                          <p className="obs-tune-why">
                            {card.pauseProfile
                              ? l(
                                  `${card.pauseProfile.quickUnder5mPercent}% of calls arrive within 5m; ${card.pauseProfile.pause5mTo1hPercent}% follow a 5–60m pause (5m: ${formatUsd(card.cacheTtlTune.cost5mUsd)} vs 1h: ${formatUsd(card.cacheTtlTune.cost1hUsd)}).`,
                                  `${card.pauseProfile.quickUnder5mPercent}% 的调用间隔小于 5 分钟，${card.pauseProfile.pause5mTo1hPercent}% 处于 5–60 分钟思考停顿（5m 策略耗 ${formatUsd(card.cacheTtlTune.cost5mUsd)} vs 1h 策略耗 ${formatUsd(card.cacheTtlTune.cost1hUsd)}）。`,
                                )
                              : `${formatUsd(card.cacheTtlTune.cost5mUsd)} (5m) vs ${formatUsd(card.cacheTtlTune.cost1hUsd)} (1h)`}
                          </p>
                        </div>
                      ) : null}
                    </article>
                  ))}
                </div>
              </section>
            ) : null}

            {/* 2. Side-by-Side Per-Agent / Harness Architecture Scorecards */}
            <section className="obs-panel-card" aria-label={l("Agent architecture scorecards", "各编码 Agent 架构体检卡片")}>
              <header className="obs-panel-head">
                <div className="obs-panel-title">
                  <strong>{l("Agent Harness architecture scorecards", "各编码 Agent 架构体检卡片墙")}</strong>
                  <span className="obs-count-pill">{visibleHarnesses.length}</span>
                </div>
                <span className="obs-panel-caption">
                  {l(
                    "Evaluated directly from 100% of indexed local, SSH & WSL session histories",
                    "直接基于全量本机 / SSH / WSL 会话历史评估（无需提前挂载代理网关）",
                  )}
                </span>
              </header>

              {visibleHarnesses.length > 0 ? (
                <div className="obs-agents-grid">
                  {visibleHarnesses.map((card) => {
                    const grade = gradeOfScore(card.score, language);
                    return (
                      <article key={card.harnessId} className="obs-agent-card">
                        <div className="obs-agent-card-head">
                          <div className="obs-agent-who">
                            <div className="obs-agent-identity">
                              <AgentIcon source={card.iconSource} size={16} />
                              <strong>{card.label}</strong>
                            </div>
                            <span>
                              {l(
                                `${card.sessionCount} sessions · ${formatCompactNumber(card.callCount)} calls${card.estimatedCostUsd ? ` · ${formatUsd(card.estimatedCostUsd)}` : ""}`,
                                `${card.sessionCount} 个会话 · ${formatCompactNumber(card.callCount)} 次调用${card.estimatedCostUsd ? ` · ${formatUsd(card.estimatedCostUsd)}` : ""}`,
                              )}
                            </span>
                          </div>

                          <div className="obs-agent-grade">
                            <ScoreRing score={card.score} />
                            <span className="obs-grade-word" data-tone={grade.tone}>
                              {grade.word}
                            </span>
                          </div>
                        </div>

                        <div className="obs-subscores">
                          {card.subScores.map((part) => {
                            const ratio = part.points / Math.max(1, part.maxPoints);
                            const tone = ratio >= 0.78 ? "good" : ratio >= 0.5 ? "warn" : "danger";
                            return (
                              <div key={part.key} className="obs-subscore-row">
                                <span>{subScoreTitle(part.key, language)}</span>
                                <span className="obs-subscore-track" aria-hidden="true">
                                  <i
                                    data-tone={tone}
                                    style={{ width: `${Math.round(ratio * 100)}%` } as CSSProperties}
                                  />
                                </span>
                                <strong>{`${part.points}/${part.maxPoints}`}</strong>
                              </div>
                            );
                          })}
                        </div>

                        {card.tags.length > 0 ? (
                          <div className="obs-tag-row">
                            {card.tags.map((tag) => (
                              <span key={tag.key} className="obs-tag" data-tone={tag.tone}>
                                {tagLabel(tag, language)}
                              </span>
                            ))}
                          </div>
                        ) : null}

                        <div className="obs-facts-grid">
                          <div className="obs-fact">
                            <span>{l("Typical (P50)", "典型水位 (P50)")}</span>
                            <strong>{formatTokenCount(card.medianPromptTokens)}</strong>
                          </div>
                          <div className="obs-fact">
                            <span>{l("Largest (P90)", "高分位 (P90)")}</span>
                            <strong>{formatTokenCount(card.p90PromptTokens)}</strong>
                          </div>
                          <div className="obs-fact">
                            <span>{l("Starts with", "首轮底座税")}</span>
                            <strong>{formatTokenCount(card.baselineTokens)}</strong>
                          </div>
                          <div className="obs-fact">
                            <span>{l("Grows by", "单步膨胀")}</span>
                            <strong>
                              {card.medianGrowthTokens > 0
                                ? `+${formatTokenCount(card.medianGrowthTokens)}`
                                : "—"}
                            </strong>
                          </div>
                          <div className="obs-fact">
                            <span>{l("Cache hit", "缓存命中率")}</span>
                            <strong>{card.cacheHitPercent !== null ? `${card.cacheHitPercent}%` : "—"}</strong>
                          </div>
                          <div className="obs-fact">
                            <span>{l("Window / Peak", "窗口 / 峰值")}</span>
                            <strong>{`${formatTokenCount(card.windowTokens)} (${card.peakFillPercent}%)`}</strong>
                          </div>
                        </div>

                        <div className="obs-agent-card-foot">
                          <div className="obs-model-chips">
                            {card.topModels.map((m) => (
                              <code key={m}>{m}</code>
                            ))}
                          </div>
                          <button
                            type="button"
                            className="obs-link-btn"
                            onClick={() => onFilterSessionsBySource(harnessToSourceFilter(card))}
                          >
                            <span>{l("Sessions", "查看全部会话")}</span>
                            <ArrowRight size={12} />
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="obs-empty-inline">
                  {loading
                    ? l("Analyzing Harness architectures…", "正在分析各编码 Agent 架构与回放曲线…")
                    : l("No Agent prompt telemetry recorded in this period.", "当前时间范围内暂无 Agent 上下文调用记录。")}
                </div>
              )}
            </section>

            {/* 3. Interactive Sessions Context Fill & Treemap Explorer */}
            <section className="obs-panel-card" aria-label={l("Session context fill explorer", "会话上下文水位与空间透视")}>
              <header className="obs-panel-head">
                <div className="obs-panel-title">
                  <strong>{l("Session context explorer", "会话上下文水位与展开式空间透视")}</strong>
                  <span className="obs-count-pill">{filteredSessions.length}</span>
                </div>

                <label className="obs-search-input">
                  <Search size={13} />
                  <input
                    type="search"
                    value={sessionFilterQuery}
                    onChange={(ev) => setSessionFilterQuery(ev.target.value)}
                    placeholder={l("Filter title, project, or model…", "搜索会话标题、项目或模型…")}
                  />
                </label>
              </header>

              {filteredSessions.length > 0 ? (
                <div className="obs-sess-list" role="list">
                  {filteredSessions.map((sess) => {
                    const isOpen = expandedSessionKey === sess.sessionKey;
                    const fillTone = sess.peakFillPercent < 75
                      ? "good"
                      : sess.peakFillPercent < 90
                        ? "warn"
                        : "danger";
                    return (
                      <div
                        key={sess.sessionKey}
                        className={`obs-sess-item${isOpen ? " is-open" : ""}`}
                        role="listitem"
                      >
                        <button
                          type="button"
                          className="obs-sess-row"
                          aria-expanded={isOpen}
                          onClick={() =>
                            setExpandedSessionKey((cur) => (cur === sess.sessionKey ? null : sess.sessionKey))
                          }
                        >
                          <span className="obs-sess-chevron" aria-hidden="true">
                            {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </span>

                          <AgentIcon source={sess.iconSource} size={15} />

                          <span className="obs-sess-main">
                            <strong>{sess.title}</strong>
                            <small>{projectBasename(sess.projectPath)}</small>
                            {sess.primaryModel ? <code>{sess.primaryModel}</code> : null}
                            {sess.subagentCount > 0 ? (
                              <em className="obs-subagent-tag">
                                {l(`+${sess.subagentCount} sub`, `+${sess.subagentCount} 子代理`)}
                              </em>
                            ) : null}
                          </span>

                          <SessionPromptSparkline
                            points={sess.points}
                            windowTokens={sess.windowTokens}
                          />

                          <span className="obs-sess-peak" data-tone={fillTone} title={`${formatTokenCount(sess.peakPromptTokens)} / ${formatTokenCount(sess.windowTokens)}`}>
                            {`${sess.peakFillPercent}%`}
                          </span>

                          <span className="obs-sess-meta">
                            {l(
                              `${sess.callCount} calls${sess.compactionCount > 0 ? ` · ${sess.compactionCount} compact` : ""}`,
                              `${sess.callCount} 次调用${sess.compactionCount > 0 ? ` · ${sess.compactionCount} 次压缩` : ""}`,
                            )}
                          </span>

                          <span className="obs-sess-when">
                            {formatRelativeTime(sess.lastActivityAt, language)}
                          </span>
                        </button>

                        {isOpen ? (
                          <ObservabilitySessionInspector
                            row={sess}
                            language={language}
                            gatewayRequests={gatewaySnapshot?.requests}
                            onOpenFullSession={onOpenSessionByKey}
                            loadContext={loadSessionContext}
                            loadTrajectory={loadSessionTrajectory}
                            loadContextComponents={loadSessionContextComponents}
                          />
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="obs-empty-inline">
                  {l("No matching sessions in this period.", "当前筛选周期内暂无匹配会话。")}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
