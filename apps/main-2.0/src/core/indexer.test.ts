import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { zstdCompressSync } from "node:zlib";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { indexMigratedSessionFile, syncDefaultSessionsInBatches, syncLoadedSessionsInBatches, type IndexStatus } from "./indexer";
import { SqliteDatabase, toSqliteConnectionUrl } from "./sqlite/database";
import { SQLITE_MIGRATIONS } from "./sqlite/schema";
import { createInMemoryStore } from "./sqlite/test-session-store";
import { writeMigratedSession } from "./session-migration-writers";
import { SessionStore } from "./session-store";
import { SessionIndexFailures } from "./session-index-failures";
import type { SessionLoadOptions } from "./session-loader";
import type { IndexedSession, LoadedSession, MigrationTarget, PortableSession, SessionSource } from "./types";

// The V2 MCP binary is intentionally standalone and has no TypeScript declarations.
// @ts-expect-error -- untyped .mjs binary
import { openSqliteMcpDatabase, searchSessions as searchMcpSessions } from "../../bin/agent-recall-mcp.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

function session(index: number): LoadedSession {
  const id = `session-${index}`;
  const item: IndexedSession = {
    sessionKey: `codex:${id}`,
    rawId: id,
    source: "codex-cli",
    projectPath: `/repo/${index}`,
    filePath: `/tmp/${id}.jsonl`,
    originalTitle: `Session ${index}`,
    firstQuestion: `Question ${index}`,
    timestamp: index,
    fileMtimeMs: index,
    fileSize: 100 + index,
    prUrl: null,
    prNumber: null,
  };

  return {
    session: item,
    messages: [{ role: "user", content: `Question ${index}`, timestamp: "2026-06-01T10:00:00Z", index: 0 }],
  };
}

const QODER_USER_ROW = {
  type: "user", uuid: "u1", parentUuid: null, cwd: "/repo", timestamp: "2026-06-01T10:00:00.000Z",
  message: { role: "user", content: [{ type: "text", text: "fixture question" }] },
};
const PI_ROWS = [
  { type: "session", version: 3, id: "s1", timestamp: "2026-06-01T10:00:00.000Z", cwd: "/repo" },
  { type: "message", id: "m1", parentId: null, timestamp: "2026-06-01T10:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text: "fixture question" }] } },
];
const CODEBUDDY_ROW = {
  id: "u1", type: "message", role: "user", content: [{ type: "input_text", text: "fixture question" }],
  sessionId: "s1", cwd: "/repo", timestamp: 1_780_000_000_000,
};

/** One minimal session per file-backed optional source, laid out where its loader discovers it. */
const UNCHANGED_SOURCE_FIXTURES: Array<{ name: string; file: string[]; rows: unknown[]; include: SessionLoadOptions }> = [
  { name: "Qoder", file: [".qoder", "projects", "-repo", "s1.jsonl"], rows: [QODER_USER_ROW], include: { includeQoder: true } },
  { name: "Qoder IDE", file: [".qoder", "cache", "projects", "repo-1a2b3c4d", "conversation-history", "s1", "s1.jsonl"],
    rows: [{ role: "user", message: { content: [{ type: "text", text: "fixture question" }] } }], include: { includeQoder: true } },
  { name: "DeepSeek Harness", file: [".dsh", "sessions", "--repo--", "s1", "session.v4.jsonl.zstd"], include: { includeDeepSeekCli: true },
    rows: [
      { type: "session", version: 4, id: "s1", createdAt: 1_780_000_000_000, cwd: "/repo", delegationDepth: 0 },
      { type: "user/message", seq: 0, time: 1_780_000_000_001, surfaceOp: "append",
        data: { id: "m1", role: "user", content: [{ type: "text", text: "fixture question" }], source: { kind: "user" } } },
    ] },
  { name: "Pi", file: [".pi", "agent", "sessions", "--repo--", "s1.jsonl"], rows: PI_ROWS, include: { includePi: true } },
  { name: "Oh My Pi", file: [".omp", "agent", "sessions", "--repo--", "s1.jsonl"], rows: PI_ROWS, include: { includeOmp: true } },
  { name: "Trae", file: [".trae", "memory", "projects", "-repo", "session_memory_s1.jsonl"],
    rows: [{ intent: "fixture question", cwd: "/repo" }], include: { includeTrae: true } },
  { name: "OpenClaw", file: [".openclaw", "agents", "main", "sessions", "s1.jsonl"],
    rows: [{ type: "session", id: "s1", cwd: "/repo" }, { type: "message", message: { role: "user", content: "fixture question" } }],
    include: { includeOpenClaw: true } },
  { name: "WorkBuddy", file: [".workbuddy", "projects", "project-a", "s1.jsonl"], rows: [CODEBUDDY_ROW], include: { includeWorkBuddy: true } },
  { name: "CodeBuddy", file: [".codebuddy", "projects", "project-a", "s1.jsonl"], rows: [CODEBUDDY_ROW], include: { includeCodeBuddyCli: true } },
  { name: "Cursor", file: [".cursor", "projects", "repo", "agent-transcripts", "s1", "s1.jsonl"],
    rows: [{ role: "user", message: { content: [{ type: "text", text: "fixture question" }] } }], include: { includeCursorAgent: true } },
  { name: "legacy Kimi", file: [".kimi", "sessions", "work", "s1", "context.jsonl"],
    rows: [{ role: "user", content: "fixture question" }], include: { includeKimiCli: true } },
  { name: "Kimi Code", file: [".kimi-code", "sessions", "wd_repo_123456789abc", "s1", "agents", "main", "wire.jsonl"],
    rows: [
      { type: "metadata", protocol_version: "1.5", created_at: 1_780_000_000_000 },
      { type: "context.append_message", message: { role: "user", content: [{ type: "text", text: "fixture question" }] }, time: 1_780_000_001_000 },
    ], include: { includeKimiCli: true } },
];

describe("indexer", () => {
  it("keeps failures visible during backoff, isolates other sessions and supports manual recovery", async () => {
    const store = createInMemoryStore();
    const state = new SessionIndexFailures(() => 0);
    const logIndexFailure = vi.fn();
    const upsert = vi.spyOn(store, "upsertIndexedSession");
    upsert.mockRejectedValueOnce(new Error("transient database failure"));
    const options = { failureState: state, logIndexFailure, indexFailureLogPath: "/fixture/log" };
    try {
      expect(await syncLoadedSessionsInBatches(store, [session(1), session(2)], options))
        .toMatchObject({ indexed: 1, skipped: 1, error: expect.stringContaining("1 session") });
      expect(await syncLoadedSessionsInBatches(store, [session(1), session(2)], options))
        .toMatchObject({ indexed: 0, skipped: 2, failedSessions: 1, error: expect.stringContaining("1 session") });
      expect(upsert).toHaveBeenCalledTimes(2);
      expect(logIndexFailure).toHaveBeenCalledTimes(1);
      expect(await syncLoadedSessionsInBatches(store, [session(1)], { ...options, retryFailures: true }))
        .toMatchObject({ indexed: 1, skipped: 0, error: null });
      expect(state.deferred(session(1).session)).toBeUndefined();
    } finally {
      await store.close();
    }
  });
  it.each(["failed", "missing"] as const)("preserves a %s diagnostic write during backoff until a retry writes it", async (writer) => {
    const store = createInMemoryStore();
    const state = new SessionIndexFailures(() => 0);
    const upsert = vi.spyOn(store, "upsertIndexedSession").mockRejectedValue(new Error("index write failed"));
    const logIndexFailure = vi.fn().mockRejectedValue(new Error("disk full"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const options = {
      failureState: state,
      indexFailureLogPath: "/fixture/session-index-failures.jsonl",
      logIndexFailure: writer === "failed" ? logIndexFailure : undefined,
    };
    try {
      for (let scan = 0; scan < 2; scan++) {
        const status = await syncLoadedSessionsInBatches(store, [session(1)], options);
        expect(status).toMatchObject({ indexed: 0, skipped: 1, total: 1 });
        expect(status.error).toContain("Diagnostic details could not be written");
        expect(status.error).not.toContain(options.indexFailureLogPath);
      }
      expect(upsert).toHaveBeenCalledTimes(1);
      expect(logIndexFailure).toHaveBeenCalledTimes(writer === "failed" ? 1 : 0);

      logIndexFailure.mockResolvedValue(undefined);
      const retryOptions = { ...options, logIndexFailure };
      await syncLoadedSessionsInBatches(store, [session(1)], { ...retryOptions, retryFailures: true });
      const deferred = await syncLoadedSessionsInBatches(store, [session(1)], retryOptions);
      expect(deferred.error).toContain(`Diagnostic log: ${options.indexFailureLogPath}`);
      expect(upsert).toHaveBeenCalledTimes(2);
      expect(logIndexFailure).toHaveBeenCalledTimes(writer === "failed" ? 2 : 1);
    } finally {
      upsert.mockRestore();
      consoleError.mockRestore();
      await store.close();
    }
  });

  it("prunes disappeared failures only after a complete source scan", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-retry-prune-"));
    const state = new SessionIndexFailures(() => 0);
    const upsert = vi.spyOn(store, "upsertIndexedSession").mockRejectedValue(new Error("write failed"));
    const options = { failureState: state, loadOptions: { homeDir }, logIndexFailure: vi.fn() };
    try {
      const filePath = writeCodexSession(homeDir, "retry-prune", "synthetic question", "Retry");
      await syncDefaultSessionsInBatches(store, options);
      const failedSession = upsert.mock.calls[0][0];
      expect(state.deferred(failedSession)).toBeDefined();
      fs.unlinkSync(filePath);

      await syncLoadedSessionsInBatches(store, [], options);
      expect(state.deferred(failedSession)).toBeDefined();
      await expect(syncDefaultSessionsInBatches(store, {
        ...options,
        onProgress: () => { throw new Error("scan interrupted"); },
      })).rejects.toThrow("scan interrupted");
      expect(state.deferred(failedSession)).toBeDefined();

      await syncDefaultSessionsInBatches(store, options);
      expect(state.deferred(failedSession)).toBeUndefined();
    } finally {
      upsert.mockRestore();
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("backs off failed metadata reindexing until the dependency changes, the timer expires or recovery is requested", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-metadata-retry-"));
    let now = 0;
    const state = new SessionIndexFailures(() => now);
    const originalUpsert = store.upsertIndexedSession.bind(store);
    const upsert = vi.spyOn(store, "upsertIndexedSession");
    const options = { failureState: state, loadOptions: { homeDir }, logIndexFailure: vi.fn() };
    try {
      const filePath = writeClaudeSession(homeDir, "metadata-retry", "synthetic metadata question");
      const metadataPath = path.join(homeDir, ".claude", "sessions", "metadata-retry.json");
      fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
      fs.writeFileSync(metadataPath, JSON.stringify({ sessionId: "metadata-retry", cwd: "/repo/original" }));
      expect(await syncDefaultSessionsInBatches(store, options))
        .toMatchObject({ indexed: 1, skipped: 0, total: 1, error: null });
      const snapshot = (await store.listIndexedSessionFiles()).find((item) => item.filePath === filePath)!;
      upsert.mockClear();
      upsert.mockRejectedValue(new Error("metadata reindex write failed"));

      fs.writeFileSync(metadataPath, JSON.stringify({ sessionId: "metadata-retry", cwd: "/repo/updated" }));
      const updatedAt = new Date(snapshot.indexedAt + 1000);
      fs.utimesSync(metadataPath, updatedAt, updatedAt);
      expect(await syncDefaultSessionsInBatches(store, options))
        .toMatchObject({ indexed: 0, skipped: 1, total: 1, error: expect.stringContaining("1 session") });
      expect(upsert).toHaveBeenCalledTimes(1);
      expect(await syncDefaultSessionsInBatches(store, options))
        .toMatchObject({ indexed: 0, skipped: 1, total: 1, error: expect.stringContaining("1 session") });
      expect(upsert).toHaveBeenCalledTimes(1);

      now = 1000;
      fs.writeFileSync(metadataPath, JSON.stringify({ sessionId: "metadata-retry", cwd: "/repo/latest" }));
      const changedAt = new Date(snapshot.indexedAt + 2000);
      fs.utimesSync(metadataPath, changedAt, changedAt);
      await syncDefaultSessionsInBatches(store, options);
      expect(upsert).toHaveBeenCalledTimes(2);
      expect(upsert.mock.calls[1][0]).toMatchObject({
        projectPath: "/repo/latest", fileMtimeMs: snapshot.fileMtimeMs, fileSize: snapshot.fileSize,
      });

      now = 30_999;
      await syncDefaultSessionsInBatches(store, options);
      expect(upsert).toHaveBeenCalledTimes(2);
      now = 31_000;
      await syncDefaultSessionsInBatches(store, options);
      expect(upsert).toHaveBeenCalledTimes(3);
      await syncDefaultSessionsInBatches(store, options);
      expect(upsert).toHaveBeenCalledTimes(3);

      upsert.mockImplementation(originalUpsert);
      expect(await syncDefaultSessionsInBatches(store, { ...options, retryFailures: true }))
        .toMatchObject({ indexed: 1, skipped: 0, total: 1, error: null });
      expect(upsert).toHaveBeenCalledTimes(4);
      expect(await store.getSession(snapshot.sessionKey)).toMatchObject({ projectPath: "/repo/latest" });
      expect(state.deferred(upsert.mock.calls[3][0], fs.statSync(metadataPath).mtimeMs)).toBeUndefined();
    } finally {
      upsert.mockRestore();
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("indexes loaded sessions in batches and yields between batches", async () => {
    const store = createInMemoryStore();
    const progress: number[] = [];
    let yields = 0;

    const status = await syncLoadedSessionsInBatches(store, [session(1), session(2), session(3)], {
      batchSize: 1,
      onProgress: (nextStatus) => progress.push(nextStatus.indexed),
      yieldToEventLoop: async () => {
        yields++;
      },
    });

    expect(progress).toEqual([1, 2, 3]);
    expect(yields).toBe(3);
    expect(status).toMatchObject({ running: false, indexed: 3, total: 3, error: null });
    expect(await store.searchSessions({ query: "Question", limit: 10 })).toHaveLength(3);
  });

  it("fully preserves, repeatedly indexes, and searches a Turn larger than 3 MB", async ({ onTestFinished }) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-oversized-turn-"));
    const dbPath = path.join(tempDir, "agent-recall.sqlite");
    const database = SqliteDatabase.open(dbPath, {
      migrations: SQLITE_MIGRATIONS,
    });
    onTestFinished(async () => {
      await database.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
    await database.initialize();
    const store = new SessionStore(database);
    const marker = "UNIQUE_KEYWORD_AT_VERY_END_928374";
    const content = `${Array.from(
      { length: 250_000 },
      (_, index) => `token${index.toString(36).padStart(7, "0")}`,
    ).join(" ")} ${marker}`;
    expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(3 * 1024 * 1024);
    const oversized = session(90);
    oversized.session.fileSize = Buffer.byteLength(content, "utf8");
    oversized.messages = [{
      role: "user",
      content,
      timestamp: "2026-06-01T10:00:00Z",
      index: 0,
    }];

    const failures = new SessionIndexFailures();
    for (let attempt = 0; attempt < 3; attempt++) {
      oversized.session.fileMtimeMs += 1;
      const status = await syncLoadedSessionsInBatches(store, [oversized], { batchSize: 1, failureState: failures });
      expect(status).toMatchObject({ indexed: 1, skipped: 0, total: 1, error: null });
    }

    const stored = database.all<{
      content: string;
      search_text: string;
      turn_count: number;
    }>(`
      select messages.content, turns.search_text,
        (select count(*) from session_turns where session_key = ?) as turn_count
      from session_turns turns
      join turn_messages messages on messages.turn_id = turns.id
      where turns.session_key = ? and messages.role = 'user'
    `, oversized.session.sessionKey, oversized.session.sessionKey);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.content.length).toBe(content.length);
    expect(stored[0]?.content).toBe(content);
    expect(stored[0]?.search_text.endsWith(marker)).toBe(true);
    expect(Number(stored[0]?.turn_count)).toBe(1);

    await expect(store.searchSessions({ query: marker, limit: 10 })).resolves.toEqual([
      expect.objectContaining({ sessionKey: oversized.session.sessionKey }),
    ]);
    const mcpDb = await openSqliteMcpDatabase(toSqliteConnectionUrl(dbPath));
    try {
      await expect(searchMcpSessions(mcpDb, { query: marker, limit: 10 })).resolves.toEqual([
        expect.objectContaining({ sessionKey: oversized.session.sessionKey }),
      ]);
    } finally {
      await mcpDb.end();
    }
  }, 30_000);

  it("yields when the time budget is exhausted before the batch limit", async () => {
    const store = createInMemoryStore();
    const progress: number[] = [];
    let yields = 0;
    let clock = 0;
    const loaded = (function* () {
      clock = 4;
      yield session(1);
      clock = 9;
      yield session(2);
      clock = 10;
      yield session(3);
    })();

    await syncLoadedSessionsInBatches(store, loaded, {
      batchSize: 100,
      timeBudgetMs: 8,
      now: () => clock,
      onProgress: (nextStatus) => progress.push(nextStatus.indexed),
      yieldToEventLoop: async () => {
        yields++;
      },
    });

    expect(progress).toEqual([2, 3]);
    expect(yields).toBe(2);
  });

  it("skips rebuilding unchanged sessions", async () => {
    const store = createInMemoryStore();
    await store.upsertIndexedSession(session(1).session, [
      { role: "user", content: "original indexed question", timestamp: "2026-06-01T10:00:00Z", index: 0 },
    ]);

    const unchanged = session(1);
    unchanged.messages = [{ role: "user", content: "should not replace unchanged content", timestamp: "2026-06-01T10:00:00Z", index: 0 }];

    const status = await syncLoadedSessionsInBatches(store, [unchanged], { batchSize: 1 });

    expect(status).toMatchObject({ indexed: 0, skipped: 1, total: 1 });
    expect(await store.searchSessions({ query: "original indexed question", limit: 10 })).toHaveLength(1);
    expect(await store.searchSessions({ query: "should not replace unchanged content", limit: 10 })).toHaveLength(0);
  });

  it("continues indexing after one malformed session fails", async () => {
    const store = createInMemoryStore();
    const malformed = session(1);
    malformed.session.sessionKey = "codex:invalid\u0000session";
    const progress: IndexStatus[] = [];
    const diagnostics: unknown[] = [];

    const status = await syncLoadedSessionsInBatches(store, [malformed, session(2)], {
      batchSize: 1,
      onProgress: (next) => progress.push(next),
      indexFailureLogPath: "/tmp/session-index-failures.jsonl",
      logIndexFailure: async (diagnostic) => {
        await Promise.resolve();
        diagnostics.push(diagnostic);
      },
    });

    expect(status).toMatchObject({
      running: false,
      indexed: 1,
      skipped: 1,
      total: 2,
      error: "1 session could not be indexed; the remaining sessions were processed. Source: codex-cli. Diagnostic log: /tmp/session-index-failures.jsonl",
    });
    expect(progress.every((next) => next.error === null)).toBe(true);
    expect(diagnostics).toEqual([{
      source: "codex-cli",
      sessionKey: "codex:invalid\u0000session",
      filePath: "/tmp/session-1.jsonl",
      error: expect.objectContaining({
        name: expect.any(String),
        message: expect.stringContaining("0x00"),
        stack: expect.any(String),
      }),
    }]);
    expect(await store.searchSessions({ query: "Question 2", limit: 10 })).toHaveLength(1);
  });

  it("continues indexing when the diagnostic log cannot be written", async () => {
    const store = createInMemoryStore();
    const malformed = session(1);
    malformed.session.sessionKey = "codex:invalid\u0000session";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const status = await syncLoadedSessionsInBatches(store, [malformed, session(2)], {
        batchSize: 1,
        indexFailureLogPath: "/tmp/session-index-failures.jsonl",
        logIndexFailure: async () => {
          throw new Error("disk full");
        },
      });

      expect(status).toMatchObject({ indexed: 1, skipped: 1, total: 2 });
      expect(status.error).toContain("Diagnostic details could not be written to the local log.");
      expect(status.error).not.toContain("/tmp/session-index-failures.jsonl");
      expect(await store.searchSessions({ query: "Question 2", limit: 10 })).toHaveLength(1);
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("isolates an execution-environment resolution failure to its session", async () => {
    const store = createInMemoryStore();
    vi.spyOn(store, "upsertEnvironment").mockRejectedValueOnce(new Error("environment write failed"));
    const remote = session(1);
    remote.executionEnvironmentHint = { kind: "ssh", label: "dev", hostAlias: "dev" };
    const diagnostics: unknown[] = [];

    const status = await syncLoadedSessionsInBatches(store, [remote, session(2)], {
      batchSize: 1,
      logIndexFailure: (diagnostic) => {
        diagnostics.push(diagnostic);
      },
    });

    expect(status).toMatchObject({ indexed: 1, skipped: 1, total: 2 });
    expect(diagnostics).toEqual([expect.objectContaining({
      sessionKey: "codex:session-1",
      error: expect.objectContaining({ message: "environment write failed" }),
    })]);
    expect(await store.searchSessions({ query: "Question 2", limit: 10 })).toHaveLength(1);
  });

  it("creates a disabled SSH environment for locally stored Cursor Remote sessions", async () => {
    const store = createInMemoryStore();
    const remote = session(1);
    remote.session = {
      ...remote.session,
      sessionKey: "cursor:workspace:remote-1",
      rawId: "remote-1",
      source: "cursor-agent",
      storageEnvironmentId: "local",
    };
    remote.executionEnvironmentHint = { kind: "ssh", label: "dev", hostAlias: "dev" };
    let environmentsChanged = 0;

    await syncLoadedSessionsInBatches(store, [remote], {
      batchSize: 1,
      onEnvironmentsChanged: () => {
        environmentsChanged++;
      },
    });

    expect(await store.listEnvironments()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "dev", kind: "ssh", label: "dev", hostAlias: "dev", enabled: false }),
    ]));
    expect(await store.getSession("cursor:workspace:remote-1")).toMatchObject({
      sessionKey: "cursor:workspace:remote-1",
      environmentId: "dev",
      environmentKind: "ssh",
      environmentLabel: "dev",
      storageEnvironmentId: "local",
    });
    expect(environmentsChanged).toBe(1);
  });

  it("reuses an enabled SSH environment for Cursor Remote sessions without disabling it", async () => {
    const store = createInMemoryStore();
    const existing = await store.upsertEnvironment({
      id: "ssh-dev",
      kind: "ssh",
      label: "Development",
      hostAlias: "dev",
      enabled: true,
    });
    const remote = session(1);
    remote.session = {
      ...remote.session,
      sessionKey: "cursor:workspace:remote-1",
      rawId: "remote-1",
      source: "cursor-agent",
      storageEnvironmentId: "local",
    };
    remote.executionEnvironmentHint = { kind: "ssh", label: "dev", hostAlias: "dev" };
    let environmentsChanged = 0;

    await syncLoadedSessionsInBatches(store, [remote], {
      batchSize: 1,
      onEnvironmentsChanged: () => {
        environmentsChanged++;
      },
    });

    expect(await store.getSession("cursor:workspace:remote-1")).toMatchObject({
      environmentId: existing.id,
      environmentKind: "ssh",
      environmentLabel: "Development",
      storageEnvironmentId: "local",
    });
    expect(await store.getEnvironment(existing.id)).toMatchObject({ enabled: true });
    expect(environmentsChanged).toBe(0);
  });

  it("indexes opted-in Pi sessions so their content is searchable", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-pi-index-"));
    const filePath = path.join(homeDir, ".pi", "agent", "sessions", "--repo--", "pi-indexed.jsonl");
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, [
        { type: "session", version: 1, id: "pi-indexed", timestamp: "2026-07-31T03:00:00.000Z", cwd: "/repo" },
        {
          type: "message",
          timestamp: "2026-07-31T03:00:01.000Z",
          message: { role: "user", content: [{ type: "text", text: "searchable Pi integration" }] },
        },
        {
          type: "message",
          timestamp: "2026-07-31T03:00:02.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Pi search result" }] },
        },
      ].map((row) => JSON.stringify(row)).join("\n"));

      await syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: { homeDir, includePi: true },
      });

      const results = await Promise.resolve(
        store.searchSessions({ query: "searchable Pi integration", limit: 10 }),
      );
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        sessionKey: "pi:pi-indexed",
        source: "pi-cli",
      });
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("skips unchanged default session files before reading them", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-default-skip-"));
    try {
      const filePath = writeCodexSession(homeDir, "codex-skip", "original question", "Original Title");
      const cold = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });
      expect(cold).toMatchObject({ indexed: 1, skipped: 0, total: 1 });

      const previousStat = (await store.listIndexedSessionFiles())[0]!;
      fs.writeFileSync(filePath, "{not jsonl".padEnd(previousStat.fileSize, "x"));
      fs.utimesSync(filePath, previousStat.fileMtimeMs / 1000, previousStat.fileMtimeMs / 1000);
      const oldIndexTime = new Date(Math.max(0, previousStat.indexedAt - 1000));
      fs.utimesSync(path.join(homeDir, ".codex", "session_index.jsonl"), oldIndexTime, oldIndexTime);
      const getAllMessages = vi.spyOn(store, "getAllMessages");

      const warm = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect(warm).toMatchObject({ indexed: 0, skipped: 1, total: 1 });
      expect(getAllMessages).not.toHaveBeenCalled();
      expect(await store.searchSessions({ query: "original question", limit: 10 })).toHaveLength(1);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each(UNCHANGED_SOURCE_FIXTURES)("skips unchanged $name files before reading them", async ({ file, rows, include }) => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-source-skip-"));
    const options = { loadOptions: { homeDir, ...include } };
    // APFS, ext4 and NTFS report sub-millisecond mtimes, unlike the integer times the store keeps.
    const mtimeSeconds = 1_780_000_000.1234;
    try {
      const filePath = path.join(homeDir, ...file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const text = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
      fs.writeFileSync(filePath, filePath.endsWith(".zstd") ? zstdCompressSync(Buffer.from(text)) : text);
      fs.utimesSync(filePath, mtimeSeconds, mtimeSeconds);
      expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 1, skipped: 0, total: 1, error: null });

      // An unreadable body with the same size and mtime proves the second scan never parses it.
      fs.writeFileSync(filePath, "x".repeat(fs.statSync(filePath).size));
      fs.utimesSync(filePath, mtimeSeconds, mtimeSeconds);
      expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 0, skipped: 1, total: 1, error: null });
      expect(await store.searchSessions({ query: "fixture question", limit: 10 })).toHaveLength(1);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("treats a session whose start time has sub-millisecond precision as fresh", async () => {
    const store = createInMemoryStore();
    const item = session(1);
    item.session.timestamp = 1_780_000_000_123.4;
    try {
      expect(await syncLoadedSessionsInBatches(store, [item])).toMatchObject({ indexed: 1, skipped: 0 });
      expect(await syncLoadedSessionsInBatches(store, [item])).toMatchObject({ indexed: 0, skipped: 1 });
    } finally {
      await store.close();
    }
  });

  it("keeps a Claude app session under its app source while its files are unchanged", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-claude-app-skip-"));
    const options = { loadOptions: { homeDir } };
    try {
      writeClaudeSession(homeDir, "shared", "app question");
      const metaDir = path.join(homeDir, "Library", "Application Support", "Claude", "claude-code-sessions", "user", "org");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(path.join(metaDir, "local_shared.json"), JSON.stringify({
        sessionId: "shared", cliSessionId: "shared", cwd: "/repo", title: "App title", createdAt: 1_780_000_000_000,
      }));
      const expectApp = async () => expect(await store.searchSessions({ query: "", limit: 10 }))
        .toEqual([expect.objectContaining({ sessionKey: "claude:shared", source: "claude-app", originalTitle: "App title" })]);

      expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 1, total: 1 });
      await expectApp();
      for (let scan = 0; scan < 2; scan++) {
        expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 0, skipped: 1, total: 1 });
        await expectApp();
      }
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("does not index a Qoder execution copy after its canonical session is skipped", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-qoder-copy-"));
    const options = { loadOptions: { homeDir, includeQoder: true } };
    try {
      const slugDir = path.join(homeDir, ".qoder", "projects", "-repo");
      fs.mkdirSync(path.join(slugDir, "transcript"), { recursive: true });
      const row = JSON.stringify(QODER_USER_ROW);
      fs.writeFileSync(path.join(slugDir, "canonical.jsonl"), row);
      fs.writeFileSync(path.join(slugDir, "transcript", "copy.session.execution.jsonl"), row);
      for (let scan = 0; scan < 3; scan++) {
        await syncDefaultSessionsInBatches(store, options);
        expect((await store.listIndexedSessionFiles()).map((file) => file.sessionKey)).toEqual(["qoder:canonical"]);
      }
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("skips unchanged active and archived Qwen sessions through source-scoped snapshots", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-qwen-skip-"));
    const runtimeTrapHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-qwen-runtime-trap-"));
    const qwenHomeTrap = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-qwen-home-trap-"));
    const previousRuntimeDir = process.env.QWEN_RUNTIME_DIR;
    const previousQwenHome = process.env.QWEN_HOME;
    try {
      const activePath = writeQwenSession(homeDir, "active", "active question");
      const archivePath = writeQwenSession(homeDir, "archived", "archived question", true);
      writeQwenSession(runtimeTrapHome, "runtime-trap", "runtime trap question");
      writeQwenSession(qwenHomeTrap, "home-trap", "home trap question");
      process.env.QWEN_RUNTIME_DIR = path.join(runtimeTrapHome, ".qwen");
      process.env.QWEN_HOME = path.join(qwenHomeTrap, ".qwen");
      const cold = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir, includeQwenCode: true } });
      expect(cold).toMatchObject({ indexed: 2, skipped: 0, total: 2 });
      await expect(store.searchSessions({ query: "trap question", limit: 10 })).resolves.toHaveLength(0);

      const snapshots = await store.listIndexedSessionFiles();
      for (const filePath of [activePath, archivePath]) {
        const snapshot = snapshots.find((item) => item.filePath === filePath)!;
        fs.writeFileSync(filePath, "{not jsonl".padEnd(snapshot.fileSize, "x"));
        fs.utimesSync(filePath, snapshot.fileMtimeMs / 1000, snapshot.fileMtimeMs / 1000);
      }

      const warm = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir, includeQwenCode: true } });
      expect(warm).toMatchObject({ indexed: 0, skipped: 2, total: 2 });
      await expect(store.searchSessions({ query: "question", limit: 10 })).resolves.toHaveLength(2);
    } finally {
      if (previousRuntimeDir === undefined) delete process.env.QWEN_RUNTIME_DIR;
      else process.env.QWEN_RUNTIME_DIR = previousRuntimeDir;
      if (previousQwenHome === undefined) delete process.env.QWEN_HOME;
      else process.env.QWEN_HOME = previousQwenHome;
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.rmSync(runtimeTrapHome, { recursive: true, force: true });
      fs.rmSync(qwenHomeTrap, { recursive: true, force: true });
    }
  });

  it("moves upgraded StepCode sessions to their native keys with user state and prunes StepCode-only files", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-stepcode-upgrade-"));
    const dbPath = path.join(homeDir, "agent-recall.sqlite");
    let store: SessionStore | null = null;
    try {
      const filePath = writeClaudeSession(homeDir, "shared", "shared Claude question");
      const stat = fs.statSync(filePath);
      const legacy = SqliteDatabase.open(dbPath, {
        migrations: SQLITE_MIGRATIONS.filter(({ version }) => version < 16),
      });
      await legacy.initialize();
      const insertSession = `INSERT INTO sessions (
        session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
        original_title, custom_title, favorited, first_question, started_at, file_mtime_ms, file_size,
        indexed_at, content_indexed_mtime_ms, content_indexed_size
      ) VALUES (?, ?, ?, 'local', 'local', '/repo', ?, 'Old title', 'Kept title', 1, '', 100, ?, ?, ?, ?, ?)`;
      legacy.run(insertSession, "stepcode-claude:shared", "shared", "stepcode-claude", filePath,
        stat.mtimeMs, stat.size, Date.now(), stat.mtimeMs, stat.size);
      legacy.run(insertSession, "stepcode:stepcode-only", "stepcode-only", "stepcode-codex",
        path.join(homeDir, ".stepcode", "codex", "sessions", "rollout-stepcode-only.jsonl"), 100, 42, 100, 100, 42);
      await legacy.close();

      const database = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
      store = new SessionStore(database, database.initialize());
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect(database.all("SELECT session_key, source, custom_title, favorited FROM local_sessions")).toEqual([
        { session_key: "claude:shared", source: "claude-cli", custom_title: "Kept title", favorited: 1 },
      ]);
    } finally {
      await store?.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("keeps the Codex continuation authoritative across refreshes and appends", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-codex-continuation-"));
    const id = "continued-session";
    const key = `codex:${id}`;
    const options = { loadOptions: { homeDir } };
    try {
      const initial = writeCodexSession(homeDir, id, "interrupted question", "Continued session");
      const original = path.join(path.dirname(initial), `rollout-2026-06-01T10-00-00-${id}.jsonl`);
      fs.renameSync(initial, original);
      await syncDefaultSessionsInBatches(store, options);

      const next = writeCodexSession(homeDir, id, "continued question", "Continued session");
      const continuation = path.join(path.dirname(initial), `rollout-2026-06-01T10-00-20-${id}_segment.jsonl`);
      fs.renameSync(next, continuation);
      fs.appendFileSync(continuation, "\n");
      // An old segment copied or touched later must not replace the continuation.
      const touched = new Date(Date.now() + 60_000);
      fs.utimesSync(original, touched, touched);

      const expectContinuation = async (contents: string[]) => {
        const files = await store.listIndexedSessionFiles();
        expect(files).toEqual([expect.objectContaining({
          sessionKey: key,
          filePath: continuation,
          contentIndexedSize: fs.statSync(continuation).size,
        })]);
        expect((await store.getAllMessages(key)).map((message) => message.content)).toEqual(contents);
      };
      expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 1, total: 1, error: null });
      await expectContinuation(["continued question"]);
      expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 0, skipped: 1, total: 1 });

      fs.appendFileSync(continuation, `${JSON.stringify({
        type: "response_item", timestamp: "2026-06-01T10:02:00Z",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "continued answer" }] },
      })}\n`);
      expect(await syncDefaultSessionsInBatches(store, options)).toMatchObject({ indexed: 1, total: 1, error: null });
      await expectContinuation(["continued question", "continued answer"]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("rebuilds invalidated Codex sessions from the file head before resuming normal skips", async () => {
    const database = SqliteDatabase.open(":memory:", {
      migrations: SQLITE_MIGRATIONS,
    });
    const store = new SessionStore(database, database.initialize());
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-codex-freshness-"));
    try {
      writeCodexSession(homeDir, "codex-freshness", "fresh question", "Freshness");
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });
      const sessionKey = "codex:codex-freshness";
      const existing = (await store.getSession(sessionKey))!;
      await store.upsertIndexedSession(
        existing,
        await store.getAllMessages(sessionKey),
        await store.getTokenEvents(sessionKey),
        [{
          index: 0,
          kind: "event",
          source: "codex",
          title: "stale trace that is not in the source",
          detail: "",
          timestamp: "2026-06-01T10:01:00Z",
        }],
      );
      database.run(`
        update sessions
        set content_indexed_mtime_ms = 0,
            content_indexed_size = 0
        where session_key = 'codex:codex-freshness'
      `);
      expect((await store.listIndexedSessionFiles())[0].fileMtimeMs).toBe(existing.fileMtimeMs);

      const rebuilt = await syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: { homeDir },
      });
      expect(rebuilt).toMatchObject({ indexed: 1, skipped: 0, total: 1 });
      await expect(store.getTraceEvents(sessionKey)).resolves.toEqual([]);

      const warm = await syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: { homeDir },
      });
      expect(warm).toMatchObject({ indexed: 0, skipped: 1, total: 1 });
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("rebuilds unchanged source files whose stored Turns use an old derivation", async () => {
    const database = SqliteDatabase.open(":memory:", {
      migrations: SQLITE_MIGRATIONS,
    });
    const store = new SessionStore(database, database.initialize());
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-turn-version-"));
    try {
      writeCodexSession(homeDir, "old-turn-version", "versioned search phrase", "Old Turns");
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });
      database.run(`
        update session_turns
        set derivation_version = 0,
            search_text = 'stale derived content'
        where session_key = 'codex:old-turn-version'
      `);

      const rebuilt = await syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: { homeDir },
      });

      expect(rebuilt).toMatchObject({ indexed: 1, skipped: 0, total: 1 });
      await expect(store.searchSessions({ query: "versioned search phrase", limit: 10 })).resolves.toHaveLength(1);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("indexes only the appended Codex tail after the first scan", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-codex-tail-"));
    try {
      const filePath = writeCodexSession(homeDir, "codex-tail", "original question", "Tail");
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });
      const originalSize = fs.statSync(filePath).size;
      fs.writeFileSync(filePath, `${"x".repeat(originalSize)}\n${JSON.stringify({
        type: "response_item",
        timestamp: "2026-06-01T10:02:00Z",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "appended answer" }] },
      })}\n`);

      const warm = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect(warm.indexed).toBe(1);
      expect((await store.getAllMessages("codex:codex-tail")).map((message) => message.content)).toEqual([
        "original question",
        "appended answer",
      ]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("updates only the last Codex Turn across store recreation and matches a complete rebuild", async () => {
    const database = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    let store = new SessionStore(database, database.initialize());
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-tail-commit-"));
    const message = (index: number, role: "user" | "assistant", text: string) => JSON.stringify({
      type: "response_item", timestamp: new Date(Date.parse("2026-06-01T11:00:00Z") + index * 1000).toISOString(),
      payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
    }) + "\n";
    try {
      const filePath = writeCodexSession(homeDir, "bounded-tail", "original question", "Tail");
      fs.appendFileSync(filePath, "\n");
      for (let index = 0; index < 20; index++) fs.appendFileSync(filePath, message(index, index % 2 ? "assistant" : "user", `text ${index}`));
      await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } });
      const before = await store.listSessionTurns("codex:bounded-tail");
      // Recreate the service over the same durable database: no process-local cache.
      store = new SessionStore(database, database.initialize());
      const fullRead = vi.spyOn(store, "getAllMessages");
      const fullWrite = vi.spyOn(store, "upsertIndexedSession");
      fs.appendFileSync(filePath, message(20, "assistant", "追加回答") + message(21, "user", "new question") + message(22, "assistant", "new answer"));
      expect(await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } })).toMatchObject({ indexed: 1, error: null });
      expect(fullRead).not.toHaveBeenCalled();
      expect(fullWrite).not.toHaveBeenCalled();
      const turns = await store.listSessionTurns("codex:bounded-tail");
      expect(turns.slice(0, -2)).toEqual(before.slice(0, -1));
      const messages = await store.getAllMessages("codex:bounded-tail");
      const details = await Promise.all(turns.map((turn) => store.getSessionTurn("codex:bounded-tail", turn.id)));
      const raw = database.all("select * from session_raw_events where session_key = ? order by event_index", "codex:bounded-tail");
      // Force the existing full parser by invalidating the derived version.
      database.run("update session_turns set derivation_version = 0 where session_key = ?", "codex:bounded-tail");
      expect(await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } })).toMatchObject({ indexed: 1, error: null });
      expect(await store.getAllMessages("codex:bounded-tail")).toEqual(messages);
      expect(await store.listSessionTurns("codex:bounded-tail")).toEqual(turns);
      expect(await Promise.all(turns.map((turn) => store.getSessionTurn("codex:bounded-tail", turn.id)))).toEqual(details);
      expect(database.all("select * from session_raw_events where session_key = ? order by event_index", "codex:bounded-tail")).toEqual(raw);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("retries an incomplete UTF-8 message and rejects a stale append without changing stored Turns", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-tail-partial-"));
    try {
      const filePath = writeCodexSession(homeDir, "partial-tail", "question", "Tail");
      fs.appendFileSync(filePath, "\n");
      await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } });
      const originalSize = fs.statSync(filePath).size;
      const bytes = Buffer.from(JSON.stringify({ type: "response_item", timestamp: "2026-06-01T12:00:00Z",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "中文回答" }] } }) + "\n");
      const split = bytes.indexOf(Buffer.from("中")) + 1;
      fs.appendFileSync(filePath, bytes.subarray(0, split));
      expect((await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } })).error).toBeNull();
      expect((await store.listIndexedSessionFiles())[0].contentIndexedSize).toBe(originalSize);
      const base = await store.getCodexMessageTail("codex:partial-tail", originalSize);
      const session = await store.getSession("codex:partial-tail");
      expect(base).not.toBeNull();
      expect(session).not.toBeNull();
      await expect(store.appendIndexedMessages({
        session: { ...session!, filePath: path.join(path.dirname(filePath), "another-segment.jsonl") },
        ...base!,
        messages: base!.messages,
      })).rejects.toThrow("Session changed while indexing");
      fs.appendFileSync(filePath, bytes.subarray(split));
      expect((await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } })).error).toBeNull();
      expect((await store.getAllMessages("codex:partial-tail")).at(-1)?.content).toBe("中文回答");
      const turns = await store.listSessionTurns("codex:partial-tail");
      await expect(store.appendIndexedMessages({ session: session!, ...base!, messages: base!.messages }))
        .rejects.toThrow("Session changed while indexing");
      expect(await store.listSessionTurns("codex:partial-tail")).toEqual(turns);
      expect((await store.listIndexedSessionFiles())[0].contentIndexedSize).toBe(fs.statSync(filePath).size);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["older-timestamp", "identified-message", "rollback"] as const)("rebuilds safely when a text suffix contains %s", async (change) => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-tail-fallback-"));
    try {
      const filePath = writeCodexSession(homeDir, "fallback-tail", "question", "Tail");
      await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } });
      const fullWrite = vi.spyOn(store, "upsertIndexedSession");
      const row = change === "rollback"
        ? { type: "event_msg", timestamp: "2026-06-01T12:00:00Z", payload: { type: "thread_rolled_back", num_turns: 1 } }
        : { type: "response_item", timestamp: change === "older-timestamp" ? "2020-01-01T00:00:00Z" : "2026-06-01T12:00:00Z",
          payload: { type: "message", role: "assistant", ...(change === "identified-message" ? { id: "item-1" } : {}),
            content: [{ type: "output_text", text: "answer" }] } };
      fs.appendFileSync(filePath, "\n" + JSON.stringify(row) + "\n");
      expect((await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } })).error).toBeNull();
      expect(fullWrite).toHaveBeenCalledTimes(1);
      expect((await store.listIndexedSessionFiles())[0].contentIndexedSize).toBe(fs.statSync(filePath).size);
      const messages = await store.getAllMessages("codex:fallback-tail");
      if (change === "rollback") expect(messages).toEqual([]);
      else expect(messages.map((message) => message.content)).toEqual(["question", "answer"]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("indexes custom tool traces appended to a Codex session", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-codex-custom-tail-"));
    try {
      const filePath = writeCodexSession(homeDir, "codex-custom-tail", "original question", "Custom Tail");
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });
      fs.appendFileSync(
        filePath,
        [
          "",
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-06-01T10:01:30Z",
            payload: { id: "codex-custom-tail", cwd: "/repo", history_mode: "paginated" },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-06-01T10:02:00Z",
            payload: {
              type: "custom_tool_call",
              name: "exec",
              call_id: "custom-tail-1",
              input: "console.log('tail')",
            },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-06-01T10:03:00Z",
            payload: {
              type: "custom_tool_call_output",
              call_id: "custom-tail-1",
              output: "tail",
            },
          }),
          "",
        ].join("\n"),
      );

      const warm = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect(warm.indexed).toBe(1);
      expect(await store.getTraceEvents("codex:codex-custom-tail")).toEqual([
        expect.objectContaining({
          kind: "tool_result",
          title: "exec",
          callId: "custom-tail-1",
          eventType: "codex.custom_tool",
        }),
      ]);

      fs.appendFileSync(filePath, `${JSON.stringify({
        type: "event_msg",
        timestamp: "2026-06-01T10:04:00Z",
        payload: {
          type: "item_completed",
          turn_id: "turn-tail",
          completed_at_ms: Date.parse("2026-06-01T10:04:00Z"),
          item: {
            type: "DynamicToolCall",
            id: "custom-tail-1",
            namespace: "workspace",
            tool: "exec",
            arguments: "console.log('tail')",
            status: "completed",
            content_items: [{ text: "tail complete" }],
            success: true,
          },
        },
      })}\n`);
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect(await store.getTraceEvents("codex:codex-custom-tail")).toEqual([
        expect.objectContaining({
          kind: "tool_result",
          title: "workspace.exec",
          callId: "custom-tail-1",
          eventType: "codex.dynamic_tool",
          attributes: expect.objectContaining({
            codex: { sourceItemId: "item_completed:custom-tail-1", rawType: "dynamictoolcall" },
          }),
        }),
      ]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("indexes Codex tool output containing NUL bytes", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-codex-nul-"));
    try {
      const filePath = writeCodexSession(homeDir, "codex-nul", "original question", "NUL Output");
      fs.appendFileSync(
        filePath,
        [
          "",
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-06-01T10:02:00Z",
            payload: {
              type: "custom_tool_call",
              name: "exec",
              call_id: "nul-output-1",
              input: "printf output",
            },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-06-01T10:03:00Z",
            payload: {
              type: "custom_tool_call_output",
              call_id: "nul-output-1",
              output: "before\u0000after",
            },
          }),
          "",
        ].join("\n"),
      );

      await expect(syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: { homeDir },
      })).resolves.toMatchObject({ indexed: 1, skipped: 0, total: 1, error: null });
      await expect(store.getTraceEvents("codex:codex-nul")).resolves.toEqual([
        expect.objectContaining({
          callId: "nul-output-1",
          attributes: expect.objectContaining({ output: "before␀after" }),
        }),
      ]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("reconciles persisted Code Mode tool state when runtime evidence arrives later", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-codex-tool-state-tail-"));
    try {
      const filePath = writeCodexSession(homeDir, "codex-tool-state-tail", "run pwd", "Tool State Tail");
      fs.appendFileSync(filePath, [
        "",
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-08-20T03:00:00Z",
          payload: { id: "codex-tool-state-tail", cwd: "/repo", history_mode: "paginated" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-08-20T03:00:01Z",
          payload: { type: "task_started", turn_id: "turn-tool" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-08-20T03:00:02Z",
          payload: {
            type: "custom_tool_call",
            name: "exec",
            call_id: "code-mode-incremental",
            internal_chat_message_metadata_passthrough: { turn_id: "turn-tool" },
            input: "await tools.exec_command({ cmd: 'pwd' });",
          },
        }),
        "",
      ].join("\n"));
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      fs.appendFileSync(filePath, `${JSON.stringify({
        type: "event_msg",
        timestamp: "2026-08-20T03:00:03Z",
        payload: {
          type: "item_completed",
          turn_id: "turn-tool",
          item: {
            type: "CommandExecution",
            id: "exec-runtime-incremental",
            command: ["/bin/zsh", "-lc", "pwd"],
            cwd: "/repo",
            status: "completed",
            exit_code: 0,
            duration: { secs: 1, nanos: 250_000_000 },
          },
        },
      })}\n`);
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      const nestedCommands = (await store.getTraceEvents("codex:codex-tool-state-tail")).filter((event) => {
        const tool = event.attributes?.tool as Record<string, unknown> | undefined;
        return tool?.canonicalName === "exec_command";
      });
      expect(nestedCommands).toEqual([
        expect.objectContaining({
          callId: "exec-runtime-incremental",
          status: "completed",
          attributes: expect.objectContaining({
            durationMs: 1_250,
            tool: expect.objectContaining({
              parentCallId: "code-mode-incremental",
              executionEvidence: "runtime-confirmed",
            }),
          }),
        }),
      ]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("restores an active Codex turn when lifecycle records arrive in separate scans", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-codex-lifecycle-tail-"));
    try {
      const filePath = writeCodexSession(homeDir, "codex-lifecycle-tail", "original question", "Lifecycle Tail");
      fs.appendFileSync(filePath, [
        "",
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-06-01T10:00:30Z",
          payload: { id: "codex-lifecycle-tail", cwd: "/repo", history_mode: "paginated" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:01:00Z",
          payload: { type: "task_started", turn_id: "turn-tail" },
        }),
        "",
      ].join("\n"));
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect((await store.getCodexIncrementalState("codex:codex-lifecycle-tail")).activeTurnIds).toEqual(["turn-tail"]);

      fs.appendFileSync(filePath, [
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-06-01T10:02:00Z",
          payload: {
            type: "message",
            id: "answer-tail",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "tail complete" }],
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:02:30Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10, output_tokens: 1 } },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:03:00Z",
          payload: { type: "task_complete", turn_id: "turn-tail", duration_ms: 2_000 },
        }),
        "",
      ].join("\n"));
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect((await store.getAllMessages("codex:codex-lifecycle-tail")).at(-1)).toMatchObject({
        content: "tail complete",
        sourceTurnId: "turn-tail",
        phase: "final_answer",
      });
      expect((await store.getTraceEvents("codex:codex-lifecycle-tail")).at(-1)).toMatchObject({
        eventType: "codex.turn.completed",
        sourceTurnId: "turn-tail",
        attributes: { durationMs: 2_000 },
      });
      expect(await store.getCodexIncrementalState("codex:codex-lifecycle-tail")).toMatchObject({
        activeTurnIds: [],
        messageProvenance: expect.arrayContaining([
          { messageIndex: 1, sourceRecordId: "response_item:answer-tail" },
        ]),
      });

      fs.appendFileSync(filePath, `${JSON.stringify({
        type: "event_msg",
        timestamp: "2026-06-01T10:04:00Z",
        payload: {
          type: "item_completed",
          turn_id: "turn-tail",
          completed_at_ms: Date.parse("2026-06-01T10:04:00Z"),
          item: {
            type: "AgentMessage",
            id: "answer-tail",
            phase: "final_answer",
            content: [{ type: "output_text", text: "authoritative tail complete" }],
          },
        },
      })}\n`);
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect((await store.getAllMessages("codex:codex-lifecycle-tail")).at(-1)).toMatchObject({
        content: "authoritative tail complete",
        sourceTurnId: "turn-tail",
        phase: "final_answer",
      });
      expect((await store.getCodexIncrementalState("codex:codex-lifecycle-tail")).messageProvenance).toContainEqual({
        messageIndex: 1,
        sourceRecordId: "item_completed:answer-tail",
      });

      fs.appendFileSync(filePath, [
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:05:00Z",
          payload: { type: "task_started", turn_id: "turn-rolled" },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-06-01T10:06:00Z",
          payload: {
            type: "message",
            id: "question-rolled",
            role: "user",
            content: [{ type: "input_text", text: "rolled-back tail question" }],
            internal_chat_message_metadata_passthrough: { turn_id: "turn-rolled" },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:07:00Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 20, output_tokens: 2 } },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:07:30Z",
          payload: { type: "turn_aborted", turn_id: "turn-rolled", reason: "interrupted" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-06-01T10:08:00Z",
          payload: { type: "thread_rolled_back", num_turns: 1 },
        }),
        "",
      ].join("\n"));
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect((await store.getAllMessages("codex:codex-lifecycle-tail")).some(
        (message) => message.sourceTurnId === "turn-rolled",
      )).toBe(false);
      expect((await store.getTraceEvents("codex:codex-lifecycle-tail")).some(
        (event) => event.sourceTurnId === "turn-rolled",
      )).toBe(false);
      expect((await store.getTokenEvents("codex:codex-lifecycle-tail")).map(
        (event) => event.sourceTurnId,
      )).toEqual(["turn-tail", "turn-rolled"]);
      expect((await store.getSession("codex:codex-lifecycle-tail"))?.tokenUsage?.totalTokens).toBe(33);
      expect((await store.listSessionTurns("codex:codex-lifecycle-tail")).find(
        (turn) => turn.sourceTurnId === "turn-tail",
      )?.totalTokens).toBe(11);
      expect((await store.getCodexIncrementalState("codex:codex-lifecycle-tail")).activeTurnIds).toEqual([]);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("deduplicates Codex token events when an appended tail repeats prior usage", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-codex-token-tail-"));
    const tokenCount = JSON.stringify({
      type: "event_msg",
      timestamp: "2026-06-01T10:02:00Z",
      payload: {
        type: "token_count",
        info: {
          model: "gpt-5.6-sol",
          last_token_usage: {
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
    try {
      const filePath = writeCodexSession(homeDir, "codex-token-tail", "original question", "Token Tail");
      fs.appendFileSync(filePath, `\n${tokenCount}`);
      await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      fs.appendFileSync(filePath, `\n${tokenCount}`);
      const warm = await syncDefaultSessionsInBatches(store, { batchSize: 1, loadOptions: { homeDir } });

      expect(warm).toMatchObject({ indexed: 1, error: null });
      expect(await store.getTokenEvents("codex:codex-token-tail")).toHaveLength(1);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("keeps a Cursor conversation as cache when its row disappears from the shared database", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-cursor-cache-"));
    const stateDbPath = path.join(homeDir, "Cursor", "User", "globalStorage", "state.vscdb");
    fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
    const db = new DatabaseSync(stateDbPath);
    db.exec(`
      CREATE TABLE composerHeaders (
        composerId TEXT PRIMARY KEY,
        createdAt INTEGER,
        isSubagent INTEGER,
        value TEXT
      );
      CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);
    `);
    db.prepare("INSERT INTO composerHeaders (composerId, createdAt, isSubagent, value) VALUES (?, ?, 0, ?)").run(
      "live",
      Date.parse("2026-07-27T10:00:00Z"),
      JSON.stringify({
        name: "Live Cursor session",
        workspaceIdentifier: { uri: { scheme: "file", fsPath: "/repo/live" } },
      }),
    );
    db.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)").run(
      "bubbleId:live:user-1",
      JSON.stringify({
        bubbleId: "user-1",
        type: 1,
        text: "Live prompt",
        createdAt: "2026-07-27T10:00:00Z",
      }),
    );
    db.close();
    const stat = fs.statSync(stateDbPath);
    const cached = session(99);
    cached.session = {
      ...cached.session,
      sessionKey: "cursor:repo-stale:stale",
      rawId: "stale",
      source: "cursor-agent",
      filePath: stateDbPath,
      fileMtimeMs: stat.mtimeMs,
      fileSize: stat.size,
    };
    cached.messages = [{
      role: "user",
      content: "Only cached prompt",
      timestamp: "2026-07-26T10:00:00Z",
      index: 0,
    }];
    await store.upsertIndexedSession(cached.session, cached.messages);

    try {
      await syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: {
          homeDir,
          includeCursorAgent: true,
          cursorStateDbPath: stateDbPath,
        },
      });

      await expect(store.getSession("cursor:repo-stale:stale")).resolves.toMatchObject({
        sourceAvailable: false,
        messageCount: 1,
      });
      await expect(store.findByRawId("live")).resolves.toMatchObject({
        sourceAvailable: true,
        messageCount: 1,
      });
      await expect(store.searchSessions({ query: "Only cached prompt", limit: 10 })).resolves.toHaveLength(1);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("rekeys a cached Cursor conversation when the same composer moves to a new workspace key", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-cursor-rekey-"));
    const stateDbPath = path.join(homeDir, "Cursor", "User", "globalStorage", "state.vscdb");
    fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
    const db = new DatabaseSync(stateDbPath);
    db.exec(`
      CREATE TABLE composerHeaders (
        composerId TEXT PRIMARY KEY,
        createdAt INTEGER,
        isSubagent INTEGER,
        value TEXT
      );
      CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB);
    `);
    db.prepare("INSERT INTO composerHeaders (composerId, createdAt, isSubagent, value) VALUES (?, ?, 0, ?)").run(
      "same-composer",
      Date.parse("2026-07-29T10:00:00Z"),
      JSON.stringify({
        name: "Moved Cursor session",
        workspaceIdentifier: { uri: { scheme: "file", fsPath: "/repo/new" } },
      }),
    );
    db.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)").run(
      "bubbleId:same-composer:user-1",
      JSON.stringify({
        bubbleId: "user-1",
        type: 1,
        text: "Current Cursor prompt",
        createdAt: "2026-07-29T10:00:00Z",
      }),
    );
    db.close();
    const stat = fs.statSync(stateDbPath);
    const cached = session(99);
    cached.session = {
      ...cached.session,
      sessionKey: "cursor:repo-old:same-composer",
      rawId: "same-composer",
      source: "cursor-agent",
      filePath: stateDbPath,
      fileMtimeMs: stat.mtimeMs,
      fileSize: stat.size,
    };
    cached.messages = [{
      role: "user",
      content: "Cached Cursor prompt",
      timestamp: "2026-07-28T10:00:00Z",
      index: 0,
    }];
    await store.upsertIndexedSession(cached.session, cached.messages);
    await store.upsertIndexedSession({
      ...cached.session,
      sessionKey: "cursor:repo-new:same-composer",
      projectPath: "/repo/new",
      originalTitle: "Moved Cursor session",
      firstQuestion: "Current Cursor prompt",
      timestamp: Date.parse("2026-07-29T10:00:00Z"),
    }, [{
      role: "user",
      content: "Current Cursor prompt",
      timestamp: "2026-07-29T10:00:00Z",
      index: 0,
    }]);
    await store.setCustomTitle(cached.session.sessionKey, "Remembered Cursor title");
    await store.setFavorited(cached.session.sessionKey, true);
    await store.addTag(cached.session.sessionKey, "cursor-work");
    await store.upsertSessionSyncBinding({
      localSessionKey: cached.session.sessionKey,
      remoteSessionId: "cursor-remote",
      lastLocalRevision: "local-revision",
      lastRemoteRevision: "remote-revision",
      lastSyncedAt: 123,
      direction: "upload",
    });

    try {
      await syncDefaultSessionsInBatches(store, {
        batchSize: 1,
        loadOptions: {
          homeDir,
          includeCursorAgent: true,
          cursorStateDbPath: stateDbPath,
        },
      });

      await expect(store.getSession("cursor:repo-old:same-composer")).resolves.toBeNull();
      await expect(store.getSession("cursor:repo-new:same-composer")).resolves.toMatchObject({
        rawId: "same-composer",
        sourceAvailable: true,
        displayTitle: "Remembered Cursor title",
        favorited: true,
        tags: ["cursor-work"],
        messageCount: 1,
      });
      await expect(store.searchSessions({ query: "Cached Cursor prompt", limit: 10 })).resolves.toHaveLength(0);
      await expect(store.searchSessions({ query: "Current Cursor prompt", limit: 10 })).resolves.toHaveLength(1);
      await expect(store.getSessionSyncBindingForLocalKey("cursor:repo-old:same-composer")).resolves.toBeNull();
      await expect(store.getSessionSyncBindingForLocalKey("cursor:repo-new:same-composer")).resolves.toMatchObject({
        remoteSessionId: "cursor-remote",
        lastLocalRevision: "local-revision",
        lastRemoteRevision: "remote-revision",
      });
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("refreshes one Codex title without loading or rewriting any conversation", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-codex-title-"));
    try {
      writeCodexSession(homeDir, "first", "first question", "Old Title");
      writeCodexSession(homeDir, "second", "second question", "Stable Title");
      const indexPath = path.join(homeDir, ".codex", "session_index.jsonl");
      const entries = [
        { id: "first", thread_name: "Old Title", updated_at: "2026-06-01T10:00:00Z" },
        { id: "second", thread_name: "Stable Title", updated_at: "2026-06-01T10:00:00Z" },
      ];
      fs.writeFileSync(indexPath, entries.map((entry) => JSON.stringify(entry)).join("\n"));
      await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } });
      const upsert = vi.spyOn(store, "upsertIndexedSession");
      const readMessages = vi.spyOn(store, "getAllMessages");
      entries[0].thread_name = "New Title";
      fs.writeFileSync(indexPath, entries.map((entry) => JSON.stringify(entry)).join("\n"));
      const warm = await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } });
      expect(warm).toMatchObject({ indexed: 0, skipped: 2, total: 2 });
      expect(upsert).not.toHaveBeenCalled();
      expect(readMessages).not.toHaveBeenCalled();
      expect(await store.searchSessions({ query: "New Title", limit: 10 })).toHaveLength(1);
      expect(await store.searchSessions({ query: "Old Title", limit: 10 })).toHaveLength(0);
      expect(await store.searchSessions({ query: "Stable Title", limit: 10 })).toHaveLength(1);
      await store.setCustomTitle("codex:first", "My custom title");
      // Removing a catalog entry restores the embedded title without rewriting content.
      fs.writeFileSync(indexPath, JSON.stringify(entries[1]));
      await syncDefaultSessionsInBatches(store, { loadOptions: { homeDir } });
      expect((await store.getSession("codex:first"))?.originalTitle).toBe("Embedded Title");
      expect((await store.getSession("codex:first"))?.displayTitle).toBe("My custom title");
      expect(upsert).not.toHaveBeenCalled();
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each([
    { target: "claude", source: "claude-cli" },
    { target: "tclaude", source: "tclaude-cli" },
    { target: "codex", source: "codex-cli" },
    { target: "tcodex", source: "tcodex-cli" },
    { target: "codebuddy", source: "codebuddy-cli" },
    { target: "codewiz", source: "codewiz-cli" },
    { target: "cursor", source: "cursor-agent" },
  ] as const satisfies readonly { target: MigrationTarget; source: SessionSource }[])(
    "indexes one migrated $target session file as its concrete source without a full scan",
    async ({ target, source }) => {
      const store = createInMemoryStore();
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-recall-index-migration-${target}-`));
      try {
        const written = await writeMigratedSession({
          target,
          homeDir,
          now: new Date("2026-06-24T10:00:00.000Z"),
          session: portableSession(),
        });

        const status = await indexMigratedSessionFile(store, target, written.filePath, written.sessionId);

        expect(status).toMatchObject({ running: false, indexed: 1, total: 1, error: null });
        const indexed = await store.searchSessions({ source, limit: 10 });
        expect(indexed).toHaveLength(1);
        const sessionKey = indexed[0].sessionKey;
        expect(indexed[0]).toMatchObject({ source, sessionKey });
        expect(await store.searchSessions({ query: "migrated question", source, limit: 10 })).toMatchObject([
          { sessionKey },
        ]);
      } finally {
        await store.close();
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    },
  );

  it("indexes the exact migrated CodeWiz session from a shared database", async () => {
    const store = createInMemoryStore();
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-index-codewiz-exact-"));
    try {
      await writeMigratedSession({
        target: "codewiz",
        homeDir,
        now: new Date("2026-06-24T10:00:00.000Z"),
        session: { ...portableSession(), title: "Old CodeWiz session", messages: [{ role: "user", content: "old codewiz question", timestamp: "2026-06-24T09:00:00.000Z", index: 0 }] },
      });
      const written = await writeMigratedSession({
        target: "codewiz",
        homeDir,
        now: new Date("2026-06-24T10:01:00.000Z"),
        session: portableSession(),
      });

      const status = await indexMigratedSessionFile(store, "codewiz", written.filePath, written.sessionId);

      expect(status).toMatchObject({ running: false, indexed: 1, total: 1, error: null });
      expect(await store.searchSessions({ query: "migrated question", source: "codewiz-cli", limit: 10 })).toHaveLength(1);
      expect(await store.searchSessions({ query: "old codewiz question", source: "codewiz-cli", limit: 10 })).toHaveLength(0);
    } finally {
      await store.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it.each(["claude", "codex", "codebuddy"] as const)(
    "reports a stable domain error when a migrated %s session file is missing",
    async (target) => {
      const store = createInMemoryStore();
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-recall-index-missing-${target}-`));
      const filePath = path.join(homeDir, "missing.jsonl");
      try {
        await expect(indexMigratedSessionFile(store, target, filePath)).rejects.toThrow(
          `Migrated ${target} session could not be loaded from ${filePath}.`,
        );
      } finally {
        await store.close();
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    },
  );
});

function writeCodexSession(homeDir: string, id: string, question: string, title: string): string {
  const codexDir = path.join(homeDir, ".codex");
  const sessionDir = path.join(codexDir, "sessions", "2026", "06", "01");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, "session_index.jsonl"),
    `${JSON.stringify({ id, thread_name: title, updated_at: "2026-06-01T10:00:00Z" })}\n`,
  );
  const filePath = path.join(sessionDir, `${id}.jsonl`);
  fs.writeFileSync(
    filePath,
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-06-01T10:00:00Z",
        payload: { id, cwd: "/repo", title: "Embedded Title" },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: "2026-06-01T10:01:00Z",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: question }] },
      }),
    ].join("\n"),
  );
  return filePath;
}

function writeClaudeSession(homeDir: string, id: string, question: string): string {
  const projectDir = path.join(homeDir, ".claude", "projects", "-repo");
  fs.mkdirSync(projectDir, { recursive: true });
  const filePath = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      type: "user",
      sessionId: id,
      cwd: "/repo",
      timestamp: "2026-06-01T10:00:00Z",
      message: { role: "user", content: question },
    }),
  );
  return filePath;
}

function writeQwenSession(homeDir: string, id: string, question: string, archived = false): string {
  const chatsDir = path.join(homeDir, ".qwen", "projects", "project", "chats", ...(archived ? ["archive"] : []));
  fs.mkdirSync(chatsDir, { recursive: true });
  const filePath = path.join(chatsDir, `${id}.jsonl`);
  fs.writeFileSync(filePath, [
    { uuid: `${id}-user`, parentUuid: null, sessionId: id, timestamp: "2026-06-01T10:00:00Z", type: "user", cwd: "/repo", message: { role: "user", parts: [{ text: question }] } },
    { uuid: `${id}-assistant`, parentUuid: `${id}-user`, sessionId: id, timestamp: "2026-06-01T10:01:00Z", type: "assistant", cwd: "/repo", message: { role: "model", parts: [{ text: "answer" }] } },
  ].map((row) => JSON.stringify(row)).join("\n"));
  return filePath;
}

function portableSession(): PortableSession {
  return {
    sourceSessionKey: "codex:source",
    sourceAgent: "codex",
    title: "Migrated session",
    projectPath: "/tmp/migrated-project",
    startedAt: "2026-06-24T09:00:00.000Z",
    messages: [
      { role: "user", content: "migrated question", timestamp: "2026-06-24T09:00:00.000Z", index: 0 },
      { role: "assistant", content: "migrated answer", timestamp: "2026-06-24T09:00:01.000Z", index: 1 },
    ],
  };
}
