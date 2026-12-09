// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionStats } from "../../../../core/types";
import { AgentObservabilityPage } from "./agent-observability-page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

describe("AgentObservabilityPage", () => {
  it("renders side-by-side Agent scorecards, replay tuning curves, expandable squarified context treemaps, and tool/subagent radar", async () => {
    const sampleStats: SessionStats = {
      total: {
        sessionCount: 8,
        messageCount: 96,
        inputTokens: 1_200_000,
        outputTokens: 320_000,
        cachedInputTokens: 9_800_000,
        cacheCreationInputTokens: 600_000,
        reasoningOutputTokens: 0,
        totalTokens: 11_920_000,
      },
      bySource: [],
      byModel: [
        {
          model: "claude-opus-5-5",
          sessionCount: 5,
          callCount: 80,
          inputTokens: 800_000,
          outputTokens: 200_000,
          cachedInputTokens: 8_000_000,
          cacheCreationInputTokens: 500_000,
          reasoningOutputTokens: 0,
          totalTokens: 9_500_000,
          estimatedCostUsd: 18.4,
          cacheSavingsUsd: 31.2,
          toolCallCount: 240,
          cleanTurnCount: 76,
          evaluatedTurnCount: 80,
          avgTurnDurationMs: 12_000,
        },
      ],
      byHarness: [
        {
          harnessId: "claude-code",
          label: "Claude Code",
          iconSource: "claude-cli",
          sessionCount: 5,
          callCount: 80,
          topModels: ["claude-opus-5-5"],
          windowTokens: 200_000,
          baselineTokens: 38_000,
          medianPromptTokens: 92_000,
          p90PromptTokens: 162_000,
          peakPromptTokens: 178_000,
          peakFillPercent: 89,
          medianGrowthTokens: 5_200,
          compactionCount: 2,
          cacheHitPercent: 88,
          cleanTurnPercent: 95,
          pauseProfile: {
            quickUnder5mPercent: 64,
            pause5mTo1hPercent: 26,
            awayOver1hPercent: 10,
          },
          score: 84,
          subScores: [
            { key: "cache", points: 34, maxPoints: 35 },
            { key: "lean", points: 17, maxPoints: 25 },
            { key: "pace", points: 14, maxPoints: 20 },
            { key: "reliable", points: 19, maxPoints: 20 },
          ],
          tags: [
            { key: "cache-friendly", tone: "good", value: 88 },
            { key: "heavy-baseline", tone: "warn", value: 38_000 },
          ],
          compactionTune: {
            currentThresholdTokens: 200_000,
            recommendedThresholdTokens: 120_000,
            windowTokens: 200_000,
            estimatedSavingsPercent: 16,
            estimatedSavingsUsd: 2.95,
            currentCompactions: 1,
            recommendedCompactions: 3,
            configSnippet: "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60",
            curve: [
              { thresholdTokens: 100_000, estimatedCostUsd: 16.1, compactions: 4 },
              { thresholdTokens: 120_000, estimatedCostUsd: 15.45, compactions: 3 },
              { thresholdTokens: 160_000, estimatedCostUsd: 16.9, compactions: 2 },
              { thresholdTokens: 200_000, estimatedCostUsd: 18.4, compactions: 1 },
            ],
          },
          cacheTtlTune: {
            recommendedTtl: "1h",
            cost5mUsd: 11.2,
            cost1hUsd: 8.6,
            estimatedSavingsUsd: 2.6,
            estimatedSavingsPercent: 23,
          },
          estimatedCostUsd: 18.4,
          cacheSavingsUsd: 31.2,
        },
        {
          harnessId: "codex",
          label: "Codex",
          iconSource: "codex-cli",
          sessionCount: 3,
          callCount: 30,
          topModels: ["gpt-5.4"],
          windowTokens: 272_000,
          baselineTokens: 11_000,
          medianPromptTokens: 48_000,
          p90PromptTokens: 86_000,
          peakPromptTokens: 102_000,
          peakFillPercent: 38,
          medianGrowthTokens: 2_800,
          compactionCount: 0,
          cacheHitPercent: 91,
          cleanTurnPercent: 97,
          pauseProfile: null,
          score: 94,
          subScores: [
            { key: "cache", points: 35, maxPoints: 35 },
            { key: "lean", points: 24, maxPoints: 25 },
            { key: "pace", points: 17, maxPoints: 20 },
            { key: "reliable", points: 18, maxPoints: 20 },
          ],
          tags: [{ key: "lean-start", tone: "good", value: 11_000 }],
          compactionTune: null,
          cacheTtlTune: null,
          estimatedCostUsd: 4.2,
          cacheSavingsUsd: 9.8,
        },
      ],
      observability: {
        sessions: [
          {
            sessionKey: "claude:swarm-1",
            rawId: "swarm-1",
            source: "claude-cli",
            harnessId: "claude-code",
            harnessLabel: "Claude Code",
            iconSource: "claude-cli",
            title: "Build full-page Agent observability",
            projectPath: "/workspace/agentrecall",
            lastActivityAt: Date.now() - 60_000,
            primaryModel: "claude-opus-5-5",
            windowTokens: 200_000,
            peakPromptTokens: 178_000,
            latestPromptTokens: 152_000,
            peakFillPercent: 89,
            callCount: 24,
            compactionCount: 2,
            cacheHitPercent: 88,
            estimatedCostUsd: 6.4,
            turnCount: 12,
            errorTurnCount: 2,
            subagentCount: 4,
            subagentTotalTokens: 420_000,
            subagentCostUsd: 1.85,
            points: [38_000, 62_000, 96_000, 148_000, 178_000, 68_000, 112_000, 152_000],
          },
        ],
        tools: [
          {
            name: "Read",
            isMcp: false,
            callCount: 92,
            errorCount: 1,
            errorRatePercent: 1,
            p50DurationMs: 45,
            p95DurationMs: 180,
            estimatedOutputTokens: 164_000,
            harnesses: ["Claude Code", "Codex"],
          },
          {
            name: "mcp__github__get_pull_request",
            isMcp: true,
            callCount: 18,
            errorCount: 2,
            errorRatePercent: 11,
            p50DurationMs: 620,
            p95DurationMs: 1_450,
            estimatedOutputTokens: 48_000,
            harnesses: ["Claude Code"],
          },
        ],
      },
      dailyTokenUsage: [],
      range: { period: "sevenDay", since: 0, until: 1_000 },
      previousTotal: null,
    };

    const onOpenSessionByKey = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <AgentObservabilityPage
          language="zh"
          onOpenSessionByKey={onOpenSessionByKey}
          onFilterSessionsBySource={vi.fn()}
          onFilterSessionsByQuery={vi.fn()}
          loadStats={async () => sampleStats}
          loadSessionContext={async () => [
            {
              turnId: "t1",
              turnIndex: 0,
              occurredAt: "2026-12-09T02:00:00.000Z",
              inputTokens: 4_000,
              cachedInputTokens: 34_000,
              cacheCreationInputTokens: 0,
              outputTokens: 600,
              model: "claude-opus-5-5",
            },
            {
              turnId: "t2",
              turnIndex: 1,
              occurredAt: "2026-12-09T02:03:00.000Z",
              inputTokens: 12_000,
              cachedInputTokens: 140_000,
              cacheCreationInputTokens: 0,
              outputTokens: 900,
              model: "claude-opus-5-5",
            },
          ]}
          loadSessionTrajectory={async () => []}
          loadSessionContextComponents={async () => ({
            status: "ok",
            source: "claude-cli",
            format: "claude",
            components: [
              { kind: "system_instructions", title: "System", fidelity: "full", text: "S".repeat(5_000) },
              { kind: "developer_instructions", title: "CLAUDE.md", fidelity: "full", text: "C".repeat(4_000) },
              { kind: "tool_inventory", title: "Tools", fidelity: "listing", items: ["Read", "Bash", "mcp__github__get_pull_request"] },
            ],
          })}
        />,
      );
    });

    // Side-by-side scorecards & Tuned-for-You replay curves
    expect(host.textContent).toContain("Agent 观测");
    expect(host.textContent).toContain("为你定制 · 基于真实历史会话的反事实回放调优");
    expect(host.textContent).toContain("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60");
    expect(host.querySelectorAll(".obs-agent-card")).toHaveLength(2);
    expect(host.textContent).toContain("Claude Code");
    expect(host.textContent).toContain("Codex");

    // Click the session row to expand the inline Squarified Context Treemap & Block Grid explorer
    const sessRow = host.querySelector<HTMLButtonElement>(".obs-sess-row");
    expect(sessRow).not.toBeNull();
    await act(async () => sessRow?.click());

    expect(host.querySelector(".obs-inspector-card")).not.toBeNull();
    expect(host.querySelectorAll(".obs-treemap-tile").length).toBeGreaterThan(2);

    // Switch to 100-cell Block Grid inside the inline explorer
    const gridBtn = [...host.querySelectorAll<HTMLButtonElement>(".obs-look-btn")]
      .find((btn) => btn.textContent?.includes("百格图"));
    expect(gridBtn).toBeDefined();
    await act(async () => gridBtn?.click());
    expect(host.querySelectorAll(".obs-waffle-cell")).toHaveLength(100);

    // Open full trajectory modal from inline explorer
    const openModalBtn = host.querySelector<HTMLButtonElement>(".obs-open-modal-btn");
    await act(async () => openModalBtn?.click());
    expect(onOpenSessionByKey).toHaveBeenCalledWith("claude:swarm-1");

    // Switch to Tools, MCP & Subagent Swarms tab
    const toolsTab = [...host.querySelectorAll<HTMLButtonElement>(".obs-subtab")]
      .find((btn) => btn.textContent?.includes("工具 / MCP 剖析与多子代理雷达"));
    expect(toolsTab).toBeDefined();
    await act(async () => toolsTab?.click());

    expect(host.textContent).toContain("派发 4 个子 Agent");
    expect(host.textContent).toContain("mcp__github__get_pull_request");
    expect(host.textContent).toContain("~164K");
  });
});
