import { afterEach, describe, expect, it } from "vitest";

import { createInMemoryStore } from "../core/sqlite/test-session-store";
import type { SessionStore } from "../core/session-store";
import { searchLocalKnowledge } from "./session-backend-search";

describe("local session search response", () => {
  let store: SessionStore;

  afterEach(async () => {
    await store.close();
  });

  async function addSession(id: string, daysAgo: number, contents: string[], overrides: { projectPath?: string; originalTitle?: string } = {}) {
    const timestamp = Date.now() - daysAgo * 86_400_000;
    await store.upsertIndexedSession({
      sessionKey: `codex-cli:${id}`, rawId: id, source: "codex-cli", projectPath: "/repo", filePath: `/fixture/${id}.jsonl`,
      originalTitle: "Debugging", firstQuestion: contents[0], timestamp,
      fileMtimeMs: timestamp, fileSize: 1, prUrl: null, prNumber: null, ...overrides,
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

  it("matches a project by folder name or by path in any case with or without the Windows prefix", async () => {
    store = createInMemoryStore();
    await addSession("main", 0, ["fix retry"], { projectPath: "\\\\?\\G:\\Code\\Recall" });
    await addSession("worktree", 1, ["fix retry"], { projectPath: "C:\\orca\\Recall\\nereid" });
    await addSession("other", 2, ["fix retry"], { projectPath: "G:\\Code\\Recall-old" });
    const keys = async (project: string) =>
      (await searchLocalKnowledge(store, { query: "retry", project, limit: 5 })).sessions.map(s => s.sessionKey);
    expect(await keys("recall")).toEqual(["codex-cli:main", "codex-cli:worktree"]);
    expect(await keys("g:/code/RECALL/")).toEqual(["codex-cli:main"]);
    expect(await keys("Code\\Recall")).toEqual([]);
    expect(await keys("missing")).toEqual([]);
  });

  it("lifts scattered title terms over newer body matches until the title is old", async () => {
    store = createInMemoryStore();
    await addSession("body", 0, ["debug", "gateway sends a timeout"]);
    await addSession("title", 20, ["debug", "done"], { originalTitle: "Gateway request timeout" });
    await addSession("old-title", 300, ["debug", "done"], { originalTitle: "Gateway request timeout" });
    expect((await store.searchSessions({ query: "timeout gateway" })).map(s => s.rawId)).toEqual(["title", "body", "old-title"]);
  });

  it("lists the asking conversation last without hiding it", async () => {
    store = createInMemoryStore();
    await addSession("asking", 0, ["retry policy"]);
    await addSession("past", 30, ["retry policy"]);
    const search = async (limit: number) => (await searchLocalKnowledge(store, { query: "retry policy", limit, callerSessionIds: ["asking"] }))
      .sessions.map(s => s.sessionKey);
    expect(await search(5)).toEqual(["codex-cli:past", "codex-cli:asking"]);
    expect(await search(1)).toEqual(["codex-cli:past"]);
  });

  describe("when too few sessions contain every word", () => {
    const search = async (query: string, options: { limit?: number; callerSessionIds?: string[] } = {}) =>
      (await searchLocalKnowledge(store, { query, limit: 20, ...options })).sessions
        .map(({ sessionKey, missingTerms }) => [sessionKey.replace("codex-cli:", ""), missingTerms]);

    it("adds the closest sessions after the full matches and names the words they lack", async () => {
      store = createInMemoryStore();
      await addSession("full", 300, ["网关压测", "capacity_probe 跑在两个节点上"]);
      await addSession("close", 90, ["网关压测怎么做", "先看节点的连接数"]);
      await addSession("noise", 0, ["节点图换个颜色", "好了"]);
      for (let i = 0; i < 6; i++) await addSession(`other-${i}`, 0, ["改一下节点图标", "好了"]);

      expect(await search("网关 压测 capacity_probe 节点")).toEqual([["full", undefined], ["close", ["capacity_probe"]]]);
      expect(await search("网关 压测 missing_word 节点")).toEqual([["close", ["missing_word"]], ["full", ["missing_word"]]]);
      expect(await search("网关 压测 missing_word 节点", { limit: 1 })).toEqual([["close", ["missing_word"]]]);
      const [hit] = (await searchLocalKnowledge(store, { query: "网关 连接数量 capacity", limit: 1 })).sessions[0].hits;
      expect(hit).toMatchObject({ turnIndex: 0, snippet: expect.stringContaining("连接数"), matchedTerms: ["连接数"] });
    });

    it("finds a word written together with another one", async () => {
      store = createInMemoryStore();
      await addSession("deploy", 0, ["把素材放进 workspace", "上传完成"]);
      await addSession("other", 0, ["你好", "在"]);
      expect(await search("上传到workspace 素材")).toEqual([["deploy", ["上传到workspace"]]]);
    });

    it("returns nothing for a single unknown word, for words in quotes or joined by AND", async () => {
      store = createInMemoryStore();
      await addSession("one", 0, ["网关压测", "两个节点"]);
      expect(await search("dpsk1214")).toEqual([]);
      expect(await search("网关压测报告")).toEqual([]);
      expect(await search('"网关压测" missing_word')).toEqual([]);
      expect(await search("网关压测 AND missing_word")).toEqual([]);
      expect(await search("网关压测 missing_word")).toEqual([["one", ["missing_word"]]]);
    });

    it("leaves out the asking conversation, whose own text repeats the query", async () => {
      store = createInMemoryStore();
      await addSession("asking", 0, ["网关 压测 节点 都搜一下"]);
      await addSession("past", 30, ["网关压测", "两个节点"]);
      for (let i = 0; i < 6; i++) await addSession(`other-${i}`, 0, ["你好", "在"]);
      expect(await search("网关 压测 节点 missing_word", { callerSessionIds: ["asking"] })).toEqual([["past", ["missing_word"]]]);
    });

    it("keeps them apart from the counted page in the desktop list", async () => {
      store = createInMemoryStore();
      await addSession("full", 1, ["gateway restart timeout"]);
      await addSession("partial", 0, ["gateway restart"]);
      await addSession("hidden", 0, ["gateway restart"]);
      await store.setHidden("codex-cli:hidden", true);
      for (let i = 0; i < 4; i++) await addSession(`other-${i}`, 0, ["hello"]);
      const query = "gateway restart timeout";
      const page = await store.searchSessionPage({ query });
      expect(page).toMatchObject({ totalCount: 1, hasMore: false });
      expect(page.sessions.map((session) => session.rawId)).toEqual(["full"]);
      expect(page.partialMatches?.map((session) => [session.rawId, session.missingTerms])).toEqual([["partial", ["timeout"]]]);
      expect((await store.searchSessionPage({ query, offset: 30 })).partialMatches).toEqual([]);

      for (let i = 0; i < 4; i++) await addSession(`more-${i}`, 1, [query]);
      expect((await store.searchSessionPage({ query })).partialMatches).toEqual([]);
    });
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
