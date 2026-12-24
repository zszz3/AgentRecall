import { useMemo, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { ArrowRight, ChevronDown } from "lucide-react";
import {
  HEALTH_DIMENSIONS,
  HEALTH_MIN_TURNS,
  HEALTH_RULE_VERSION,
  healthGrade,
  type AgentSummary,
  type AttributionRow,
  type Finding,
  type FindingAction,
  type HealthDimensionKey,
  type HealthScoreResult,
  type ObservabilityReport,
  type ReportCacheBreak,
} from "../../../../core/agent-observability-report";
import type { CacheBreakCause, SessionTurnSummary } from "../../../../core/types";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "../workbench/workbench-economics";

const KNOWN_AGENT_COLORS: Record<string, string> = {
  "deepseek-harness": "var(--accent-indigo)",
  antigravity: "#0ea5e9",
  "claude-code": "var(--claude)",
  codex: "var(--codex)",
  codebuddy: "var(--codebuddy)",
  zcode: "var(--zcode)",
};
const FALLBACK_AGENT_COLORS = ["#8b5cf6", "#ec4899", "#14b8a6", "#64748b", "#f43f5e", "#84cc16"];

export function agentColor(harnessId: string, order: readonly string[]): string {
  const known = KNOWN_AGENT_COLORS[harnessId];
  if (known) return known;
  const index = Math.max(0, order.indexOf(harnessId));
  return FALLBACK_AGENT_COLORS[index % FALLBACK_AGENT_COLORS.length]!;
}

export function formatPercent(value: number): string {
  return `${Math.round(value)}%`;
}

export function formatRate(numerator: number, denominator: number): string {
  if (denominator <= 0) return "—";
  const rate = (numerator / denominator) * 100;
  return rate > 0 && rate < 1 ? `${rate.toFixed(1)}%` : `${Math.round(rate)}%`;
}

export function formatDuration(ms: number | null): string {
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

export function Card({
  index,
  title,
  extra,
  className,
  children,
}: {
  index: number;
  title: ReactNode;
  extra?: ReactNode;
  className?: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section className={`obs-card${className ? ` ${className}` : ""}`} data-section={index}>
      <header className="obs-card-head">
        <h3>{title}</h3>
        {extra}
      </header>
      {children}
    </section>
  );
}

export function Tabs<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  label: string;
}): ReactElement {
  return (
    <div className="obs-tabs" role="tablist" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          aria-selected={value === option.value}
          className={value === option.value ? "is-active" : undefined}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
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
export function agentTopIssue(
  agent: AgentSummary,
  language: LanguageMode,
): { label: string; hint: string; dimension: HealthDimensionKey } | null {
  const worst = agent.health.dimensions
    .filter((dimension) => dimension.pointsLost !== null && dimension.pointsLost > 0)
    .sort((a, b) => (b.pointsLost ?? 0) - (a.pointsLost ?? 0))[0];
  if (!worst) return null;
  return { label: dimensionLabel(worst.key, language), hint: dimensionHint(worst.key, language), dimension: worst.key };
}

export function KpiGrid({ report, language }: { report: ObservabilityReport; language: LanguageMode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { totals } = report;
  const items: Array<{ label: string; value: string; sub: string; tone?: "warn" | "danger" }> = [
    {
      label: l("Estimated spend", "估算花费"),
      value: formatUsd(totals.costUsd),
      sub: l(`Subagents ${formatUsd(totals.subagentCostUsd)}`, `其中子代理 ${formatUsd(totals.subagentCostUsd)}`),
    },
    {
      label: l("Cache hit", "缓存命中率"),
      value: totals.cacheHitPercent === null ? "—" : formatPercent(totals.cacheHitPercent),
      sub: totals.cacheHitPercent === null
        ? l("No cache data reported", "来源没有缓存数据")
        : l("Cached share of prompt tokens", "缓存读取占输入"),
      tone: totals.cacheHitPercent !== null && totals.cacheHitPercent < 60 ? "warn" : undefined,
    },
    {
      label: l("Turn failure rate", "轮次失败率"),
      value: formatRate(totals.errorTurnCount, totals.turnCount),
      sub: l(`${totals.errorTurnCount} / ${totals.turnCount} turns`, `${totals.errorTurnCount} / ${totals.turnCount} 轮`),
      tone: totals.turnCount > 0 && totals.errorTurnCount / totals.turnCount >= 0.05 ? "danger" : undefined,
    },
    {
      label: l("Near context limit", "接近上下文上限"),
      value: formatRate(totals.nearWindowCount, totals.sessionCount),
      sub: l(
        `${totals.nearWindowCount} / ${totals.sessionCount} peaked ≥ 80%`,
        `${totals.nearWindowCount} / ${totals.sessionCount} 个会话峰值 ≥ 80%`,
      ),
    },
    {
      label: l("Subagent spend share", "子代理费用占比"),
      value: formatRate(totals.subagentCostUsd, totals.costUsd),
      sub: l(`${totals.subagentCount} subagents`, `${totals.subagentCount} 个子代理`),
    },
  ];
  return (
    <div className="obs-kpis">
      {items.map((item) => (
        <div key={item.label} className="obs-kpi">
          <span className="obs-kpi-label">{item.label}</span>
          <strong data-tone={item.tone}>{item.value}</strong>
          <span className="obs-kpi-sub" title={item.sub}>{item.sub}</span>
        </div>
      ))}
    </div>
  );
}

export function findingText(finding: Finding, language: LanguageMode): { category: string; text: ReactNode } {
  const l = (en: string, zh: string) => localize(language, en, zh);
  switch (finding.kind) {
    case "tool-errors":
      return {
        category: l("Reliability", "可靠性"),
        text: (
          <>
            <code>{finding.toolName}</code>
            {l(
              ` failed ${formatRate(finding.errorCount, finding.callCount)} (${finding.errorCount} / ${finding.callCount})`,
              ` 报错 ${formatRate(finding.errorCount, finding.callCount)}（${finding.errorCount} / ${finding.callCount}）`,
            )}
          </>
        ),
      };
    case "mcp-slow":
      return {
        category: "MCP",
        text: (
          <>
            <code>{finding.server}</code>
            {l(
              ` slowest tool P95 ${formatDuration(finding.p95Ms)} over ${finding.callCount} calls`,
              ` 最慢工具 P95 ${formatDuration(finding.p95Ms)}，共 ${finding.callCount} 次调用`,
            )}
          </>
        ),
      };
    case "subagent-heavy":
      return {
        category: l("Subagents", "子代理"),
        text: l(
          `"${finding.title}" spawned ${finding.subagentCount} subagents, ${finding.sharePercent}% of its spend`,
          `「${finding.title}」派发了 ${finding.subagentCount} 个子代理，占该会话花费 ${finding.sharePercent}%`,
        ),
      };
    case "low-cache":
      return {
        category: l("Cache", "缓存"),
        text: l(
          `${finding.label} cache hit is only ${finding.cacheHitPercent}%`,
          `${finding.label} 缓存命中只有 ${finding.cacheHitPercent}%`,
        ),
      };
    case "cache-breaks":
      return {
        category: l("Cache", "缓存"),
        text: l(
          `${finding.count} calls suddenly lost the cache, costing about ${formatUsd(finding.extraCostUsd)} extra`,
          `${finding.count} 次调用突然掉缓存，多花了约 ${formatUsd(finding.extraCostUsd)}`,
        ),
      };
    case "repeated-calls":
      return {
        category: l("Redundancy", "冗余"),
        text: l(
          `${finding.count} of ${finding.total} sessions repeat ≥ 15% of their tool calls`,
          `${finding.count} / ${finding.total} 个会话有 ≥15% 的工具调用是重复的`,
        ),
      };
  }
}

function findingActionLabel(action: FindingAction, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  switch (action.kind) {
    case "filter-dimension":
      return l("View sessions", "查看会话");
    case "show-tools":
      return action.tab === "mcp" ? l("View MCP", "查看 MCP") : l("View tools", "查看工具");
    case "open-session":
      return l("Open session", "打开会话");
    case "show-cache-breaks":
      return l("See calls", "查看调用");
  }
}

export function FindingsCard({
  findings,
  language,
  onAction,
}: {
  findings: readonly Finding[];
  language: LanguageMode;
  onAction: (action: FindingAction) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const severityLabel = { high: l("High", "高"), medium: l("Medium", "中"), low: l("Low", "低") } as const;
  return (
    <Card index={3} title={<>{l("Findings", "异常与建议")}<span className="obs-count">{findings.length}</span></>}>
      {findings.length === 0 ? (
        <p className="obs-empty-line">{l("Nothing stands out in this period.", "这段时间没有明显问题。")}</p>
      ) : (
        <ul className="obs-findings">
          {findings.map((finding) => {
            const { category, text } = findingText(finding, language);
            return (
              <li key={finding.id}>
                <span className="obs-pill" data-severity={finding.severity}>{severityLabel[finding.severity]}</span>
                <span className="obs-finding-cat">{category}</span>
                <span className="obs-finding-text">{text}</span>
                <button type="button" className="obs-link" onClick={() => onAction(finding.action)}>
                  {findingActionLabel(finding.action, language)}
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function healthRulesTitle(language: LanguageMode): string {
  return localize(
    language,
    [
      `Rules ${HEALTH_RULE_VERSION}. Each main session with ≥ ${HEALTH_MIN_TURNS} turns is judged good / tolerable / problem per dimension.`,
      "Dimension score = (good + tolerable ÷ 2) ÷ judged × 100; total = weighted average (stability 30, redundancy 25, cache 20).",
      "Stability: no failed or interrupted turns and tool errors < 5% is good; ≤ 1 failed turn and tool errors < 15% is tolerable.",
      "Context use, compactions and output size do not affect the score.",
      "Redundancy: consecutive duplicate calls with matching results < 5% is good; < 15% is tolerable.",
      "Cache: cache hit after the first call ≥ 85% is good; ≥ 60% is tolerable.",
      "Dimensions the source cannot measure are skipped.",
    ].join("\n"),
    [
      `规则 ${HEALTH_RULE_VERSION}：每个 ≥${HEALTH_MIN_TURNS} 轮的主会话在每个维度上判为 良好 / 可接受 / 有问题。`,
      "维度分 =（良好 + 可接受 ÷ 2）÷ 判定数 × 100；总分 = 加权平均（稳定 30、冗余 25、缓存 20）。",
      "稳定：无失败或中断轮次且工具报错 <5% 为良好；失败 ≤1 轮且工具报错 <15% 为可接受。",
      "上下文占用、压缩次数和输出大小不影响评分。",
      "冗余：参数和结果特征相同的连续重复调用 <5% 为良好，<15% 为可接受。",
      "缓存：首轮之后的缓存命中 ≥85% 为良好，≥60% 为可接受。",
      "来源测不到的维度不计入。",
    ].join("\n"),
  );
}

function ScoreValue({ health, language, large = false }: { health: HealthScoreResult; language: LanguageMode; large?: boolean }): ReactElement {
  if (health.score === null) {
    return <span className="obs-score is-none">{large ? localize(language, "Not enough sessions", "样本不足") : "—"}</span>;
  }
  return <span className={`obs-score${large ? " is-large" : ""}`} data-grade={healthGrade(health.score)}>{health.score}</span>;
}

export function HealthCard({
  agents,
  agentOrder,
  language,
  onShowProblems,
}: {
  agents: readonly AgentSummary[];
  agentOrder: readonly string[];
  language: LanguageMode;
  onShowProblems: (harnessId: string, dimension: HealthDimensionKey) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = agents.find((agent) => agent.harnessId === selectedId) ?? agents[0];
  const gradeWord = (score: number) => {
    const grade = healthGrade(score);
    if (grade === "good") return l("Good", "良好");
    return grade === "average" ? l("Needs work", "需改进") : l("Poor", "较差");
  };
  return (
    <Card
      index={4}
      title={
        <>
          {l("Agent checkup", "Agent 体检")}
          <span className="obs-rule-badge" title={healthRulesTitle(language)} tabIndex={0}>
            {l(`Rules ${HEALTH_RULE_VERSION}`, `规则 ${HEALTH_RULE_VERSION}`)}
          </span>
        </>
      }
    >
      {!selected ? (
        <p className="obs-empty-line">{l("No sessions to score.", "没有可评分的会话。")}</p>
      ) : (
        <div className={`obs-health${agents.length > 1 ? "" : " is-single"}`}>
          {agents.length > 1 ? (
          <ul className="obs-health-agents">
            {agents.map((agent) => (
              <li key={agent.harnessId}>
                <button
                  type="button"
                  aria-pressed={agent === selected}
                  className={agent === selected ? "is-active" : undefined}
                  onClick={() => setSelectedId(agent.harnessId)}
                >
                  <span className="obs-agent-name">
                    <i className="obs-dot" style={{ background: agentColor(agent.harnessId, agentOrder) }} />
                    {agent.label}
                  </span>
                  <span className="obs-health-meta">
                    {l(`${agent.health.qualifiedSessionCount} scored`, `${agent.health.qualifiedSessionCount} 个计分`)}
                    {agent.health.supportedDimensionCount < HEALTH_DIMENSIONS.length ? (
                      <span className="obs-chip">
                        {`${agent.health.supportedDimensionCount}/${HEALTH_DIMENSIONS.length} ${l("dims", "项")}`}
                      </span>
                    ) : null}
                  </span>
                  <ScoreValue health={agent.health} language={language} />
                </button>
              </li>
            ))}
          </ul>
          ) : null}
          <div className="obs-health-detail">
            <div className="obs-health-head">
              <ScoreValue health={selected.health} language={language} large />
              <span className="obs-muted">
                {selected.health.score !== null ? `${gradeWord(selected.health.score)} · ` : ""}
                {l(
                  `${selected.health.qualifiedSessionCount} of ${selected.sessionCount} sessions scored (≥ ${HEALTH_MIN_TURNS} turns)`,
                  `${selected.sessionCount} 个会话中 ${selected.health.qualifiedSessionCount} 个计分（≥${HEALTH_MIN_TURNS} 轮）`,
                )}
              </span>
              {(() => {
                const issue = agentTopIssue(selected, language);
                if (selected.health.score === null) {
                  return (
                    <span className="obs-health-verdict">
                      {l(
                        `No session of ${HEALTH_MIN_TURNS}+ turns to score yet`,
                        `还没有 ${HEALTH_MIN_TURNS} 轮以上的会话，暂不打分`,
                      )}
                    </span>
                  );
                }
                return (
                  <span className="obs-health-verdict">
                    {issue
                      ? l(`Most points lost on ${issue.label}: ${issue.hint}`, `主要扣分在「${issue.label}」：${issue.hint}`)
                      : l("No dimension loses points.", "各项都没有扣分。")}
                  </span>
                );
              })()}
              <span className="obs-legend">
                <span><i data-verdict="good" />{l("Good", "良好")}</span>
                <span><i data-verdict="tolerable" />{l("Tolerable", "可接受")}</span>
                <span><i data-verdict="problem" />{l("Problem", "有问题")}</span>
              </span>
            </div>
            {selected.health.dimensions.map((dimension) => {
              const judged = dimension.good + dimension.tolerable + dimension.problem;
              return (
                <div key={dimension.key} className="obs-dim-row">
                  <span className="obs-dim-name" title={dimensionHint(dimension.key, language)}>
                    {dimensionLabel(dimension.key, language)}
                    <em>{`${dimension.weight}%`}</em>
                    <small>{dimensionHint(dimension.key, language)}</small>
                  </span>
                  {dimension.score === null ? (
                    <span className="obs-dim-none">{l("Not recorded by this agent", "该 Agent 没有记录这项数据")}</span>
                  ) : (
                    <span className="obs-stack" role="img" aria-label={`${dimension.good} / ${dimension.tolerable} / ${dimension.problem}`}>
                      {(["good", "tolerable", "problem"] as const).map((verdict) =>
                        dimension[verdict] > 0 ? (
                          <span key={verdict} data-verdict={verdict} style={{ flexGrow: dimension[verdict] / judged }}>
                            {dimension[verdict]}
                          </span>
                        ) : null,
                      )}
                    </span>
                  )}
                  <span className="obs-dim-score">
                    {dimension.score === null ? (
                      <strong className="obs-muted">—</strong>
                    ) : (
                      <strong data-grade={healthGrade(dimension.score)}>{dimension.score}</strong>
                    )}
                    {dimension.pointsLost !== null && dimension.pointsLost > 0 ? (
                      <em>{`−${dimension.pointsLost}`}</em>
                    ) : null}
                    {dimension.problem > 0 ? (
                      <button
                        type="button"
                        className="obs-link"
                        onClick={() => onShowProblems(selected.harnessId, dimension.key)}
                      >
                        {l(`View ${dimension.problem}`, `看 ${dimension.problem} 个`)}
                        <ArrowRight size={11} aria-hidden="true" />
                      </button>
                    ) : null}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Card>
  );
}

export function AgentTable({
  report,
  agentOrder,
  language,
}: {
  report: ObservabilityReport;
  agentOrder: readonly string[];
  language: LanguageMode;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { totals } = report;
  return (
    <Card index={5} title={l("By agent", "按 Agent 对比")}>
      <div className="obs-table-wrap">
        <table className="obs-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>{l("Sessions", "主会话")}</th>
              <th>{l("Model calls", "模型调用")}</th>
              <th>{l("Spend", "花费")}</th>
              <th>{l("Cache hit", "缓存命中")}</th>
              <th>{l("First prompt P50", "首轮底座 P50")}</th>
              <th>{l("Growth / step P50", "单步增长 P50")}</th>
              <th>{l("Peak fill P90", "峰值填充 P90")}</th>
              <th>{l("Sessions ≥ 80%", "≥80% 会话")}</th>
              <th>{l("Compactions / session", "压缩 / 会话")}</th>
              <th>{l("Failure rate", "失败率")}</th>
            </tr>
          </thead>
          <tbody>
            {report.agents.map((agent) => (
              <tr key={agent.harnessId}>
                <td>
                  <span className="obs-agent-name">
                    <i className="obs-dot" style={{ background: agentColor(agent.harnessId, agentOrder) }} />
                    {agent.label}
                  </span>
                </td>
                <td>{agent.sessionCount}</td>
                <td>{agent.callCount.toLocaleString()}</td>
                <td>{formatUsd(agent.costUsd)}</td>
                <td>{agent.cacheHitPercent === null ? <span className="obs-muted">{l("No data", "无数据")}</span> : formatPercent(agent.cacheHitPercent)}</td>
                <td>{formatTokenCount(agent.baselineP50)}</td>
                <td>{`+${formatTokenCount(agent.growthP50)}`}</td>
                <td data-tone={agent.peakFillP90 >= 85 ? "danger" : agent.peakFillP90 >= 60 ? "warn" : undefined}>
                  {formatPercent(agent.peakFillP90)}
                </td>
                <td>{`${agent.nearWindowCount} (${formatRate(agent.nearWindowCount, agent.sessionCount)})`}</td>
                <td>{agent.compactionsPerSession.toFixed(1)}</td>
                <td data-tone={agent.turnCount > 0 && agent.errorTurnCount / agent.turnCount >= 0.05 ? "danger" : undefined}>
                  {formatRate(agent.errorTurnCount, agent.turnCount)}
                </td>
              </tr>
            ))}
          </tbody>
          {report.agents.length > 1 ? (
            <tfoot>
              <tr>
                <td>{l("Total", "合计")}</td>
                <td>{totals.sessionCount}</td>
                <td>{totals.callCount.toLocaleString()}</td>
                <td>{formatUsd(totals.costUsd)}</td>
                <td>{totals.cacheHitPercent === null ? "—" : formatPercent(totals.cacheHitPercent)}</td>
                <td className="obs-muted">—</td>
                <td className="obs-muted">—</td>
                <td className="obs-muted">—</td>
                <td>{`${totals.nearWindowCount} (${formatRate(totals.nearWindowCount, totals.sessionCount)})`}</td>
                <td>{totals.compactionsPerSession.toFixed(1)}</td>
                <td>{formatRate(totals.errorTurnCount, totals.turnCount)}</td>
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
    </Card>
  );
}

export function PressureCard({
  report,
  agentOrder,
  language,
  onSelectNearWindow,
}: {
  report: ObservabilityReport;
  agentOrder: readonly string[];
  language: LanguageMode;
  onSelectNearWindow: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const maxTotal = Math.max(1, ...report.pressure.map((bucket) => bucket.total));
  return (
    <Card index={6} title={l("Context pressure", "上下文压力分布")}>
      <div className="obs-hist" role="img" aria-label={l("Sessions by peak context fill", "按峰值填充分布的会话数")}>
        {report.pressure.map((bucket) => {
          const isHot = bucket.from === 80;
          const column = (
            <>
              <span className="obs-hist-total">{bucket.total}</span>
              <span className="obs-hist-bar" style={{ height: `${(bucket.total / maxTotal) * 100}%` }}>
                {report.agents.map((agent) => {
                  const count = bucket.byAgent.get(agent.harnessId) ?? 0;
                  return count > 0 ? (
                    <span
                      key={agent.harnessId}
                      title={`${agent.label} ${count}`}
                      style={{ flexGrow: count, background: agentColor(agent.harnessId, agentOrder) }}
                    />
                  ) : null;
                })}
              </span>
              <span className="obs-hist-label">{bucket.from === 0 ? "<20%" : isHot ? "≥80%" : `${bucket.from}–${bucket.to}%`}</span>
            </>
          );
          return isHot && bucket.total > 0 ? (
            <button key={bucket.from} type="button" className="obs-hist-col is-hot" onClick={onSelectNearWindow}>
              {column}
            </button>
          ) : (
            <div key={bucket.from} className={`obs-hist-col${isHot ? " is-hot" : ""}`}>{column}</div>
          );
        })}
      </div>
      <AgentLegend agents={report.agents} agentOrder={agentOrder} />
    </Card>
  );
}

function AgentLegend({ agents, agentOrder }: { agents: readonly AgentSummary[]; agentOrder: readonly string[] }): ReactElement | null {
  if (agents.length < 2) return null;
  return (
    <div className="obs-legend">
      {agents.map((agent) => (
        <span key={agent.harnessId}>
          <i style={{ background: agentColor(agent.harnessId, agentOrder) }} />
          {agent.label}
        </span>
      ))}
    </div>
  );
}

const ATTRIBUTION_LIMIT = 7;

export function AttributionCard({
  report,
  agentOrder,
  language,
}: {
  report: ObservabilityReport;
  agentOrder: readonly string[];
  language: LanguageMode;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [tab, setTab] = useState<"model" | "project" | "agent">("model");
  const source = report.attribution[tab];
  const rest = source.slice(ATTRIBUTION_LIMIT - 1);
  const rows: AttributionRow[] = source.length <= ATTRIBUTION_LIMIT
    ? source
    : [
        ...source.slice(0, ATTRIBUTION_LIMIT - 1),
        {
          key: "__other",
          label: l(`${rest.length} others`, `其他 ${rest.length} 项`),
          costUsd: rest.reduce((sum, row) => sum + row.costUsd, 0),
        },
      ];
  const max = Math.max(0.0001, ...rows.map((row) => row.costUsd));
  return (
    <Card
      index={7}
      title={l("Spend breakdown", "花费归因")}
      extra={
        <Tabs
          value={tab}
          onChange={setTab}
          label={l("Group spend by", "花费分组")}
          options={[
            { value: "model", label: l("Model", "按模型") },
            { value: "project", label: l("Project", "按项目") },
            { value: "agent", label: l("Agent", "按 Agent") },
          ]}
        />
      }
    >
      {rows.length === 0 ? (
        <p className="obs-empty-line">{l("No priced calls in this period.", "这段时间没有可计价的调用。")}</p>
      ) : (
        <div className="obs-bars">
          {rows.map((row) => (
            <div key={row.key} className="obs-bar-row" title={row.key}>
              <span className={tab === "model" ? "obs-bar-label is-code" : "obs-bar-label"}>{row.label}</span>
              <span className="obs-bar-track">
                <i
                  style={{
                    width: `${(row.costUsd / max) * 100}%`,
                    background: tab === "agent" ? agentColor(row.key, agentOrder) : undefined,
                  }}
                />
              </span>
              <span className="obs-bar-value">{formatUsd(row.costUsd)}</span>
              <span className="obs-bar-pct">{formatRate(row.costUsd, report.totals.costUsd)}</span>
            </div>
          ))}
        </div>
      )}
      <div className="obs-card-foot">{l(`Total ${formatUsd(report.totals.costUsd)}`, `合计 ${formatUsd(report.totals.costUsd)}`)}</div>
    </Card>
  );
}

export type ToolsTab = "tools" | "mcp";

export function ToolsCard({
  report,
  language,
  tab,
  onTabChange,
}: {
  report: ObservabilityReport;
  language: LanguageMode;
  tab: ToolsTab;
  onTabChange: (tab: ToolsTab) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const hasTimings = report.tools.some((tool) => tool.timedCallCount > 0);
  return (
    <Card
      index={8}
      title={l("Tools & MCP", "工具与 MCP")}
      extra={
        <Tabs
          value={tab}
          onChange={onTabChange}
          label={l("Tool view", "工具视图")}
          options={[
            { value: "tools", label: l("Tools", "工具") },
            { value: "mcp", label: l("MCP servers", "MCP 服务") },
          ]}
        />
      }
    >
      {tab === "tools" ? (
        report.tools.length === 0 ? (
          <p className="obs-empty-line">{l("No tool calls recorded.", "没有记录到工具调用。")}</p>
        ) : (
          <div className="obs-table-wrap">
            <table className="obs-table">
              <thead>
                <tr>
                  <th>{l("Tool", "工具")}</th>
                  <th>{l("Calls", "调用")}</th>
                  <th>{l("Error rate", "报错率")}</th>
                  <th>P50</th>
                  <th>P95</th>
                  <th>{l("Output tokens", "输出 token")}</th>
                </tr>
              </thead>
              <tbody>
                {report.tools.slice(0, 12).map((tool) => (
                  <tr key={tool.name}>
                    <td><code>{tool.name}</code></td>
                    <td>{tool.callCount.toLocaleString()}</td>
                    <td data-tone={tool.callCount >= 20 && tool.errorCount / tool.callCount >= 0.1 ? "danger" : undefined}>
                      {formatRate(tool.errorCount, tool.callCount)}
                    </td>
                    <td>{hasTimings ? formatDuration(tool.p50DurationMs) : "—"}</td>
                    <td>{hasTimings ? formatDuration(tool.p95DurationMs) : "—"}</td>
                    <td>{formatTokenCount(tool.estimatedOutputTokens)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : report.mcpServers.length === 0 ? (
        <p className="obs-empty-line">{l("No MCP tool calls recorded.", "没有记录到 MCP 工具调用。")}</p>
      ) : (
        <div className="obs-table-wrap">
          <table className="obs-table">
            <thead>
              <tr>
                <th>{l("MCP server", "MCP 服务")}</th>
                <th>{l("Tools used", "用到的工具")}</th>
                <th>{l("Calls", "调用")}</th>
                <th>{l("Error rate", "报错率")}</th>
                <th>{l("Slowest P95", "最慢 P95")}</th>
                <th>{l("Status", "状态")}</th>
              </tr>
            </thead>
            <tbody>
              {report.mcpServers.map((server) => {
                const errorRate = server.errorCount / Math.max(1, server.callCount);
                const status: { tone: "ok" | "warn" | "danger"; label: string } =
                  server.callCount >= 10 && errorRate >= 0.1
                    ? { tone: "danger", label: l("Errors", "报错多") }
                    : server.slowestP95Ms !== null && server.slowestP95Ms >= 5_000
                      ? { tone: "warn", label: l("Slow", "慢") }
                      : server.callCount < 10
                        ? { tone: "warn", label: l("Rare", "低频") }
                        : { tone: "ok", label: l("Healthy", "正常") };
                return (
                  <tr key={server.server}>
                    <td><code>{server.server}</code></td>
                    <td>{server.toolCount}</td>
                    <td>{server.callCount.toLocaleString()}</td>
                    <td>{formatRate(server.errorCount, server.callCount)}</td>
                    <td>{formatDuration(server.slowestP95Ms)}</td>
                    <td><span className="obs-pill" data-status={status.tone}>{status.label}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function SubagentCard({
  report,
  agentOrder,
  language,
  onOpenSession,
}: {
  report: ObservabilityReport;
  agentOrder: readonly string[];
  language: LanguageMode;
  onOpenSession: (sessionKey: string) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const topSessions = useMemo(
    () =>
      report.sessions
        .filter((row) => row.subagentCount > 0)
        .sort((a, b) => b.subagentCostUsd - a.subagentCostUsd || b.subagentCount - a.subagentCount)
        .slice(0, 4),
    [report.sessions],
  );
  return (
    <Card index={9} title={l("Subagents", "子代理")}>
      {report.totals.subagentCount === 0 ? (
        <p className="obs-empty-line">{l("No subagents in this period.", "这段时间没有子代理。")}</p>
      ) : (
        <>
          <div className="obs-bars">
            {report.agents.map((agent) => {
              const share = agent.costUsd > 0 ? agent.subagentCostUsd / agent.costUsd : 0;
              const color = agentColor(agent.harnessId, agentOrder);
              return (
                <div key={agent.harnessId} className="obs-bar-row is-compact">
                  <span className="obs-bar-label">{agent.label}</span>
                  <span className="obs-bar-track" title={l("Main session vs subagent spend", "主会话与子代理花费")}>
                    <i style={{ width: `${(1 - share) * 100}%`, background: color }} />
                    <i style={{ width: `${share * 100}%`, background: color, opacity: 0.35 }} />
                  </span>
                  <span className="obs-bar-value">{formatPercent(share * 100)}</span>
                </div>
              );
            })}
          </div>
          <ul className="obs-sub-sessions">
            {topSessions.map((row) => (
              <li key={row.sessionKey}>
                <button type="button" onClick={() => onOpenSession(row.sessionKey)} title={row.title}>
                  <span>{row.title}</span>
                  <span className="obs-muted">{l(`${row.subagentCount} · ${formatUsd(row.subagentCostUsd)}`, `${row.subagentCount} 个 · ${formatUsd(row.subagentCostUsd)}`)}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

const CACHE_BREAK_ROW_LIMIT = 8;
const CACHE_BREAK_TURN_LIMIT = 10;
const CACHE_BREAK_CAUSES: readonly CacheBreakCause[] = ["idle-expired", "model-switch", "prefix-changed"];

function cacheBreakCauseLabel(cause: CacheBreakCause, language: LanguageMode): string {
  switch (cause) {
    case "idle-expired":
      return localize(language, "Idle past cache lifetime", "闲置过期");
    case "model-switch":
      return localize(language, "Model switched", "切换模型");
    case "prefix-changed":
      return localize(language, "Prefix rewritten", "前缀改动");
  }
}

function formatGap(ms: number, language: LanguageMode): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return localize(language, `${Math.round(ms / 1_000)}s`, `${Math.round(ms / 1_000)} 秒`);
  if (minutes < 60) return localize(language, `${minutes} min`, `${minutes} 分钟`);
  const hours = Math.round(minutes / 6) / 10;
  return localize(language, `${hours} h`, `${hours} 小时`);
}

function formatCallTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function cacheBreakDetail(entry: ReportCacheBreak, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const hitBefore = Math.round((entry.cachedTokens / Math.max(1, entry.expectedCachedTokens)) * 100);
  switch (entry.cause) {
    case "idle-expired":
      return l(`${formatGap(entry.gapMs, language)} after the previous call`, `距上一次调用 ${formatGap(entry.gapMs, language)}`);
    case "model-switch":
      return `${entry.previousModel ?? "?"} → ${entry.model ?? "?"}`;
    case "prefix-changed":
      return l(
        `Context kept its size, but only ${hitBefore}% of the reusable prefix hit the cache`,
        `上下文没变短，可复用的前缀只命中了 ${hitBefore}%`,
      );
  }
}

interface SessionCacheBreaks {
  sessionKey: string;
  sessionTitle: string;
  count: number;
  extraCostUsd: number;
  mainCause: CacheBreakCause;
  /** Costliest break in the session; report breaks arrive sorted by cost. */
  worst: ReportCacheBreak;
  entries: ReportCacheBreak[];
}

function mostFrequentCause(entries: readonly ReportCacheBreak[]): CacheBreakCause {
  const causes = new Map<CacheBreakCause, number>();
  for (const entry of entries) causes.set(entry.cause, (causes.get(entry.cause) ?? 0) + 1);
  return [...causes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

function groupCacheBreaksBySession(breaks: readonly ReportCacheBreak[]): SessionCacheBreaks[] {
  const groups = new Map<string, SessionCacheBreaks>();
  for (const entry of breaks) {
    let group = groups.get(entry.sessionKey);
    if (!group) {
      group = {
        sessionKey: entry.sessionKey,
        sessionTitle: entry.sessionTitle,
        count: 0,
        extraCostUsd: 0,
        mainCause: entry.cause,
        worst: entry,
        entries: [],
      };
      groups.set(entry.sessionKey, group);
    }
    group.count += 1;
    group.extraCostUsd += entry.extraCostUsd;
    group.entries.push(entry);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, mainCause: mostFrequentCause(group.entries) }))
    .sort((a, b) => b.extraCostUsd - a.extraCostUsd);
}

/**
 * The turn a call belongs to: usage records carry only a time, so a call is attributed to the
 * last turn that had started by then.
 */
function turnAtTime(turns: readonly SessionTurnSummary[], atMs: number): SessionTurnSummary | null {
  let match: SessionTurnSummary | null = null;
  for (const turn of turns) {
    const startedAt = turn.startedAt ? Date.parse(turn.startedAt) : Number.NaN;
    if (!Number.isFinite(startedAt) || startedAt > atMs) continue;
    if (!match || startedAt >= Date.parse(match.startedAt!)) match = turn;
  }
  return match;
}

interface TurnCacheBreaks {
  turn: SessionTurnSummary;
  count: number;
  extraCostUsd: number;
  mainCause: CacheBreakCause;
  worst: ReportCacheBreak;
  entries: ReportCacheBreak[];
}

function groupCacheBreaksByTurn(entries: readonly ReportCacheBreak[], turns: readonly SessionTurnSummary[]): TurnCacheBreaks[] {
  const groups = new Map<string, TurnCacheBreaks>();
  for (const entry of entries) {
    const turn = turnAtTime(turns, entry.occurredAtMs);
    if (!turn) continue;
    let group = groups.get(turn.id);
    if (!group) {
      group = { turn, count: 0, extraCostUsd: 0, mainCause: entry.cause, worst: entry, entries: [] };
      groups.set(turn.id, group);
    }
    group.count += 1;
    group.extraCostUsd += entry.extraCostUsd;
    if (entry.extraCostUsd > group.worst.extraCostUsd) group.worst = entry;
    group.entries.push(entry);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, mainCause: mostFrequentCause(group.entries) }))
    .sort((a, b) => b.extraCostUsd - a.extraCostUsd);
}

type SessionTurnsState =
  | { status: "loading" }
  | { status: "ready"; turns: SessionTurnSummary[] }
  | { status: "error" };

function CacheBreakTurns({
  group,
  state,
  language,
  turnLabel,
  onRetry,
  onOpenTurn,
}: {
  group: SessionCacheBreaks;
  state: SessionTurnsState | undefined;
  language: LanguageMode;
  turnLabel: (turn: SessionTurnSummary) => string;
  onRetry: () => void;
  onOpenTurn: (turn: SessionTurnSummary) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (!state || state.status === "loading") {
    return <p className="obs-cache-turns obs-muted" role="status">{l("Reading the session's turns…", "正在读取会话的对话轮次…")}</p>;
  }
  if (state.status === "error") {
    return (
      <p className="obs-cache-turns obs-muted">
        {l("Couldn't read this session's turns.", "读取这个会话的对话轮次失败。")}
        <button type="button" className="obs-link" onClick={onRetry}>{l("Retry", "重试")}</button>
      </p>
    );
  }
  const turns = groupCacheBreaksByTurn(group.entries, state.turns);
  if (turns.length === 0) {
    return <p className="obs-cache-turns obs-muted">{l("These calls fall outside the recorded turns.", "这些调用对不上已记录的对话轮次。")}</p>;
  }
  return (
    <div className="obs-cache-turns">
      <ol>
        {turns.slice(0, CACHE_BREAK_TURN_LIMIT).map((item) => (
          <li key={item.turn.id}>
            <span className="obs-cache-turn-copy">
              <strong>{turnLabel(item.turn)}</strong>
              <span title={item.turn.userPreview}>{item.turn.userPreview || l("(no user message)", "（没有用户消息）")}</span>
              <small>
                {`${formatCallTime(item.worst.occurredAtMs)} · `}
                {item.count > 1 ? l(`${item.count} misses · `, `掉了 ${item.count} 次 · `) : ""}
                {cacheBreakDetail(item.worst, language)}
              </small>
            </span>
            <span className="obs-chip" data-cause={item.mainCause}>{cacheBreakCauseLabel(item.mainCause, language)}</span>
            <strong className="obs-cache-turn-cost">{`+${formatUsd(item.extraCostUsd)}`}</strong>
            <button type="button" className="obs-link" onClick={() => onOpenTurn(item.turn)}>
              {l("Go to turn", "定位")}
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ol>
      {turns.length > CACHE_BREAK_TURN_LIMIT ? (
        <p className="obs-card-foot">
          {l(`Showing the ${CACHE_BREAK_TURN_LIMIT} costliest of ${turns.length} turns`, `只列出损失最大的 ${CACHE_BREAK_TURN_LIMIT} 轮，共 ${turns.length} 轮`)}
        </p>
      ) : null}
    </div>
  );
}

/** Calls that lost the cache their predecessor built, grouped by session and ranked by what the loss cost. */
export function CacheBreaksCard({
  report,
  language,
  onOpenSession,
  loadSessionTurns,
}: {
  report: ObservabilityReport;
  language: LanguageMode;
  /** Opens the session, focused on `turn` when the break could be placed in one. */
  onOpenSession: (sessionKey: string, turn?: SessionTurnSummary) => void;
  loadSessionTurns: (sessionKey: string) => Promise<SessionTurnSummary[]>;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [expandedSession, setExpandedSession] = useState<string | null>(null);
  const [turnsBySession, setTurnsBySession] = useState<ReadonlyMap<string, SessionTurnsState>>(new Map());
  const turnRequests = useRef(new Map<string, Promise<SessionTurnSummary[] | null>>());
  // One request per session; a failed one is dropped so expanding the row again retries it.
  const ensureTurns = (sessionKey: string): Promise<SessionTurnSummary[] | null> => {
    const pending = turnRequests.current.get(sessionKey);
    if (pending) return pending;
    setTurnsBySession((current) => new Map(current).set(sessionKey, { status: "loading" }));
    const request = loadSessionTurns(sessionKey).then(
      (turns) => {
        setTurnsBySession((current) => new Map(current).set(sessionKey, { status: "ready", turns }));
        return turns;
      },
      () => {
        turnRequests.current.delete(sessionKey);
        setTurnsBySession((current) => new Map(current).set(sessionKey, { status: "error" }));
        return null;
      },
    );
    turnRequests.current.set(sessionKey, request);
    return request;
  };
  const toggleSession = (sessionKey: string): void => {
    if (expandedSession === sessionKey) {
      setExpandedSession(null);
      return;
    }
    setExpandedSession(sessionKey);
    void ensureTurns(sessionKey);
  };
  const openAt = async (sessionKey: string, atMs: number): Promise<void> => {
    const turns = await ensureTurns(sessionKey);
    onOpenSession(sessionKey, (turns && turnAtTime(turns, atMs)) ?? undefined);
  };
  const turnLabel = (turn: SessionTurnSummary): string => l(`Turn ${turn.turnIndex + 1}`, `第 ${turn.turnIndex + 1} 轮`);
  const breaks = report.cacheBreaks;
  const extraUsd = breaks.reduce((sum, entry) => sum + entry.extraCostUsd, 0);
  const causeCounts = new Map<CacheBreakCause, number>();
  for (const entry of breaks) causeCounts.set(entry.cause, (causeCounts.get(entry.cause) ?? 0) + 1);
  const sessions = groupCacheBreaksBySession(breaks);
  const ttlFixable = breaks.filter((entry) => entry.cause === "idle-expired" && entry.gapMs < 60 * 60_000).length;
  const unsupported = report.agents.filter((agent) => agent.cacheHitPercent === null).map((agent) => agent.label);
  return (
    <Card
      index={11}
      className="obs-cache-breaks"
      title={<>{l("Sudden cost spikes · cache lost", "突然变贵 · 掉缓存")}<span className="obs-count">{breaks.length}</span></>}
      extra={breaks.length > 0 ? (
        <span className="obs-cache-breaks-total">
          {l("Extra spend", "多花了")}
          <strong>{formatUsd(extraUsd)}</strong>
        </span>
      ) : undefined}
    >
      {breaks.length === 0 ? (
        <p className="obs-empty-line">
          {l("No call lost its cache in this period.", "这段时间没有调用掉缓存。")}
        </p>
      ) : (
        <>
          <div className="obs-cache-causes">
            {CACHE_BREAK_CAUSES.filter((cause) => causeCounts.has(cause)).map((cause) => (
              <span key={cause} className="obs-chip" data-cause={cause}>
                {cacheBreakCauseLabel(cause, language)}
                <strong>{causeCounts.get(cause)}</strong>
              </span>
            ))}
          </div>
          <ul className="obs-cache-break-list">
            {sessions.slice(0, CACHE_BREAK_ROW_LIMIT).map((group) => {
              const turnsState = turnsBySession.get(group.sessionKey);
              const loadedTurns = turnsState?.status === "ready" ? turnsState.turns : null;
              const worstTurn = loadedTurns ? turnAtTime(loadedTurns, group.worst.occurredAtMs) : null;
              const expanded = expandedSession === group.sessionKey;
              return (
              <li key={group.sessionKey}>
                <span className="obs-cache-break-copy">
                  <strong title={group.sessionTitle}>{group.sessionTitle}</strong>
                  <small>
                    {worstTurn
                      ? l(`Costliest: ${formatCallTime(group.worst.occurredAtMs)}, ${turnLabel(worstTurn)}`, `最贵一次：${formatCallTime(group.worst.occurredAtMs)} ${turnLabel(worstTurn)}`)
                      : l(`Costliest: ${formatCallTime(group.worst.occurredAtMs)}, call #${group.worst.callIndex}`, `最贵一次：${formatCallTime(group.worst.occurredAtMs)} 第 ${group.worst.callIndex} 次调用`)}
                    {` · ${cacheBreakDetail(group.worst, language)}`}
                  </small>
                </span>
                <button
                  type="button"
                  className="obs-cache-break-count"
                  aria-expanded={expanded}
                  title={l("Show which turns lost the cache", "查看是哪几轮掉了缓存")}
                  onClick={() => toggleSession(group.sessionKey)}
                >
                  {l(`${group.count} times`, `${group.count} 次`)}
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
                <span className="obs-cache-break-cost">
                  <strong>{`+${formatUsd(group.extraCostUsd)}`}</strong>
                  {group.worst.typicalCostUsd !== null ? (
                    <small>
                      {l(
                        `usually ${formatUsd(group.worst.typicalCostUsd)}, up to ${formatUsd(group.worst.costUsd)}`,
                        `平时 ${formatUsd(group.worst.typicalCostUsd)}，最贵 ${formatUsd(group.worst.costUsd)}`,
                      )}
                    </small>
                  ) : null}
                </span>
                <span className="obs-chip" data-cause={group.mainCause}>{cacheBreakCauseLabel(group.mainCause, language)}</span>
                <button
                  type="button"
                  className="obs-link"
                  disabled={turnsState?.status === "loading"}
                  title={l("Open the session at the costliest turn", "打开会话并定位到最贵的那一轮")}
                  onClick={() => void openAt(group.sessionKey, group.worst.occurredAtMs)}
                >
                  {l("Open session", "打开会话")}
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
                {expanded ? (
                  <CacheBreakTurns
                    group={group}
                    state={turnsState}
                    language={language}
                    turnLabel={turnLabel}
                    onRetry={() => void ensureTurns(group.sessionKey)}
                    onOpenTurn={(turn) => onOpenSession(group.sessionKey, turn)}
                  />
                ) : null}
              </li>
              );
            })}
          </ul>
          {sessions.length > CACHE_BREAK_ROW_LIMIT ? (
            <p className="obs-card-foot">
              {l(`Showing the ${CACHE_BREAK_ROW_LIMIT} costliest of ${sessions.length} sessions`, `只列出损失最大的 ${CACHE_BREAK_ROW_LIMIT} 个会话，共 ${sessions.length} 个`)}
            </p>
          ) : null}
          {ttlFixable > 0 ? (
            <p className="obs-cache-break-tip">
              {l(
                `${ttlFixable} idle misses came back within an hour; a 1-hour cache lifetime would have kept them.`,
                `其中 ${ttlFixable} 次闲置过期在 1 小时内就回来了，把缓存有效期设成 1 小时可以避免。`,
              )}
            </p>
          ) : null}
        </>
      )}
      {unsupported.length > 0 ? (
        <p className="obs-muted obs-cache-break-note">
          {l(
            `${unsupported.join(", ")} report no cache data, so their misses can't be detected.`,
            `${unsupported.join("、")} 不上报缓存数据，无法判断是否掉缓存。`,
          )}
        </p>
      ) : null}
    </Card>
  );
}
