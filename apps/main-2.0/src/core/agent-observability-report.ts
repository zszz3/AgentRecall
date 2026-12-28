import type {
  AgentObservabilityDetail,
  ObservabilitySessionRow,
  ObservabilityToolStat,
} from "./types";

/** Sessions with fewer turns say too little about how an agent runs. */
export const HEALTH_MIN_TURNS = 3;
/** How many of its latest qualifying sessions each recently used agent is judged on. */
export const HEALTH_SAMPLE_SESSIONS = 10;

export type HealthDimensionKey = "stability" | "redundancy" | "cache";
export type HealthVerdict = "good" | "tolerable" | "problem";

export const HEALTH_DIMENSIONS: ReadonlyArray<{ key: HealthDimensionKey; weight: number }> = [
  { key: "stability", weight: 30 },
  { key: "redundancy", weight: 25 },
  { key: "cache", weight: 20 },
];

/** Returns null when the session's source does not record the data the dimension needs. */
export function judgeSessionDimension(
  row: ObservabilitySessionRow,
  key: HealthDimensionKey,
): HealthVerdict | null {
  switch (key) {
    case "stability": {
      const toolErrorRate = row.toolCallCount > 0 ? row.toolErrorCount / row.toolCallCount : 0;
      if (row.errorTurnCount === 0 && row.interruptedTurnCount === 0 && toolErrorRate < 0.05) return "good";
      if (row.errorTurnCount <= 1 && toolErrorRate < 0.15) return "tolerable";
      return "problem";
    }
    case "redundancy": {
      if (row.toolCallCount === 0) return null;
      const share = row.repeatedToolCallCount / row.toolCallCount;
      if (share < 0.05) return "good";
      return share < 0.15 ? "tolerable" : "problem";
    }
    case "cache":
      if (row.steadyCacheHitPercent === null) return null;
      if (row.steadyCacheHitPercent >= 85) return "good";
      return row.steadyCacheHitPercent >= 60 ? "tolerable" : "problem";
  }
}

export interface HealthDimensionResult {
  key: HealthDimensionKey;
  weight: number;
  good: number;
  tolerable: number;
  problem: number;
  /** Apdex-style: (good + tolerable / 2) / judged; null when no session could be judged. */
  score: number | null;
  /** Points this dimension costs the total score; null when the dimension is excluded. */
  pointsLost: number | null;
}

export interface HealthScoreResult {
  qualifiedSessionCount: number;
  /** Null when no qualifying session could be judged on any dimension. */
  score: number | null;
  dimensions: HealthDimensionResult[];
}

export function computeHealthScore(rows: readonly ObservabilitySessionRow[]): HealthScoreResult {
  const qualified = rows.filter((row) => row.turnCount >= HEALTH_MIN_TURNS);
  const dimensions = HEALTH_DIMENSIONS.map(({ key, weight }): HealthDimensionResult => {
    let good = 0;
    let tolerable = 0;
    let problem = 0;
    for (const row of qualified) {
      const verdict = judgeSessionDimension(row, key);
      if (verdict === "good") good += 1;
      else if (verdict === "tolerable") tolerable += 1;
      else if (verdict === "problem") problem += 1;
    }
    const judged = good + tolerable + problem;
    const score = judged > 0 ? Math.round(((good + tolerable / 2) / judged) * 100) : null;
    return { key, weight, good, tolerable, problem, score, pointsLost: null };
  });
  const supported = dimensions.filter((dimension) => dimension.score !== null);
  const weightSum = supported.reduce((sum, dimension) => sum + dimension.weight, 0);
  for (const dimension of supported) {
    // Unsupported dimensions drop out and the remaining weights are renormalized.
    dimension.pointsLost = Math.round(((100 - dimension.score!) * dimension.weight) / weightSum * 10) / 10;
  }
  const weighted = weightSum > 0
    ? supported.reduce((sum, dimension) => sum + dimension.score! * dimension.weight, 0) / weightSum
    : null;
  return {
    qualifiedSessionCount: qualified.length,
    score: weighted !== null ? Math.round(weighted) : null,
    dimensions,
  };
}

export type HealthGrade = "good" | "average" | "poor";

export function healthGrade(score: number): HealthGrade {
  if (score >= 90) return "good";
  return score >= 50 ? "average" : "poor";
}

export interface AgentSummary {
  harnessId: string;
  label: string;
  sessionCount: number;
  costUsd: number;
  health: HealthScoreResult;
}

type FindingSeverity = "high" | "medium" | "low";
export type Finding = { severity: FindingSeverity } & (
  | { kind: "tool-errors"; toolName: string; errorCount: number; callCount: number }
  | { kind: "mcp-slow"; server: string; p95Ms: number; callCount: number }
  | { kind: "subagent-heavy"; title: string; subagentCount: number; sharePercent: number }
  | { kind: "low-cache"; label: string; cacheHitPercent: number }
  | { kind: "repeated-calls"; count: number; total: number }
  | { kind: "cache-breaks"; count: number; extraCostUsd: number }
);

const SEVERITY_ORDER: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

/** Below this total, lost caches are noise next to ordinary spend. */
const CACHE_BREAK_FINDING_MIN_USD = 0.5;

/** Usage, score and findings of one agent; null when none of its sessions made a model call. */
export function summarizeAgent({ sessions, tools }: AgentObservabilityDetail): { agent: AgentSummary; findings: Finding[]; lastActivityAt: number } | null {
  const first = sessions[0];
  if (!first) return null;
  return {
    agent: {
      harnessId: first.harnessId,
      label: first.harnessLabel,
      sessionCount: sessions.length,
      costUsd: sessions.reduce((sum, row) => sum + row.estimatedCostUsd + row.subagentCostUsd, 0),
      health: computeHealthScore(sessions),
    },
    findings: buildFindings(sessions, tools),
    lastActivityAt: Math.max(...sessions.map((row) => row.lastActivityAt)),
  };
}

function buildFindings(sessions: readonly ObservabilitySessionRow[], tools: readonly ObservabilityToolStat[]): Finding[] {
  const findings: Finding[] = [];
  const cacheBreaks = sessions.flatMap((row) => row.cacheBreaks);
  const cacheBreakExtraUsd = cacheBreaks.reduce((sum, entry) => sum + entry.extraCostUsd, 0);
  if (cacheBreakExtraUsd >= CACHE_BREAK_FINDING_MIN_USD) {
    findings.push({
      severity: cacheBreakExtraUsd >= 20 ? "high" : cacheBreakExtraUsd >= 5 ? "medium" : "low",
      kind: "cache-breaks",
      count: cacheBreaks.length,
      extraCostUsd: cacheBreakExtraUsd,
    });
  }
  const mcpServers = new Map<string, { callCount: number; slowestP95Ms: number }>();
  for (const { mcpServer, callCount, p95DurationMs } of tools) {
    if (!mcpServer) continue;
    const server = mcpServers.get(mcpServer) ?? { callCount: 0, slowestP95Ms: 0 };
    mcpServers.set(mcpServer, { callCount: server.callCount + callCount, slowestP95Ms: Math.max(server.slowestP95Ms, p95DurationMs ?? 0) });
  }
  for (const tool of tools) {
    if (tool.callCount < 20) continue;
    const rate = tool.errorCount / tool.callCount;
    if (rate < 0.1) continue;
    findings.push({
      severity: rate >= 0.25 ? "high" : "medium",
      kind: "tool-errors",
      toolName: tool.name,
      errorCount: tool.errorCount,
      callCount: tool.callCount,
    });
  }
  for (const [server, { callCount, slowestP95Ms }] of mcpServers) {
    if (callCount < 10 || slowestP95Ms < 5_000) continue;
    findings.push({ severity: "low", kind: "mcp-slow", server, p95Ms: slowestP95Ms, callCount });
  }
  const promptTokens = sessions.reduce((sum, row) => sum + row.promptTokens, 0);
  const modelCalls = sessions.reduce((sum, row) => sum + row.callCount, 0);
  if (sessions.some((row) => row.steadyCacheHitPercent !== null) && promptTokens > 0 && modelCalls >= 50) {
    const cacheHitPercent = Math.round((sessions.reduce((sum, row) => sum + row.cachedPromptTokens, 0) / promptTokens) * 100);
    if (cacheHitPercent < 60) findings.push({ severity: "medium", kind: "low-cache", label: sessions[0]!.harnessLabel, cacheHitPercent });
  }
  // Same qualification as the health score.
  const qualified = sessions.filter((row) => row.turnCount >= HEALTH_MIN_TURNS);
  const repeatedSessions = qualified.filter((row) => judgeSessionDimension(row, "redundancy") === "problem");
  if (repeatedSessions.length > 0) {
    findings.push({
      severity: repeatedSessions.length / qualified.length >= 0.2 ? "medium" : "low",
      kind: "repeated-calls",
      count: repeatedSessions.length,
      total: qualified.length,
    });
  }
  const heavySubagent = [...sessions]
    .filter((row) => row.subagentCount >= 20)
    .map((row) => ({
      row,
      share: row.subagentCostUsd / Math.max(0.0001, row.estimatedCostUsd + row.subagentCostUsd),
    }))
    .filter(({ share }) => share >= 0.5)
    .sort((a, b) => b.row.subagentCostUsd - a.row.subagentCostUsd)[0];
  if (heavySubagent) {
    findings.push({
      severity: "low",
      kind: "subagent-heavy",
      title: heavySubagent.row.title,
      subagentCount: heavySubagent.row.subagentCount,
      sharePercent: Math.round(heavySubagent.share * 100),
    });
  }
  return findings
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, 5);
}
