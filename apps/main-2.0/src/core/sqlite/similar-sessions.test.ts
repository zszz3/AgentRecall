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

/** Download queries mean "断点续传", and "恢复下载" comes close; other queries and questions are unrelated. */
const encode = vi.fn(async (text: string, query: boolean) => {
  const vector = new Int8Array(512);
  if (query) vector[text.includes("下载") ? 0 : 2] = 1;
  else {
    if (text !== "断点续传") vector[1] = 1;
    if (text === "断点续传" || text === "恢复下载") vector[0] = 1;
  }
  return { vector, norm: Math.hypot(...vector) };
});
const encoder = { version: "test", encode };
const load = async () => encoder;

beforeEach(async () => {
  db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
  await db.initialize();
  encode.mockClear();
});
afterEach(async () => { await db.close(); });

it("finds indexed questions with the same meaning inside the filters and abstains on unrelated queries", async () => {
  for (const key of ["meaning", "excluded", "hidden", "child"]) add(key, "断点续传");
  add("other", "断点续传", "elsewhere");
  add("words", "下载异常怎么处理");
  db.exec(`UPDATE sessions SET hidden=1 WHERE session_key='hidden';
    UPDATE sessions SET is_subagent=1 WHERE session_key='child';`);
  const options = { ...request, projectPath: "app", exclude: ["excluded"] };
  expect(await similarSessions(db, options, encoder)).toEqual([]);

  await expect(indexQuestions(db, "test", load, 100)).resolves.toEqual({ done: 5, total: 5 });
  encode.mockClear();
  const matches = await similarSessions(db, options, encoder);
  expect(matches.map(match => match.session.sessionKey)).toEqual(["meaning"]);
  expect(matches[0].hit).toMatchObject({ turnId: "meaning", turnIndex: 2, messageIndex: 6, matchedTerms: [] });
  expect(encode.mock.calls).toEqual([["下载异常", true]]);
  await expect(similarSessions(db, { ...options, query: "红烧肉怎么处理" }, encoder)).resolves.toEqual([]);
});

it("skips agent automation prompts and matches the request inside known envelopes", async () => {
  add("orca", "[Orca: your live work now] 断点续传");
  add("ide", "# Files mentioned by the user:\n\n## a.ts\n\n## My request for Codex:\n断点续传");
  add("side", "你是专注解答旁问的独立专家。断点续传不要重复。\n为什么卡住了");
  add("broken", "# Files mentioned by the user:\n断点续传");
  await expect(indexQuestions(db, "test", load, 100)).resolves.toEqual({ done: 2, total: 2 });
  expect(encode.mock.calls.map(([text]) => text).sort()).toEqual(["为什么卡住了", "断点续传"]);
  const matches = await similarSessions(db, request, encoder);
  expect(matches.map(match => [match.session.sessionKey, match.hit.snippet])).toEqual([["ide", "断点续传"]]);
});

it("uses only the user request following a complete Orca handoff", async () => {
  const history = "[Conversation context carried over from an earlier agent in this chat.]\n历史内容";
  const handoff = history + "\n[End of prior conversation context. Respond to the user’s message below.]\r\n\r\n";
  add("orca", handoff + "断点续传");
  add("broken", history + "\n断点续传");
  add("empty", handoff + " \t");
  add("notice", handoff + "[Orca: 断点续传]");
  expect(await indexQuestions(db, "test", load, 16)).toEqual({ done: 1, total: 1 });
  expect(encode.mock.calls).toEqual([["断点续传", false]]);
  expect((await similarSessions(db, request, encoder)).map(row => row.hit.snippet)).toEqual(["断点续传"]);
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
  for (const key of ["edited", "hidden", "z", "a", "c", "b", "y", "x"]) add(key, "断点续传");
  await indexQuestions(db, "test", load, 100);
  const read = db.all.bind(db);
  vi.spyOn(db, "all").mockImplementationOnce((sql, ...params) => {
    db.exec(`UPDATE session_turns SET user_text='断点续传 新问题' WHERE id='edited';
      UPDATE sessions SET hidden=1 WHERE session_key='hidden'`);
    return read(sql, ...params);
  });
  const matches = await similarSessions(db, request, encoder);
  expect(matches.map(match => match.hit.turnId)).toEqual(["z", "a", "c", "b", "y"]);
});

it("returns the closest question once per session", async () => {
  add("session", "恢复下载");
  db.exec(`INSERT INTO session_turns(id,session_key,turn_index,user_text,derivation_version)
    VALUES ('best','session',3,'断点续传',1), ('later','session',4,'恢复下载',1)`);
  await indexQuestions(db, "test", load, 100);
  expect((await similarSessions(db, request, encoder)).map(match => match.hit.turnId)).toEqual(["best"]);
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
