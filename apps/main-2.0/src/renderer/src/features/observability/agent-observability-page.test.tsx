// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObservabilityCacheBreak, ObservabilitySessionRow, SessionStats, SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
import type { DiagnosticProgress, DiagnosticReport, DiagnosticTarget } from "../../../../shared/ipc/model-diagnostics";
import { AgentObservabilityPage } from "./agent-observability-page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  // Node 26 exposes an undefined `localStorage` global that shadows happy-dom's storage.
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
    removeItem: (key: string) => {
      stored.delete(key);
    },
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
  onOpenFailedTurn = vi.fn(),
  loadSessionTurns: (sessionKey: string) => Promise<SessionTurnSummary[]> = async () => [],
) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <AgentObservabilityPage
        language="zh"
        onOpenSessionByKey={onOpenSessionByKey}
        onOpenFailedTurn={onOpenFailedTurn}
        loadStats={loadStats}
        loadSessionTurns={loadSessionTurns}
      />,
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
  it("shows resource insights without counting them as issues and can open a large output", async () => {
    const open = vi.fn();
    const row = sessionRow({ peakFillPercent: 80, largeOutputs: [{
      spanId: "big", turnId: "turn", turnIndex: 0, tool: "Read", failed: false,
      startedAt: 1000, endedAt: 2000, outputChars: 52_000,
    }] });
    const page = await renderPage(async () => statsWith([row]), open);
    const tab = buttonWithText(page, "智能诊断");
    expect(tab.textContent).toBe("智能诊断");
    await act(async () => tab.click());
    expect(page.textContent).toContain("未发现异常");
    expect(page.querySelector(".diag-row")).toBeNull();
    expect(page.querySelector(".diag-resources")?.textContent).toContain("上下文峰值 80%");
    await act(async () => buttonWithText(page, "大输出").click());
    expect(open).toHaveBeenCalledWith(row.sessionKey, ["big"]);
  });

  it("groups by session and tool, filters individual days and opens only the chosen occurrence", async () => {
    const open = vi.fn();
    const day = new Date(2026, 11, 21, 12).getTime();
    const failure = (key: string, when: number, tool = "shell") => ({
      rule: "errors" as const, severity: "warning" as const, occurredAt: when, count: 3,
      evidence: [1, 2, 3].map((index) => ({
        spanId: key + index, turnId: key, turnIndex: index, tool, failed: true,
        startedAt: when, endedAt: when + 100, outputChars: 380,
      })),
    });
    const page = await renderPage(async () => statsWith([
      sessionRow({ diagnostics: [failure("a", day), failure("b", day + 86400000), failure("c", day, "Read")] }),
      sessionRow({ sessionKey: "other", diagnostics: [failure("d", day)] }),
    ]), open);
    expect(page.textContent).toContain("3 个问题，发生 4 次");
    await act(async () => buttonWithText(page, "智能诊断 · 3").click());
    expect(page.querySelectorAll(".diag-row")).toHaveLength(3);
    const summary = page.querySelector("summary.diag-row") as HTMLElement;
    expect(summary.textContent).toContain("发生 2 次");
    await act(async () => summary.click());
    const episodes = page.querySelectorAll<HTMLButtonElement>(".diag-episode");
    expect(episodes).toHaveLength(2);
    await act(async () => episodes[1]!.click());
    await act(async () => buttonWithText(page, "查看完整轨迹").click());
    expect(open).toHaveBeenCalledWith("claude:s1", ["a1", "a2", "a3"]);
    await act(async () => buttonWithText(page.querySelector(".diag-days")!, "12-22").click());
    expect(page.querySelectorAll(".diag-row")).toHaveLength(1);
    expect(page.querySelector(".diag-row")?.textContent).toContain("shell");
    expect(page.querySelector(".diag-center")?.textContent).toContain("发生 1 次");
  });

  it("shows provisional counts while indexing and reloads on completion rather than every batch", async () => {
    const loadStats = vi.fn(async () => statsWith(sampleSessions));
    const page = await renderPage(loadStats);
    const renderStatus = async (running: boolean, total: number, error: string | null = null) => {
      await act(async () => root!.render(<AgentObservabilityPage language="zh"
        indexStatus={{ running, total, indexed: total, skipped: 0, lastIndexedAt: running ? null : 12, error }}
        loadStats={loadStats} onOpenSessionByKey={vi.fn()} onOpenFailedTurn={vi.fn()} />));
    };
    await renderStatus(true, 2);
    expect(page.textContent).toContain("当前统计尚不完整");
    await act(async () => buttonWithText(page, "智能诊断").click());
    await renderStatus(true, 8);
    expect(page.textContent).toContain("已处理 8 条");
    const previous = loadStats.mock.calls.length;
    await renderStatus(true, 10);
    expect(loadStats).toHaveBeenCalledTimes(previous);
    await renderStatus(false, 11);
    expect(loadStats).toHaveBeenCalledTimes(previous + 1);
    expect(page.textContent).not.toContain("当前统计尚不完整");
    await renderStatus(false, 11, "internal error");
    expect(page.textContent).toContain("索引未完整更新");
    expect(page.textContent).not.toContain("internal error");
  });

  it("filters diagnostics, remembers reversible feedback and opens the exact evidence", async () => {
    const open = vi.fn();
    const row = sessionRow({ diagnostics: [{
      rule: "repeat", severity: "critical", occurredAt: Date.now(), count: 3,
      evidence: ["a", "b", "c"].map((spanId) => ({
        spanId, turnId: "turn", turnIndex: 1, tool: "shell", failed: true,
        startedAt: 1000, endedAt: 2000, outputChars: 380,
      })),
    }] });
    const page = await renderPage(async () => statsWith([row]), open);
    const click = async (text: string) => act(async () => buttonWithText(page, text).click());
    await click("智能诊断");
    expect(page.querySelector(".diag-days")?.textContent).toContain("1");
    expect(page.querySelector(".diag-center")?.textContent).toContain("≈300");
    await click("疑似无效重复执行");
    expect(page.querySelector('.diag-distribution button[aria-pressed="true"]')?.textContent).toContain("疑似无效");
    const select = page.querySelector<HTMLSelectElement>('select[aria-label="严重程度"]')!;
    await act(async () => { select.value = "warning"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(page.querySelector(".diag-row")).toBeNull();
    await act(async () => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await click("疑似无效重复执行 · shell");
    expect(page.querySelectorAll(".diag-evidence")).toHaveLength(3);
    await click("标记误报");
    await act(async () => page.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click());
    await click("Agent 概览");
    await click("智能诊断");
    expect(page.querySelector(".diag-row")).toBeNull();
    await click("查看误报");
    await click("疑似无效重复执行 · shell");
    await act(async () => buttonWithText(page.querySelector("dialog")!, "标记误报").click());
    await click("查看完整轨迹");
    expect(open).toHaveBeenCalledWith(row.sessionKey, ["a", "b", "c"]);
  });

  it("scopes sections to the agent and links the context histogram to the session table", async () => {
    const onOpenSessionByKey = vi.fn();
    const page = await renderPage(async () => statsWith(sampleSessions), onOpenSessionByKey);

    expect(page.textContent).toContain("3 个主会话");
    expect(page.textContent).toContain("$10.00");
    expect(sessionTitles(page)).toEqual(["Hot claude session", "Calm claude session", "Codex session"]);

    const select = page.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')!;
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
    await act(async () => page.querySelector<HTMLButtonElement>(".obs-hist-col.is-hot")!.click());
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
      vi.fn(),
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

describe("Model diagnostics", () => {
  const first: DiagnosticTarget = { id: "a".repeat(64), name: "North", model: "model-1", source: "gateway", lastUsedAt: Date.now() };
  const second: DiagnosticTarget = { ...first, id: "b".repeat(64), name: "South", source: "import" };
  const report: DiagnosticReport = {
    target: first, seed: 98, dataset: "2.8.0", finishedAt: Date.now(), requests: 33, failed: 0, error: null,
    identity: { level: "trustworthy", confidence: 100, latestKnown: "2026-04", returnedModels: [first.model], flags: [], notes: ["fixture-note"] },
    ability: {
      level: "trustworthy", inconclusive: false, score: 100, easy: 1, medium: 1, hard: 1,
      context: { start: true, middle: true, end: true }, flags: [],
    },
  };

  function bridge() {
    const api = {
      getModelDiagnostics: vi.fn().mockResolvedValue({
        targets: [first, second], history: [{ ...report, seed: 3, ability: { ...report.ability, score: 70 }, finishedAt: 1000 }], requestsPerTarget: 33,
      }),
      runModelDiagnostics: vi.fn(),
      onModelDiagnosticProgress: vi.fn((_progress: (progress: DiagnosticProgress) => void) => vi.fn()),
      cancelModelDiagnostics: vi.fn().mockResolvedValue(undefined),
    };
    vi.stubGlobal("sessionSearch", api);
    return api;
  }

  it("requires cost consent, compares the same test set only and keeps failed channels retryable", async () => {
    const api = bridge();
    const page = await renderPage(async () => statsWith([]));
    expect(api.getModelDiagnostics).not.toHaveBeenCalled();
    await act(async () => buttonWithText(page, "模型检测").click());
    expect(buttonWithText(page, "模型检测").classList.contains("is-active")).toBe(true);
    expect(buttonWithText(page, "Agent 概览").getAttribute("aria-pressed")).toBe("false");
    await act(async () => buttonWithText(page, "检测全部").click());
    const dialog = page.querySelector("dialog")!;
    expect(dialog.textContent).toContain("66 次");
    expect(dialog.textContent).toContain("费用");
    expect(api.runModelDiagnostics).not.toHaveBeenCalled();
    api.runModelDiagnostics.mockResolvedValue([report, {
      ...report, target: second, failed: 33, error: "timeout", identity: null,
      ability: { ...report.ability, level: "questionable", inconclusive: true, score: null, context: null, flags: [{ strong: false, note: false, message: "fixture-finding" }] },
    }]);
    await act(async () => buttonWithText(dialog, "确认检测").click());
    expect(api.runModelDiagnostics).toHaveBeenCalledWith([first.id, second.id]);
    expect(page.textContent).toContain("未发现异常");
    expect(page.textContent).toContain("无法判断");
    expect(page.querySelectorAll(".diagnostic-matrix tbody tr")).toHaveLength(2);
    expect(page.querySelector(".diagnostic-evidence")?.textContent).toContain("超时");
    expect(page.querySelector(".diagnostic-findings")?.textContent).toContain("fixture-finding");
    expect(page.querySelectorAll(".diagnostic-report option")).toHaveLength(3);
    await act(async () => buttonWithText(page, "重试").click());
    expect(page.querySelector("dialog")?.textContent).toContain("South");
    expect(page.querySelector("dialog")?.textContent).not.toContain("North");
    await act(async () => buttonWithText(page.querySelector("dialog")!, "取消").click());
    expect(api.runModelDiagnostics).toHaveBeenCalledTimes(1);
  });

  it("shows progress and cancels a pending check when leaving, without resetting the report period", async () => {
    const api = bridge();
    api.runModelDiagnostics.mockReturnValue(new Promise(() => undefined));
    const page = await renderPage(async (period) => statsWith(sampleSessions, period));
    await act(async () => buttonWithText(page, "今天").click());
    await act(async () => buttonWithText(page, "模型检测").click());
    await act(async () => buttonWithText(page, "检测全部").click());
    await act(async () => buttonWithText(page, "确认检测").click());
    await act(async () => api.onModelDiagnosticProgress.mock.calls[0][0]({ targetId: first.id, completed: 2, total: 66, phase: "ability" }));
    expect(page.querySelector("[role=status]")?.textContent).toContain("2 / 66");
    expect(page.querySelector("[role=status]")?.textContent).toContain("能力");
    await act(async () => buttonWithText(page, "Agent 概览").click());
    expect(api.cancelModelDiagnostics).toHaveBeenCalledTimes(1);
    expect(api.onModelDiagnosticProgress.mock.results[0].value).toHaveBeenCalledTimes(1);
    expect(buttonWithText(page, "今天").getAttribute("aria-pressed")).toBe("true");
  });
});
