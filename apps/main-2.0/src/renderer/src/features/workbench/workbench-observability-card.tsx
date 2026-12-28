import { memo, useMemo } from "react";
import type { ReactElement, ReactNode } from "react";
import { ArrowRight } from "lucide-react";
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
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "./workbench-economics";

const KNOWN_AGENT_COLORS: Record<string, string> = {
  "deepseek-harness": "var(--accent-indigo)",
  antigravity: "#0ea5e9",
  "claude-code": "var(--claude)",
  codex: "var(--codex)",
  codebuddy: "var(--codebuddy)",
  zcode: "var(--zcode)",
};
const FALLBACK_AGENT_COLORS = ["#8b5cf6", "#ec4899", "#14b8a6", "#64748b", "#f43f5e", "#84cc16"];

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
): { label: string; hint: string } | null {
  const worst = agent.health.dimensions
    .filter((dimension) => dimension.pointsLost !== null && dimension.pointsLost > 0)
    .sort((a, b) => (b.pointsLost ?? 0) - (a.pointsLost ?? 0))[0];
  if (!worst) return null;
  return { label: dimensionLabel(worst.key, language), hint: dimensionHint(worst.key, language) };
}

function findingText(finding: Finding, language: LanguageMode): ReactNode {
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

export interface WorkbenchObservabilityCardProps {
  /** The most recently used agents, newest first; null while the first request is pending. */
  recentAgents: RecentAgentObservability | null;
  loadFailed: boolean;
  language: LanguageMode;
  /** Opens the Observability page, focused on one agent when its id is given. */
  onOpenObservability?: (harnessId?: string) => void;
}

/**
 * One row per recently used agent, judged on its own latest sessions rather than the workbench period:
 * usage, checkup score, the dimension costing the most points, and how many findings await.
 */
export const WorkbenchObservabilityCard = memo(function WorkbenchObservabilityCard({
  recentAgents,
  loadFailed,
  language,
  onOpenObservability,
}: WorkbenchObservabilityCardProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const rows = useMemo(() => recentAgents?.agents.flatMap(({ detail }) => summarizeAgent(detail) ?? []) ?? null, [recentAgents]);
  const agentOrder = rows?.map(({ agent }) => agent.harnessId) ?? [];
  // Findings are ranked by severity within an agent; the card surfaces the single most severe one overall.
  const topFinding = useMemo(() => {
    const rank = { high: 0, medium: 1, low: 2 } as const;
    let best: { harnessId: string; label: string; finding: NonNullable<typeof rows>[number]["findings"][number] } | null = null;
    for (const row of rows ?? []) {
      const first = row.findings[0];
      if (first && (!best || rank[first.severity] < rank[best.finding.severity])) {
        best = { harnessId: row.agent.harnessId, label: row.agent.label, finding: first };
      }
    }
    return best;
  }, [rows]);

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
      <>
      {topFinding ? (
        <button
          type="button"
          className="workbench-obs-top"
          data-severity={topFinding.finding.severity}
          disabled={!onOpenObservability}
          onClick={() => onOpenObservability?.(topFinding.harnessId)}
        >
          <span className="workbench-obs-top-label">{l("Fix first", "最值得先处理")}</span>
          <span className="workbench-obs-top-text">{topFinding.label} · {findingText(topFinding.finding, language)}</span>
          <ArrowRight size={12} aria-hidden="true" />
        </button>
      ) : null}
      <ul className="workbench-obs-agents">
        {rows.map(({ agent, findings, lastActivityAt }) => {
          const findingCount = findings.length;
          const { score } = agent.health;
          const issue = agentTopIssue(agent, language);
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
                    {l(
                      `Last used ${formatLastUsed(lastActivityAt, language)} · ${agent.sessionCount} sessions · ${formatUsd(agent.costUsd)}`,
                      `${formatLastUsed(lastActivityAt, language)}用过 · ${agent.sessionCount} 个会话 · ${formatUsd(agent.costUsd)}`,
                    )}
                  </small>
                </span>
                {score === null ? (
                  <span className="workbench-obs-agent-score is-none">{l("No score", "暂无评分")}</span>
                ) : (
                  <span className="workbench-obs-agent-score" data-grade={healthGrade(score)}>{score}</span>
                )}
                <span className="workbench-obs-agent-issue">
                  {score === null ? (
                    <small>
                      {l(
                        `No session of ${HEALTH_MIN_TURNS}+ turns to score yet`,
                        `还没有 ${HEALTH_MIN_TURNS} 轮以上的会话`,
                      )}
                    </small>
                  ) : issue ? (
                    <>
                      <span>{l(`Most points lost: ${issue.label}`, `主要扣分：${issue.label}`)}</span>
                      <small>{issue.hint}</small>
                    </>
                  ) : (
                    <span>{l("No dimension loses points", "各项都没有扣分")}</span>
                  )}
                </span>
                <span className="workbench-obs-agent-pending" data-pending={findingCount > 0 ? "true" : undefined}>
                  {findingCount > 0 ? l(`${findingCount} to fix`, `${findingCount} 项待处理`) : l("All clear", "无待处理")}
                </span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
      </>
    );
  };

  return (
    <section className="workbench-surface-card workbench-obs-card" aria-label={l("Recent agents", "最近使用的 Agent")}>
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Recent agents", "最近使用的 Agent")}</strong>
          <span className="workbench-obs-scope">
            {l(
              `Each judged on its latest ${HEALTH_SAMPLE_SESSIONS} sessions of ${HEALTH_MIN_TURNS}+ turns`,
              `各看最近 ${HEALTH_SAMPLE_SESSIONS} 个 ${HEALTH_MIN_TURNS} 轮以上的会话`,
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
