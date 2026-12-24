import { afterEach, describe, expect, it } from "vitest";

import { createInMemoryStore } from "../core/sqlite/test-session-store";
import type { SessionStore } from "../core/session-store";
import { searchLocalKnowledge } from "./session-backend-search";

describe("local session search response", () => {
  let store: SessionStore;

  afterEach(async () => {
    await store.close();
  });

  async function addSession(id: string, daysAgo: number, contents: string[]) {
    const timestamp = Date.now() - daysAgo * 86_400_000;
    await store.upsertIndexedSession({
      sessionKey: `codex-cli:${id}`, rawId: id, source: "codex-cli", projectPath: "/repo", filePath: `/fixture/${id}.jsonl`,
      originalTitle: "Debugging", firstQuestion: contents[0], timestamp,
      fileMtimeMs: timestamp, fileSize: 1, prUrl: null, prNumber: null,
    }, contents.map((content, index) => ({
      role: index % 2 === 0 ? "user" : "assistant", content, timestamp: new Date(timestamp + index).toISOString(), index,
    })));
  }

  it("ranks phrases, same-message and same-turn coverage before recency and truncation for agents only", async () => {
    store = createInMemoryStore();
    for (let i = 0; i < 51; i++) {
      await addSession(`split-${i}`, i, ["debug", "Redirect329", "loginCallback"]);
    }
    await addSession("turn", 100, ["Redirect329", "check loginCallback"]);
    await addSession("message", 150, ["debug", "loginCallback returned Redirect329"]);
    await addSession("phrase", 200, ["debug", "Fix Redirect329 loginCallback by updating the redirect URI"]);
    await addSession("hidden", 0, ["Redirect329 loginCallback"]);
    await store.setHidden("codex-cli:hidden", true);

    const query = "Redirect329 loginCallback";
    expect((await store.searchSessions({ query, limit: 1 }))[0].rawId).toBe("split-0");
    const result = await searchLocalKnowledge(store, { query, limit: 5 });
    expect(result.sessions.map(s => s.sessionKey)).toEqual([
      "codex-cli:phrase", "codex-cli:message", "codex-cli:turn", "codex-cli:split-0", "codex-cli:split-1",
    ]);
  });

  it("prefers a complete identifier to a newer substring without losing partial matches", async () => {
    store = createInMemoryStore();
    await addSession("prefix", 0, ["debug", "ERR_TIMEOUT_EXTRA"]);
    await addSession("exact", 200, ["debug", "Failed with [ERR_TIMEOUT]."]);
    const result = await searchLocalKnowledge(store, { query: "ERR_TIMEOUT", limit: 2 });
    expect(result.sessions.map(s => s.sessionKey)).toEqual(["codex-cli:exact", "codex-cli:prefix"]);
  });

  it("puts active experience cards with their dated sources before matching sessions", async () => {
    store = createInMemoryStore();
    await store.upsertIndexedSession({
      sessionKey: "codex-cli:s1", rawId: "s1", source: "codex-cli", projectPath: "/repo", filePath: "/fixture/s1.jsonl",
      originalTitle: "Push fix", firstQuestion: "git push rejected", timestamp: Date.parse("2026-11-05T00:00:00.000Z"),
      fileMtimeMs: 1, fileSize: 1, prUrl: null, prNumber: null,
    }, [
      { role: "user", content: "git push rejected", timestamp: "2026-11-05T00:00:00.000Z", index: 0 },
      { role: "assistant", content: "fetch then rebase", timestamp: "2026-11-05T00:00:01.000Z", index: 1 },
    ]);
    await store.upsertIndexedSession({
      sessionKey: "codex-cli:empty", rawId: "empty", source: "codex-cli", projectPath: "/repo", filePath: "/fixture/empty.jsonl",
      originalTitle: "git push rejected", firstQuestion: "", timestamp: Date.parse("2026-11-05T00:00:00.000Z"),
      fileMtimeMs: 1, fileSize: 1, prUrl: null, prNumber: null,
    }, []);
    const repository = await store.memoryCardRepository();
    const [oldCard] = await repository.applyExtraction({
      sessionKey: "codex-cli:s1", projectPath: "/repo", firstTurnIndex: 0, lastTurnIndex: 0, candidateIds: [], model: "m", now: "2026-11-06T00:00:00.000Z",
      operations: [{ op: "create", ref: "a", kind: "experience", problem: "git push rejected", solution: "force push", failedAttempts: [], keywords: [] }],
    });
    await repository.applyExtraction({
      sessionKey: "codex-cli:s1", projectPath: "/repo", firstTurnIndex: 0, lastTurnIndex: 0, candidateIds: [oldCard!], model: "m", now: "2026-11-07T00:00:00.000Z",
      operations: [
        { op: "create", ref: "b", kind: "experience", problem: "git push rejected by remote", solution: "fetch then rebase", failedAttempts: ["force push"], keywords: ["git"] },
        { op: "supersede", id: oldCard!, replacedBy: "b" },
      ],
    });

    const result = await searchLocalKnowledge(store, { query: "push rejected", limit: 20 });

    expect(Object.keys(result)).toEqual(["cards", "sessions"]);
    expect(result.cards).toEqual([expect.objectContaining({
      kind: "experience",
      problem: "git push rejected by remote",
      solution: "fetch then rebase",
      failedAttempts: ["force push"],
      project: "/repo",
      sources: [{ sessionKey: "codex-cli:s1", firstTurnIndex: 0, lastTurnIndex: 0, lastTurnAt: "2026-11-05T00:00:00.000Z" }],
    })]);
    expect(result.sessions.map((session) => session.sessionKey)).toEqual(["codex-cli:s1"]);
    expect((await searchLocalKnowledge(store, { query: "", limit: 20 })).cards).toEqual([]);
  });
});
