import { afterEach, expect, it } from "vitest";
import { createInMemoryStore } from "../core/sqlite/test-session-store";
import { searchLocalKnowledge } from "./session-backend-search";

let store: ReturnType<typeof createInMemoryStore>;
afterEach(async () => store.close());

async function indexTurns(turns: string[][]) {
  store = createInMemoryStore();
  const messages = turns.flatMap(([question, answer]) => [
    { role: "user" as const, content: question },
    { role: "assistant" as const, content: answer ?? "ok" },
  ]);
  await store.upsertIndexedSession({
    sessionKey: "codex-cli:fixture", rawId: "fixture", source: "codex-cli",
    projectPath: "/repo", filePath: "/repo/fixture.jsonl", originalTitle: "test",
    firstQuestion: turns[0][0], timestamp: 1, fileMtimeMs: 1, fileSize: 1, prUrl: null, prNumber: null,
  }, messages.map((message, index) => ({ ...message, index, timestamp: new Date(index * 1000).toISOString() })));
}

it("exposes late evidence before repeating a common term and preserves desktop hit order", async () => {
  await indexTurns([...Array.from({ length: 8 }, () => ["retry failed"]), ["terminal closed"]]);
  const query = "retry terminal";
  const [session] = (await searchLocalKnowledge(store, { query, limit: 5 })).sessions;
  expect(session.matchedTurns).toBe(9);
  expect(session.hits).toMatchObject([
    { turnIndex: 0, messageIndex: 0, snippet: "retry failed", matchedTerms: ["retry"] },
    { turnIndex: 8, messageIndex: 16, snippet: "terminal closed", matchedTerms: ["terminal"] },
  ]);
  const [desktop] = await store.searchSessions({ query });
  expect(desktop.matchHits?.map(hit => hit.turnIndex)).toEqual([0, 1, 2]);
});

it("keeps complementary question and answer evidence at their original message indices", async () => {
  await indexTurns([["old deployment"], ["How to unblock deployment?", "Restart workerRestart service"]]);
  const [session] = (await searchLocalKnowledge(store, { query: "deployment workerRestart", limit: 5 })).sessions;
  expect(session.matchedTurns).toBe(2);
  expect(session.hits).toMatchObject([
    { turnIndex: 1, messageIndex: 2, role: "user", snippet: "How to unblock deployment?" },
    { turnIndex: 1, messageIndex: 3, role: "assistant", snippet: "Restart workerRestart service" },
  ]);
});

it("focuses on the full error even when one query word appears much earlier", async () => {
  await indexTurns([["Socket " + "trace ".repeat(100) + "socket refused"]]);
  const [session] = (await searchLocalKnowledge(store, { query: "socket refused", limit: 5 })).sessions;
  expect(session.hits).toHaveLength(1);
  expect(session.hits[0].snippet).toContain("socket refused");
});

it("anchors separate excerpts when two matches in a long message cannot fit in one", async () => {
  await indexTurns([["部署" + "测试".repeat(400) + "回滚"]]);
  const [session] = (await searchLocalKnowledge(store, { query: "部署 回滚", limit: 5 })).sessions;
  expect(session.hits).toMatchObject([
    { messageIndex: 0, snippet: expect.stringContaining("部署"), matchedTerms: ["部署"] },
    { messageIndex: 0, snippet: expect.stringContaining("回滚"), matchedTerms: ["回滚"] },
  ]);
});

it("skips repeated excerpts while retaining up to three distinct turns for one keyword", async () => {
  await indexTurns([["retry now"], ["retry  now"], ["retry later"], ["retry once"], ["retry again"]]);
  const [session] = (await searchLocalKnowledge(store, { query: "retry", limit: 5 })).sessions;
  expect(session.hits.map(hit => hit.snippet)).toEqual(["retry now", "retry later", "retry once"]);
});
