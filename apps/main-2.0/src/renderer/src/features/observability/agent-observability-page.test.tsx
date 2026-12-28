// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueKind, IssueModelCall, IssueOccurrence, ObservabilityIssue, ObservabilityIssueReport, IssueStepsTarget, ObservabilityIssueSteps } from "../../../../core/observability-issues";
import type { ObservabilityCacheBreak, ObservabilitySessionRow, PromptEdit, SessionStats, SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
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
        loadIssueSteps={async () => issueSteps([])}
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
  isSubagent: false, cause: "server", change: null, removedTokens: 0,
  previousCachedTokens: 340_000, costUsd: 2.2, previousCostUsd: 0.2, ...overrides,
});
const issueSteps = (steps: ObservabilityIssueSteps["steps"], extra: Partial<ObservabilityIssueSteps> = {}): ObservabilityIssueSteps =>
  ({ question: "", questionAt: null, causeSpanIds: [], steps, ...extra });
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

  const text = (page: HTMLElement, selector: string) => [...page.querySelectorAll(selector)].map((element) => element.textContent);
  const cells = (row: Element) => [...row.children].filter((cell) => !["svg", "TIME"].includes(cell.tagName)).map((cell) => cell.textContent).join(" | ");
  /** What the occurrences have in common, under the cause where there is one. */
  const groups = (page: HTMLElement) => [...page.querySelectorAll(".issue-groups :is(h3, button)")].map((item) => (item.tagName === "H3" ? item.textContent : cells(item)));
  const chooseGroup = (page: HTMLElement, name: string) => act(async () => buttonWithText(page.querySelector(".issue-groups")!, name).click());
  const occurrences = (page: HTMLElement) => [...page.querySelectorAll<HTMLButtonElement>(".issue-occurrence")];
  /** The rows of the table without their times. */
  const listed = (page: HTMLElement) => occurrences(page).map(cells);
  const opened = (page: HTMLElement) => occurrences(page).flatMap((row, index) => (row.getAttribute("aria-expanded") === "true" ? [index] : []));
  const hits = (page: HTMLElement) => text(page, ".issue-step.is-hit");
  const factOf = (page: HTMLElement) => page.querySelector(".issue-fact")?.textContent;
  const placeOf = (page: HTMLElement) => text(page, ".cache-loss-place > *");
  const rowsOf = (page: HTMLElement) => text(page, ".cache-loss-step");

  it("lists every occurrence, opens the latest one in place and leads to its trajectory", async () => {
    const onOpenSessionByKey = vi.fn();
    const loadIssueSteps = vi.fn(async ({ spanId }: IssueStepsTarget) => issueSteps(
      [step("before", "git status"), step(spanId!, `run ${spanId}`, { failed: true, durationMs: 240_000, result: "bash timed out" })],
      { question: "把构建跑通" },
    ));
    const page = await renderPage({ loadIssues: async () => issueReport([timeouts()]), loadIssueSteps, onOpenSessionByKey });
    await act(async () => rows(page)[0]!.click());

    // The calls have nothing in common to group them by.
    expect(groups(page)).toEqual([]);
    expect(listed(page)).toEqual(["重写登录第 5 轮 | 2 分钟", "排查构建第 5 轮 | 1 分钟", "排查构建第 5 轮 | 4 分钟"]);
    expect(opened(page)).toEqual([0]);
    expect(page.textContent).toContain("把构建跑通");
    expect(hits(page)[0]).toContain("run pi:b:1");
    expect(hits(page)[0]).toContain("bash timed out");

    // Opening another one keeps the first, so the row under the pointer does not move.
    await act(async () => occurrences(page)[1]!.click());
    expect(opened(page)).toEqual([0, 1]);
    expect(loadIssueSteps).toHaveBeenLastCalledWith({ turnId: "pi:a:turn", spanId: "pi:a:2" });
    await act(async () => occurrences(page)[0]!.click());
    expect(opened(page)).toEqual([1]);
    expect(hits(page)).toHaveLength(1);
    await act(async () => buttonWithText(page, "在轨迹中打开").click());
    // The trajectory steps on through the later calls of this session, then the earlier ones.
    expect(onOpenSessionByKey).toHaveBeenLastCalledWith("pi:a", ["pi:a:2", "pi:a:3"]);

    await act(async () => buttonWithText(page.querySelector(".issue-columns")!, "白等").click());
    expect(listed(page)).toEqual(["排查构建第 5 轮 | 4 分钟", "重写登录第 5 轮 | 2 分钟", "排查构建第 5 轮 | 1 分钟"]);
    expect(opened(page)).toEqual([2]);
  });

  it("groups calls by the file or command they repeat, and names it in the row when none repeats", async () => {
    const file = "/work/src/deep/engine.js";
    const missing = (subjects: string[]) => issue("fileMissing", subjects.map((subject, index) => occurrence("pi:a", index + 1, { subject })));
    const page = await renderPage({ loadIssues: async () => issueReport([missing([file, "cat /work/notes.md", file])]) });
    await act(async () => rows(page)[0]!.click());
    expect(groups(page)).toEqual(["deep/engine.js | 2 次", "cat /work/notes.md | 1 次"]);
    expect(page.querySelector(".issue-subject")!.textContent).toBe(file);
    expect(listed(page)).toEqual(["排查构建第 5 轮", "排查构建第 5 轮"]);
    await chooseGroup(page, "notes.md");
    expect(listed(page)).toEqual(["排查构建第 5 轮"]);
    expect(opened(page)).toEqual([0]);

    act(() => root!.unmount());
    root = createRoot(host!);
    await rerenderPage({ loadIssues: async () => issueReport([missing([file, "cat /work/notes.md"])]) });
    await act(async () => rows(page)[0]!.click());
    expect(groups(page)).toEqual([]);
    expect(listed(page)).toEqual(["排查构建第 5 轮 | deep/engine.js", "排查构建第 5 轮 | cat /work/notes.md"]);
  });

  it("limits a long list and offers the rest", async () => {
    const many = issue("permission", Array.from({ length: 230 }, (_, index) => occurrence("pi:a", 1, { spanId: `call-${index}`, at: Date.now() - DAY + index })));
    const page = await renderPage({ loadIssues: async () => issueReport([many]) });
    await act(async () => rows(page)[0]!.click());
    expect(occurrences(page)).toHaveLength(200);
    // Nothing to sort by when an occurrence has no measurable cost.
    expect(page.querySelectorAll(".issue-columns button")).toHaveLength(0);
    await act(async () => buttonWithText(page, "还有 30 次").click());
    expect(occurrences(page)).toHaveLength(230);
  });

  it("says how long the user was away when the cache expired, and falls back to the turn without tool calls", async () => {
    const onOpenSessionByKey = vi.fn();
    const expired = modelCall({ gapMs: 3 * 3_600_000, cause: null, removedTokens: 1_600 });
    const idle = issue("cacheIdle", [
      occurrence("pi:a", 2, { cost: 1.2, spanId: null, modelCall: expired }),
      // The previous call only wrote the cache, so the size of this one says what was lost.
      occurrence("pi:b", 3, { cost: 1, modelCall: { ...expired, previousCachedTokens: 0 } }),
    ], { message: "" });
    const page = await renderPage({ loadIssues: async () => issueReport([idle]), onOpenSessionByKey });
    expect(rowTitles(page)).toEqual(["离开太久，缓存过期"]);
    await act(async () => rows(page)[0]!.click());
    expect(groups(page)).toEqual([]);
    expect(factOf(page)).toBe("缓存大约保留 1 小时。");
    expect(listed(page)).toEqual(["排查构建第 5 轮 | 3 小时 | 340K → 0 | $1.20", "重写登录第 5 轮 | 3 小时 | 0 / 350K | $1.00"]);
    // The row already says everything.
    expect(opened(page)).toEqual([]);
    await act(async () => occurrences(page)[0]!.click());
    expect(rowsOf(page).map((row) => row!.replace(/^[\d/: ]+/u, ""))).toEqual(["模型调用缓存命中 340K$0.20", "模型调用缓存命中 0$2.20"]);
    await act(async () => buttonWithText(page, "在轨迹中打开").click());
    expect(onOpenSessionByKey).toHaveBeenCalledWith("pi:a", { id: "pi:a:turn", turnIndex: 4, sourceMessageIndex: null, startedAt: null });
  });

  it("groups lost caches by cause and by what caused them", async () => {
    const lost = issue("cacheLost", [
      occurrence("pi:a", 4, { cost: 1, modelCall: modelCall({}) }),
      occurrence("pi:b", 3, { cost: 4, modelCall: modelCall({ isSubagent: true }) }),
      occurrence("pi:a", 3, { cost: 1, modelCall: modelCall({ model: "claude-opus-5-5" }) }),
      occurrence("pi:b", 2, { cost: 1, modelCall: modelCall({ cause: "history", cachedTokens: 24_000, removedTokens: 12_000 }) }),
      occurrence("pi:b", 1, { cost: 1, modelCall: modelCall({ cause: "model", previousModel: "claude-opus-5-5" }) }),
    ], { message: "" });
    const page = await renderPage({ loadIssues: async () => issueReport([lost]) });
    // The most frequent cause leads the row; the rest stay countable.
    expect(rows(page)[0]!.textContent).toContain("疑似服务端丢失 3 次");
    await act(async () => rows(page)[0]!.click());

    expect(groups(page)).toEqual([
      "疑似服务端丢失", "claude-opus-5-6 | 2 次 | $5.00", "claude-opus-5-5 | 1 次 | $1.00",
      "历史对话变短", "claude-opus-5-6 | 1 次 | $1.00",
      "换了模型", "claude-opus-5-5 → claude-opus-5-6 | 1 次 | $1.00",
    ]);
    expect(page.querySelector('.issue-groups [aria-current="true"]')!.textContent).toContain("claude-opus-5-62 次");
    expect(listed(page)).toEqual(["重写登录第 5 轮 | 20 秒 | 340K → 0 | $4.00", "排查构建第 5 轮 | 20 秒 | 340K → 0 | $1.00"]);
    expect(factOf(page)).toBe("没有查到工具定义或系统提示的改动。看不到服务端日志，无法确认。");
    expect(placeOf(page)).toEqual([]);
    expect(rowsOf(page).at(-1)).toContain("子代理调用");

    const history = [...page.querySelectorAll<HTMLButtonElement>(".issue-groups button")][2]!;
    await act(async () => history.click());
    expect(listed(page)).toEqual(["重写登录第 5 轮 | 12K token | 340K → 24K | $1.00"]);
    await chooseGroup(page, "→");
    expect(factOf(page)).toBe("不同模型的缓存不通用。");
    expect(listed(page)).toEqual(["重写登录第 5 轮 | 340K → 0 | $1.00"]);
  });

  it("shows which step loaded a tool, where it went in the request and what it was good for", async () => {
    const at = Date.now() - DAY;
    const change = { toolsAdded: 1, toolNames: ["read_media"], loadedBy: "call-search", route: "north" };
    const several = { toolsAdded: 7, toolNames: ["Browser", "Computer"] };
    const loads = issue("cacheLost", [
      ...["pi:a", "pi:b"].map((key) => occurrence(key, 1, { at, cost: 2, modelCall: modelCall({ cause: "tools", change, toolLoads: { total: 12, lost: 9 } }) })),
      occurrence("pi:a", 2, { cost: 1, modelCall: modelCall({ cause: "tools", change: several }) }),
    ], { message: "" });
    const loadIssueSteps = vi.fn(async (_target: IssueStepsTarget) => issueSteps([
      step("search", "read_media", { name: "ToolSearch", startedAt: at - 10_000, durationMs: 3 }),
      step("use", "shot.png", { name: "read_media", startedAt: at + 4_000, failed: true, result: "Access denied" }),
    ], { question: "截个图", questionAt: at - 3_600_000, causeSpanIds: ["search"] }));
    const onOpenSessionByKey = vi.fn();
    const page = await renderPage({ loadIssues: async () => issueReport([loads]), loadIssueSteps, onOpenSessionByKey });
    await act(async () => rows(page)[0]!.click());

    expect(loadIssueSteps).toHaveBeenCalledWith({
      turnId: "pi:b:turn", spanId: "pi:b:1", around: { at, previousAt: at - 20_000, isSubagent: false, callIds: ["call-search"], toolNames: ["read_media"] },
    });
    expect(groups(page)).toEqual(["加载了工具", "read_media | 2 次 | $4.00", "Browser 等 7 个 | 1 次 | $1.00"]);
    expect(page.querySelector(".issue-subject")!.textContent).toBe("read_media");
    expect(factOf(page)).toBe("2 个会话在对话中途加载它，共丢了 2 次缓存。");
    expect(placeOf(page)).toEqual(["工具定义", "+ read_media", "系统提示", "历史对话", "从这里往后重新计费"]);
    // The question came long before the previous call, so it is not part of what happened here.
    expect(rowsOf(page).map((row) => row!.slice(8))).toEqual([
      "模型调用缓存命中 340K$0.20", "ToolSearchread_media3ms", "模型调用缓存命中 0$2.20", "read_mediaAccess denied失败",
    ]);
    expect(text(page, ".cache-loss-step[data-cause]").map((row) => row!.slice(8))).toEqual(["ToolSearchread_media3ms", "模型调用缓存命中 0$2.20"]);
    expect(page.textContent).toContain("近 30 天，这个渠道的 claude-opus-5-6 中途加载工具 12 次，9 次丢了缓存。");
    await act(async () => buttonWithText(page, "在轨迹中打开").click());
    expect(onOpenSessionByKey).toHaveBeenCalledWith("pi:b", ["search"]);
    await chooseGroup(page, "Browser");
    expect(page.querySelector(".issue-subject")!.textContent).toBe("Browser、Computer 等 7 个");
  });

  it("tells updated tools from loaded ones", async () => {
    const change = { toolsUpdated: 6, toolsAdded: 3, toolsRemoved: 1, toolNames: ["Bash", "Edit"] };
    const lost = issue("cacheLost", ["pi:a", "pi:b"].map((key) => occurrence(key, 1, { cost: 1, modelCall: modelCall({ cause: "toolset", change }) })), { message: "" });
    const loadIssueSteps = vi.fn(async (_target: IssueStepsTarget) => issueSteps([]));
    const page = await renderPage({ loadIssues: async () => issueReport([lost]), loadIssueSteps });
    await act(async () => rows(page)[0]!.click());
    expect(groups(page)).toEqual(["更新了工具", "Bash 等 6 个 | 2 次 | $2.00"]);
    expect(factOf(page)).toBe("2 个会话的工具定义在对话中途变了，共丢了 2 次缓存。");
    expect(placeOf(page)).toEqual(["工具定义", "Bash 等 6 个", "系统提示", "历史对话", "从这里往后重新计费"]);
    expect(page.querySelector(".issue-opened > p")!.textContent).toBe("更新了 6 个工具，新增 3 个，移除 1 个。");
    // Later calls of an updated tool say nothing about the loss.
    expect(loadIssueSteps.mock.calls[0]![0].around!.toolNames).toEqual([]);
  });

  it("shows the changed lines of the system prompt and tells instruction files from settings", async () => {
    const at = Date.now() - DAY;
    const file = { part: "file" as const, file: "CLAUDE.md", added: 2, removed: 2, lines: ["- D17", "+ D18"], callId: "call-edit" };
    const models = { part: "models" as const, added: 0, removed: 1, lines: ["- `relay/gpt`"] };
    const edited = (edits: PromptEdit[]) => modelCall({ cause: "instructions", cachedTokens: 9_000, removedTokens: 11_000, change: { sections: ["context"], edits } });
    const lost = issue("cacheLost", [
      occurrence("pi:a", 1, { at: at - 2, cost: 2, modelCall: modelCall({ cause: "settings", change: { sections: ["runtime"], edits: [models] } }) }),
      occurrence("pi:a", 1, { at: at - 1, cost: 1, modelCall: edited([{ ...file, callId: undefined, added: 1, removed: 0 }]) }),
      occurrence("pi:b", 1, { at, cost: 2, modelCall: edited([models, file]) }),
    ], { message: "" });
    const loadIssueSteps = async () => issueSteps([step("edit", "python3 - <<'EOF'", { startedAt: at - 60_000 })], { question: "怎么注册", questionAt: at - 5_000, causeSpanIds: ["edit"] });
    const page = await renderPage({ loadIssues: async () => issueReport([lost]), loadIssueSteps });
    await act(async () => rows(page)[0]!.click());

    expect(groups(page)).toEqual(["改了项目说明", "CLAUDE.md | 2 次 | $3.00", "改了设置", "可用模型列表 | 1 次 | $2.00"]);
    expect(factOf(page)).toBe("2 个会话因为它改动，共丢了 2 次缓存，其中 1 次查到是 Agent 改的。");
    expect(placeOf(page)).toEqual(["工具定义", "系统提示", "CLAUDE.md", "历史对话", "从这里往后重新计费"]);
    expect(listed(page)).toEqual(["重写登录第 5 轮 | 2 行 · Agent 改的 | 340K → 9K | $2.00", "排查构建第 5 轮 | 1 行 | 340K → 9K | $1.00"]);
    // The list of models changed as well: its lines are told apart and do not count as lines of the file.
    expect(text(page, ".cache-loss-lines > *")).toEqual(["可用模型列表", "- `relay/gpt`", "CLAUDE.md", "- D17", "+ D18"]);
    expect(rowsOf(page).map((row) => row!.slice(8))).toEqual(["Bash修改 CLAUDE.md1.5 秒", "模型调用缓存命中 340K$0.20", "你的提问怎么注册", "模型调用缓存命中 9K$2.20"]);

    await chooseGroup(page, "可用模型列表");
    expect(listed(page)).toEqual(["排查构建第 5 轮 | 1 行 | 340K → 0 | $2.00"]);
    expect(text(page, ".cache-loss-lines > *")).toEqual(["- `relay/gpt`"]);
  });

  it("says when an agent's sessions do not record what its requests hold", async () => {
    const lost = issue("cacheLost", ["pi:a", "pi:b"].map((key) => occurrence(key, 1, { cost: 1, modelCall: modelCall({ cause: "start" }) })), { message: "", harnessId: "antigravity" });
    const page = await renderPage({ loadIssues: async () => issueReport([lost]) });
    await act(async () => rows(page)[0]!.click());
    expect(placeOf(page)).toEqual([]);
    expect(factOf(page)).toBe("连请求开头都没有命中。这个 Agent 的会话不记录请求内容，查不到原因。");
  });

  it("lets a failed read of the steps be retried", async () => {
    const loadIssueSteps = vi.fn()
      .mockRejectedValueOnce(new Error("locked"))
      .mockResolvedValueOnce(issueSteps([step("pi:b:1", "second")]));
    const page = await renderPage({ loadIssues: async () => issueReport([timeouts()]), loadIssueSteps });
    await act(async () => rows(page)[0]!.click());
    expect(page.querySelector("[role=alert]")?.textContent).toContain("读取步骤失败");
    await act(async () => buttonWithText(page.querySelector("[role=alert]")!, "重试").click());
    expect(hits(page)[0]).toContain("second");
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
      previousCachedTokens: 0,
      previousCostUsd: 0,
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
