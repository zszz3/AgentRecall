// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ObservabilitySessionRow, SessionStats, SessionStatsPeriod } from "../../../../core/types";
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

async function renderPage(loadStats: (period: SessionStatsPeriod) => Promise<SessionStats>, onOpenSessionByKey = vi.fn(), onOpenFailedTurn = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<AgentObservabilityPage language="zh" onOpenSessionByKey={onOpenSessionByKey} onOpenFailedTurn={onOpenFailedTurn} loadStats={loadStats} />);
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

    const select = page.querySelector<HTMLSelectElement>(".obs-select")!;
    await act(async () => {
      select.value = "codex";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(page.textContent).toContain("1 个主会话");
    expect(page.textContent).toContain("$5.00");
    const sessions = page.querySelector(".obs-session-table")!.closest("section")!;
    const scroll = vi.spyOn(sessions, "scrollIntoView");
    await act(async () => buttonWithText(page.querySelector("nav")!, "会话明细").click());
    expect(scroll).toHaveBeenCalledOnce();
    expect(sessionTitles(page)).toEqual(["Codex session"]);

    await act(async () => {
      select.value = "all";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => buttonWithText(page.querySelector(".obs-findings")!, "查看会话").click());
    expect(sessionTitles(page)).toEqual(["Hot claude session"]);

    await act(async () => buttonWithText(page, "峰值 ≥80%").click());
    expect(sessionTitles(page)).toHaveLength(3);

    await act(async () => page.querySelector<HTMLButtonElement>(".obs-session-title")!.click());
    expect(onOpenSessionByKey).toHaveBeenCalledWith("claude:hot");
  });

  it("opens a session at its failed turns from the failure count", async () => {
    const onOpenSessionByKey = vi.fn();
    const onOpenFailedTurn = vi.fn();
    const page = await renderPage(async () => statsWith([sessionRow({ sessionKey: "claude:broken", errorTurnCount: 2 }), sessionRow({ sessionKey: "claude:fine" })]), onOpenSessionByKey, onOpenFailedTurn);

    const counts = page.querySelectorAll<HTMLButtonElement>(".obs-failed-turns");
    expect(counts).toHaveLength(1);
    await act(async () => counts[0].click());
    expect(onOpenFailedTurn).toHaveBeenCalledExactlyOnceWith("claude:broken");
    expect(onOpenSessionByKey).not.toHaveBeenCalled();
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
