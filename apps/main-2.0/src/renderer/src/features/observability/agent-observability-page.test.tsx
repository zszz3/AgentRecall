// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueKind, IssueModelCall, IssueOccurrence, ObservabilityIssue, ObservabilityIssueReport, ObservabilityIssueSteps } from "../../../../core/observability-issues";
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

type PageProps = Partial<Parameters<typeof AgentObservabilityPage>[0]>;

async function renderPage(props: PageProps = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await rerenderPage(props);
  return host;
}

async function rerenderPage(props: PageProps) {
  await act(async () => {
    root!.render(
      <AgentObservabilityPage
        language="zh"
        onOpenSessionByKey={vi.fn()}
        onOpenFailedTurn={vi.fn()}
        loadIssues={async () => issueReport([])}
        loadIssueSteps={async () => ({ question: "", steps: [] })}
        loadStats={async () => statsWith([])}
        loadSessionTurns={async () => []}
        {...props}
      />,
    );
  });
}

/** Opens the page on its charts and tables. */
async function renderStatistics(loadStats: (period: SessionStatsPeriod) => Promise<SessionStats>, props: PageProps = {}) {
  const page = await renderPage({ ...props, loadStats });
  await act(async () => buttonWithText(page, "详细统计").click());
  return page;
}

function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.includes(text));
  if (!button) throw new Error(`No button containing "${text}"`);
  return button;
}

function sessionTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".obs-session-title")].map((node) => node.textContent ?? "");
}

const DAY = 86_400_000;

function occurrence(sessionKey: string, daysAgo: number, overrides: Partial<IssueOccurrence> = {}): IssueOccurrence {
  return {
    sessionKey, turnId: `${sessionKey}:turn`, turnIndex: 4, spanId: `${sessionKey}:${daysAgo}`,
    at: Date.now() - daysAgo * DAY, cost: 0, ...overrides,
  };
}

function issue(kind: IssueKind, occurrences: IssueOccurrence[], overrides: Partial<ObservabilityIssue> = {}): ObservabilityIssue {
  const harnessId = overrides.harnessId ?? "pi-desktop";
  return { key: `${harnessId}:${kind}`, harnessId, kind, tool: null, message: `${kind} message`, occurrences: occurrences.sort((a, b) => a.at - b.at), ...overrides };
}

function issueReport(issues: ObservabilityIssue[]): ObservabilityIssueReport {
  return {
    issues,
    sessionTitles: { "pi:a": "排查构建", "pi:b": "重写登录" },
    agents: [
      { harnessId: "antigravity", label: "Antigravity", iconSource: "antigravity" },
      { harnessId: "codex", label: "Codex", iconSource: "codex-cli" },
      { harnessId: "pi-desktop", label: "PI-Desktop", iconSource: "pi-desktop" },
    ],
  };
}

const timeouts = () => issue("timeout", [
  occurrence("pi:a", 10, { cost: 60_000 }),
  occurrence("pi:a", 3, { cost: 240_000 }),
  occurrence("pi:a", 2, { cost: 60_000 }),
  occurrence("pi:b", 1, { cost: 120_000 }),
], { message: "bash timed out after 240000ms" });
const modelCall = (overrides: Partial<IssueModelCall>): IssueModelCall => ({
  promptTokens: 350_000, cachedTokens: 0, gapMs: 20_000, lifetimeMs: 3_600_000, model: "claude-opus-5-6", previousModel: "claude-opus-5-6",
  isSubagent: false, cause: "server", change: null, removedTokens: 0, ...overrides,
});
const cacheLosses = () => issue("cacheLost", [
  occurrence("pi:a", 4, { cost: 1.5, modelCall: modelCall({}) }),
  occurrence("pi:b", 5, { cost: 2, modelCall: modelCall({ cause: "tools", change: { toolsAdded: 7, toolNames: ["Browser", "Computer"] } }) }),
], { message: "", harnessId: "antigravity" });
const denied = () => issue("permission", Array.from({ length: 5 }, (_, index) => occurrence("pi:a", 20 + index)), { harnessId: "codex" });

const rows = (page: HTMLElement) => [...page.querySelectorAll<HTMLButtonElement>(".issue-row")];
const rowTitles = (page: HTMLElement) => rows(page).map((row) => row.querySelector("strong")?.textContent);

async function choose(page: HTMLElement, menu: string, item: string) {
  await act(async () => page.querySelector<HTMLButtonElement>(`button[title="${menu}"]`)!.click());
  await act(async () => buttonWithText(document.querySelector<HTMLElement>("[role=menu]")!, item).click());
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Problem list", () => {
  it("lists what happened in the chosen range and reads the record again only for all time", async () => {
    const loadIssues = vi.fn(async () => issueReport([timeouts(), cacheLosses(), denied()]));
    const loadStats = vi.fn(async () => statsWith([]));
    const page = await renderPage({ loadIssues, loadStats });

    expect(rowTitles(page)).toEqual(["命令超时", "缓存中途失效"]);
    expect(page.textContent).toContain("2 个问题");
    const [timeout, cache] = rows(page);
    expect(timeout!.textContent).toContain("PI-Desktop");
    expect(timeout!.textContent).toContain("bash timed out after 240000ms");
    expect([...timeout!.querySelectorAll(".issue-number")].map((cell) => cell.textContent)).toEqual(["3", "2", "7 分钟"]);
    expect([...cache!.querySelectorAll(".issue-number")].map((cell) => cell.textContent)).toEqual(["2", "2", "$3.50"]);

    await act(async () => buttonWithText(page, "30 天").click());
    expect(rowTitles(page)).toEqual(["命令超时", "缓存中途失效", "命令被权限模式拦下"]);
    await act(async () => buttonWithText(page, "今天").click());
    expect(rows(page)).toHaveLength(0);
    expect(page.textContent).toContain("这段时间没有发现问题");
    expect(loadIssues).toHaveBeenCalledExactlyOnceWith("thirtyDay");
    await act(async () => buttonWithText(page, "全部").click());
    expect(loadIssues).toHaveBeenLastCalledWith("allTime");
    expect(rows(page)).toHaveLength(3);
    expect(loadStats).not.toHaveBeenCalled();
  });

  it("narrows by agent, type and text, and sorts", async () => {
    const page = await renderPage({ loadIssues: async () => issueReport([timeouts(), cacheLosses(), denied()]) });
    await act(async () => buttonWithText(page, "30 天").click());

    await choose(page, "排序", "次数最多");
    expect(rowTitles(page)).toEqual(["命令被权限模式拦下", "命令超时", "缓存中途失效"]);
    await choose(page, "Agent", "Antigravity");
    expect(rowTitles(page)).toEqual(["缓存中途失效"]);
    await choose(page, "Agent", "所有 Agent");
    await choose(page, "问题类型", "命令超时");
    expect(rowTitles(page)).toEqual(["命令超时"]);
    await choose(page, "问题类型", "所有类型");
    await type(page.querySelector<HTMLInputElement>("input[type=search]")!, "重写登录");
    expect(rowTitles(page)).toEqual(["命令超时", "缓存中途失效"]);
    await type(page.querySelector<HTMLInputElement>("input[type=search]")!, "没有这个");
    expect(page.textContent).toContain("没有符合条件的问题");
    await act(async () => buttonWithText(page, "清除筛选").click());
    expect(rows(page)).toHaveLength(3);
  });

  it("shows the agent chosen on the Workbench even when it has no problems", async () => {
    const loadIssues = async () => issueReport([timeouts(), denied()]);
    const page = await renderPage({ loadIssues, focusRequest: { harnessId: "antigravity", requestId: 1 } });
    expect(page.querySelector('button[title="Agent"]')?.textContent).toContain("Antigravity");
    expect(rows(page)).toHaveLength(0);

    await act(async () => buttonWithText(page, "详细统计").click());
    await rerenderPage({ loadIssues, focusRequest: { harnessId: "pi-desktop", requestId: 2 } });
    expect(rowTitles(page)).toEqual(["命令超时"]);
  });

  it("remembers an ignored problem until it is brought back from the filter", async () => {
    const props = { loadIssues: async () => issueReport([timeouts(), cacheLosses()]) };
    const page = await renderPage(props);
    await act(async () => rows(page)[0]!.click());
    await act(async () => buttonWithText(page, "忽略这个问题").click());
    await act(async () => buttonWithText(page, "返回问题列表").click());
    expect(rowTitles(page)).toEqual(["缓存中途失效"]);

    act(() => root!.unmount());
    root = createRoot(host!);
    await rerenderPage(props);
    expect(rowTitles(page)).toEqual(["缓存中途失效"]);
    await choose(page, "问题类型", "已忽略");
    expect(rowTitles(page)).toEqual(["命令超时"]);
    await act(async () => rows(page)[0]!.click());
    await act(async () => buttonWithText(page, "取消忽略").click());
    await act(async () => buttonWithText(page, "返回问题列表").click());
    await choose(page, "问题类型", "所有类型");
    expect(rows(page)).toHaveLength(2);
  });

  it("says when ignoring could not be saved instead of hiding the problem", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("quota"); } });
    const page = await renderPage({ loadIssues: async () => issueReport([timeouts()]) });
    await act(async () => rows(page)[0]!.click());
    await act(async () => buttonWithText(page, "忽略这个问题").click());
    expect(page.querySelector("[role=alert]")?.textContent).toContain("没有保存");
    await act(async () => buttonWithText(page, "返回问题列表").click());
    expect(rows(page)).toHaveLength(1);
  });

  it("shows a retryable error and keeps the list while a refresh fails", async () => {
    const loadIssues = vi.fn()
      .mockRejectedValueOnce(new Error("database is busy"))
      .mockResolvedValueOnce(issueReport([timeouts()]))
      .mockRejectedValueOnce(new Error("still busy"));
    const page = await renderPage({ loadIssues });
    expect(page.querySelector("[role=alert]")?.textContent).toContain("database is busy");
    await act(async () => buttonWithText(page, "重试").click());
    expect(rows(page)).toHaveLength(1);
    await act(async () => page.querySelector<HTMLButtonElement>('button[aria-label="刷新"]')!.click());
    expect(page.querySelector("[role=alert]")?.textContent).toContain("still busy");
    expect(rows(page)).toHaveLength(1);
  });

  it("loads the list once while the page is hidden, so it is there when the page opens", async () => {
    const loadIssues = vi.fn(async () => issueReport([timeouts()]));
    const indexedAt = (lastIndexedAt: number) => ({ running: false, total: 1, indexed: 1, skipped: 0, lastIndexedAt, error: null });
    const page = await renderPage({ loadIssues, active: false, indexStatus: indexedAt(1) });
    expect(loadIssues).toHaveBeenCalledExactlyOnceWith("thirtyDay");
    await rerenderPage({ loadIssues, active: false, indexStatus: indexedAt(2) });
    expect(loadIssues).toHaveBeenCalledOnce();

    loadIssues.mockReturnValueOnce(new Promise(() => {}));
    await rerenderPage({ loadIssues, active: true, indexStatus: indexedAt(2) });
    expect(loadIssues).toHaveBeenCalledTimes(2);
    expect(rowTitles(page)).toEqual(["命令超时"]);
  });

  it("keeps the ranges it has read, so returning to one shows it at once", async () => {
    const loadIssues = vi.fn(async (_scope: string) => issueReport([timeouts()]));
    const loadStats = vi.fn(async (period: SessionStatsPeriod) => statsWith(sampleSessions, period));
    const page = await renderPage({ loadIssues, loadStats });
    await act(async () => buttonWithText(page, "全部").click());
    await act(async () => buttonWithText(page, "7 天").click());
    expect(rowTitles(page)).toEqual(["命令超时"]);
    expect(loadIssues.mock.calls).toEqual([["thirtyDay"], ["allTime"]]);

    await act(async () => buttonWithText(page, "详细统计").click());
    await act(async () => buttonWithText(page, "30 天").click());
    await act(async () => buttonWithText(page, "7 天").click());
    expect(sessionTitles(page)).toHaveLength(3);
    expect(loadStats.mock.calls).toEqual([["sevenDay"], ["thirtyDay"]]);
  });

  it("finishes reading a range the user has already left", async () => {
    let finish!: (report: ObservabilityIssueReport) => void;
    const loadIssues = vi.fn((scope: string) => scope === "allTime"
      ? new Promise<ObservabilityIssueReport>((resolve) => { finish = resolve; })
      : Promise.resolve(issueReport([timeouts()])));
    const page = await renderPage({ loadIssues });
    await act(async () => buttonWithText(page, "全部").click());
    expect(rows(page)).toHaveLength(0);
    await act(async () => buttonWithText(page, "7 天").click());
    await act(async () => finish(issueReport([timeouts(), denied()])));
    expect(rowTitles(page)).toEqual(["命令超时"]);
    await act(async () => buttonWithText(page, "全部").click());
    expect(rows(page)).toHaveLength(2);
    expect(loadIssues).toHaveBeenCalledTimes(2);
  });

  it("shows provisional counts while indexing and reloads on completion rather than every batch", async () => {
    const loadIssues = vi.fn(async () => issueReport([timeouts()]));
    const page = await renderPage({ loadIssues });
    const renderStatus = (running: boolean, total: number, error: string | null = null) => rerenderPage({
      loadIssues,
      indexStatus: { running, total, indexed: total, skipped: 0, lastIndexedAt: running ? null : 12, error },
    });
    await renderStatus(true, 8);
    expect(page.textContent).toContain("当前统计尚不完整");
    expect(page.textContent).toContain("已处理 8 条");
    const previous = loadIssues.mock.calls.length;
    await renderStatus(true, 10);
    expect(loadIssues).toHaveBeenCalledTimes(previous);
    await renderStatus(false, 11);
    expect(loadIssues).toHaveBeenCalledTimes(previous + 1);
    expect(page.textContent).not.toContain("当前统计尚不完整");
    await renderStatus(false, 11, "internal error");
    expect(page.textContent).toContain("索引未完整更新");
    expect(page.textContent).not.toContain("internal error");
  });
});

describe("Problem detail", () => {
  const step = (spanId: string, input: string, extra: Partial<ObservabilityIssueSteps["steps"][number]> = {}) =>
    ({ spanId, name: "Bash", startedAt: Date.now() - DAY, durationMs: 1_500, input, result: "", failed: false, ...extra });

  it("opens at the latest occurrence, walks through the others and opens the chosen one in its trajectory", async () => {
    const onOpenSessionByKey = vi.fn();
    const loadIssueSteps = vi.fn(async ({ spanId }: { spanId: string | null }) => ({
      question: "把构建跑通",
      steps: [step("before", "git status"), step(spanId!, `run ${spanId}`, { failed: true, durationMs: 240_000, result: "bash timed out" })],
    }));
    const page = await renderPage({ loadIssues: async () => issueReport([timeouts()]), loadIssueSteps, onOpenSessionByKey });
    await act(async () => rows(page)[0]!.click());

    expect(page.textContent).toContain("第 3 / 3 次");
    expect(page.querySelector(".issue-nav")?.textContent).toContain("重写登录第 5 轮 · ");
    expect(page.textContent).toContain("把构建跑通");
    const hit = () => page.querySelector<HTMLElement>(".issue-step.is-hit")!;
    expect(hit().textContent).toContain("run pi:b:1");
    expect(hit().textContent).toContain("bash timed out");
    expect(page.querySelector<HTMLButtonElement>('button[aria-label="下一次"]')!.disabled).toBe(true);

    await act(async () => page.querySelector<HTMLButtonElement>('button[aria-label="上一次"]')!.click());
    expect(loadIssueSteps).toHaveBeenLastCalledWith({ turnId: "pi:a:turn", spanId: "pi:a:2" });
    expect(hit().textContent).toContain("run pi:a:2");
    await act(async () => buttonWithText(page, "在轨迹中打开").click());
    expect(onOpenSessionByKey).toHaveBeenLastCalledWith("pi:a", ["pi:a:2", "pi:a:3"]);

    await act(async () => buttonWithText(page, "4 分钟").click());
    expect(page.textContent).toContain("第 1 / 3 次");
    await act(async () => buttonWithText(page.querySelector(".issue-sessions:not(.issue-causes)")!, "重写登录").click());
    expect(page.textContent).toContain("第 3 / 3 次");
  });

  it("says how long the cache lasts when it expired, and falls back to the turn without tool calls", async () => {
    const onOpenSessionByKey = vi.fn();
    const expired = modelCall({ gapMs: 3 * 3_600_000, cause: null });
    const idle = issue("cacheIdle", [occurrence("pi:a", 2, { cost: 1.2, spanId: null, modelCall: expired }), occurrence("pi:b", 3, { cost: 1, modelCall: expired })], { message: "" });
    const page = await renderPage({ loadIssues: async () => issueReport([idle]), onOpenSessionByKey });
    expect(rowTitles(page)).toEqual(["离开太久，缓存过期"]);
    await act(async () => rows(page)[0]!.click());
    const call = page.querySelector(".issue-model-call")!.textContent;
    expect(call).toContain("$1.20");
    expect(call).toContain("完全没有命中缓存");
    expect(call).toContain("距上一次调用 3 小时，缓存大约能留 1 小时");
    expect(page.querySelector(".issue-causes")).toBeNull();
    await act(async () => buttonWithText(page, "在轨迹中打开").click());
    expect(onOpenSessionByKey).toHaveBeenCalledWith("pi:a", { id: "pi:a:turn", turnIndex: 4, sourceMessageIndex: null, startedAt: null });
  });

  it("sums lost caches up by cause, narrows to one cause and explains each call by its own", async () => {
    const lost = issue("cacheLost", [
      occurrence("pi:a", 5, { cost: 2, modelCall: modelCall({ cause: "tools", change: { toolsAdded: 7, toolNames: ["Browser", "Computer"] } }) }),
      occurrence("pi:a", 4, { cost: 1, modelCall: modelCall({}) }),
      occurrence("pi:b", 3, { cost: 4, modelCall: modelCall({ isSubagent: true }) }),
      occurrence("pi:b", 2, { cost: 1, modelCall: modelCall({ cause: "history", cachedTokens: 24_000, removedTokens: 12_000 }) }),
      occurrence("pi:b", 1, { cost: 1, modelCall: modelCall({ cause: "model", previousModel: "claude-opus-5-5" }) }),
    ], { message: "" });
    const page = await renderPage({ loadIssues: async () => issueReport([lost]) });
    // The most frequent cause leads the row; the rest stay countable.
    expect(rows(page)[0]!.textContent).toContain("疑似服务端丢失 2 次");
    await act(async () => rows(page)[0]!.click());

    const causes = () => [...page.querySelectorAll<HTMLButtonElement>(".issue-causes button")];
    expect(causes().map((button) => button.textContent)).toEqual(["疑似服务端丢失2 次 · $5.00", "加载了工具1 次 · $2.00", "历史内容被删改1 次 · $1.00", "换了模型1 次 · $1.00"]);
    const call = () => page.querySelector(".issue-model-call")!.textContent!;
    const explanation = () => page.querySelector(".issue-side")!.textContent!;
    expect(call()).toContain("从 claude-opus-5-5 换成了 claude-opus-5-6");
    expect(explanation()).toContain("新模型没有之前的缓存");

    await act(async () => causes()[0]!.click());
    expect(causes()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(page.textContent).toContain("第 2 / 2 次");
    expect(call()).toContain("子代理");
    expect(explanation()).toContain("看不到它们的日志");
    expect(page.querySelectorAll(".issue-sessions:not(.issue-causes) button")).toHaveLength(2);

    await act(async () => causes()[1]!.click());
    expect(page.textContent).toContain("第 1 / 1 次");
    expect(call()).toContain("加载了 7 个工具（Browser、Computer 等）");
    await act(async () => causes()[2]!.click());
    expect(call()).toContain("少了约 12K token");
    await act(async () => causes()[2]!.click());
    expect(page.textContent).toContain("/ 5 次");
  });

  it("ignores steps of an occurrence the reader already left and lets a failed read be retried", async () => {
    let finishLatest: (steps: ObservabilityIssueSteps) => void = () => undefined;
    const loadIssueSteps = vi.fn()
      .mockImplementationOnce(() => new Promise<ObservabilityIssueSteps>((resolve) => { finishLatest = resolve; }))
      .mockRejectedValueOnce(new Error("locked"))
      .mockResolvedValueOnce({ question: "", steps: [step("pi:a:2", "second")] });
    const page = await renderPage({ loadIssues: async () => issueReport([timeouts()]), loadIssueSteps });
    await act(async () => rows(page)[0]!.click());
    await act(async () => page.querySelector<HTMLButtonElement>('button[aria-label="上一次"]')!.click());
    await act(async () => finishLatest({ question: "", steps: [step("pi:b:1", "stale")] }));
    expect(page.textContent).not.toContain("stale");
    expect(page.querySelector("[role=alert]")?.textContent).toContain("读取步骤失败");
    await act(async () => buttonWithText(page.querySelector("[role=alert]")!, "重试").click());
    expect(page.querySelector(".issue-step.is-hit")?.textContent).toContain("second");
  });
});

describe("Detailed statistics", () => {
  it("scopes sections to the agent and links the context histogram to the session table", async () => {
    const onOpenSessionByKey = vi.fn();
    const page = await renderStatistics(async () => statsWith(sampleSessions), { onOpenSessionByKey });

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
      conversationId: null,
      contextChange: null,
      removedTokens: 0,
      lifetimeMs: 5 * 60_000,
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
    const page = await renderStatistics(
      async () => statsWith([sessionRow({ title: "Costly session", cacheBreaks: [lostCache(25, 2), lostCache(30, 1), lostCache(45, 0.5)] })]),
      { onOpenSessionByKey, loadSessionTurns },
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
    const page = await renderStatistics(
      async () => statsWith([sessionRow({ sessionKey: "claude:broken", errorTurnCount: 2 }), sessionRow({ sessionKey: "claude:fine" })]),
      { onOpenSessionByKey, onOpenFailedTurn },
    );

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
    const page = await renderStatistics(loadStats);

    await act(async () => buttonWithText(page, "今天").click());
    expect(sessionTitles(page)).toEqual(["Today session"]);

    await act(async () => resolveSevenDay(statsWith(sampleSessions)));
    expect(sessionTitles(page)).toEqual(["Today session"]);
  });

  it("shows a retryable error instead of an empty page when loading fails", async () => {
    const loadStats = vi.fn()
      .mockRejectedValueOnce(new Error("database is busy"))
      .mockResolvedValueOnce(statsWith(sampleSessions));
    const page = await renderStatistics(loadStats);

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
    const page = await renderPage();
    expect(api.getModelDiagnostics).not.toHaveBeenCalled();
    await act(async () => buttonWithText(page, "模型检测").click());
    expect(buttonWithText(page, "模型检测").classList.contains("is-active")).toBe(true);
    expect(buttonWithText(page, "详细统计").getAttribute("aria-pressed")).toBe("false");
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
    const page = await renderPage();
    await act(async () => buttonWithText(page, "今天").click());
    await act(async () => buttonWithText(page, "模型检测").click());
    await act(async () => buttonWithText(page, "检测全部").click());
    await act(async () => buttonWithText(page, "确认检测").click());
    await act(async () => api.onModelDiagnosticProgress.mock.calls[0][0]({ targetId: first.id, completed: 2, total: 66, phase: "ability" }));
    expect(page.querySelector("[role=status]")?.textContent).toContain("2 / 66");
    expect(page.querySelector("[role=status]")?.textContent).toContain("能力");
    await act(async () => buttonWithText(page, "详细统计").click());
    expect(api.cancelModelDiagnostics).toHaveBeenCalledTimes(1);
    expect(api.onModelDiagnosticProgress.mock.results[0].value).toHaveBeenCalledTimes(1);
    expect(buttonWithText(page, "今天").getAttribute("aria-pressed")).toBe("true");
  });
});
