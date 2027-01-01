// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveSessionSnapshot, SessionStats } from "../../../../core/types";
import { useWorkbenchOverview } from "./use-workbench-overview";

const stats: SessionStats = { total: { sessionCount: 7, messageCount: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 }, bySource: [], dailyTokenUsage: [], previousTotal: null, range: { period: "today", since: null, until: 0 } };
let root: Root, host: HTMLDivElement;
let current: ReturnType<typeof useWorkbenchOverview>;
const api = { getStats: vi.fn(async () => stats), getQuotas: vi.fn(async () => ({ generatedAt: "", providers: [] })), getLiveSessions: vi.fn(async (): Promise<LiveSessionSnapshot> => ({ generatedAt: "", sessions: [] })), searchSessionPage: vi.fn(async () => ({ sessions: [], totalCount: 0, hasMore: false })), getRecentAgentObservability: vi.fn(async () => ({ agents: [] })), onQuotaUpdated: vi.fn(() => vi.fn()) };
function Harness({ active }: { active: boolean }) { current = useWorkbenchOverview("zh", active); return null; }
async function render(active: boolean) { await act(async () => root.render(<Harness active={active} />)); }
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
beforeEach(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers(); vi.clearAllMocks();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  Object.defineProperty(window, "sessionSearch", { value: api, configurable: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

it("pauses workbench requests off-page while keeping global activity detection and refreshes on return", async () => {
  await render(false); await advance(120_000);
  expect(api.getStats).not.toHaveBeenCalled(); expect(api.getQuotas).not.toHaveBeenCalled(); expect(api.searchSessionPage).not.toHaveBeenCalled();
  expect(current.stats).toBeNull();
  expect(api.getLiveSessions).toHaveBeenCalled();
  await render(true); await advance(301);
  expect(api.getStats).toHaveBeenCalledTimes(1); expect(api.getQuotas).toHaveBeenCalledTimes(1); expect(api.searchSessionPage).toHaveBeenCalled();
  const searches = api.searchSessionPage.mock.calls.length, lives = api.getLiveSessions.mock.calls.length;
  await render(false); await advance(120_000);
  await act(async () => { await current.loadStats(); await current.loadSessions(); await current.loadQuotas(); });
  expect(api.getStats).toHaveBeenCalledTimes(1); expect(api.getQuotas).toHaveBeenCalledTimes(1); expect(api.searchSessionPage).toHaveBeenCalledTimes(searches);
  expect(api.getLiveSessions.mock.calls.length).toBeGreaterThan(lives);
  await render(true); await advance(301);
  expect(api.getStats).toHaveBeenCalledTimes(2); expect(api.getQuotas).toHaveBeenCalledTimes(2);
});

it("pauses workbench polling in hidden windows and cleans up listeners and timers", async () => {
  await render(true); await advance(301);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await advance(120_000);
  expect(api.getStats).toHaveBeenCalledTimes(1); expect(api.getQuotas).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  const lives = api.getLiveSessions.mock.calls.length; await advance(120_000);
  expect(api.getLiveSessions).toHaveBeenCalledTimes(lives);
  expect(api.onQuotaUpdated.mock.results[0].value).toHaveBeenCalledOnce();
});

it("shares an in-flight statistics request and ignores a result from before leaving the page", async () => {
  let resolve!: (value: SessionStats) => void;
  api.getStats.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await render(true); await advance(1);
  let first!: Promise<void>, second!: Promise<void>;
  await act(async () => { first = current.loadStats(); second = current.loadStats(); });
  expect(api.getStats).toHaveBeenCalledTimes(1);
  await render(false);
  await act(async () => { resolve({ ...stats, total: { ...stats.total, sessionCount: 999 } }); await Promise.all([first, second]); });
  expect(current.stats).toBeNull();
  await render(true); await advance(1);
  expect(current.stats?.total.sessionCount).toBe(7); expect(api.getStats).toHaveBeenCalledTimes(2);
});

it("shows usage while recent agents are still loading and shares that analysis across periods", async () => {
  let finish!: (value: { agents: [] }) => void;
  api.getRecentAgentObservability.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await render(true); await advance(1);
  expect(current.stats?.total.sessionCount).toBe(7);
  expect(current.recentAgents).toBeNull();
  await act(async () => current.setStatsPeriod("today")); await advance(1);
  expect(api.getRecentAgentObservability).toHaveBeenCalledOnce();
  await act(async () => finish({ agents: [] }));
  expect(current.recentAgents).toEqual({ agents: [] });
});

it("rechecks both snapshots when the workbench returns and bypasses them on manual refresh", async () => {
  await render(true); await advance(1);
  await render(false); await render(true); await advance(1);
  expect(api.getRecentAgentObservability).toHaveBeenCalledTimes(2);
  await act(async () => current.refreshStats());
  expect(api.getStats).toHaveBeenLastCalledWith(expect.objectContaining({ period: "sevenDay" }), true);
  expect(api.getRecentAgentObservability).toHaveBeenLastCalledWith(true);
});

it("starts fresh after a mutation instead of sharing an older query", async () => {
  let resolve!: (value: SessionStats) => void;
  api.getStats.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await render(true); await advance(1);
  await act(async () => current.loadStats(true));
  expect(api.getStats).toHaveBeenCalledTimes(2);
  expect(current.stats?.total.sessionCount).toBe(7);
  await act(async () => resolve({ ...stats, total: { ...stats.total, sessionCount: 999 } }));
  expect(current.stats?.total.sessionCount).toBe(7);
});

it("includes all session origins in workbench usage and recent sessions", async () => {
  await render(true); await advance(301);
  expect(api.getStats).toHaveBeenCalledWith({ period: "sevenDay", origin: "all", dailyHistoryDays: 365 }, false);
  expect(api.searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({ origin: "all" }));
  await act(async () => current.setStatsPeriod("today")); await advance(301);
  expect(api.getStats).toHaveBeenLastCalledWith({ period: "today", origin: "all", dailyHistoryDays: 365 }, false);
});

it("keeps recent agents across period switches and reloads them after a mutation", async () => {
  await render(true); await advance(301);
  expect(api.getRecentAgentObservability).toHaveBeenCalledTimes(1);
  expect(current.recentAgents).toEqual({ agents: [] });
  await act(async () => current.setStatsPeriod("today")); await advance(301);
  expect(api.getRecentAgentObservability).toHaveBeenCalledTimes(1);
  await act(async () => current.loadStats(true));
  expect(api.getRecentAgentObservability).toHaveBeenCalledTimes(2);
  api.getRecentAgentObservability.mockRejectedValueOnce(new Error("query failed"));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await act(async () => current.loadStats(true));
  expect(current.recentAgentsFailed).toBe(true);
  expect(current.stats?.total.sessionCount).toBe(7);
});

it("avoids double-fetching quotas on generatedAt updates and skips session reloads on unchanged live polls", async () => {
  api.getQuotas.mockImplementation(async () => ({ generatedAt: new Date(Date.now()).toISOString(), providers: [] }));
  api.getLiveSessions.mockImplementation(async () => ({
    generatedAt: new Date(Date.now()).toISOString(),
    sessions: [{ family: "codex", rawId: "s-1", pid: 42 }],
  }));
  await render(true);
  await advance(500);
  expect(api.getQuotas).toHaveBeenCalledTimes(1);
  const initialSearches = api.searchSessionPage.mock.calls.length;
  const initialLiveCalls = api.getLiveSessions.mock.calls.length;

  // Next 30s poll returns identical sessions with a new generatedAt -> no extra searchSessionPage.
  await advance(30_000);
  expect(api.getLiveSessions.mock.calls.length).toBeGreaterThan(initialLiveCalls);
  expect(api.searchSessionPage).toHaveBeenCalledTimes(initialSearches);
  expect(api.getQuotas).toHaveBeenCalledTimes(1);
});

it("caches stats per period and keeps previous stats visible while switching periods", async () => {
  const stats7d: SessionStats = { ...stats, total: { ...stats.total, sessionCount: 7 }, range: { period: "sevenDay", since: 0, until: 100 } };
  const stats30d: SessionStats = { ...stats, total: { ...stats.total, sessionCount: 30 }, range: { period: "thirtyDay", since: 0, until: 100 } };
  let resolve30d!: (value: SessionStats) => void;
  api.getStats.mockImplementation(((opts?: { period?: string }) => {
    if (opts?.period === "thirtyDay") {
      return new Promise<SessionStats>((done) => { resolve30d = done; });
    }
    return Promise.resolve(stats7d);
  }) as () => Promise<SessionStats>);
  await render(true);
  await advance(1);
  expect(current.stats?.range.period).toBe("sevenDay");

  await act(async () => current.setStatsPeriod("thirtyDay"));
  await advance(1);
  // While thirtyDay is loading, sevenDay remains displayed instead of blanking.
  expect(current.stats?.range.period).toBe("sevenDay");
  await act(async () => { resolve30d(stats30d); });
  expect(current.stats?.range.period).toBe("thirtyDay");

  // Switching back to sevenDay shows cached sevenDay immediately before revalidation finishes.
  let resolve7dRefresh!: (value: SessionStats) => void;
  api.getStats.mockImplementationOnce(() => new Promise((done) => { resolve7dRefresh = done; }));
  await act(async () => current.setStatsPeriod("sevenDay"));
  await advance(1);
  expect(current.stats?.range.period).toBe("sevenDay");
  expect(current.stats?.total.sessionCount).toBe(7);
  await act(async () => { resolve7dRefresh({ ...stats7d, total: { ...stats7d.total, sessionCount: 8 } }); });
  expect(current.stats?.total.sessionCount).toBe(8);
});
