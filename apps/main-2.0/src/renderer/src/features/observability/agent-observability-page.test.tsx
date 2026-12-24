// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ObservabilityCacheBreak, ObservabilitySessionRow, SessionStats, SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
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

function sessionRow(overrides: Partial<ObservabilitySessionRow>): ObservabilitySessionRow {
  return {
    sessionKey: "claude:s1",
    rawId: "s1",
    source: "claude-cli",
    harnessId: "claude-code",
    harnessLabel: "Claude Code",
    iconSource: "claude-cli",
    title: "Session",
    projectPath: "/workspace/agentrecall",
    lastActivityAt: Date.now() - 60_000,
    primaryModel: "claude-opus-5-5",
    windowTokens: 200_000,
    baselinePromptTokens: 20_000,
    medianGrowthTokens: 3_000,
    peakPromptTokens: 60_000,
    latestPromptTokens: 50_000,
    peakFillPercent: 30,
    callCount: 10,
    compactionCount: 0,
    steadyCacheHitPercent: 90,
    promptTokens: 100_000,
    cachedPromptTokens: 90_000,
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
    points: [20_000, 60_000],
    ...overrides,
  };
}

function statsWith(sessions: ObservabilitySessionRow[], period: SessionStatsPeriod = "sevenDay"): SessionStats {
  return {
    total: {
      sessionCount: sessions.length,
      messageCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    bySource: [],
    observability: { sessions, tools: [], callLimitReached: false },
    dailyTokenUsage: [],
    range: { period, since: 0, until: 1_000 },
    previousTotal: null,
  };
}

const sampleSessions = [
  sessionRow({ sessionKey: "claude:hot", title: "Hot claude session", peakFillPercent: 92, estimatedCostUsd: 3 }),
  sessionRow({ sessionKey: "claude:calm", title: "Calm claude session", estimatedCostUsd: 2 }),
  sessionRow({
    sessionKey: "codex:one",
    source: "codex-cli",
    harnessId: "codex",
    harnessLabel: "Codex",
    iconSource: "codex-cli",
    title: "Codex session",
    peakFillPercent: 20,
    primaryModel: "gpt-5",
    costByModel: [{ model: "gpt-5", costUsd: 5 }],
    estimatedCostUsd: 5,
    steadyCacheHitPercent: null,
    cachedPromptTokens: 0,
  }),
];

async function renderPage(
  loadStats: (period: SessionStatsPeriod) => Promise<SessionStats>,
  onOpenSessionByKey = vi.fn(),
  loadSessionTurns: (sessionKey: string) => Promise<SessionTurnSummary[]> = async () => [],
) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <AgentObservabilityPage language="zh" onOpenSessionByKey={onOpenSessionByKey} loadStats={loadStats} loadSessionTurns={loadSessionTurns} />,
    );
  });
  return host;
}

function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes(text));
  if (!button) throw new Error(`No button containing "${text}"`);
  return button;
}

function sessionTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".obs-session-title")].map((node) => node.textContent ?? "");
}

describe("AgentObservabilityPage", () => {
  it("scopes every section to the selected agent and links findings to the session table", async () => {
    const onOpenSessionByKey = vi.fn();
    const page = await renderPage(async () => statsWith(sampleSessions), onOpenSessionByKey);

    expect(page.textContent).toContain("3 个主会话");
    expect(page.textContent).toContain("$10.00");
    expect(sessionTitles(page)).toEqual(["Hot claude session", "Calm claude session", "Codex session"]);

    const agentTab = (label: string) => buttonWithText(page.querySelector(".obs-agent-tabs")!, label);
    await act(async () => agentTab("Codex").click());
    expect(page.textContent).toContain("1 个主会话");
    expect(page.textContent).toContain("$5.00");
    expect(sessionTitles(page)).toEqual(["Codex session"]);

    await act(async () => agentTab("全部 Agent").click());
    await act(async () => buttonWithText(page.querySelector(".obs-findings")!, "查看会话").click());
    expect(sessionTitles(page)).toEqual(["Hot claude session"]);

    await act(async () => buttonWithText(page, "峰值 ≥80%").click());
    expect(sessionTitles(page)).toHaveLength(3);

    await act(async () => page.querySelector<HTMLButtonElement>(".obs-session-title")!.click());
    expect(onOpenSessionByKey).toHaveBeenCalledWith("claude:hot");
  });

  it("places lost caches in the turns where they happened and opens the session at that turn", async () => {
    const at = (minute: number) => Date.parse("2026-12-11T09:00:00Z") + minute * 60_000;
    const lostCache = (minute: number, extraCostUsd: number): ObservabilityCacheBreak => ({
      callIndex: minute,
      occurredAtMs: at(minute),
      gapMs: 10 * 60_000,
      cause: "idle-expired",
      model: "claude-opus-5-5",
      previousModel: "claude-opus-5-5",
      promptTokens: 80_000,
      cachedTokens: 0,
      expectedCachedTokens: 80_000,
      costUsd: extraCostUsd + 0.1,
      typicalCostUsd: 0.1,
      extraCostUsd,
    });
    const turn = (turnIndex: number, minute: number, userPreview: string): SessionTurnSummary => ({
      id: `turn-${turnIndex}`,
      turnIndex,
      sourceMessageIndex: turnIndex * 2,
      synthetic: false,
      status: "completed",
      startedAt: new Date(at(minute)).toISOString(),
      endedAt: null,
      userPreview,
      assistantPreview: "",
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
      errorCount: 0,
      toolNames: [],
      messageCount: 2,
      spanCount: 0,
    });
    const turns = [turn(0, 0, "先看看目录"), turn(1, 20, "继续优化演示链路"), turn(2, 40, "跑一下测试")];
    const loadSessionTurns = vi.fn(async () => turns);
    const onOpenSessionByKey = vi.fn();
    const page = await renderPage(
      async () => statsWith([sessionRow({ title: "Costly session", cacheBreaks: [lostCache(25, 2), lostCache(30, 1), lostCache(45, 0.5)] })]),
      onOpenSessionByKey,
      loadSessionTurns,
    );
    const card = page.querySelector<HTMLElement>(".obs-cache-breaks")!;

    await act(async () => buttonWithText(card, "3 次").click());
    expect(loadSessionTurns).toHaveBeenCalledWith("claude:s1");
    const turnRows = [...card.querySelectorAll(".obs-cache-turns li")].map((row) => row.querySelector(".obs-cache-turn-copy > strong")?.textContent);
    expect(turnRows).toEqual(["第 2 轮", "第 3 轮"]);
    expect(card.textContent).toContain("继续优化演示链路");
    expect(card.textContent).toContain("最贵一次：");
    expect(card.textContent).toContain("第 2 轮 · ");

    await act(async () => buttonWithText(card.querySelectorAll<HTMLElement>(".obs-cache-turns li")[1]!, "定位").click());
    expect(onOpenSessionByKey).toHaveBeenLastCalledWith("claude:s1", turns[2]);

    await act(async () => buttonWithText(card, "打开会话").click());
    expect(onOpenSessionByKey).toHaveBeenLastCalledWith("claude:s1", turns[1]);
    expect(loadSessionTurns).toHaveBeenCalledTimes(1);
  });

  it("ignores a slower response from a period the user already left", async () => {
    let resolveSevenDay: (stats: SessionStats) => void = () => undefined;
    const loadStats = vi.fn((period: SessionStatsPeriod) =>
      period === "sevenDay"
        ? new Promise<SessionStats>((resolve) => {
            resolveSevenDay = resolve;
          })
        : Promise.resolve(statsWith([sessionRow({ title: "Today session" })], period)));
    const page = await renderPage(loadStats);

    await act(async () => buttonWithText(page, "今天").click());
    expect(sessionTitles(page)).toEqual(["Today session"]);

    await act(async () => resolveSevenDay(statsWith(sampleSessions)));
    expect(sessionTitles(page)).toEqual(["Today session"]);
  });

  it("shows a retryable error instead of an empty page when loading fails", async () => {
    const loadStats = vi.fn()
      .mockRejectedValueOnce(new Error("database is busy"))
      .mockResolvedValueOnce(statsWith(sampleSessions));
    const page = await renderPage(loadStats);

    expect(page.querySelector("[role=alert]")?.textContent).toContain("database is busy");
    await act(async () => buttonWithText(page, "重试").click());
    expect(page.querySelector("[role=alert]")).toBeNull();
    expect(sessionTitles(page)).toHaveLength(3);
  });
});
