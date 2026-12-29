import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IndexedSession, SessionMessage, SessionTraceEvent, TokenUsageEvent } from "../types";
import { SqliteDatabase } from "./database";
import { SQLITE_MIGRATIONS } from "./schema";
import { SqliteSessionRepository } from "./session-repository";
import { SqliteSessionStatsRepository } from "./session-stats-repository";
import { SqliteSessionTurnRepository } from "./session-turn-repository";
import { compactStorage } from "./storage-compaction";

const at = (second: number) => new Date(Date.parse("2026-12-01T00:00:00.000Z") + second * 1000).toISOString();
const session: IndexedSession = {
  sessionKey: "codex:s1", rawId: "s1", source: "codex-cli", projectPath: "/repo", filePath: "/fixture/s1.jsonl",
  originalTitle: "Title", firstQuestion: "question", timestamp: Date.parse(at(0)), fileMtimeMs: 1, fileSize: 1,
  prUrl: null, prNumber: null,
};
const messages: SessionMessage[] = [
  { role: "user", content: "两字索引 question", timestamp: at(0), index: 0 },
  { role: "assistant", content: "answer", timestamp: at(50), index: 1 },
];
const tokens: TokenUsageEvent[] = [{
  timestamp: Date.parse(at(1)), dedupeKey: "t1", inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 2,
}];
const long = (label: string) => `${label} 😀 "quoted"\n`.repeat(400);
// Each pair exercises one way a preview, path or comparison feature is taken from a large payload.
const calls: Array<{ input: unknown; output: unknown; status?: "failed" }> = [
  { input: { command: "npm test" }, output: long("text output") },
  { input: { file_path: "/repo/a.ts", content: long("body") }, output: { stdout: long("stdout") } },
  { input: { cmd: ["bash", "-lc", long("array")] }, output: { exitCode: 0, nested: { log: long("nested") } } },
  { input: { flag: true, path: 7, note: long("scalar") }, output: "small" },
  { input: { command: "npm test" }, output: long("failed output"), status: "failed" },
  { input: { query: "short" }, output: "short" },
];
const traces: SessionTraceEvent[] = calls.flatMap(({ input, output, status }, index) => [
  { index: index * 2, kind: "tool_call", source: "codex", title: `Tool${index}`, detail: "", timestamp: at(2 + index * 2),
    callId: `c${index}`, attributes: { input } },
  { index: index * 2 + 1, kind: "tool_result", source: "codex", title: `Tool${index}`, detail: typeof output === "string" ? output : "",
    timestamp: at(3 + index * 2), callId: `c${index}`, status: status ?? "completed", attributes: { output } },
] as SessionTraceEvent[]);

let directory: string;
let databases: SqliteDatabase[];

async function open(migrations = SQLITE_MIGRATIONS): Promise<SqliteDatabase> {
  const database = SqliteDatabase.open(path.join(directory, "test.sqlite"), { migrations });
  databases.push(database);
  await database.initialize();
  return database;
}

async function readAll(database: SqliteDatabase) {
  const turns = new SqliteSessionTurnRepository(database);
  const [turn] = await turns.listSessionTurns(session.sessionKey);
  return {
    detail: await turns.getSessionTurn(session.sessionKey, turn!.id),
    trajectory: await turns.listSessionTrajectory(session.sessionKey),
    traces: await turns.getTraceEvents(session.sessionKey),
    limited: await turns.getTraceEvents(session.sessionKey, { limit: 3 }),
    positions: await turns.getAssistantTextPositions(session.sessionKey),
    codex: await turns.getCodexIncrementalState(session.sessionKey),
    stats: await new SqliteSessionStatsRepository(database)
      .getRecentAgentObservability({ sessionsPerAgent: 1, minTurns: 1, maxAgents: 1 }, Date.parse(at(100))),
  };
}

/** Rewrites packed rows as the plain text stored before version 21. */
function storeAsPlainText(database: SqliteDatabase): void {
  const plain = (value: unknown) => value instanceof Uint8Array ? inflateRawSync(value).toString("utf8") : value as string | null;
  for (const row of database.all<{ id: string; input: unknown; output: unknown }>("select id, input, output from trace_spans")) {
    database.run("update trace_spans set input = ?, output = ?, payload_summary = null where id = ?", plain(row.input), plain(row.output), row.id);
  }
  for (const row of database.all<{ event_index: number; payload: unknown }>("select event_index, payload from session_raw_events")) {
    database.run("update session_raw_events set payload = ? where event_index = ?", plain(row.payload), row.event_index);
  }
}

const packedRows = (database: SqliteDatabase) => database.get<{ spans: number; events: number }>(`select
  (select count(*) from trace_spans where typeof(input) = 'blob' or typeof(output) = 'blob') as spans,
  (select count(*) from session_raw_events where typeof(payload) = 'blob') as events`)!;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-compaction-"));
  databases = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(databases.map((database) => database.close()));
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("packed tool payloads", () => {
  it("returns the same details, previews, diagnostics and exports as plain text", async () => {
    const database = await open();
    await new SqliteSessionRepository(database).upsertIndexedSession(session, messages, tokens, traces);
    const packed = await readAll(database);
    expect(packedRows(database)).toEqual({ spans: 5, events: 7 });
    expect(packed.traces.map((event) => event.attributes)).toEqual(traces.map((event) => event.attributes));
    expect(packed.limited).toEqual(packed.traces.slice(0, 3));
    expect(packed.positions).toEqual([{ traceIndex: 11, text: "answer" }]);

    storeAsPlainText(database);
    expect(packedRows(database)).toEqual({ spans: 0, events: 0 });
    expect(await readAll(database)).toEqual(packed);
  });

  it("keeps Codex lifecycle events queryable beside packed events", async () => {
    const database = await open();
    await new SqliteSessionRepository(database).upsertIndexedSession(session, messages, tokens, [...traces, {
      index: 90, kind: "event", source: "codex", title: "Turn started", detail: "x".repeat(5_000), timestamp: at(1),
      eventType: "codex.turn.started", sourceTurnId: "turn-1", attributes: { modelContextWindow: 200_000 },
    } as SessionTraceEvent]);
    const turns = new SqliteSessionTurnRepository(database);
    expect((await turns.getCodexIncrementalState(session.sessionKey)).activeTurnIds).toEqual(["turn-1"]);
    expect(packedRows(database).events).toBe(7);
  });
});

describe("storage compaction", () => {
  /** A version 20 database: plain payloads plus the redundant tool text column. */
  async function upgraded(): Promise<{ database: SqliteDatabase; expected: Awaited<ReturnType<typeof readAll>> }> {
    const current = await open();
    await new SqliteSessionRepository(current).upsertIndexedSession(session, messages, tokens, traces);
    const expected = await readAll(current);
    storeAsPlainText(current);
    current.exec(`
      drop table storage_compaction;
      drop index trace_spans_failed_idx;
      drop index trace_spans_read_idx;
      drop index trace_spans_skill_idx;
      alter table trace_spans drop column payload_summary;
      alter table session_turns add column tool_text text not null default '';
      delete from schema_migrations where version in (21, 24);
    `);
    current.run("update session_turns set tool_text = ?", "x".repeat(2_000_000));
    await current.close();
    return { database: await open(), expected };
  }

  it("reads plain rows after an upgrade, packs them in resumable steps and then shrinks the file", async () => {
    const { database, expected } = await upgraded();
    expect(database.all("select name from pragma_table_info('session_turns') where name = 'tool_text'")).toEqual([]);
    expect(packedRows(database)).toEqual({ spans: 0, events: 0 });
    expect(await readAll(database)).toEqual(expected);

    expect(compactStorage(database, { budgetMs: 0, reclaimSpace: true })).toBe("payloads");
    await database.close();
    const reopened = await open();
    const vacuum = vi.spyOn(reopened, "exec");
    expect(compactStorage(reopened, { budgetMs: 60_000, reclaimSpace: false })).toBe("space");
    expect(vacuum).not.toHaveBeenCalledWith("VACUUM");
    expect(packedRows(reopened)).toEqual({ spans: 5, events: 7 });
    expect(await readAll(reopened)).toEqual(expected);

    const file = path.join(directory, "test.sqlite");
    reopened.exec("pragma wal_checkpoint(truncate)");
    const before = fs.statSync(file).size;
    expect(compactStorage(reopened, { budgetMs: 60_000, reclaimSpace: true })).toBe("done");
    expect(fs.statSync(file).size).toBeLessThan(before - 1_500_000);
    expect(await readAll(reopened)).toEqual(expected);
    expect(reopened.all("select rowid from session_turns_fts where session_turns_fts match '\"两字索引\"'")).toHaveLength(1);
    expect(compactStorage(reopened, { budgetMs: 60_000, reclaimSpace: true })).toBe("done");
  });

  it("rebuilds a search index whose rows no longer match its table", async () => {
    const { database } = await upgraded();
    database.exec("insert into session_turns_fts(session_turns_fts) values('delete-all')");
    expect(compactStorage(database, { budgetMs: 60_000, reclaimSpace: true })).toBe("done");
    expect(database.all("select rowid from session_turns_fts where session_turns_fts match '\"两字索引\"'")).toHaveLength(1);
  });

  it("keeps the space step pending when the disk cannot hold the copy", async () => {
    const { database } = await upgraded();
    vi.spyOn(fs, "statfsSync").mockReturnValue({ bavail: 1, bsize: 4096 } as fs.StatsFs);
    expect(() => compactStorage(database, { budgetMs: 60_000, reclaimSpace: true })).toThrow(/free disk space/);
    expect(compactStorage(database, { budgetMs: 60_000, reclaimSpace: false })).toBe("space");
  });

  it("shrinks a file that an earlier run left oversized once other connections stop mapping it", async () => {
    const { database, expected } = await upgraded();
    expect(compactStorage(database, { budgetMs: 60_000, reclaimSpace: true })).toBe("done");
    const file = path.join(directory, "test.sqlite");
    const compacted = fs.statSync(file).size;
    await database.close();
    fs.truncateSync(file, compacted + 4_000_000);

    const reader = await open();
    await readAll(reader);
    const writer = await open();
    expect(compactStorage(writer, { budgetMs: 60_000, reclaimSpace: false })).toBe("space");
    if (process.platform === "win32") {
      expect(() => compactStorage(writer, { budgetMs: 60_000, reclaimSpace: true })).toThrow(/kept the session index file from shrinking/);
      expect(compactStorage(writer, { budgetMs: 60_000, reclaimSpace: false })).toBe("space");
    }
    await reader.withoutMemoryMap(async () => {
      await readAll(reader);
      expect(compactStorage(writer, { budgetMs: 60_000, reclaimSpace: true })).toBe("done");
    });
    expect(fs.statSync(file).size).toBeLessThan(compacted + 1_000_000);
    expect(await readAll(reader)).toEqual(expected);
  });

  it("has nothing to do for a new database", async () => {
    expect(compactStorage(await open(), { budgetMs: 0, reclaimSpace: true })).toBe("done");
  });
});
