import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SimilarRequest } from "../../shared/ipc/similar-sessions";
import { SqliteDatabase } from "./database";
import { SQLITE_MIGRATIONS } from "./schema";
import { indexQuestions, similarSessions } from "./similar-sessions";

const request: SimilarRequest = { query: "下载异常", origin: "ordinary", invocationSurface: "all", visibility: "default", exclude: [] };
let db: SqliteDatabase;

function add(key: string, text: string, project = "app") {
  db.run(`INSERT INTO sessions(session_key, raw_id, source, environment_id, project_path, file_path,
    original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at, message_count)
    VALUES (?, ?, 'codex-cli', 'local', ?, '', ?, ?, 10, 1, 1, 1, 1)`, key, key, project, key, text);
  db.run(`INSERT INTO session_turns(id, session_key, turn_index, source_message_index, user_text, derivation_version)
    VALUES (?, ?, 2, 6, ?, 1)`, key, key, text);
}

/** Download queries point the same way as "断点续传"; other queries and questions are orthogonal to both. */
const encode = vi.fn(async (text: string, query: boolean) => {
  const vector = new Int8Array(512);
  vector[query ? (text.includes("下载") ? 0 : 2) : (text === "断点续传" ? 0 : 1)] = 1;
  return { vector, norm: 1 };
});
const encoder = { version: "test", encode };
const load = async () => encoder;

beforeEach(async () => {
  db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
  await db.initialize();
  encode.mockClear();
});
afterEach(async () => { await db.close(); });

it("leads with term matches, fills with indexed semantic matches and abstains on unrelated queries", async () => {
  add("words", "下载异常怎么处理");
  add("meaning", "断点续传");
  add("excluded", "下载异常");
  add("hidden", "下载异常");
  add("other", "下载异常", "elsewhere");
  add("child", "下载异常");
  add("weak", "怎么处理");
  db.exec(`UPDATE sessions SET hidden=1 WHERE session_key='hidden';
    UPDATE sessions SET is_subagent=1 WHERE session_key='child';`);
  const options = { ...request, projectPath: "app", exclude: ["excluded"] };
  expect((await similarSessions(db, options, null)).map(match => match.session.sessionKey)).toEqual(["words"]);

  await expect(indexQuestions(db, "test", load, 100)).resolves.toEqual({ done: 6, total: 6 });
  encode.mockClear();
  const matches = await similarSessions(db, options, encoder);
  expect(matches.map(match => match.session.sessionKey)).toEqual(["words", "meaning"]);
  expect(matches[1].hit).toMatchObject({ turnId: "meaning", turnIndex: 2, messageIndex: 6, matchedTerms: [] });
  expect(encode.mock.calls).toEqual([["下载异常", true]]);
  await expect(similarSessions(db, { ...options, query: "红烧肉怎么处理" }, encoder)).resolves.toEqual([]);
});

it("skips agent automation prompts and matches the request inside known envelopes", async () => {
  add("orca", "[Orca: your live work now] 下载异常");
  add("ide", "# Files mentioned by the user:\n\n## a.ts\n\n## My request for Codex:\n下载异常");
  add("side", "你是专注解答旁问的独立专家。下载异常不要重复。\n为什么卡住了");
  add("broken", "# Files mentioned by the user:\n下载异常");
  const matches = await similarSessions(db, request, null);
  expect(matches.map(match => [match.session.sessionKey, match.hit.snippet])).toEqual([["ide", "下载异常"]]);
  await expect(indexQuestions(db, "test", load, 100)).resolves.toEqual({ done: 2, total: 2 });
  expect(encode.mock.calls.map(([text]) => text).sort()).toEqual(["下载异常", "为什么卡住了"]);
});

it("uses only the user request following a complete Orca handoff", async () => {
  const history = "[Conversation context carried over from an earlier agent in this chat.]\n历史内容";
  const handoff = history + "\n[End of prior conversation context. Respond to the user’s message below.]\r\n\r\n";
  add("orca", handoff + "下载异常");
  add("broken", history + "\n下载异常");
  add("empty", handoff + " \t");
  add("notice", handoff + "[Orca: 下载异常]");
  expect((await similarSessions(db, request, null)).map(row => row.hit.snippet)).toEqual(["下载异常"]);
  expect(await similarSessions(db, { ...request, query: "历史内容" }, null)).toEqual([]);
  expect(await indexQuestions(db, "test", load, 16)).toEqual({ done: 1, total: 1 });
  expect(encode.mock.calls).toEqual([["下载异常", false]]);
});

it("removes team vectors and rechecks local scope after inference", async () => {
  add("local", "断点续传");
  add("team", "下载异常");
  add("moved", "迁移");
  db.exec(`INSERT INTO team_session_snapshots VALUES ('snapshot','repo',1,'digest','{}','codex-cli');
    UPDATE sessions SET team_snapshot_key='snapshot' WHERE session_key='team';
    INSERT INTO question_embeddings VALUES ('team','test',zeroblob(512),1)`);
  encode.mockImplementationOnce(async () => {
    db.exec("UPDATE sessions SET team_snapshot_key='snapshot' WHERE session_key='moved'");
    return { vector: new Int8Array(512), norm: 1 };
  });
  expect(await indexQuestions(db, "test", load, 16)).toEqual({ done: 1, total: 1 });
  expect(encode.mock.calls.map(([text]) => text)).toEqual(["迁移", "断点续传"]);
  expect(db.all("SELECT turn_id FROM question_embeddings")).toEqual([{ turn_id: "local" }]);
  expect(db.get("SELECT user_text FROM session_turns WHERE id='team'")).toEqual({ user_text: "下载异常" });
});

it("keeps row order for ties and refills after questions or visibility change during ranking", async () => {
  for (const key of ["edited", "hidden", "z", "a", "c", "b", "y", "x"]) add(key, "下载异常");
  const read = db.all.bind(db);
  vi.spyOn(db, "all").mockImplementationOnce((sql, ...params) => {
    db.exec(`UPDATE session_turns SET user_text='下载异常 新问题' WHERE id='edited';
      UPDATE sessions SET hidden=1 WHERE session_key='hidden'`);
    return read(sql, ...params);
  });
  const matches = await similarSessions(db, request, null);
  expect(matches.map(match => match.hit.turnId)).toEqual(["z", "a", "c", "b", "y"]);
});

it("returns the strongest matching question once per session across many turns", async () => {
  add("words", "下载异常和恢复代码");
  db.exec(`WITH RECURSIVE numbers(idx) AS (SELECT 3 UNION ALL SELECT idx+1 FROM numbers WHERE idx<300)
    INSERT INTO session_turns(id,session_key,turn_index,user_text,derivation_version)
    SELECT idx,'words',idx,'下载异常和恢复代码',1 FROM numbers`);
  db.exec(`INSERT INTO session_turns(id,session_key,turn_index,user_text,derivation_version)
    VALUES ('best','words',301,'下载异常',1)`);
  const matches = await similarSessions(db, request, null);
  expect(matches.map(match => match.hit.turnId)).toEqual(["best"]);
});

it("indexes only missing questions and re-embeds changed questions or encoders", async () => {
  const version = (name: string) => async () => ({ ...encoder, version: name });
  add("target", "断点续传");
  add("second", "下载异常");
  const first = await indexQuestions(db, "first", version("first"), 1);
  expect(first).toMatchObject({ done: 1, total: 2 });
  await expect(indexQuestions(db, "first", version("first"), 1, first)).resolves.toEqual({ done: 2, total: 2 });
  const idle = vi.fn(version("first"));
  await expect(indexQuestions(db, "first", idle, 1)).resolves.toEqual({ done: 2, total: 2 });
  expect(idle).not.toHaveBeenCalled();
  await expect(indexQuestions(db, "second", version("second"), 10)).resolves.toEqual({ done: 2, total: 2 });
  expect(encode).toHaveBeenCalledTimes(4);
  expect(db.get("SELECT * FROM question_embeddings WHERE encoder='first'")).toBeUndefined();
  db.exec("UPDATE session_turns SET user_text='重新开始' WHERE id='target'");
  await expect(indexQuestions(db, "second", version("second"), 10)).resolves.toEqual({ done: 2, total: 2 });
  expect(encode).toHaveBeenLastCalledWith("重新开始", false);
  db.exec("DELETE FROM sessions");
  expect(db.get("SELECT * FROM question_embeddings")).toBeUndefined();
});

it("reconciles additions and edits above the cursor and deletions below it", async () => {
  add("old", "旧问题");
  add("deleted", "删除");
  add("recent", "最新");
  const first = await indexQuestions(db, "test", load, 1);
  add("new", "新增");
  db.exec(`DELETE FROM sessions WHERE session_key='deleted';
    UPDATE session_turns SET user_text='编辑' WHERE id='recent'`);
  const next = await indexQuestions(db, "test", load, 2, first);
  expect(next).toEqual({ done: 1, total: 3 });
  expect(await indexQuestions(db, "test", load, 2, next)).toEqual({ done: 3, total: 3 });
  expect(encode.mock.calls.map(([text]) => text)).toEqual(["最新", "旧问题", "新增", "编辑"]);
});

it("does not attach a late embedding to a replaced question", async () => {
  add("changed", "下载失败");
  encode.mockImplementationOnce(async () => {
    db.exec("UPDATE session_turns SET user_text='新问题' WHERE id='changed'");
    return { vector: new Int8Array(512).fill(1), norm: Math.sqrt(512) };
  });
  const rejected = await indexQuestions(db, "test", load, 1);
  expect(rejected).toEqual({ done: 0, total: 1 });
  expect(await indexQuestions(db, "test", load, 1, rejected)).toEqual({ done: 1, total: 1 });
  expect(encode).toHaveBeenLastCalledWith("新问题", false);
});
