import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteDatabase } from "./database";
import { SQLITE_MIGRATIONS } from "./schema";
import { SqliteSessionRepository } from "./session-repository";
import { SqliteSessionSearchRepository } from "./session-search-repository";
import { indexPendingHanTurns } from "./han-search";
import { compactStorage } from "./storage-compaction";

let dir: string;
let db: SqliteDatabase;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "han-index-"));
  db = SqliteDatabase.open(path.join(dir, "test.sqlite"), { migrations: SQLITE_MIGRATIONS.filter(m => m.version < 22) });
  await db.initialize();
  await new SqliteSessionRepository(db).upsertIndexedSession({
    sessionKey: "codex:test",
    rawId: "test",
    source: "codex-cli",
    projectPath: "/fixtures",
    filePath: "/fixtures/test.jsonl",
    originalTitle: "test",
    firstQuestion: "test",
    timestamp: 100,
    fileMtimeMs: 200,
    fileSize: 100,
    prUrl: null,
    prNumber: null,
    gitBranch: null,
  }, [
    { role: "user", content: "登录登登登，甲。乙 甲x乙 甲 乙 甲🙂乙 甲，乙 甲\n乙", timestamp: "2026-01-01T00:00:00Z", index: 0 },
    { role: "assistant", content: "ok", timestamp: "2026-01-01T00:00:01Z", index: 1 },
    { role: "user", content: "缓存区 𠀀𠀁", timestamp: "2026-01-01T00:00:02Z", index: 2 },
  ]);
  await db.close();
  db = SqliteDatabase.open(db.filePath, { migrations: SQLITE_MIGRATIONS });
  await db.initialize();
});

afterEach(async () => {
  await db.close();
  rmSync(dir, { recursive: true });
});

function hits(term: string) {
  return db.all("select rowid from session_turns_han where session_turns_han match ?", term);
}

it("matches pending and indexed Han characters and overlapping pairs across turns", async () => {
  const search = new SqliteSessionSearchRepository(db);
  const queries = ["登录", "录登", "登登", "𠀀𠀁", "缓存区", "甲x", "乙", "𠀀", "登 AND 存"];
  const pending = await Promise.all(queries.map(query => search.searchSessions({ query })));
  await indexPendingHanTurns(db);
  expect(hits("乙")).toHaveLength(1);
  expect(hits("𠀀")).toHaveLength(1);
  for (const [i, query] of queries.entries()) {
    expect(pending[i]).toHaveLength(1);
    expect(await search.searchSessions({ query })).toEqual(pending[i]);
  }
  expect(await search.searchSessions({ query: "龘" })).toEqual([]);
  expect(await search.searchSessions({ query: '"乙"' })).toEqual(await search.searchSessions({ query: "乙" }));
  expect(await search.searchSessions({ query: "甲乙" })).toEqual([]);
  const query = "登录 AND 𠀀𠀁";
  const page = await search.searchSessionPage({ query });
  expect(page).toMatchObject({ totalCount: 1, sessions: [{ turnMatchCount: 2 }] });
  expect(page.sessions[0].matchHits?.map((hit) => hit.turnIndex)).toEqual([0, 1]);
  expect(await search.searchSessions({ query })).toEqual(page.sessions);
});

it("combines indexed and pending matches while a backfill is interrupted", async () => {
  db.exec(`with recursive numbers(n) as (values(2) union all select n + 1 from numbers where n < 80)
    insert into session_turns(id, session_key, turn_index, derivation_version, search_text)
    select 'extra-' || n, 'codex:test', n, 1, '会话' from numbers`);
  const search = new SqliteSessionSearchRepository(db);
  const indexing = indexPendingHanTurns(db);
  try {
    expect(hits("会话").length).toBeGreaterThan(0);
    expect(hits("会话").length).toBeLessThan(79);
    db.run("update session_turns set search_text = '改动' where id = 'extra-2'");
    db.run("delete from session_turns where id = 'extra-80'");
    expect(await search.searchSessions({ query: "改 AND 会话" })).toMatchObject([{ turnMatchCount: 78 }]);
  } finally {
    await indexing;
  }
  await indexPendingHanTurns(db);
  expect(hits("改")).toHaveLength(1);
  expect(hits("会话")).toHaveLength(77);
});

it("includes legacy writes immediately, removes stale terms, and respects rollback and cascade", async () => {
  await indexPendingHanTurns(db);
  await db.close();
  db = SqliteDatabase.open(db.filePath);
  const search = new SqliteSessionSearchRepository(db);
  expect(hits("登录")).toHaveLength(1);
  db.run(`insert into session_turns(id, session_key, turn_index, derivation_version, search_text)
    values ('extra', 'codex:test', 2, 1, ?)`, "a".repeat(200_000) + "甲\0乙𠀀");
  expect(await search.searchSessions({ query: "乙𠀀" })).toHaveLength(1);
  await indexPendingHanTurns(db);
  expect(hits("甲乙")).toEqual([]);
  expect(hits("乙𠀀")).toHaveLength(1);
  db.run("update session_turns set search_text = '更新' where id = 'extra'");
  expect(await search.searchSessions({ query: "乙𠀀" })).toEqual([]);
  expect(await search.searchSessions({ query: "更" })).toHaveLength(1);
  await indexPendingHanTurns(db);
  expect(() => db.transactionSync(() => {
    db.run("delete from session_turns where id = 'extra'");
    expect(hits("更新")).toEqual([]);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(hits("更新")).toHaveLength(1);
  db.run("delete from sessions where session_key = 'codex:test'");
  expect(hits("更新")).toEqual([]);
  expect(hits("登录")).toEqual([]);
});

it("discards postings after shrinking storage because VACUUM may renumber turns", async () => {
  await indexPendingHanTurns(db);
  db.run("delete from session_turns_han");
  db.run("insert into session_turns_han(rowid, terms) select rowid, '错位' from session_turns");
  db.run("insert or replace into storage_compaction(step, next_rowid) values ('space', 0)");
  expect(compactStorage(db, { budgetMs: 10_000, reclaimSpace: true })).toBe("done");
  const search = new SqliteSessionSearchRepository(db);
  for (let pass = 0; pass < 2; pass++) {
    expect(await search.searchSessions({ query: "登录" })).toHaveLength(1);
    expect(await search.searchSessions({ query: "错位" })).toEqual([]);
    await indexPendingHanTurns(db);
  }
  expect(hits("登录")).toHaveLength(1);
});
