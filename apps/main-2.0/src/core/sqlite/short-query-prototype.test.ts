import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SqliteDatabase } from "./database";
import { SQLITE_MIGRATIONS } from "./schema";
import { SqliteSessionRepository } from "./session-repository";
import { SqliteSessionSearchRepository } from "./session-search-repository";
import { installPrototype } from "./short-query-prototype";

let dir: string;
let db: SqliteDatabase;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "han-index-"));
  db = SqliteDatabase.open(path.join(dir, "test.sqlite"), { migrations: SQLITE_MIGRATIONS });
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
});

afterEach(async () => {
  await db.close();
  rmSync(dir, { recursive: true });
});

function hits(term: string) {
  return db.all("select rowid from session_turns_han where session_turns_han match ?", term);
}

it("backfills overlapping Han pairs and preserves cross-turn results and other query paths", async () => {
  installPrototype(db);
  const search = new SqliteSessionSearchRepository(db);
  for (const query of ["登录", "录登", "登登", "𠀀𠀁", "缓存区", "甲x", "乙"]) {
    expect(await search.searchSessions({ query })).toHaveLength(1);
  }
  expect(await search.searchSessions({ query: "甲乙" })).toEqual([]);
  const query = "登录 AND 𠀀𠀁";
  const page = await search.searchSessionPage({ query });
  expect(page).toMatchObject({ totalCount: 1, sessions: [{ turnMatchCount: 2 }] });
  expect(page.sessions[0].matchHits?.map((hit) => hit.turnIndex)).toEqual([0, 1]);
  expect(await search.searchSessions({ query })).toEqual(page.sessions);
});

it("rolls back a failed install and maintains postings across reopen, rollback and cascade", async () => {
  db.exec("create trigger session_turns_han_ai after insert on session_turns begin select 1; end");
  expect(() => installPrototype(db)).toThrow(/already exists/);
  db.exec("drop trigger session_turns_han_ai");
  installPrototype(db);
  await db.close();
  db = SqliteDatabase.open(db.filePath);
  expect(hits("登录")).toHaveLength(1);
  db.run(`insert into session_turns(id, session_key, turn_index, derivation_version, search_text)
    values ('extra', 'codex:test', 2, 1, ?)`, "a".repeat(200_000) + "甲\0乙𠀀");
  expect(hits("甲乙")).toEqual([]);
  expect(hits("乙𠀀")).toHaveLength(1);
  db.run("update session_turns set search_text = '更新' where id = 'extra'");
  expect(hits("乙𠀀")).toEqual([]);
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
