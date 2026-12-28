import { describe, expect, it } from "vitest";
import { computeHealthScore, summarizeAgent } from "./agent-observability-report";
import type { ObservabilitySessionRow } from "./types";

function row(overrides: Partial<ObservabilitySessionRow>): ObservabilitySessionRow {
  return {
    sessionKey: "s",
    harnessId: "claude-code",
    harnessLabel: "Claude Code",
    title: "Session",
    lastActivityAt: 1_000,
    callCount: 10,
    steadyCacheHitPercent: 90,
    promptTokens: 100,
    cachedPromptTokens: 90,
    cacheBreaks: [],
    estimatedCostUsd: 1,
    turnCount: 5,
    errorTurnCount: 0,
    interruptedTurnCount: 0,
    toolCallCount: 20,
    toolErrorCount: 0,
    repeatedToolCallCount: 0,
    subagentCount: 0,
    subagentCostUsd: 0,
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

  it("drops dimensions the source cannot measure and renormalizes the remaining weights", () => {
    const sessions = [
      ...rows(5, { steadyCacheHitPercent: null }),
      ...rows(5, { steadyCacheHitPercent: null, errorTurnCount: 3 }).map((item, index) => ({ ...item, sessionKey: `bad${index}` })),
    ];
    const result = computeHealthScore(sessions);
    const cache = result.dimensions.find((dimension) => dimension.key === "cache")!;
    const stability = result.dimensions.find((dimension) => dimension.key === "stability")!;
    expect(cache.score).toBeNull();
    expect(stability.score).toBe(50);
    expect(stability.problem).toBe(5);
    // Stability carries 30 of the 55 remaining weight points.
    expect(stability.pointsLost).toBe(27.3);
    expect(result.score).toBe(73);
  });
});

describe("summarizeAgent", () => {
  it("adds up usage and names what stands out", () => {
    const sessions = [
      row({ sessionKey: "a", estimatedCostUsd: 2, subagentCostUsd: 1, subagentCount: 2, lastActivityAt: 3_000 }),
      row({ sessionKey: "b", estimatedCostUsd: 4, callCount: 60, cachedPromptTokens: 0 }),
    ];
    const tools = [
      { name: "Read", mcpServer: null, callCount: 30, errorCount: 9, p95DurationMs: 40 },
      { name: "mcp__docs__search", mcpServer: "docs", callCount: 6, errorCount: 0, p95DurationMs: 9_000 },
      { name: "mcp__docs__open", mcpServer: "docs", callCount: 5, errorCount: 0, p95DurationMs: null },
    ];
    expect(summarizeAgent({ sessions, tools })).toMatchObject({
      agent: { harnessId: "claude-code", label: "Claude Code", sessionCount: 2, costUsd: 7, health: { score: 100 } },
      lastActivityAt: 3_000,
      findings: [
        { kind: "tool-errors", severity: "high", toolName: "Read" },
        { kind: "low-cache", cacheHitPercent: 45 },
        { kind: "mcp-slow", server: "docs", p95Ms: 9_000, callCount: 11 },
      ],
    });
    expect(summarizeAgent({ sessions: [], tools: [] })).toBeNull();
  });
});
