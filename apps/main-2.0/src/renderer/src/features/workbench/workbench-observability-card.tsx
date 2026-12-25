import { memo, useMemo } from "react";
import type { ReactElement } from "react";
import { ArrowRight } from "lucide-react";
import {
  HEALTH_SAMPLE_SESSIONS,
  HEALTH_MIN_TURNS,
  buildObservabilityReport,
  healthGrade,
} from "../../../../core/agent-observability-report";
import type { RecentAgentObservability } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { agentColor, agentTopIssue, findingText } from "../observability/observability-sections";
import { formatUsd } from "./workbench-economics";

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
  const rows = useMemo(() => {
    if (!recentAgents) return null;
    return recentAgents.agents.flatMap(({ harnessId, detail }) => {
      const report = buildObservabilityReport(detail, harnessId);
      const agent = report.agents.find((candidate) => candidate.harnessId === harnessId);
      if (!agent) return [];
      const lastActivityAt = Math.max(0, ...detail.sessions.map((session) => session.lastActivityAt));
      return [{ agent, findings: report.findings, lastActivityAt }];
    });
  }, [recentAgents]);
  const agentOrder = useMemo(() => rows?.map(({ agent }) => agent.harnessId) ?? [], [rows]);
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
    const topText = topFinding ? findingText(topFinding.finding, language) : null;
    return (
      <>
      {topFinding && topText ? (
        <button
          type="button"
          className="workbench-obs-top"
          data-severity={topFinding.finding.severity}
          disabled={!onOpenObservability}
          onClick={() => onOpenObservability?.(topFinding.harnessId)}
        >
          <span className="workbench-obs-top-label">{l("Fix first", "最值得先处理")}</span>
          <span className="workbench-obs-top-text">{topFinding.label} · {topText.text}</span>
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
            <span>{l("Full report", "完整报告")}</span>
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
