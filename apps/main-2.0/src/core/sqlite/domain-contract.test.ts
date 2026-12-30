import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamSessionContent } from "../../shared/team-sessions";
import type {
  McpCallRepository,
  MemoryCardRepository,
  SessionRepository,
  SessionSearchRepository,
  SessionStatsRepository,
  SkillRepository,
  TeamSessionRepository,
} from "../storage/repositories";
import type { IndexedSession, SessionSource } from "../types";
import { SqliteDatabase } from "./database";
import { SqliteMcpCallRepository } from "./mcp-call-repository";
import { SqliteMemoryCardRepository } from "./memory-card-repository";
import { SQLITE_MIGRATIONS } from "./schema";
import { packSpanPayload } from "./span-payload";
import { SqliteSessionRepository } from "./session-repository";
import { SqliteSessionSearchRepository } from "./session-search-repository";
import { SqliteSessionStatsRepository } from "./session-stats-repository";
import { SqliteSkillRepository } from "./skill-repository";
import { SqliteTeamSessionRepository } from "./team-session-repository";

interface DomainContractHarness {
  sessions: SessionRepository;
  search: SessionSearchRepository;
  stats: SessionStatsRepository;
  skills: SkillRepository;
  mcpCalls: McpCallRepository;
  memoryCards: MemoryCardRepository;
  teamSessions: TeamSessionRepository;
  insertTurn(input: {
    id: string;
    sessionKey: string;
    turnIndex: number;
    startedAt: number;
    endedAt?: number | null;
    status?: string;
    userText?: string;
    assistantText?: string;
    toolText?: string;
    toolNames?: string[];
    totalTokens?: number;
    errorCount?: number;
  }): Promise<void>;
  insertToolSpan(input: {
    id: string;
    turnId: string;
    spanIndex: number;
    name: string;
    status: string;
    error?: string | null;
    /** Arguments; a string is stored as the loader left it. */
    input?: unknown;
    callId?: string;
    startedAt?: number;
    attributes: Record<string, unknown>;
  }): Promise<void>;
  deleteSessionRaw(sessionKey: string): Promise<void>;
  countSessionsRaw(): Promise<number>;
  countTurnMessagesRaw(): Promise<number>;
  stripSnapshotRecordSource(cacheKey: string): Promise<void>;
  updateTurnTools(turnId: string, toolText: string, toolNames: string[]): Promise<void>;
  spyOnSessionUpsert(onCall: () => void): () => void;
  assertFtsIntegrity(): Promise<void>;
  close(): Promise<void>;
}

/** Stores one tool result the way indexing does: as the span output, packed when it is large. */
function insertToolOutput(db: SqliteDatabase, turnId: string, text: string): void {
  const { input, output, summary } = packSpanPayload(null, { text }, null);
  db.run(
    `insert into trace_spans (id, turn_id, span_index, kind, name, status, input, output, payload_summary)
     values (?, ?, 900, 'tool', 'shell', 'completed', ?, ?, ?)`,
    `${turnId}:output`, turnId, input, output, summary,
  );
}

async function createHarness(): Promise<DomainContractHarness> {
  const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
  await db.initialize();
  return {
    sessions: new SqliteSessionRepository(db),
    search: new SqliteSessionSearchRepository(db),
    stats: new SqliteSessionStatsRepository(db),
    skills: new SqliteSkillRepository(db),
    mcpCalls: new SqliteMcpCallRepository(db),
    memoryCards: new SqliteMemoryCardRepository(db),
    teamSessions: new SqliteTeamSessionRepository(db),
    async insertTurn(input) {
      const userText = input.userText ?? `question ${input.turnIndex}`;
      const assistantText = input.assistantText ?? `answer ${input.turnIndex}`;
      db.run(
        `
          insert into session_turns (
            id, session_key, turn_index, status, started_at, ended_at,
            user_text, assistant_text, search_text, tool_names,
            total_tokens, error_count, derivation_version
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 7)
        `,
        input.id,
        input.sessionKey,
        input.turnIndex,
        input.status ?? "completed",
        input.startedAt,
        input.endedAt !== undefined && input.endedAt !== null ? input.endedAt : null,
        userText,
        assistantText,
        `${userText} ${assistantText}`,
        JSON.stringify(input.toolNames ?? ["shell"]),
        input.totalTokens ?? 0,
        input.errorCount ?? 0,
      );
      if (input.toolText) insertToolOutput(db, input.id, input.toolText);
    },
    async insertToolSpan(input) {
      const payload = packSpanPayload(input.input === undefined ? null : { text: typeof input.input === "string" ? input.input : JSON.stringify(input.input) }, null, input.error ?? null);
      db.run(
        `
          insert into trace_spans (
            id, turn_id, span_index, kind, name, status, error, attributes, input, payload_summary, call_id, started_at
          ) values (?, ?, ?, 'tool', ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        input.id,
        input.turnId,
        input.spanIndex,
        input.name,
        input.status,
        input.error ?? null,
        JSON.stringify(input.attributes),
        payload.input,
        payload.summary,
        input.callId ?? null,
        input.startedAt ?? null,
      );
    },
    async deleteSessionRaw(sessionKey) {
      db.run("delete from sessions where session_key = ?", sessionKey);
    },
    async countSessionsRaw() {
      return Number(db.get<{ count: number }>("select count(*) as count from sessions")!.count);
    },
    async countTurnMessagesRaw() {
      return Number(db.get<{ count: number }>("select count(*) as count from turn_messages")!.count);
    },
    async stripSnapshotRecordSource(cacheKey) {
      const row = db.get<{ metadata: string }>(
        "select metadata from team_session_snapshots where cache_key = ?",
        cacheKey,
      )!;
      const parsed = JSON.parse(row.metadata) as { records: Array<Record<string, unknown>> };
      delete parsed.records[0].source;
      db.run(
        "update team_session_snapshots set metadata = ? where cache_key = ?",
        JSON.stringify(parsed),
        cacheKey,
      );
    },
    async updateTurnTools(turnId, toolText, toolNames) {
      insertToolOutput(db, turnId, toolText);
      db.run("update session_turns set tool_names = ? where id = ?", JSON.stringify(toolNames), turnId);
    },
    spyOnSessionUpsert(onCall) {
      const orig = SqliteSessionRepository.prototype.upsertIndexedSession;
      const spy = vi.spyOn(SqliteSessionRepository.prototype, "upsertIndexedSession").mockImplementation(async function (this: SqliteSessionRepository, ...args) {
        await orig.apply(this, args);
        onCall();
      });
      return () => spy.mockRestore();
    },
    async assertFtsIntegrity() {
      db.exec("INSERT INTO sessions_fts(sessions_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO session_turns_fts(session_turns_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO memory_cards_fts(memory_cards_fts) VALUES('integrity-check')");
    },
    async close() {
      await db.close();
    },
  };
}

function makeSession(sessionKey: string, overrides: Partial<IndexedSession> = {}): IndexedSession {
  return {
    sessionKey,
    rawId: sessionKey,
    source: "codex-cli",
    projectPath: "/repo",
    filePath: `/fixtures/${sessionKey}.jsonl`,
    originalTitle: `Title ${sessionKey}`,
    firstQuestion: "Question",
    timestamp: Date.parse("2026-11-01T00:00:00.000Z"),
    fileMtimeMs: 1,
    fileSize: 1,
    prUrl: null,
    prNumber: null,
    ...overrides,
  };
}

function teamContent(count = 1): TeamSessionContent {
  return {
    bytes: 10,
    files: [],
    missingAttachments: [],
    children: [],
    root: {
      schemaVersion: 2,
      exportedAt: 1700000000000,
      session: { sessionKey: "codex:original", source: "codex-cli", originalTitle: "Fixture", displayTitle: "Fixture" },
      messages: Array.from({ length: count * 2 }, (_, index) => ({
        index,
        role: index % 2 ? "assistant" as const : "user" as const,
        content: index % 2 ? "answer".repeat(2000) : `Question ${index / 2}`,
        timestamp: new Date(1700000000000 + index * 1000).toISOString(),
      })),
      traceEvents: [],
    },
  };
}

describe("SQLite domain repositories contract", () => {
  let h: DomainContractHarness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.assertFtsIntegrity();
    await h.close();
  });

  it("SkillRepository: lists every Skill an agent started, once, with the step and message behind it", async () => {
    const now = Date.now();
    const add = async (source: SessionSource, turns: Array<{ prompt: string; calls?: Array<{ name: string; input: unknown; status?: string; callId?: string }> }>, session: Partial<Parameters<typeof makeSession>[1]> = {}) => {
      const key = `local:${source}:${session.rawId ?? source}`;
      await h.sessions.upsertIndexedSession(makeSession(key, { rawId: source, source, originalTitle: `${source} session`, ...session }), []);
      for (const [turnIndex, turn] of turns.entries()) {
        const turnId = `${key}:${turnIndex}`;
        await h.insertTurn({ id: turnId, sessionKey: key, turnIndex, startedAt: now - 60_000 + turnIndex, userText: turn.prompt });
        for (const [spanIndex, call] of (turn.calls ?? []).entries()) {
          await h.insertToolSpan({
            id: `${turnId}:${spanIndex}`, turnId, spanIndex, name: call.name, status: call.status ?? "completed", input: call.input,
            callId: call.callId ?? `${turnId}:${spanIndex}`, startedAt: now - 50_000 + spanIndex, attributes: {},
          });
        }
      }
      return key;
    };
    const file = "/Users/a/.agents/skills/lark-doc/SKILL.md";
    const pi = await add("pi-desktop", [{ prompt: "ship it", calls: [
      { name: "Skill", input: { id: "test-driven-development" } },
      { name: "Skill", input: { id: "missing" }, status: "failed" },
      // An agent with a Skill tool reads the file to work on it, not to follow it.
      { name: "Read", input: { path: file } },
    ] }]);
    await add("zcode-cli", [{ prompt: "z", calls: [{ name: "Skill", input: { input: { skill: "lark-im" }, output: "x".repeat(4_000) } }] }]);
    // Loaders cut a long record off, which leaves arguments that no longer parse.
    await add("qoder", [{ prompt: "q", calls: [{ name: "Skill", input: `{"input": {"skill": "lark-base"}, "output": "${"x".repeat(4_000)}` }] }]);
    await add("antigravity", [{ prompt: "a", calls: [{ name: "read_file", input: { Path: file } }, { name: "read_file", input: { Path: "/a/notes.md" } }] }]);
    await add("codex-cli", [
      { prompt: "$review please" },
      { prompt: "<skill>\n<name>review</name>\n<path>/Users/a/.codex/skills/review/SKILL.md</path>\nBody\n</skill>", calls: [
        { name: "exec_command", input: { cmd: `sed -n '1,200p' ${file}` } },
        { name: "exec_command", input: { cmd: `rm ${file}` } },
      ] },
    ]);
    // DeepSeek Harness copies the parent's records into each subagent it forks.
    const copied = { prompt: "go on", calls: [{ name: "skill", input: { name: "brainstorming" }, callId: "shared" }] };
    await add("deepseek-cli", [copied], { rawId: "child", isSubagent: true, parentSessionId: "parent" });
    const parent = await add("deepseek-cli", [copied], { rawId: "parent" });
    await add("deepseek-cli", [{ prompt: "Check the pages", calls: [{ name: "skill", input: { name: "genui" } }] }], { rawId: "worker", isSubagent: true, parentSessionId: "parent" });

    const triggers = await h.skills.listSkillTriggers(now - 86_400_000);
    expect(triggers.map(({ source, skill, prompt }) => [source, skill, prompt]).sort()).toEqual([
      ["antigravity", "lark-doc", "a"],
      ["codex-cli", "lark-doc", "$review please"],
      ["codex-cli", "review", "$review please"],
      ["deepseek-cli", "brainstorming", "go on"],
      ["deepseek-cli", "genui", null],
      ["pi-desktop", "test-driven-development", "ship it"],
      ["qoder", "lark-base", "q"],
      ["zcode-cli", "lark-im", "z"],
    ]);
    expect(triggers.find((item) => item.skill === "test-driven-development")).toEqual({
      skill: "test-driven-development", source: "pi-desktop", occurredAt: now - 50_000, sessionKey: pi, sessionTitle: "pi-desktop session",
      projectPath: expect.any(String), turnId: `${pi}:0`, turnIndex: 0, spanId: `${pi}:0:0`, prompt: "ship it",
    });
    expect(triggers.find((item) => item.skill === "brainstorming")?.sessionKey).toBe(parent);
    await expect(h.skills.listSkillTriggers(now)).resolves.toEqual([]);
  });

  it("McpCallRepository: reads MCP calls once, with what went wrong", async () => {
    const now = Date.now();
    const insert = async (key: string, source: SessionSource, spans: Array<{ name: string; input?: unknown; status?: string; error?: string }>, session = {}) => {
      await h.sessions.upsertIndexedSession(makeSession(key, { rawId: key, source, originalTitle: key, ...session }), []);
      await h.insertTurn({ id: `${key}:0`, sessionKey: key, turnIndex: 0, startedAt: now - 1_000 });
      for (const [spanIndex, span] of spans.entries()) {
        await h.insertToolSpan({
          id: `${key}:0:${spanIndex}`, turnId: `${key}:0`, spanIndex, status: "completed", input: {}, callId: `call-${spanIndex}`, startedAt: now - 900, attributes: {}, ...span,
        });
      }
    };
    const bridge = { name: "mcp_bridge_call", input: { connector: "agent-recall", tool: "get_session" }, status: "failed", error: "Error: AgentRecall is not running. Open it." };
    await insert("fork", "deepseek-cli", [bridge], { isSubagent: true, parentSessionId: "main" });
    await insert("main", "deepseek-cli", [bridge, { name: "bash" }]);
    await insert("pi", "pi-desktop", [{ name: "mcp_agent_recall_search_sessions", input: { query: "x" } }]);

    const calls = await h.mcpCalls.listMcpCalls(now - 86_400_000, ["agent-recall"]);
    expect(calls.map(({ sessionKey, server, tool, failure, spanId }) => [sessionKey, server, tool, failure, spanId]).sort()).toEqual([
      ["main", "agent-recall", "get_session", "Error: AgentRecall is not running. Open it.", "main:0:0"],
      ["pi", "agent-recall", "search_sessions", null, "pi:0:0"],
    ]);
    await expect(h.mcpCalls.listMcpCalls(now, [])).resolves.toEqual([]);
  });

  it("SkillRepository: sync bindings move cleanly on remoteSkillId and portableIdentity reassignment", async () => {
    await h.skills.upsertSkillSyncBinding({
      localSkillPath: "/skills/old/SKILL.md", portableIdentity: "codex-user/review", remoteSkillId: "remote-1",
      remoteUpdatedAt: "2026-07-16T00:00:00.000Z", remoteVersion: 1, lastContentHash: "old", lastSyncedAt: 1, direction: "upload",
    });
    await h.skills.upsertSkillSyncBinding({
      localSkillPath: "/skills/new/SKILL.md", portableIdentity: "codex-user/review", remoteSkillId: "remote-1",
      remoteUpdatedAt: "2026-07-17T00:00:00.000Z", remoteVersion: 2, lastContentHash: "new", lastSyncedAt: 2, direction: "download",
    });
    await expect(h.skills.getSkillSyncBindingForLocalPath("/skills/old/SKILL.md")).resolves.toBeNull();
    await expect(h.skills.getSkillSyncBindingForPortableIdentity("codex-user/review")).resolves.toMatchObject({
      localSkillPath: "/skills/new/SKILL.md", remoteVersion: 2, direction: "download",
    });
    await h.skills.deleteSkillSyncBindingsForRemoteIds(["remote-1"]);
    await expect(h.skills.listSkillSyncBindings()).resolves.toEqual([]);
  });

  it("MemoryCardRepository: CRUD, supersede, rollback, orphan trigger, FTS5/CJK search, scheduling & backoff", async () => {
    const ENABLED_AT = "2026-11-01T00:00:00.000Z";
    const NOW = "2026-11-10T12:00:00.000Z";
    await h.sessions.upsertIndexedSession(makeSession("s1"), []);
    await h.sessions.upsertIndexedSession(makeSession("s2"), []);
    await h.sessions.upsertIndexedSession(makeSession("other", { projectPath: "/other" }), []);

    const [id] = await h.memoryCards.applyExtraction({
      sessionKey: "s1", projectPath: "/repo", firstTurnIndex: 0, lastTurnIndex: 0, candidateIds: [], model: "test", now: NOW,
      inputTokens: 120, outputTokens: 30,
      operations: [{ op: "create", ref: "a", kind: "experience", problem: "git push denied 索引刷新后搜索结果为空", solution: "first fix", failedAttempts: ["retry blindly"], keywords: ["git", "ssh"] }],
    });
    await h.insertTurn({ id: "s2:4", sessionKey: "s2", turnIndex: 4, startedAt: Date.parse("2026-11-12T08:00:00.000Z") });
    await h.memoryCards.applyExtraction({
      sessionKey: "s2", projectPath: "/repo", firstTurnIndex: 3, lastTurnIndex: 4, candidateIds: [id], model: "m", now: "2026-11-12T09:00:00.000Z",
      operations: [{ op: "update", id, solution: "use https", failedAttempts: ["retry blindly", "reset keys"], keywords: ["SSH", "https"] }],
    });

    const [updated] = await h.memoryCards.listCards({ includeSuperseded: false });
    expect(updated).toMatchObject({
      solution: "use https",
      previousSolution: "first fix",
      failedAttempts: ["retry blindly", "reset keys"],
      keywords: ["git", "ssh", "https"],
    });
    expect(updated.sources).toEqual([
      { sessionKey: "s1", firstTurnIndex: 0, lastTurnIndex: 0, lastTurnAt: NOW },
      { sessionKey: "s2", firstTurnIndex: 3, lastTurnIndex: 4, lastTurnAt: "2026-11-12T08:00:00.000Z" },
    ]);

    // Chinese FTS5 substring search + ≥half-term active search + project-scoped findSimilarCards
    expect((await h.memoryCards.searchActiveCards({ query: "搜索结果" })).map((c) => c.id)).toEqual([id]);
    expect((await h.memoryCards.searchActiveCards({ query: "git https missing" })).map((c) => c.id)).toEqual([id]);
    expect((await h.memoryCards.findSimilarCards("/repo", ["https", "unrelated"], 10)).map((c) => c.id)).toEqual([id]);
    expect(await h.memoryCards.findSimilarCards("/other", ["https"], 10)).toEqual([]);

    // Supersede hides old card from active search
    const [replacement] = await h.memoryCards.applyExtraction({
      sessionKey: "s1", projectPath: "/repo", firstTurnIndex: 1, lastTurnIndex: 1, candidateIds: [id], model: "m", now: NOW,
      operations: [
        { op: "create", ref: "next", kind: "decision", problem: "git push replacement", solution: "token auth", failedAttempts: [], keywords: ["git"] },
        { op: "supersede", id, replacedBy: "next" },
      ],
    });
    expect((await h.memoryCards.searchActiveCards({ query: "git" })).map((c) => c.id)).toEqual([replacement]);
    expect((await h.memoryCards.listCards({ includeSuperseded: true })).find((c) => c.id === id)).toMatchObject({
      status: "superseded", supersededBy: replacement,
    });

    // Rollback on missing candidate
    await expect(h.memoryCards.applyExtraction({
      sessionKey: "other", projectPath: "/other", firstTurnIndex: 0, lastTurnIndex: 0, candidateIds: ["missing"], model: "m", now: NOW,
      operations: [
        { op: "create", ref: "x", kind: "experience", problem: "p", solution: "s", failedAttempts: [], keywords: [] },
        { op: "update", id: "missing", failedAttempts: [], keywords: [] },
      ],
    })).rejects.toThrow(/missing/);
    expect(await h.memoryCards.extractionState("other")).toBeNull();

    // Orphan trigger deletes card only after last source session is deleted
    await h.deleteSessionRaw("s1");
    expect((await h.memoryCards.listCards({ includeSuperseded: true })).find((c) => c.id === id)?.sources.map((s) => s.sessionKey)).toEqual(["s2"]);
    expect((await h.memoryCards.listCards({ includeSuperseded: true })).find((c) => c.id === replacement)).toBeUndefined();
    await h.deleteSessionRaw("s2");
    expect(await h.memoryCards.listCards({ includeSuperseded: true })).toEqual([]);

    // Scheduling: wait one unchanged pass + failure exponential backoff + manual retry
    await h.sessions.upsertIndexedSession(makeSession("sched-1"), []);
    await h.insertTurn({ id: "sched-1:0", sessionKey: "sched-1", turnIndex: 0, startedAt: Date.parse("2026-11-05T00:00:00.000Z") });
    expect(await h.memoryCards.pickExtractionSessions({ enabledAt: ENABLED_AT, now: NOW, limit: 3 })).toEqual([]);
    expect(await h.memoryCards.pickExtractionSessions({ enabledAt: ENABLED_AT, now: NOW, limit: 3 })).toEqual(["sched-1"]);
    const loaded = await h.memoryCards.loadExtractionInput("sched-1", ENABLED_AT);
    expect(loaded).toMatchObject({ sessionKey: "sched-1", projectPath: "/repo", title: "Title sched-1" });
    expect(loaded!.turns).toHaveLength(1);

    await h.memoryCards.recordExtractionFailure("sched-1", "offline", NOW, { maxAttempts: 2, baseDelayMs: 60_000 });
    expect(await h.memoryCards.extractionState("sched-1")).toMatchObject({
      status: "failed", attempts: 1, nextRetryAt: "2026-11-10T12:01:00.000Z", lastError: "offline",
    });
    expect(await h.memoryCards.pickExtractionSessions({ enabledAt: ENABLED_AT, now: NOW, limit: 3 })).toEqual([]);
    expect(await h.memoryCards.pickExtractionSessions({ enabledAt: ENABLED_AT, now: "2026-11-10T12:02:00.000Z", limit: 3 })).toEqual(["sched-1"]);
    await h.memoryCards.recordExtractionFailure("sched-1", "offline", "2026-11-10T12:02:00.000Z", { maxAttempts: 2, baseDelayMs: 60_000 });
    expect(await h.memoryCards.extractionState("sched-1")).toMatchObject({ status: "failed", attempts: 2, nextRetryAt: null });
    expect(await h.memoryCards.pickExtractionSessions({ enabledAt: ENABLED_AT, now: "2026-12-01T00:00:00.000Z", limit: 3 })).toEqual([]);
    expect(await h.memoryCards.retryFailedExtractions(NOW)).toBe(1);
    expect(await h.memoryCards.pickExtractionSessions({ enabledAt: ENABLED_AT, now: NOW, limit: 3 })).toEqual(["sched-1"]);
    const overview = await h.memoryCards.extractionOverview("2026-11-10T00:00:00.000Z");
    expect(overview.failures).toEqual([]);
  });

  it("TeamSessionRepository: import, isolation, abort rollback, excerpts, catalog search, and drafts", async () => {
    const origin = { repository: "https://github.com/example/assets", assetId: 17, digest: "a".repeat(64) };
    const snapshot = await h.teamSessions.import("share-a", teamContent(105), new AbortController().signal, origin);
    expect(snapshot.records[0]).toMatchObject({ turnCount: 105, source: "codex-cli" });
    expect((await h.teamSessions.sources(["share-a", "absent"])).get("share-a")).toBe("codex-cli");
    expect(await h.countTurnMessagesRaw()).toBe(210);

    // Isolated from local search, stats, clearSearchIndex, deleteSessionsBySource
    expect(await h.search.searchSessions()).toEqual([]);
    expect((await h.stats.getStats()).total.sessionCount).toBe(0);
    expect(await h.sessions.getSession("team:share-a:0")).toBeNull();
    await h.sessions.clearSearchIndex();
    await h.sessions.deleteSessionsBySource(["codex-cli"]);
    expect((await h.teamSessions.turns("share-a", 0, 0)).turns).toHaveLength(50);
    expect((await h.teamSessions.turns("share-a", 0, 100)).turns).toHaveLength(5);

    // Strip snapshot source fallback
    await h.stripSnapshotRecordSource("share-a");
    expect((await h.teamSessions.get("share-a"))?.records[0].source).toBe("codex-cli");

    // Catalog search beyond first page + literal % escape + tool opt-in
    const item = { id: 17, digest: origin.digest, title: "共享修复", author: "member", createdAt: "2026-09-30", bytes: 10, canWithdraw: false, source: "codex-cli" };
    await h.teamSessions.replaceCatalog("team-a", [{ item, key: "share-a" }], new AbortController().signal);
    const hit = await h.teamSessions.list("team-a", 1, "Question 104", "turns");
    expect(hit.items).toHaveLength(1);
    expect(hit.items[0].match).toMatchObject({ record: 0, turnIndex: 104, offset: 100 });
    expect(hit.items[0].match?.snippet).toContain("Question 104");
    expect((await h.teamSessions.list("team-a", 1, "%", "turns")).items).toEqual([]);
    const firstTurn = (await h.teamSessions.turns("share-a", 0, 0)).turns[0];
    await h.updateTurnTools(firstTurn.id, `${"filler ".repeat(500)}secret-output-marker`, ["rg"]);
    expect((await h.teamSessions.list("team-a", 1, "secret-output-marker", "turns")).items).toEqual([]);
    const toolHit = await h.teamSessions.list("team-a", 1, "secret-output-marker", "turns", true);
    expect(toolHit.items).toHaveLength(1);
    expect(toolHit.items[0].match?.snippet).toContain("secret-output-marker");
    expect((await h.teamSessions.list("team-a", 1, "rg", "turns")).items).toHaveLength(1);

    // Drafts (Buffer round-trip) + receipt + catalog cleanup on publish
    const packet = Buffer.from([1, 2, 3, 4]);
    const draftItem = { id: -1, digest: "d".repeat(64), title: "Draft share", author: "me", createdAt: "2026-10-01", bytes: 4, canWithdraw: true };
    await h.teamSessions.import("draft-1", teamContent(1), new AbortController().signal, { ...origin, assetId: -1, digest: draftItem.digest }, {
      scope: "team-draft", item: draftItem, packet,
    });
    expect(await h.teamSessions.drafts("team-draft")).toEqual([draftItem]);
    const storedDraft = await h.teamSessions.draft("team-draft", -1);
    expect(storedDraft).not.toBeNull();
    expect(Buffer.from(storedDraft!.packet).equals(packet)).toBe(true);
    const published = { ...draftItem, id: 99 };
    await h.teamSessions.receipt("team-draft", -1, draftItem.digest, published);
    expect(await h.teamSessions.drafts("team-draft")).toEqual([]);
    await h.teamSessions.replaceCatalog("team-draft", [{ item: published, key: "draft-1" }], new AbortController().signal);
    expect(await h.teamSessions.draft("team-draft", -1)).toBeNull();

    // Mid-import abort rollback
    const countBefore = await h.countSessionsRaw();
    const duringImport = new AbortController();
    const restore = h.spyOnSessionUpsert(() => duringImport.abort());
    try {
      await expect(h.teamSessions.import("interrupted", teamContent(1), duringImport.signal, origin)).rejects.toThrow();
      expect(await h.teamSessions.get("interrupted")).toBeNull();
      expect(await h.countSessionsRaw()).toBe(countBefore);
    } finally {
      restore();
    }
  });
});
