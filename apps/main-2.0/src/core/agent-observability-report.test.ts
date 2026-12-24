import { describe, expect, it } from "vitest";
import { buildObservabilityReport, computeHealthScore } from "./agent-observability-report";
import type { ObservabilitySessionRow } from "./types";

function row(overrides: Partial<ObservabilitySessionRow>): ObservabilitySessionRow {
  return {
    sessionKey: "s",
    rawId: "s",
    source: "claude-cli",
    harnessId: "claude-code",
    harnessLabel: "Claude Code",
    iconSource: "claude-cli",
    title: "Session",
    projectPath: "/work/app",
    lastActivityAt: 1_000,
    primaryModel: "claude-opus-5-5",
    windowTokens: 200_000,
    baselinePromptTokens: 20_000,
    medianGrowthTokens: 2_000,
    peakPromptTokens: 40_000,
    latestPromptTokens: 40_000,
    peakFillPercent: 20,
    callCount: 10,
    compactionCount: 0,
    steadyCacheHitPercent: 90,
    promptTokens: 100,
    cachedPromptTokens: 90,
    cacheBreaks: [],
    estimatedCostUsd: 1,
    costByModel: [{ model: "claude-opus-5-5", costUsd: 1 }],
    turnCount: 5,
    errorTurnCount: 0,
    interruptedTurnCount: 0,
    toolCallCount: 20,
    toolErrorCount: 0,
    repeatedToolCallCount: 0,
    subagentCount: 0,
    subagentTotalTokens: 0,
    subagentCostUsd: 0,
    points: [],
    ...overrides,
  };
}

function rows(count: number, overrides: Partial<ObservabilitySessionRow> = {}): ObservabilitySessionRow[] {
  return Array.from({ length: count }, (_, index) => row({ sessionKey: `s${index}`, ...overrides }));
}

describe("computeHealthScore", () => {
  it("scores any qualifying sessions and ignores sessions that are too short", () => {
    const result = computeHealthScore([...rows(2), row({ sessionKey: "short", turnCount: 2, errorTurnCount: 2 })]);
    expect(result.qualifiedSessionCount).toBe(2);
    expect(result.score).toBe(100);
    expect(result.dimensions.find((dimension) => dimension.key === "stability")?.problem).toBe(0);
    expect(computeHealthScore([row({ turnCount: 2 })]).score).toBeNull();
  });

  it("keeps context pressure and compactions out of health scores", () => {
    expect(computeHealthScore([row({ peakFillPercent: 98, compactionCount: 4 })]).score).toBe(100);
  });

  it("drops dimensions the source cannot measure and renormalizes the remaining weights", () => {
    const sessions = [
      ...rows(5, { steadyCacheHitPercent: null }),
      ...rows(5, { steadyCacheHitPercent: null, errorTurnCount: 3 }).map((item, index) => ({ ...item, sessionKey: `bad${index}` })),
    ];
    const result = computeHealthScore(sessions);
    const cache = result.dimensions.find((dimension) => dimension.key === "cache")!;
    const stability = result.dimensions.find((dimension) => dimension.key === "stability")!;
    expect(cache.score).toBeNull();
    expect(result.supportedDimensionCount).toBe(2);
    expect(stability.score).toBe(50);
    expect(stability.problemSessionKeys).toHaveLength(5);
    // Stability carries 30 of the 55 remaining weight points.
    expect(stability.pointsLost).toBe(27.3);
    expect(result.score).toBe(73);
  });
});

describe("buildObservabilityReport", () => {
  const detail = {
    sessions: [
      row({ sessionKey: "a", peakFillPercent: 95, estimatedCostUsd: 2, subagentCostUsd: 1, subagentCount: 2 }),
      row({ sessionKey: "b", harnessId: "codex", harnessLabel: "Codex", estimatedCostUsd: 4, steadyCacheHitPercent: null, cachedPromptTokens: 0 }),
    ],
    tools: [
      { scope: "all", name: "Read", mcpServer: null, callCount: 30, errorCount: 9, timedCallCount: 30, p50DurationMs: 10, p95DurationMs: 40, estimatedOutputTokens: 0 },
      { scope: "codex", name: "Read", mcpServer: null, callCount: 10, errorCount: 0, timedCallCount: 0, p50DurationMs: null, p95DurationMs: null, estimatedOutputTokens: 0 },
    ],
    callLimitReached: false,
  };

  it("keeps totals, attribution and tool scope consistent with the agent filter", () => {
    const all = buildObservabilityReport(detail, "all");
    expect(all.totals.costUsd).toBe(7);
    expect(all.attribution.agent.reduce((sum, item) => sum + item.costUsd, 0)).toBe(7);
    expect(all.totals.cacheHitPercent).toBe(45);
    expect(all.tools.map((tool) => tool.scope)).toEqual(["all"]);
    expect(all.findings.map((finding) => finding.kind)).toEqual(["tool-errors"]);
    expect(all.totals.nearWindowCount).toBe(1);

    const codex = buildObservabilityReport(detail, "codex");
    expect(codex.totals.sessionCount).toBe(1);
    expect(codex.totals.costUsd).toBe(4);
    expect(codex.totals.cacheHitPercent).toBeNull();
    expect(codex.tools).toEqual([detail.tools[1]]);
    expect(codex.agents[0]?.hasToolDurations).toBe(false);
    expect(codex.findings).toEqual([]);
  });
});
