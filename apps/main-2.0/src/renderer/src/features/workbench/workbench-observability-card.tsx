import { memo, useMemo } from "react";
import type { ReactElement, ReactNode } from "react";
import { ArrowRight, Sparkles } from "lucide-react";
import {
  HEALTH_SAMPLE_SESSIONS,
  HEALTH_MIN_TURNS,
  healthGrade,
  summarizeAgent,
  type AgentSummary,
  type Finding,
  type HealthDimensionKey,
} from "../../../../core/agent-observability-report";
import type { RecentAgentObservability } from "../../../../core/types";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { formatUsd, type WorkbenchPrimaryMetric } from "./workbench-economics";

const KNOWN_AGENT_COLORS: Record<string, string> = {
  "deepseek-harness": "var(--deepseek)",
  antigravity: "var(--antigravity)",
  "claude-code": "var(--claude)",
  codex: "var(--codex)",
  codebuddy: "var(--codebuddy)",
  zcode: "var(--zcode)",
};
const FALLBACK_AGENT_COLORS = ["var(--chart-3)", "var(--chart-4)", "var(--chart-1)", "var(--chart-7)", "var(--chart-6)", "var(--chart-5)"];

function agentColor(harnessId: string, order: readonly string[]): string {
  const known = KNOWN_AGENT_COLORS[harnessId];
  if (known) return known;
  const index = Math.max(0, order.indexOf(harnessId));
  return FALLBACK_AGENT_COLORS[index % FALLBACK_AGENT_COLORS.length]!;
}

function formatRate(numerator: number, denominator: number): string {
  if (denominator <= 0) return "—";
  const rate = (numerator / denominator) * 100;
  return rate > 0 && rate < 1 ? `${rate.toFixed(1)}%` : `${Math.round(rate)}%`;
}

function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 1_000 ? `${ms}ms` : `${(ms / 1_000).toFixed(1)}s`;
}

function dimensionLabel(key: HealthDimensionKey, language: LanguageMode): string {
  switch (key) {
    case "stability":
      return localize(language, "Stability", "稳定");
    case "redundancy":
      return localize(language, "Redundancy", "冗余");
    case "cache":
      return localize(language, "Cache", "缓存");
  }
}

/** Plain-language meaning of losing points on a dimension. */
function dimensionHint(key: HealthDimensionKey, language: LanguageMode): string {
  switch (key) {
    case "stability":
      return localize(language, "Turns failed or were interrupted, or tools errored often", "有轮次失败或被中断，或工具经常报错");
    case "redundancy":
      return localize(language, "The agent repeats identical tool calls", "反复发起完全相同的工具调用");
    case "cache":
      return localize(language, "Little of each prompt is served from cache, so repeated context is billed again", "每次请求只有少量内容命中缓存，重复内容被重新计费");
  }
}

/** The dimension costing the most points, or null when nothing is lost or the agent is unscored. */
function agentTopIssue(
  agent: AgentSummary,
  language: LanguageMode,
): { key: HealthDimensionKey; label: string; hint: string } | null {
  const worst = agent.health.dimensions
    .filter((dimension) => dimension.pointsLost !== null && dimension.pointsLost > 0)
    .sort((a, b) => (b.pointsLost ?? 0) - (a.pointsLost ?? 0))[0];
  if (!worst) return null;
  return { key: worst.key, label: dimensionLabel(worst.key, language), hint: dimensionHint(worst.key, language) };
}

export function findingText(finding: Finding, language: LanguageMode): ReactNode {
  const l = (en: string, zh: string) => localize(language, en, zh);
  switch (finding.kind) {
    case "tool-errors":
      return (
        <>
          <code>{finding.toolName}</code>
          {l(
            ` failed ${formatRate(finding.errorCount, finding.callCount)} (${finding.errorCount} / ${finding.callCount})`,
            ` 报错 ${formatRate(finding.errorCount, finding.callCount)}（${finding.errorCount} / ${finding.callCount}）`,
          )}
        </>
      );
    case "mcp-slow":
      return (
        <>
          <code>{finding.server}</code>
          {l(
            ` slowest tool P95 ${formatDuration(finding.p95Ms)} over ${finding.callCount} calls`,
            ` 最慢工具 P95 ${formatDuration(finding.p95Ms)}，共 ${finding.callCount} 次调用`,
          )}
        </>
      );
    case "subagent-heavy":
      return l(
        `"${finding.title}" spawned ${finding.subagentCount} subagents, ${finding.sharePercent}% of its spend`,
        `「${finding.title}」派发了 ${finding.subagentCount} 个子代理，占该会话花费 ${finding.sharePercent}%`,
      );
    case "low-cache":
      return l(
        `${finding.label} cache hit is only ${finding.cacheHitPercent}%`,
        `${finding.label} 缓存命中只有 ${finding.cacheHitPercent}%`,
      );
    case "cache-breaks":
      return l(
        `${finding.count} calls suddenly lost the cache, costing about ${formatUsd(finding.extraCostUsd)} extra`,
        `${finding.count} 次调用突然掉缓存，多花了约 ${formatUsd(finding.extraCostUsd)}`,
      );
    case "repeated-calls":
      return l(
        `${finding.count} of ${finding.total} sessions repeat ≥ 15% of their tool calls`,
        `${finding.count} / ${finding.total} 个会话有 ≥15% 的工具调用是重复的`,
      );
  }
}

export type SummarizedAgentRow = NonNullable<ReturnType<typeof summarizeAgent>>;

export interface TopAgentFinding {
  harnessId: string;
  label: string;
  finding: Finding;
}

export function summarizeRecentAgentRows(recentAgents: RecentAgentObservability | null): SummarizedAgentRow[] | null {
  return recentAgents?.agents.flatMap(({ detail }) => summarizeAgent(detail) ?? []) ?? null;
}

function findingDimension(kind: Finding["kind"]): HealthDimensionKey | null {
  switch (kind) {
    case "tool-errors":
      return "stability";
    case "repeated-calls":
      return "redundancy";
    case "cache-breaks":
    case "low-cache":
      return "cache";
    case "mcp-slow":
    case "subagent-heavy":
      return null;
  }
}

function findingHeadline(finding: Finding, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  switch (finding.kind) {
    case "cache-breaks":
      return l("Sudden cache drops", "缓存突发失效");
    case "tool-errors":
      return l("High tool error rate", "工具报错偏高");
    case "low-cache":
      return l("Low cache hit rate", "缓存命中偏低");
    case "repeated-calls":
      return l("Repeated tool calls", "工具调用重复");
    case "mcp-slow":
      return l("Slow MCP latency", "MCP 响应偏慢");
    case "subagent-heavy":
      return l("Heavy subagent share", "子代理占比偏高");
  }
}

function dimensionAffectedSummary(
  agent: AgentSummary,
  key: HealthDimensionKey,
  language: LanguageMode,
): string {
  const dim = agent.health.dimensions.find((d) => d.key === key);
  const affected = dim ? dim.problem + dim.tolerable : 0;
  const total = agent.health.qualifiedSessionCount;
  if (affected > 0 && total > 0) {
    switch (key) {
      case "stability":
        return localize(
          language,
          `${affected} of ${total} sessions had errors or interruptions`,
          `近 ${total} 个会话中有 ${affected} 个出现失败或中断`,
        );
      case "redundancy":
        return localize(
          language,
          `${affected} of ${total} sessions repeated tool calls`,
          `近 ${total} 个会话中有 ${affected} 个重复调用工具`,
        );
      case "cache":
        return localize(
          language,
          `${affected} of ${total} sessions had low cache hit rate`,
          `近 ${total} 个会话中有 ${affected} 个缓存命中偏低`,
        );
    }
  }
  return dimensionHint(key, language);
}

/** Picks the highest-severity actionable finding (high or medium) across recently used agents. */
export function pickTopAgentFinding(rows: readonly SummarizedAgentRow[] | null): TopAgentFinding | null {
  const rank = { high: 0, medium: 1 } as const;
  let best: TopAgentFinding | null = null;
  for (const row of rows ?? []) {
    const first = row.findings[0];
    if (!first || first.severity === "low") continue;
    if (!best || rank[first.severity] < rank[best.finding.severity as "high" | "medium"]) {
      best = { harnessId: row.agent.harnessId, label: row.agent.label, finding: first };
    }
  }
  return best;
}

const SCORE_RING_RADIUS = 17.5;
const SCORE_RING_CIRCUMFERENCE = 2 * Math.PI * SCORE_RING_RADIUS;

export interface WorkbenchObservabilityCardProps {
  /** The most recently used agents, newest first; null while the first request is pending. */
  recentAgents: RecentAgentObservability | null;
  /** Optional pre-computed summaries shared with the header alert pill to avoid recomputation. */
  summarizedRows?: readonly SummarizedAgentRow[] | null;
  /** Optional pre-computed highest-severity finding pinned at the top of the card. */
  topFinding?: TopAgentFinding | null;
  loadFailed: boolean;
  language: LanguageMode;
  primaryMetric?: WorkbenchPrimaryMetric;
  /** Opens the Observability page, focused on one agent when its id is given. */
  onOpenObservability?: (harnessId?: string) => void;
}

/**
 * One row per recently used agent, judged on its own latest sessions rather than the workbench period:
 * usage, checkup score ring, top deduction / concrete finding, and severity-graded status badge.
 */
export const WorkbenchObservabilityCard = memo(function WorkbenchObservabilityCard({
  recentAgents,
  summarizedRows,
  topFinding,
  loadFailed,
  language,
  primaryMetric = "cost",
  onOpenObservability,
}: WorkbenchObservabilityCardProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const rows = useMemo(
    () => (summarizedRows !== undefined ? summarizedRows : summarizeRecentAgentRows(recentAgents)),
    [recentAgents, summarizedRows],
  );
  const resolvedTopFinding = useMemo(
    () => (topFinding !== undefined ? topFinding : pickTopAgentFinding(rows)),
    [rows, topFinding],
  );
  const totalTokensByHarness = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of recentAgents?.agents ?? []) {
      const { sessions } = entry.detail;
      if (sessions.length === 0) continue;
      if (sessions.every((row) => typeof row.totalTokens === "number" && Number.isFinite(row.totalTokens))) {
        map.set(entry.harnessId, sessions.reduce((sum, row) => sum + (row.totalTokens ?? 0), 0));
      }
    }
    return map;
  }, [recentAgents]);
  const agentOrder = rows?.map(({ agent }) => agent.harnessId) ?? [];

  const renderBody = (): ReactElement => {
    if (!rows) {
      return (
        <p className="workbench-obs-state">
          {loadFailed
            ? l("Agent data is unavailable. Refresh usage to retry.", "Agent 数据加载失败，刷新用量后重试。")
            : l("Analyzing model calls…", "正在分析模型调用…")}
        </p>
      );
    }
    if (rows.length === 0) {
      return (
        <p className="workbench-obs-state">
          {l("No agent sessions with model usage yet.", "还没有带模型调用记录的 Agent 会话。")}
        </p>
      );
    }
    return (
      <ul className="workbench-obs-agents">
        {rows.map(({ agent, findings, lastActivityAt }) => {
          const findingCount = findings.length;
          const topFinding = findings[0] ?? null;
          const badgeSeverity = topFinding ? topFinding.severity : "clear";
          const { score } = agent.health;
          const issue = agentTopIssue(agent, language);
          const clampedScore = score === null ? 0 : Math.max(0, Math.min(100, score));
          const dashOffset = SCORE_RING_CIRCUMFERENCE * (1 - clampedScore / 100);
          return (
            <li key={agent.harnessId}>
              <button
                type="button"
                disabled={!onOpenObservability}
                onClick={() => onOpenObservability?.(agent.harnessId)}
              >
                <span className="workbench-obs-agent-name">
                  <strong>
                    <i className="obs-dot" style={{ background: agentColor(agent.harnessId, agentOrder) }} />
                    {agent.label}
                  </strong>
                  <small>
                    {(() => {
                      const totalTokens = primaryMetric === "tokens" ? totalTokensByHarness.get(agent.harnessId) : undefined;
                      const metricText = totalTokens !== undefined
                        ? `${formatTokenCount(totalTokens)} Token`
                        : formatUsd(agent.costUsd);
                      return l(
                        `${formatLastUsed(lastActivityAt, language)} · ${agent.sessionCount} sessions · ${metricText}`,
                        `${formatLastUsed(lastActivityAt, language)} · ${agent.sessionCount} 会话 · ${metricText}`,
                      );
                    })()}
                  </small>
                </span>
                {score === null ? (
                  <span className="workbench-obs-agent-score is-none">{l("No score", "暂无评分")}</span>
                ) : (
                  <span className="workbench-obs-score-ring" data-grade={healthGrade(score)}>
                    <svg viewBox="0 0 42 42" width="42" height="42" aria-hidden="true">
                      <circle className="workbench-obs-score-track" cx="21" cy="21" r={SCORE_RING_RADIUS} />
                      <circle
                        className="workbench-obs-score-arc"
                        cx="21"
                        cy="21"
                        r={SCORE_RING_RADIUS}
                        strokeDasharray={SCORE_RING_CIRCUMFERENCE}
                        strokeDashoffset={dashOffset}
                      />
                    </svg>
                    <span className="workbench-obs-score-value">{score}</span>
                  </span>
                )}
                <span className="workbench-obs-agent-issue">
                  {score === null && !topFinding ? (
                    <small>
                      {l(
                        `No session of ${HEALTH_MIN_TURNS}+ turns to score yet`,
                        `还没有 ${HEALTH_MIN_TURNS} 轮以上的会话`,
                      )}
                    </small>
                  ) : topFinding && (topFinding.severity === "high" || topFinding.severity === "medium") ? (
                    <>
                      <span>{findingHeadline(topFinding, language)}</span>
                      <small>{findingText(topFinding, language)}</small>
                    </>
                  ) : issue ? (
                    <>
                      <span>{l(`Most points lost: ${issue.label}`, `主要扣分：${issue.label}`)}</span>
                      <small>
                        {(() => {
                          const matching = findings.find((f) => findingDimension(f.kind) === issue.key);
                          return matching
                            ? findingText(matching, language)
                            : dimensionAffectedSummary(agent, issue.key, language);
                        })()}
                      </small>
                    </>
                  ) : topFinding ? (
                    <>
                      <span>{l(`Suggestion · ${findingHeadline(topFinding, language)}`, `优化建议 · ${findingHeadline(topFinding, language)}`)}</span>
                      <small>{findingText(topFinding, language)}</small>
                    </>
                  ) : (
                    <>
                      <span>{l("No dimension loses points", "各项均无扣分")}</span>
                      <small>{l("Healthy · zero errors or interruptions", "运行健康 · 零中断报错")}</small>
                    </>
                  )}
                </span>
                <span className="workbench-obs-agent-pending" data-severity={badgeSeverity}>
                  {findingCount === 0
                    ? l("All clear ✓", "状态良好 ✓")
                    : badgeSeverity === "low"
                      ? l(`${findingCount} ${findingCount === 1 ? "tip" : "tips"}`, `${findingCount} 条建议`)
                      : l(`${findingCount} to fix`, `${findingCount} 项待处理`)}
                </span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    );
  };

  return (
    <section className="workbench-surface-card workbench-obs-card" aria-label={l("Recent agents", "最近使用的 Agent")}>
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Recent agents", "最近使用的 Agent")}</strong>
          <span className="workbench-obs-scope">
            {l(
              `Latest ${HEALTH_SAMPLE_SESSIONS} sessions of ${HEALTH_MIN_TURNS}+ turns`,
              `各看最近 ${HEALTH_SAMPLE_SESSIONS} 个 ${HEALTH_MIN_TURNS} 轮以上会话`,
            )}
          </span>
        </div>
        {onOpenObservability ? (
          <button type="button" className="workbench-inline-btn" onClick={() => onOpenObservability()}>
            <span>{l("View problems", "查看问题")}</span>
            <ArrowRight size={12} />
          </button>
        ) : null}
      </header>
      {resolvedTopFinding ? (
        <button
          type="button"
          className="workbench-triage-banner"
          data-severity={resolvedTopFinding.finding.severity}
          disabled={!onOpenObservability}
          onClick={() => onOpenObservability?.(resolvedTopFinding.harnessId)}
        >
          <span className="workbench-triage-badge">
            <Sparkles size={12} aria-hidden="true" />
            <span>{l("Fix first", "优先处理")}</span>
          </span>
          <span className="workbench-triage-text">
            <strong>{resolvedTopFinding.label}</strong>
            {" · "}
            {findingText(resolvedTopFinding.finding, language)}
          </span>
          <span className="workbench-triage-cta">
            <span>{l("Inspect", "定位问题")}</span>
            <ArrowRight size={12} aria-hidden="true" />
          </span>
        </button>
      ) : null}
      {renderBody()}
    </section>
  );
});

function formatLastUsed(atMs: number, language: LanguageMode): string {
  const minutes = Math.max(0, Math.round((Date.now() - atMs) / 60_000));
  if (minutes < 60) return localize(language, minutes <= 1 ? "just now" : `${minutes} min ago`, minutes <= 1 ? "刚刚" : `${minutes} 分钟前`);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return localize(language, `${hours} h ago`, `${hours} 小时前`);
  const days = Math.round(hours / 24);
  return localize(language, `${days} d ago`, `${days} 天前`);
}
