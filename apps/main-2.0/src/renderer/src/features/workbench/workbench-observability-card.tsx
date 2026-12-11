import { useMemo } from "react";
import type { ReactElement } from "react";
import { ArrowRight } from "lucide-react";
import {
  HEALTH_MIN_SESSIONS,
  HEALTH_MIN_TURNS,
  NEAR_WINDOW_FILL_PERCENT,
  buildObservabilityReport,
  healthGrade,
  type Finding,
} from "../../../../core/agent-observability-report";
import type { SessionStats } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { findingText, formatRate } from "../observability/observability-sections";
import { formatUsd } from "./workbench-economics";

const FINDING_LIMIT = 3;
const SESSION_LIMIT = 5;

export interface WorkbenchObservabilityCardProps {
  /** Workbench statistics for the selected period; null while the first request is pending. */
  stats: SessionStats | null;
  loadFailed: boolean;
  language: LanguageMode;
  onOpenObservability?: () => void;
  onOpenSessionByKey: (sessionKey: string) => void;
}

function projectName(projectPath: string): string {
  const normalized = projectPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** Period summary of the Observability page: health, top findings, and the sessions closest to their context window. */
export function WorkbenchObservabilityCard({
  stats,
  loadFailed,
  language,
  onOpenObservability,
  onOpenSessionByKey,
}: WorkbenchObservabilityCardProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const detail = stats?.observability ?? null;
  const report = useMemo(() => (detail ? buildObservabilityReport(detail, "all") : null), [detail]);
  const fullestSessions = useMemo(
    () => (report
      ? [...report.sessions]
          .sort((a, b) => b.peakFillPercent - a.peakFillPercent || b.lastActivityAt - a.lastActivityAt)
          .slice(0, SESSION_LIMIT)
      : []),
    [report],
  );

  const openFinding = (finding: Finding) => {
    if (finding.action.kind === "open-session") onOpenSessionByKey(finding.action.sessionKey);
    else onOpenObservability?.();
  };

  const renderBody = (): ReactElement => {
    if (!report) {
      return (
        <p className="workbench-obs-state">
          {loadFailed
            ? l("Observability data is unavailable. Refresh usage to retry.", "观测数据加载失败，刷新用量后重试。")
            : l("Analyzing model calls…", "正在分析模型调用…")}
        </p>
      );
    }
    if (report.sessions.length === 0) {
      return (
        <p className="workbench-obs-state">
          {l("No agent activity in this period. Pick a longer period above.", "这段时间没有 Agent 调用记录，可以在右上角换一个更长的时间范围。")}
        </p>
      );
    }

    const { totals, health } = report;
    const failureTone = totals.turnCount > 0 && totals.errorTurnCount / totals.turnCount >= 0.05 ? "danger" : undefined;
    const nearTone = totals.sessionCount > 0 && totals.nearWindowCount / totals.sessionCount >= 0.2 ? "warn" : undefined;
    const metrics: Array<{ label: string; value: string; sub: string; tone?: "warn" | "danger"; grade?: string }> = [
      {
        label: l("Health score", "健康分"),
        value: health.score === null ? "—" : String(health.score),
        sub: health.score === null
          ? l(`Needs ${HEALTH_MIN_SESSIONS} sessions of ${HEALTH_MIN_TURNS}+ turns`, `需 ${HEALTH_MIN_SESSIONS} 个 ${HEALTH_MIN_TURNS} 轮以上会话`)
          : l(`${health.qualifiedSessionCount} sessions judged`, `评估了 ${health.qualifiedSessionCount} 个会话`),
        grade: health.score === null ? undefined : healthGrade(health.score),
      },
      {
        label: l("Model calls", "模型调用"),
        value: totals.callCount.toLocaleString(),
        sub: l(
          `${totals.sessionCount} sessions · ${totals.subagentCount} subagents`,
          `${totals.sessionCount} 个会话 · ${totals.subagentCount} 个子代理`,
        ),
      },
      {
        label: l("Turn failure rate", "轮次失败率"),
        value: formatRate(totals.errorTurnCount, totals.turnCount),
        sub: l(`${totals.errorTurnCount} / ${totals.turnCount} turns`, `${totals.errorTurnCount} / ${totals.turnCount} 轮`),
        tone: failureTone,
      },
      {
        label: l("Near context limit", "逼近窗口"),
        value: formatRate(totals.nearWindowCount, totals.sessionCount),
        sub: l(
          `${totals.nearWindowCount} sessions peaked ≥ ${NEAR_WINDOW_FILL_PERCENT}%`,
          `${totals.nearWindowCount} 个会话峰值 ≥${NEAR_WINDOW_FILL_PERCENT}%`,
        ),
        tone: nearTone,
      },
    ];
    const severityLabel = { high: l("High", "高"), medium: l("Medium", "中"), low: l("Low", "低") } as const;

    return (
      <>
        <div className="workbench-obs-metrics">
          {metrics.map((metric) => (
            <div key={metric.label} className="workbench-obs-metric">
              <span>{metric.label}</span>
              <strong data-tone={metric.tone} data-grade={metric.grade}>{metric.value}</strong>
              <small>{metric.sub}</small>
            </div>
          ))}
        </div>

        <section className="workbench-obs-section" aria-label={l("Worth fixing", "值得处理")}>
          <span className="workbench-obs-section-label">{l("Worth fixing", "值得处理")}</span>
          {report.findings.length === 0 ? (
            <p className="workbench-obs-state">{l("Nothing stands out in this period.", "这段时间没有明显问题。")}</p>
          ) : (
            <ul className="workbench-obs-findings">
              {report.findings.slice(0, FINDING_LIMIT).map((finding) => {
                const { category, text } = findingText(finding, language);
                return (
                  <li key={finding.id}>
                    <button type="button" onClick={() => openFinding(finding)}>
                      <span className="obs-pill" data-severity={finding.severity}>{severityLabel[finding.severity]}</span>
                      <span className="workbench-obs-finding-cat">{category}</span>
                      <span className="workbench-obs-finding-text">{text}</span>
                      <ArrowRight size={12} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="workbench-obs-section" aria-label={l("Fullest contexts", "上下文占用最高")}>
          <span className="workbench-obs-section-label">{l("Fullest contexts", "上下文占用最高")}</span>
          <ul className="workbench-obs-sessions">
            {fullestSessions.map((row) => {
              const fillTone = row.peakFillPercent >= NEAR_WINDOW_FILL_PERCENT ? "danger" : row.peakFillPercent >= 60 ? "warn" : undefined;
              return (
                <li key={row.sessionKey}>
                  <button type="button" onClick={() => onOpenSessionByKey(row.sessionKey)} title={row.title}>
                    <span className="workbench-obs-session-copy">
                      <strong>{row.title}</strong>
                      <small>
                        {row.harnessLabel} · {projectName(row.projectPath)}
                        {row.compactionCount > 0 ? l(` · ${row.compactionCount} compactions`, ` · 压缩 ${row.compactionCount} 次`) : ""}
                      </small>
                    </span>
                    <span className="obs-fill" data-tone={fillTone}>
                      <span className="obs-fill-track"><i style={{ width: `${row.peakFillPercent}%` }} /></span>
                      <strong>{`${row.peakFillPercent}%`}</strong>
                    </span>
                    <span className="workbench-obs-session-cost">{formatUsd(row.estimatedCostUsd + row.subagentCostUsd)}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      </>
    );
  };

  return (
    <section className="workbench-surface-card workbench-obs-card" aria-label={l("Agent observability", "Agent 观测")}>
      <header className="workbench-panel-head">
        <strong>{l("Agent observability", "Agent 观测")}</strong>
        {onOpenObservability ? (
          <button type="button" className="workbench-inline-btn" onClick={onOpenObservability}>
            <span>{l("Full report", "完整报告")}</span>
            <ArrowRight size={12} />
          </button>
        ) : null}
      </header>
      {renderBody()}
    </section>
  );
}
