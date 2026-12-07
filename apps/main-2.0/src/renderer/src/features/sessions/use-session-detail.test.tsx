// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionSearchResult, SessionTurnDetail, SessionTurnSummary } from "../../../../core/types";
import { sessionReadCache } from "./session-read-cache";
import { useSessionDetail } from "./use-session-detail";

it("paints cached turns immediately, revalidates, shares turn reads and isolates changed sessions", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const session = {
    sessionKey: "codex:a", fileMtimeMs: 1, fileSize: 10,
    bestTurn: { turnId: "turn-a", turnIndex: 0, sourceMessageIndex: 0, startedAt: null, snippet: "match", matchedTerms: ["match"] },
  } as SessionSearchResult;
  const turns = [{ id: "turn-a" }] as SessionTurnSummary[];
  const api = { getSession: vi.fn().mockResolvedValue(session), listSessionTurns: vi.fn().mockResolvedValue(turns), getSessionTurn: vi.fn().mockResolvedValue({ id: "turn-a" }) };
  Object.defineProperty(window, "sessionSearch", { configurable: true, value: api });
  const error = vi.fn();
  let hook!: ReturnType<typeof useSessionDetail>;
  const container = document.createElement("div");
  const root = createRoot(container);
  function Harness() { hook = useSessionDetail(error); return createElement("div", null, hook.turnsLoading ? "Loading" : hook.turns.map(t => t.id).join(",")); }
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => hook.openLocal(session, {
      messageIndex: 0, role: "assistant", timestamp: "2026-08-10T10:00:00.000Z", snippet: "match", matchedTerms: ["match"],
    }));
    expect(hook.matchedTurnId).toBe("turn-a");
    await act(async () => { await hook.openLocal(session); });
    expect(hook.matchedTurnId).toBeNull();
    expect(hook.matchedMessageIndex).toBeNull();
    await hook.loadTurn(session, "turn-a");
    await act(async () => hook.closeLocal());
    let finish!: (value: SessionSearchResult | null) => void;
    api.getSession.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let opening!: Promise<void>;
    await act(async () => { opening = hook.openLocal(session); });
    expect(container.textContent).toBe("turn-a");
    expect(hook.turnsLoading).toBe(false);
    expect(hook.matchedTurnId).toBeNull();
    await hook.loadTurn(session, "turn-a");
    expect(api.getSessionTurn).toHaveBeenCalledTimes(1);
    await act(async () => { finish(null); await opening; });
    expect(hook.detail).toBeNull();
    expect(hook.turns).toEqual([]);
    await hook.loadTurn({ ...session, fileMtimeMs: 2 }, "turn-a");
    expect(api.getSessionTurn).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it("keeps cached content on refresh errors and ignores results after switching or closing", async () => {
  const session = { sessionKey: "codex:a", fileMtimeMs: 1, fileSize: 10 } as SessionSearchResult;
  const api = { getSession: vi.fn().mockResolvedValue(session), listSessionTurns: vi.fn().mockResolvedValue([{ id: "a" }]) };
  Object.defineProperty(window, "sessionSearch", { configurable: true, value: api });
  const error = vi.fn();
  let hook!: ReturnType<typeof useSessionDetail>;
  const root = createRoot(document.createElement("div"));
  function Harness() { hook = useSessionDetail(error); return null; }
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => { await hook.openLocal(session); });
    api.getSession.mockRejectedValueOnce(new Error("read failed"));
    await act(async () => { await hook.openLocal(session); });
    expect(hook.turns).toEqual([{ id: "a" }]);
    expect(error).toHaveBeenCalledTimes(1);
    let finish!: (value: SessionSearchResult) => void;
    api.getSession.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    let opening!: Promise<void>;
    await act(async () => { opening = hook.openLocal(session); });
    await act(async () => hook.closeLocal());
    await act(async () => { finish(session); await opening; });
    expect(hook.detail).toBeNull();
    expect(hook.turns).toEqual([]);
  } finally { await act(async () => root.unmount()); }
});

it("reuses cached trajectory turns and locates an SSH text hit by its source message index", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const session = { sessionKey: "ssh:fixture:codex-cli:a", environmentKind: "ssh", fileMtimeMs: 10, fileSize: 200 } as SessionSearchResult;
  const cachedTrajectory = [{ id: "turn-from-trajectory", messages: [{ sourceMessageIndex: 4 }], spans: [] }] as unknown as SessionTurnDetail[];
  const api = {
    getSession: vi.fn().mockResolvedValue(session),
    listSessionTurns: vi.fn().mockResolvedValue([{ id: "turn-from-list" }]),
  };
  Object.defineProperty(window, "sessionSearch", { configurable: true, value: api });
  const cache = sessionReadCache(window.sessionSearch);
  await cache.trajectories.read(JSON.stringify([session.sessionKey, JSON.stringify([session.fileMtimeMs, session.fileSize])]), async () => cachedTrajectory);

  let hook!: ReturnType<typeof useSessionDetail>;
  const root = createRoot(document.createElement("div"));
  function Harness() { hook = useSessionDetail(vi.fn()); return null; }
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => { await hook.openLocal(session); });
    expect(api.getSession).toHaveBeenCalledTimes(1);
    expect(api.listSessionTurns).not.toHaveBeenCalled();
    expect(hook.turns).toEqual(cachedTrajectory);
    await act(async () => hook.openLocal(session, {
      messageIndex: 4, role: "assistant", timestamp: "", snippet: "卸载", matchedTerms: ["卸载"],
    }));
    expect(hook.matchedTurnId).toBe("turn-from-trajectory");
  } finally { await act(async () => root.unmount()); }
});

it("shares an in-flight trajectory read instead of firing a duplicate listSessionTurns query", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const session = { sessionKey: "deepseek:inflight", fileMtimeMs: 12, fileSize: 300 } as SessionSearchResult;
  const inflightTurns = [{ id: "turn-from-inflight", messages: [], spans: [] }] as unknown as SessionTurnDetail[];
  let resolveTrajectory!: (value: SessionTurnDetail[]) => void;
  const api = {
    getSession: vi.fn().mockResolvedValue(session),
    listSessionTurns: vi.fn().mockResolvedValue([{ id: "turn-from-list" }]),
  };
  Object.defineProperty(window, "sessionSearch", { configurable: true, value: api });
  const cache = sessionReadCache(window.sessionSearch);
  const trajectoryKey = JSON.stringify([session.sessionKey, JSON.stringify([session.fileMtimeMs, session.fileSize])]);
  const pending = cache.trajectories.read(
    trajectoryKey,
    () => new Promise<SessionTurnDetail[]>((resolve) => { resolveTrajectory = resolve; }),
  );

  let hook!: ReturnType<typeof useSessionDetail>;
  const root = createRoot(document.createElement("div"));
  function Harness() { hook = useSessionDetail(vi.fn()); return null; }
  try {
    await act(async () => root.render(createElement(Harness)));
    let opening!: Promise<void>;
    await act(async () => { opening = hook.openLocal(session); });
    await act(async () => {
      resolveTrajectory(inflightTurns);
      await pending;
      await opening;
    });
    expect(api.getSession).toHaveBeenCalledTimes(1);
    expect(api.listSessionTurns).not.toHaveBeenCalled();
    expect(hook.turns).toEqual(inflightTurns);
  } finally { await act(async () => root.unmount()); }
});
