import type {
  AgentObservabilityDetail,
  ObservabilityCacheBreak,
  ObservabilitySessionRow,
  ObservabilityToolStat,
  SessionSource,
} from "./types";

/**
 * Browser-safe projection of the Agent Observability page. Every section derives from the same
 * filtered session rows so totals agree across KPIs, tables and charts.
 */

export const HEALTH_RULE_VERSION = "v1";
/** Sessions with fewer turns say too little about how an agent runs. */
export const HEALTH_MIN_TURNS = 3;
/** How many of its latest qualifying sessions each recently used agent is judged on. */
export const HEALTH_SAMPLE_SESSIONS = 10;
export const NEAR_WINDOW_FILL_PERCENT = 80;

export type HealthDimensionKey = "stability" | "context" | "redundancy" | "cache";
export type HealthVerdict = "good" | "tolerable" | "problem";

export const HEALTH_DIMENSIONS: ReadonlyArray<{ key: HealthDimensionKey; weight: number }> = [
  { key: "stability", weight: 30 },
  { key: "context", weight: 25 },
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
    case "context":
      if (row.compactionCount >= 2 || row.peakFillPercent > 85) return "problem";
      return row.peakFillPercent < 60 ? "good" : "tolerable";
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
  problemSessionKeys: string[];
}

export interface HealthScoreResult {
  qualifiedSessionCount: number;
  /** Null when no qualifying session could be judged on any dimension. */
  score: number | null;
  dimensions: HealthDimensionResult[];
  supportedDimensionCount: number;
}

export function computeHealthScore(rows: readonly ObservabilitySessionRow[]): HealthScoreResult {
  const qualified = rows.filter((row) => row.turnCount >= HEALTH_MIN_TURNS);
  const dimensions = HEALTH_DIMENSIONS.map(({ key, weight }): HealthDimensionResult => {
    let good = 0;
    let tolerable = 0;
    let problem = 0;
    const problemSessionKeys: string[] = [];
    for (const row of qualified) {
      const verdict = judgeSessionDimension(row, key);
      if (verdict === "good") good += 1;
      else if (verdict === "tolerable") tolerable += 1;
      else if (verdict === "problem") {
        problem += 1;
        problemSessionKeys.push(row.sessionKey);
      }
    }
    const judged = good + tolerable + problem;
    const score = judged > 0 ? Math.round(((good + tolerable / 2) / judged) * 100) : null;
    return { key, weight, good, tolerable, problem, score, pointsLost: null, problemSessionKeys };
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
    supportedDimensionCount: supported.length,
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
  iconSource: SessionSource;
  sessionCount: number;
  callCount: number;
  costUsd: number;
  subagentCostUsd: number;
  subagentCount: number;
  /** Null when no session of this agent reports cache reads. */
  cacheHitPercent: number | null;
  baselineP50: number;
  growthP50: number;
  peakFillP90: number;
  nearWindowCount: number;
  compactionsPerSession: number;
  turnCount: number;
  errorTurnCount: number;
  hasToolData: boolean;
  hasToolDurations: boolean;
  cacheBreakCount: number;
  cacheBreakExtraUsd: number;
  health: HealthScoreResult;
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
}

function summarizeAgent(
  harnessId: string,
  rows: readonly ObservabilitySessionRow[],
  tools: readonly ObservabilityToolStat[],
): AgentSummary {
  const first = rows[0]!;
  let promptTokens = 0;
  let cachedPromptTokens = 0;
  let reportsCache = false;
  for (const row of rows) {
    promptTokens += row.promptTokens;
    cachedPromptTokens += row.cachedPromptTokens;
    if (row.steadyCacheHitPercent !== null) reportsCache = true;
  }
  const scopedTools = tools.filter((tool) => tool.scope === harnessId);
  return {
    harnessId,
    label: first.harnessLabel,
    iconSource: first.iconSource,
    sessionCount: rows.length,
    callCount: rows.reduce((sum, row) => sum + row.callCount, 0),
    costUsd: rows.reduce((sum, row) => sum + row.estimatedCostUsd + row.subagentCostUsd, 0),
    subagentCostUsd: rows.reduce((sum, row) => sum + row.subagentCostUsd, 0),
    subagentCount: rows.reduce((sum, row) => sum + row.subagentCount, 0),
    cacheHitPercent: reportsCache && promptTokens > 0 ? Math.round((cachedPromptTokens / promptTokens) * 100) : null,
    baselineP50: quantile(rows.map((row) => row.baselinePromptTokens), 0.5),
    growthP50: quantile(rows.map((row) => row.medianGrowthTokens), 0.5),
    peakFillP90: quantile(rows.map((row) => row.peakFillPercent), 0.9),
    nearWindowCount: rows.filter((row) => row.peakFillPercent >= NEAR_WINDOW_FILL_PERCENT).length,
    compactionsPerSession: rows.reduce((sum, row) => sum + row.compactionCount, 0) / rows.length,
    turnCount: rows.reduce((sum, row) => sum + row.turnCount, 0),
    errorTurnCount: rows.reduce((sum, row) => sum + row.errorTurnCount, 0),
    hasToolData: scopedTools.length > 0,
    hasToolDurations: scopedTools.some((tool) => tool.timedCallCount > 0),
    cacheBreakCount: rows.reduce((sum, row) => sum + row.cacheBreaks.length, 0),
    cacheBreakExtraUsd: rows.reduce(
      (sum, row) => sum + row.cacheBreaks.reduce((inner, entry) => inner + entry.extraCostUsd, 0),
      0,
    ),
    health: computeHealthScore(rows),
  };
}

export interface McpServerSummary {
  server: string;
  toolCount: number;
  callCount: number;
  errorCount: number;
  /** Slowest per-tool P95 on this server; null when no call was timed. */
  slowestP95Ms: number | null;
}

export type FindingSeverity = "high" | "medium" | "low";
export type FindingAction =
  | { kind: "filter-near-window" }
  | { kind: "show-tools"; tab: "tools" | "mcp" }
  | { kind: "open-session"; sessionKey: string }
  | { kind: "show-cache-breaks" }
  /** harnessId null means every agent in the current scope. */
  | { kind: "filter-dimension"; harnessId: string | null; dimension: HealthDimensionKey };

export type Finding =
  | { id: string; severity: FindingSeverity; kind: "near-window"; count: number; total: number; action: FindingAction }
  | { id: string; severity: FindingSeverity; kind: "tool-errors"; toolName: string; errorCount: number; callCount: number; action: FindingAction }
  | { id: string; severity: FindingSeverity; kind: "mcp-slow"; server: string; p95Ms: number; callCount: number; action: FindingAction }
  | { id: string; severity: FindingSeverity; kind: "subagent-heavy"; title: string; subagentCount: number; sharePercent: number; action: FindingAction }
  | { id: string; severity: FindingSeverity; kind: "low-cache"; label: string; cacheHitPercent: number; action: FindingAction }
  | { id: string; severity: FindingSeverity; kind: "repeated-calls"; count: number; total: number; action: FindingAction }
  | { id: string; severity: FindingSeverity; kind: "cache-breaks"; count: number; extraCostUsd: number; action: FindingAction };

const SEVERITY_ORDER: Record<FindingSeverity, number> = { high: 0, medium: 1, low: 2 };

export interface AttributionRow {
  key: string;
  label: string;
  costUsd: number;
}

export interface ReportCacheBreak extends ObservabilityCacheBreak {
  sessionKey: string;
  sessionTitle: string;
  harnessId: string;
  harnessLabel: string;
}

/** Below this total, lost caches are noise next to ordinary spend. */
const CACHE_BREAK_FINDING_MIN_USD = 0.5;

export interface ObservabilityReport {
  sessions: ObservabilitySessionRow[];
  tools: ObservabilityToolStat[];
  agents: AgentSummary[];
  totals: {
    sessionCount: number;
    subagentCount: number;
    callCount: number;
    costUsd: number;
    subagentCostUsd: number;
    cacheHitPercent: number | null;
    turnCount: number;
    errorTurnCount: number;
    nearWindowCount: number;
    compactionsPerSession: number;
  };
  health: HealthScoreResult;
  /** Session counts per peak-fill bucket (<20, 20–40, 40–60, 60–80, ≥80), split by agent id. */
  pressure: Array<{ from: number; to: number; byAgent: Map<string, number>; total: number }>;
  attribution: { model: AttributionRow[]; project: AttributionRow[]; agent: AttributionRow[] };
  mcpServers: McpServerSummary[];
  /** Most expensive first. */
  cacheBreaks: ReportCacheBreak[];
  findings: Finding[];
}

function projectLabel(projectPath: string): string {
  const normalized = projectPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || normalized;
}

function sortAttribution(map: Map<string, AttributionRow>): AttributionRow[] {
  return [...map.values()].filter((row) => row.costUsd > 0).sort((a, b) => b.costUsd - a.costUsd);
}

export function buildObservabilityReport(
  detail: AgentObservabilityDetail,
  harnessFilter: string,
): ObservabilityReport {
  const sessions = harnessFilter === "all"
    ? detail.sessions
    : detail.sessions.filter((row) => row.harnessId === harnessFilter);
  const tools = detail.tools.filter((tool) => tool.scope === harnessFilter);

  const rowsByAgent = new Map<string, ObservabilitySessionRow[]>();
  for (const row of sessions) {
    const list = rowsByAgent.get(row.harnessId);
    if (list) list.push(row);
    else rowsByAgent.set(row.harnessId, [row]);
  }
  const agents = [...rowsByAgent.entries()]
    .map(([harnessId, rows]) => summarizeAgent(harnessId, rows, detail.tools))
    .sort((a, b) => b.callCount - a.callCount);

  let promptTokens = 0;
  let cachedPromptTokens = 0;
  for (const row of sessions) {
    promptTokens += row.promptTokens;
    cachedPromptTokens += row.cachedPromptTokens;
  }
  const reportsCache = agents.some((agent) => agent.cacheHitPercent !== null);
  const totals = {
    sessionCount: sessions.length,
    subagentCount: agents.reduce((sum, agent) => sum + agent.subagentCount, 0),
    callCount: agents.reduce((sum, agent) => sum + agent.callCount, 0),
    costUsd: agents.reduce((sum, agent) => sum + agent.costUsd, 0),
    subagentCostUsd: agents.reduce((sum, agent) => sum + agent.subagentCostUsd, 0),
    cacheHitPercent: reportsCache && promptTokens > 0 ? Math.round((cachedPromptTokens / promptTokens) * 100) : null,
    turnCount: agents.reduce((sum, agent) => sum + agent.turnCount, 0),
    errorTurnCount: agents.reduce((sum, agent) => sum + agent.errorTurnCount, 0),
    nearWindowCount: agents.reduce((sum, agent) => sum + agent.nearWindowCount, 0),
    compactionsPerSession: sessions.length > 0
      ? sessions.reduce((sum, row) => sum + row.compactionCount, 0) / sessions.length
      : 0,
  };

  const pressure = [0, 20, 40, 60, 80].map((from) => ({
    from,
    to: from === 80 ? 101 : from + 20,
    byAgent: new Map<string, number>(),
    total: 0,
  }));
  for (const row of sessions) {
    const bucket = pressure[Math.min(4, Math.floor(row.peakFillPercent / 20))]!;
    bucket.byAgent.set(row.harnessId, (bucket.byAgent.get(row.harnessId) ?? 0) + 1);
    bucket.total += 1;
  }

  const byModel = new Map<string, AttributionRow>();
  const byProject = new Map<string, AttributionRow>();
  const byAgent = new Map<string, AttributionRow>();
  for (const row of sessions) {
    for (const { model, costUsd } of row.costByModel) {
      const entry = byModel.get(model) ?? { key: model, label: model, costUsd: 0 };
      entry.costUsd += costUsd;
      byModel.set(model, entry);
    }
    const sessionCost = row.estimatedCostUsd + row.subagentCostUsd;
    const project = byProject.get(row.projectPath) ?? { key: row.projectPath, label: projectLabel(row.projectPath), costUsd: 0 };
    project.costUsd += sessionCost;
    byProject.set(row.projectPath, project);
    const agent = byAgent.get(row.harnessId) ?? { key: row.harnessId, label: row.harnessLabel, costUsd: 0 };
    agent.costUsd += sessionCost;
    byAgent.set(row.harnessId, agent);
  }

  const mcpByServer = new Map<string, McpServerSummary>();
  for (const tool of tools) {
    if (!tool.mcpServer) continue;
    const entry = mcpByServer.get(tool.mcpServer)
      ?? { server: tool.mcpServer, toolCount: 0, callCount: 0, errorCount: 0, slowestP95Ms: null };
    entry.toolCount += 1;
    entry.callCount += tool.callCount;
    entry.errorCount += tool.errorCount;
    if (tool.p95DurationMs !== null) entry.slowestP95Ms = Math.max(entry.slowestP95Ms ?? 0, tool.p95DurationMs);
    mcpByServer.set(tool.mcpServer, entry);
  }
  const mcpServers = [...mcpByServer.values()].sort((a, b) => b.callCount - a.callCount);

  const cacheBreaks = sessions
    .flatMap((row) => row.cacheBreaks.map((entry): ReportCacheBreak => ({
      ...entry,
      sessionKey: row.sessionKey,
      sessionTitle: row.title,
      harnessId: row.harnessId,
      harnessLabel: row.harnessLabel,
    })))
    .sort((a, b) => b.extraCostUsd - a.extraCostUsd);

  const health = computeHealthScore(sessions);
  return {
    sessions,
    tools,
    agents,
    totals,
    health,
    pressure,
    attribution: { model: sortAttribution(byModel), project: sortAttribution(byProject), agent: sortAttribution(byAgent) },
    mcpServers,
    cacheBreaks,
    findings: buildFindings(sessions, tools, mcpServers, agents, totals, cacheBreaks),
  };
}

function buildFindings(
  sessions: readonly ObservabilitySessionRow[],
  tools: readonly ObservabilityToolStat[],
  mcpServers: readonly McpServerSummary[],
  agents: readonly AgentSummary[],
  totals: ObservabilityReport["totals"],
  cacheBreaks: readonly ReportCacheBreak[],
): Finding[] {
  const findings: Finding[] = [];
  const cacheBreakExtraUsd = cacheBreaks.reduce((sum, entry) => sum + entry.extraCostUsd, 0);
  if (cacheBreakExtraUsd >= CACHE_BREAK_FINDING_MIN_USD) {
    findings.push({
      id: "cache-breaks",
      severity: cacheBreakExtraUsd >= 20 ? "high" : cacheBreakExtraUsd >= 5 ? "medium" : "low",
      kind: "cache-breaks",
      count: cacheBreaks.length,
      extraCostUsd: cacheBreakExtraUsd,
      action: { kind: "show-cache-breaks" },
    });
  }
  if (totals.nearWindowCount > 0) {
    const share = totals.nearWindowCount / Math.max(1, totals.sessionCount);
    findings.push({
      id: "near-window",
      severity: share >= 0.2 ? "medium" : "low",
      kind: "near-window",
      count: totals.nearWindowCount,
      total: totals.sessionCount,
      action: { kind: "filter-near-window" },
    });
  }
  for (const tool of tools) {
    if (tool.callCount < 20) continue;
    const rate = tool.errorCount / tool.callCount;
    if (rate < 0.1) continue;
    findings.push({
      id: `tool-errors:${tool.name}`,
      severity: rate >= 0.25 ? "high" : "medium",
      kind: "tool-errors",
      toolName: tool.name,
      errorCount: tool.errorCount,
      callCount: tool.callCount,
      action: { kind: "show-tools", tab: tool.mcpServer ? "mcp" : "tools" },
    });
  }
  for (const server of mcpServers) {
    if (server.callCount < 10 || server.slowestP95Ms === null || server.slowestP95Ms < 5_000) continue;
    findings.push({
      id: `mcp-slow:${server.server}`,
      severity: "low",
      kind: "mcp-slow",
      server: server.server,
      p95Ms: server.slowestP95Ms,
      callCount: server.callCount,
      action: { kind: "show-tools", tab: "mcp" },
    });
  }
  for (const agent of agents) {
    if (agent.cacheHitPercent === null || agent.callCount < 50 || agent.cacheHitPercent >= 60) continue;
    findings.push({
      id: `low-cache:${agent.harnessId}`,
      severity: "medium",
      kind: "low-cache",
      label: agent.label,
      cacheHitPercent: agent.cacheHitPercent,
      action: { kind: "filter-dimension", harnessId: agent.harnessId, dimension: "cache" },
    });
  }
  // Same qualification as the health score, so the linked table filter shows exactly these sessions.
  const qualified = sessions.filter((row) => row.turnCount >= HEALTH_MIN_TURNS);
  const repeatedSessions = qualified.filter((row) => judgeSessionDimension(row, "redundancy") === "problem");
  if (repeatedSessions.length > 0) {
    findings.push({
      id: "repeated-calls",
      severity: repeatedSessions.length / qualified.length >= 0.2 ? "medium" : "low",
      kind: "repeated-calls",
      count: repeatedSessions.length,
      total: qualified.length,
      action: { kind: "filter-dimension", harnessId: null, dimension: "redundancy" },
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
      id: `subagent-heavy:${heavySubagent.row.sessionKey}`,
      severity: "low",
      kind: "subagent-heavy",
      title: heavySubagent.row.title,
      subagentCount: heavySubagent.row.subagentCount,
      sharePercent: Math.round(heavySubagent.share * 100),
      action: { kind: "open-session", sessionKey: heavySubagent.row.sessionKey },
    });
  }
  return findings
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, 5);
}
