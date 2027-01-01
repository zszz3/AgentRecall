import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  EnvironmentRepository,
  MetadataRepository,
  SessionFamilyFinder,
  SessionRepository,
  SessionSearchRepository,
  SessionStatsRepository,
  SessionTurnRepository,
} from "../storage/repositories";
import { OPTIONAL_SESSION_SOURCE_DESCRIPTORS } from "../session-sources";
import { SESSION_TRAJECTORY_PREVIEW_LENGTH } from "../storage/types";
import type {
  CodexIncrementalState,
  IndexedSession,
  SessionMessage,
  SessionSourceFilter,
  SessionTraceEvent,
  TokenUsageEvent,
} from "../types";
import { SqliteDatabase } from "./database";
import { SqliteEnvironmentRepository } from "./environment-repository";
import { SqliteMetadataRepository } from "./metadata-repository";
import { SQLITE_MIGRATIONS } from "./schema";
import { findSqliteSessionFamily } from "./session-family";
import { SqliteSessionRepository } from "./session-repository";
import { SqliteSessionSearchRepository } from "./session-search-repository";
import { SqliteSessionStatsRepository } from "./session-stats-repository";
import { SqliteSessionTurnRepository } from "./session-turn-repository";

/** Seeds invocation records as earlier versions with Runtime wrote them. */
function historicalInvocations(db: SqliteDatabase) {
  return {
    async begin(input: {
      id: string; initiator: "agentrecall"; runtimeId: string; channelId?: string; environmentId?: string; startedAt: number;
      invocation: { surface: string; role?: string; ownerReference?: Record<string, string> };
    }) {
      db.run(
        `insert into runtime_invocations (id, initiator, surface, role, owner_reference, runtime_id, channel_id, environment_id, status, started_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        input.id, input.initiator, input.invocation.surface, input.invocation.role ?? null, JSON.stringify(input.invocation.ownerReference ?? {}),
        input.runtimeId, input.channelId ?? null, input.environmentId ?? "local", input.startedAt,
      );
    },
    async bind(id: string, binding: {
      runtimeId: string; channelId?: string; environmentId?: string; sessionId: string; turnId?: string;
      relation: "created" | "continued"; boundAt: number;
    }) {
      db.run(
        `insert into runtime_session_bindings (
           invocation_id, runtime_id, channel_id, environment_id, runtime_session_id, runtime_turn_id, relation, bound_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, binding.runtimeId, binding.channelId ?? "", binding.environmentId ?? "local", binding.sessionId, binding.turnId ?? null,
        binding.relation, binding.boundAt,
      );
    },
    async finish(id: string, status: "completed", finishedAt: number) {
      db.run("update runtime_invocations set status = ?, finished_at = ? where id = ?", status, finishedAt, id);
    },
  };
}

interface SessionContractHarness {
  sessions: SessionRepository;
  turns: SessionTurnRepository;
  search: SessionSearchRepository;
  stats: SessionStatsRepository;
  metadata: MetadataRepository;
  environments: EnvironmentRepository;
  invocations: ReturnType<typeof historicalInvocations>;
  findSessionFamily: SessionFamilyFinder;
  setSessionProjectPath(sessionKey: string, projectPath: string): Promise<void>;
  setSessionPinned(sessionKey: string, pinned: boolean): Promise<void>;
  markTeamSnapshot(sessionKey: string): Promise<void>;
  getAiSummaryBasis(sessionKey: string): Promise<number>;
  countDerivedRows(): Promise<{ rawEvents: number; turns: number; messages: number; spans: number }>;
  setLegacyTraceStatusFailure(sessionKey: string, traceIndex: number): Promise<void>;
  clearFingerprints(): Promise<void>;
  countMissingFingerprints(): Promise<number>;
  getSpanParentSummary(): Promise<Array<{ id: string; callId: string | null; parentSpanId: string | null; spanIndex: number }>>;
  insertBulkNegativeCacheTokenEvents(sessionKey: string, nowMs: number): Promise<void>;
  assertFtsIntegrity(): Promise<void>;
  close(): Promise<void>;
}

async function createHarness(): Promise<SessionContractHarness> {
  const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
  await db.initialize();
  return {
    sessions: new SqliteSessionRepository(db),
    turns: new SqliteSessionTurnRepository(db),
    search: new SqliteSessionSearchRepository(db),
    stats: new SqliteSessionStatsRepository(db),
    metadata: new SqliteMetadataRepository(db),
    environments: new SqliteEnvironmentRepository(db),
    invocations: historicalInvocations(db),
    findSessionFamily: (sessionKey) => findSqliteSessionFamily(db, sessionKey),
    async setSessionProjectPath(sessionKey, projectPath) {
      db.run(
        "update sessions set project_path = ? where session_key = ? and team_snapshot_key is null",
        projectPath,
        sessionKey,
      );
    },
    async setSessionPinned(sessionKey, pinned) {
      db.run(
        "update sessions set pinned = ? where session_key = ?",
        pinned ? 1 : 0,
        sessionKey,
      );
    },
    async markTeamSnapshot(sessionKey) {
      const cacheKey = `team:${sessionKey}`;
      db.run(
        `
          insert into team_session_snapshots (cache_key, repository, asset_id, digest, metadata, source)
          values (?, 'team/repo', 1, 'digest', '{}', '{}')
        `,
        cacheKey,
      );
      db.run("update sessions set team_snapshot_key = ?, source_available = 0 where session_key = ?", cacheKey, sessionKey);
    },
    async getAiSummaryBasis(sessionKey) {
      const row = db.get<{ ai_summary_basis: number }>(
        "select ai_summary_basis from sessions where session_key = ?",
        sessionKey,
      );
      return Number(row?.ai_summary_basis);
    },
    async countDerivedRows() {
      const row = db.get<{
        raw_events: number;
        turns: number;
        messages: number;
        spans: number;
      }>(`
        select
          (select count(*) from session_raw_events) as raw_events,
          (select count(*) from session_turns) as turns,
          (select count(*) from turn_messages) as messages,
          (select count(*) from trace_spans) as spans
      `)!;
      return { rawEvents: row.raw_events, turns: row.turns, messages: row.messages, spans: row.spans };
    },
    async setLegacyTraceStatusFailure(sessionKey, traceIndex) {
      db.run(
        `
          update session_raw_events
          set payload = json_set(payload, '$.status', 'failure')
          where session_key = ?
            and kind = 'trace'
            and cast(json_extract(payload, '$.traceIndex') as integer) = ?
        `,
        sessionKey,
        traceIndex,
      );
    },
    async clearFingerprints() {
      db.run("update session_turns set index_fingerprint = null");
      db.run("update session_raw_events set index_fingerprint = null");
    },
    async countMissingFingerprints() {
      const row = db.get<{ missing: number }>(`
        select count(*) as missing from (
          select index_fingerprint from session_turns
          union all select index_fingerprint from session_raw_events
        ) where index_fingerprint is null
      `)!;
      return Number(row.missing);
    },
    async getSpanParentSummary() {
      const rows = db.all<{
        id: string;
        call_id: string | null;
        parent_span_id: string | null;
        span_index: number;
      }>(`
        select id, call_id, parent_span_id, span_index
        from trace_spans
        where call_id in ('child-call', 'parent-call')
        order by span_index
      `);
      return rows.map((row) => ({
        id: row.id,
        callId: row.call_id,
        parentSpanId: row.parent_span_id,
        spanIndex: Number(row.span_index),
      }));
    },
    async insertBulkNegativeCacheTokenEvents(sessionKey, nowMs) {
      await db.transaction(async (tx) => {
        for (let n = 1; n <= 300; n += 1) {
          tx.run(
            `
              insert into token_events
                (session_key, dedupe_key, occurred_at, input_tokens, output_tokens, total_tokens, cache_creation_input_tokens)
              values (?, ?, ?, 2, 3, 5, ?)
            `,
            sessionKey,
            `bulk-${n}`,
            nowMs - (n % 20) * 86_400_000,
            n % 2 === 0 ? -3 : 2,
          );
        }
      });
    },
    async assertFtsIntegrity() {
      db.exec("INSERT INTO sessions_fts(sessions_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO session_turns_fts(session_turns_fts) VALUES('integrity-check')");
    },
    async close() {
      await db.close();
    },
  };
}

function makeSession(overrides: Partial<IndexedSession> = {}): IndexedSession {
  return {
    sessionKey: "codex:session-a",
    rawId: "session-a",
    source: "codex-cli",
    projectPath: "/projects/agent-recall",
    filePath: "/fixtures/session-a.jsonl",
    originalTitle: "Fix flaky login",
    firstQuestion: "Why is login flaky?",
    timestamp: Date.parse("2026-07-20T08:00:00.000Z"),
    fileMtimeMs: 200,
    fileSize: 100,
    prUrl: null,
    prNumber: null,
    gitBranch: "feature/search",
    ...overrides,
  };
}

const baseMessages: SessionMessage[] = [
  { role: "user", content: "Find the login failure", timestamp: "2026-07-20T08:00:00.000Z", index: 0 },
  { role: "assistant", content: "The cache key is stale.", timestamp: "2026-07-20T08:00:01.000Z", index: 1 },
  { role: "user", content: "Fix the cache and retry", timestamp: "2026-07-20T08:01:00.000Z", index: 2 },
];

const baseTraces: SessionTraceEvent[] = [
  {
    index: 0,
    kind: "tool_call",
    source: "codex",
    title: "shell · npm test",
    detail: "{\"command\":\"npm test\"}",
    timestamp: "2026-07-20T08:00:02.000Z",
    callId: "call-1",
    status: "unknown",
  },
  {
    index: 1,
    kind: "tool_result",
    source: "codex",
    title: "tool output",
    detail: "login test failed",
    timestamp: "2026-07-20T08:00:03.000Z",
    callId: "call-1",
    status: "failed",
  },
];

const baseTokens: TokenUsageEvent[] = [{
  timestamp: Date.parse("2026-07-20T08:00:04.000Z"),
  dedupeKey: "usage-a",
  inputTokens: 100,
  outputTokens: 20,
  cachedInputTokens: 40,
  cacheCreationInputTokens: 10,
  reasoningOutputTokens: 5,
  totalTokens: 175,
}];

describe("SQLite core session/search/stats/family contract", () => {
  let h: SessionContractHarness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.assertFtsIntegrity();
    await h.close();
  });

  const recentSession = async () => (await h.stats.getRecentAgentObservability({ sessionsPerAgent: 1, minTurns: 1, maxAgents: 1 })).agents[0]!.detail.sessions[0]!;

  it("counts consecutive repeats of a call", async () => {
    const traces = Array.from({ length: 3 }, (_, n) => baseTraces.map((trace, offset) => ({
      ...trace, index: 2 * n + offset, callId: "repeat-" + n,
      timestamp: new Date(Date.parse(trace.timestamp) + n * 3000).toISOString(),
    }))).flat();
    await h.sessions.upsertIndexedSession(makeSession(), baseMessages, baseTokens, traces);
    expect((await recentSession()).repeatedToolCallCount).toBe(2);
  });

  it("counts a Turn as failed only when an error left it without an answer", async () => {
    const failure = (index: number, timestamp: string) => baseTraces.map((trace, offset) => ({
      ...trace, index: index * 2 + offset, callId: `call-${index}`, timestamp,
    }));
    await h.sessions.upsertIndexedSession(makeSession(), [
      ...baseMessages,
      { role: "user", content: "Try once more", timestamp: "2026-07-20T08:02:00.000Z", index: 3 },
    ], baseTokens, [
      ...failure(0, "2026-07-20T08:00:00.500Z"),
      ...failure(1, "2026-07-20T08:01:30.000Z"),
    ]);
    const row = await recentSession();
    // The first Turn also had a failing tool, but it ended with an answer.
    expect([row.turnCount, row.toolErrorCount, row.errorTurnCount]).toEqual([3, 2, 1]);
  });

  it("matches workbench model calls by event time, canonical name and winning usage before pagination", async () => {
    const now = Date.parse("2026-07-21T12:00:00Z");
    const startDate = new Date(now);
    startDate.setHours(0, 0, 0, 0);
    startDate.setDate(startDate.getDate() - 6);
    const start = startDate.getTime();
    const model = "claude-opus-5-5";
    const call = (name: string, timestamp: number, dedupeKey: string, totalTokens = 175) =>
      ({ ...baseTokens[0], model: name, timestamp, dedupeKey, totalTokens });
    const add = (id: string, events: TokenUsageEvent[], text = "Fix login") =>
      h.sessions.upsertIndexedSession(
        makeSession({ rawId: id, sessionKey: `codex:${id}`, filePath: `/fixtures/${id}.jsonl` }),
        [{ ...baseMessages[0], content: text }], events,
      );
    await add("mixed", [call("anthropic/claude-opus-5.5", start, "first"), call("gpt-5", now, "last")]);
    await add("old", [call(model, start - 1, "old"), call("gpt-5", now, "recent")]);
    await add("mention", [call("gpt-5", now, "shared", 350)], `Compare ${model}`);
    await add("loser", [call(model, now, "shared")]);
    await add("boundary", [call(model, now, "edge")]);
    await add("future", [call("gpt-5", now + 1, "edge", 350)]);
    const stats = await h.stats.getStats({ origin: "all", period: "sevenDay" }, now);
    expect(stats.byModel?.find(row => row.model === model)?.sessionCount).toBe(2);
    expect(stats.dailyTokenUsage.reduce((sum, day) => sum + day.totalTokens, 0)).toBe(stats.total.totalTokens);
    const modelUsage = { model, range: stats.range };
    const first = await h.search.searchSessionPage({ modelUsage, limit: 1 });
    const second = await h.search.searchSessionPage({ modelUsage, limit: 1, offset: 1 });
    expect(first).toMatchObject({ totalCount: 2, hasMore: true, originCounts: { all: 2 } });
    expect([...first.sessions, ...second.sessions].map(row => row.rawId).sort()).toEqual(["boundary", "mixed"]);
    const allTime = await h.stats.getStats({ period: "allTime" }, now);
    const all = await h.search.searchSessions({ modelUsage: { model, range: allTime.range } });
    expect(all.map(row => row.rawId).sort()).toEqual(["mixed", "old"]);
    expect((await h.search.searchSessions({ query: model })).map(row => row.rawId)).toEqual(["mention"]);
  });

  it("shows the owning session once for model calls made only by nested subagents", async () => {
    const model = "gpt-5";
    await h.sessions.upsertIndexedSession(makeSession(), baseMessages);
    await h.environments.upsertEnvironment({ id: "ssh-work", kind: "ssh", label: "Work SSH", host: "work" });
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "ssh:work:codex:session-a", environmentId: "ssh-work", filePath: "/remote/session-a.jsonl",
    }), baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "claude:session-a", source: "claude-cli", filePath: "/fixtures/claude.jsonl",
    }), baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:child", rawId: "child", filePath: "/fixtures/child.jsonl", isSubagent: true, parentSessionId: "session-a",
    }), baseMessages);
    for (const rawId of ["worker-1", "worker-2"]) {
      await h.sessions.upsertIndexedSession(makeSession({
        sessionKey: `codex:${rawId}`, rawId, filePath: `/fixtures/${rawId}.jsonl`, isSubagent: true, parentSessionId: "child",
      }), baseMessages, [{ ...baseTokens[0], model, dedupeKey: rawId }]);
    }
    const { range } = await h.stats.getStats({ period: "allTime", excludeSubagents: true });
    const modelUsage = { model, range };
    const visible = { modelUsage, excludeSubagents: true, excludeEmptyCodexSessions: true, limit: 1 };
    expect(await h.search.searchSessionPage(visible)).toMatchObject({
      sessions: [{ sessionKey: "codex:session-a" }], totalCount: 1, hasMore: false,
    });
    expect((await h.search.searchSessions({ modelUsage })).map(row => row.rawId).sort()).toEqual(["worker-1", "worker-2"]);
    await h.sessions.setHidden("codex:session-a", true);
    expect(await h.search.searchSessions(visible)).toEqual([]);
  });

  it("lists the models an agent's local sessions called recently", async () => {
    const now = Date.parse("2026-07-21T12:00:00Z");
    const call = (dedupeKey: string, model: string | null, secondsAgo: number, outputTokens = 5): TokenUsageEvent =>
      ({ ...baseTokens[0], dedupeKey, model, timestamp: now - secondsAgo * 1000, outputTokens });
    const add = (rawId: string, source: "antigravity" | "antigravity-cli" | "codex-cli", events: TokenUsageEvent[]) =>
      h.sessions.upsertIndexedSession(makeSession({ rawId, source, sessionKey: `${source}:${rawId}`, filePath: `/fixtures/${rawId}` }), baseMessages, events);
    await add("desktop", "antigravity", [call("a", "gemini-4-neon-high", 60), call("b", "gemini-4-neon-high", 30), call("c", "failed", 10, 0), call("d", null, 10), call("e", "old", 700_000)]);
    await add("cli", "antigravity-cli", [call("f", "gemini-4-carbon-high", 90)]);
    await add("other", "codex-cli", [call("g", "gpt-x", 5)]);
    expect(await h.stats.listRecentModels(["antigravity", "antigravity-cli"], now - 7 * 86_400_000)).toEqual([
      { model: "gemini-4-neon-high", lastUsedAt: now - 30_000 },
      { model: "gemini-4-carbon-high", lastUsedAt: now - 90_000 },
    ]);
  });

  it("adds up spend by project and counts subagents toward the project they were started from", async () => {
    const now = Date.parse("2026-07-21T12:00:00Z");
    const call = (dedupeKey: string, model: string, estimatedCostUsd?: number): TokenUsageEvent => ({
      ...baseTokens[0], timestamp: now - 1_000, dedupeKey, model, estimatedCostUsd, inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0,
      cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1_000_000,
    });
    const add = (rawId: string, projectPath: string, events: TokenUsageEvent[], overrides: Partial<Parameters<typeof makeSession>[0]> = {}) =>
      h.sessions.upsertIndexedSession(makeSession({ rawId, sessionKey: `codex:${rawId}`, filePath: `/fixtures/${rawId}.jsonl`, projectPath, ...overrides }), baseMessages, events);
    await add("app-1", "/work/app", [call("a", "claude-opus-5-5"), call("b", "private-model", 0.5)]);
    await add("app-2", "/work/app", [call("c", "claude-opus-5-5")]);
    await add("worker", "/tmp/worktree", [call("d", "claude-opus-5-5")], { isSubagent: true, parentSessionId: "app-1" });
    // Some agents name the model of a call but not its usage.
    await add("unmeasured", "/work/batch", [{ ...call("g", "private-model"), inputTokens: 0, totalTokens: 0 }]);
    await add("site", "/work/site", [call("e", "claude-opus-5-5"), { ...call("f", "claude-opus-5-5"), timestamp: now - 9 * 86_400_000 }]);

    const stats = await h.stats.getStats({ origin: "all", period: "sevenDay", excludeSubagents: true }, now);
    expect(stats.byProject).toMatchObject([
      { environmentId: "local", projectPath: "/work/app", sessionCount: 2, totalTokens: 4_000_000, estimatedCostUsd: 12.5 },
      { environmentId: "local", projectPath: "/work/site", sessionCount: 1, totalTokens: 1_000_000, estimatedCostUsd: 4 },
    ]);
    const total = (rows: ReadonlyArray<{ estimatedCostUsd: number }> = []) => rows.reduce((sum, row) => sum + row.estimatedCostUsd, 0);
    expect(total(stats.byProject)).toBe(total(stats.byModel));
  });

  it("refreshes summaries for changed conversation text, not changed file metadata", async () => {
    const key = "codex:session-a";
    await h.sessions.upsertIndexedSession(makeSession({ fileMtimeMs: 200 }), baseMessages);
    await h.sessions.setAiSummary(key, "Original summary", "test-model");
    const original = await h.sessions.getSession(key);

    await h.sessions.upsertIndexedSession(makeSession({ fileMtimeMs: 400, fileSize: 120 }), baseMessages);
    expect((await h.sessions.getSession(key))?.aiSummaryStale).toBe(false);

    const edited = baseMessages.map((message, index) => index === 0
      ? { ...message, content: "Edited question" }
      : message);
    await h.sessions.upsertIndexedSession(makeSession({ fileMtimeMs: 300, fileSize: 120 }), edited);
    await h.sessions.setAiSummary(key, "Finished for the old transcript", "test-model", original?.summaryContentDigest);
    expect((await h.sessions.getSession(key))?.aiSummaryStale).toBe(true);
  });

  it("upserts sessions, preserves user state, refreshes fingerprints, and sanitizes NUL/surrogates", async () => {
    const fileMtimeMs = 1_786_512_474_899.402;
    await h.sessions.upsertIndexedSession(makeSession({ fileMtimeMs }), baseMessages, baseTokens, baseTraces);
    await expect(h.sessions.setAiSummary("codex:session-a", "Summary text", "test-model")).resolves.toBe(true);
    expect(await h.getAiSummaryBasis("codex:session-a")).toBe(fileMtimeMs);

    await h.sessions.setCustomTitle("codex:session-a", "My login investigation");
    await h.sessions.setFavorited("codex:session-a", true);
    await h.sessions.addTag("codex:session-a", "important");

    const changedMessages = [
      ...baseMessages,
      { role: "assistant" as const, content: "Fixed and verified.", timestamp: "2026-07-20T08:01:02.000Z", index: 3 },
    ];
    await h.sessions.upsertIndexedSession(
      makeSession({ fileMtimeMs: 300, fileSize: 120 }),
      changedMessages,
      baseTokens,
      baseTraces.slice(0, 1),
    );

    const stored = await h.sessions.getSession("codex:session-a");
    expect(stored).toMatchObject({
      customTitle: "My login investigation",
      displayTitle: "My login investigation",
      favorited: true,
      messageCount: 4,
      tags: ["branch:feature/search", "important"],
      fileMtimeMs: 300,
      fileSize: 120,
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 40,
        cacheCreationInputTokens: 10,
        reasoningOutputTokens: 5,
        totalTokens: 175,
      },
    });
    expect(await h.countDerivedRows()).toEqual({
      rawEvents: changedMessages.length + baseTokens.length + 1,
      turns: 2,
      messages: changedMessages.length,
      spans: 1,
    });

    await h.clearFingerprints();
    expect(await h.countMissingFingerprints()).toBeGreaterThan(0);
    await h.sessions.upsertIndexedSession(makeSession({ fileMtimeMs: 300, fileSize: 120 }), changedMessages, baseTokens, baseTraces.slice(0, 1));
    expect(await h.countMissingFingerprints()).toBe(0);

    // NUL bytes and unpaired surrogates
    const dirtyMessages = baseMessages.map((msg, i) =>
      i === 1 ? { ...msg, content: "The cache\u0000key has \uD83D and \uDCA5; emoji 😀 stays." } : msg);
    const dirtyTraces = baseTraces.map((event, i) =>
      i === 1 ? {
        ...event,
        detail: "login\u0000test \uD83D failed \uDCA5",
        attributes: {
          output: {
            text: "W\u0000s\u0000l\uD83D",
            values: ["keep 中文 😀", "nested\u0000value", "low \uDCA5"],
            "nul\u0000key\uD83D": "key value",
          },
        },
      } : event);
    await h.sessions.upsertIndexedSession(makeSession(), dirtyMessages, baseTokens, dirtyTraces);
    await expect(h.turns.getMessages("codex:session-a", 1, 1)).resolves.toEqual([{
      ...dirtyMessages[1],
      content: "The cache\u2400key has \uFFFD and \uFFFD; emoji 😀 stays.",
    }]);
    await expect(h.turns.getTraceEvents("codex:session-a")).resolves.toEqual([
      dirtyTraces[0],
      {
        ...dirtyTraces[1],
        detail: "login\u2400test \uFFFD failed \uFFFD",
        attributes: {
          output: {
            text: "W\u2400s\u2400l\uFFFD",
            values: ["keep 中文 😀", "nested\u2400value", "low \uFFFD"],
            "nul\u2400key\uFFFD": "key value",
          },
        },
      },
    ]);
  });

  it("handles Codex lifecycle turns, incremental tail append, trajectory previews, context, and child spans across batches", async () => {
    const lifecycleMessages: SessionMessage[] = [
      { role: "assistant", content: "done", timestamp: "2026-07-30T08:00:01.000Z", index: 0, sourceTurnId: "turn-1", phase: "final_answer" },
      { role: "user", content: "keep working", timestamp: "2026-07-30T08:01:00.000Z", index: 1, sourceTurnId: "turn-2" },
    ];
    const lifecycleTraces: SessionTraceEvent[] = [
      { index: 0, kind: "event", source: "codex", title: "Turn started", detail: "", timestamp: "2026-07-30T08:00:00.000Z", eventType: "codex.turn.started", status: "running", sourceTurnId: "turn-1", attributes: { startedAt: "2026-07-30T08:00:00.000Z", modelContextWindow: 828_400 } },
      { index: 1, kind: "event", source: "codex", title: "Agent message", detail: "continue", timestamp: "2026-07-30T08:00:00.100Z", eventType: "codex.collaboration.message", status: "completed", sourceTurnId: "turn-1", attributes: { collaboration: { direction: "incoming", triggerTurn: true, messageType: "new_task" } } },
      { index: 2, kind: "event", source: "codex", title: "Turn completed", detail: "", timestamp: "2026-07-30T08:00:03.000Z", eventType: "codex.turn.completed", status: "completed", sourceTurnId: "turn-1", attributes: { endedAt: "2026-07-30T08:00:03.000Z", durationMs: 3_000, timeToFirstTokenMs: 200 } },
      { index: 3, kind: "event", source: "codex", title: "Turn started", detail: "", timestamp: "2026-07-30T08:01:00.000Z", eventType: "codex.turn.started", status: "running", sourceTurnId: "turn-2" },
    ];
    const toolCallState: NonNullable<CodexIncrementalState["toolCallState"]> = {
      observations: [{
        callId: "exec-parent#ast-0",
        parentCallId: "exec-parent",
        turnId: "turn-1",
        namespace: null,
        rawName: "exec_command",
        input: { cmd: "pwd" },
        cwd: "/repo",
        status: "unknown",
        evidence: "code-mode-ast",
        durationMs: null,
        timestamp: Date.parse("2026-07-30T08:00:00.000Z"),
      }],
      cwd: "/repo",
      declaredSessionFormat: "paginated",
      sawToolCompletion: false,
    };

    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "codex:lifecycle", rawId: "lifecycle" }),
      lifecycleMessages,
      [{ timestamp: Date.parse("2026-07-30T08:00:02.000Z"), dedupeKey: "turn-1-usage", inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 11, sourceTurnId: "turn-1" }],
      lifecycleTraces,
      {
        historyMode: "paginated",
        messageProvenance: [
          { messageIndex: 0, sourceRecordId: "response_item:answer-1" },
          { messageIndex: 1, sourceRecordId: "response_item:user-2" },
        ],
        activeTurnIds: ["turn-2"],
        toolCallState,
      },
    );

    expect((await h.turns.listSessionContext("codex:lifecycle")).map((sample) => sample.reportedWindow)).toEqual([828_400]);

    const turns = await h.turns.listSessionTurns("codex:lifecycle");
    expect(turns).toMatchObject([
      { sourceTurnId: "turn-1", status: "completed", durationMs: 3_000, timeToFirstTokenMs: 200, spanCount: 0, agentTriggered: true, subagentExecutionStart: true },
      { sourceTurnId: "turn-2", status: "running", spanCount: 0, agentTriggered: false, subagentExecutionStart: false },
    ]);
    await expect(h.turns.getCodexIncrementalState("codex:lifecycle")).resolves.toEqual({
      historyMode: "paginated",
      messageProvenance: [
        { messageIndex: 0, sourceRecordId: "response_item:answer-1" },
        { messageIndex: 1, sourceRecordId: "response_item:user-2" },
      ],
      activeTurnIds: ["turn-2"],
      toolCallState,
    });

    // Trajectory previews + context + legacy trace status normalization + assistant text positions
    const longAnswer = `The cache key is stale. ${"x".repeat(2_000)}`;
    const laterCall: TokenUsageEvent = {
      timestamp: Date.parse("2026-07-20T08:01:02.000Z"),
      dedupeKey: "usage-b",
      inputTokens: 30,
      outputTokens: 8,
      cachedInputTokens: 150,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 188,
    };
    await h.sessions.upsertIndexedSession(
      makeSession(),
      baseMessages.map((msg, i) => (i === 1 ? { ...msg, content: longAnswer } : msg)),
      [...baseTokens, laterCall],
      baseTraces,
    );
    const trajectory = await h.turns.listSessionTrajectory("codex:session-a");
    expect(trajectory.map((t) => [t.turnIndex, t.messages.length, t.spans.length])).toEqual([[0, 2, 1], [1, 1, 0]]);
    expect(trajectory[0].messages[1].content).toHaveLength(SESSION_TRAJECTORY_PREVIEW_LENGTH);
    expect(trajectory[0].spans[0]).toMatchObject({
      name: "shell",
      status: "failed",
      callId: "call-1",
      input: { text: "{\"command\":\"npm test\"}" },
      output: { text: "login test failed" },
      error: "login test failed",
      attributes: { traceKind: "tool_call" },
    });
    expect(await h.turns.listSessionContext("codex:session-a")).toEqual([
      { turnId: trajectory[0].id, turnIndex: 0, occurredAt: "2026-07-20T08:00:04.000Z", inputTokens: 100, cachedInputTokens: 40, cacheCreationInputTokens: 10, outputTokens: 20, reasoningOutputTokens: 5 },
      { turnId: trajectory[1].id, turnIndex: 1, occurredAt: "2026-07-20T08:01:02.000Z", inputTokens: 30, cachedInputTokens: 150, cacheCreationInputTokens: 0, outputTokens: 8 },
    ]);
    await h.setLegacyTraceStatusFailure("codex:session-a", 1);
    expect((await h.turns.getTraceEvents("codex:session-a"))[1]?.status).toBe("failed");
    expect(await h.turns.getAssistantTextPositions("codex:session-a")).toEqual([
      { traceIndex: null, text: longAnswer },
    ]);

    // Legacy Codex tail append
    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "codex:tail", rawId: "tail", fileMtimeMs: 500, fileSize: 100 }),
      baseMessages,
      [],
      [],
      { historyMode: "legacy", activeTurnIds: [], messageProvenance: baseMessages.map((m) => ({ messageIndex: m.index, sourceRecordId: null })) },
    );
    const tail = await h.turns.getCodexMessageTail("codex:tail", 100);
    expect(tail).not.toBeNull();
    await h.sessions.appendIndexedMessages({
      session: makeSession({ sessionKey: "codex:tail", rawId: "tail", fileMtimeMs: 600, fileSize: 150 }),
      messages: [
        ...tail!.messages,
        { role: "assistant", content: "Appended answer", timestamp: "2026-07-20T08:01:05.000Z", index: 3 },
      ],
      tokenEvents: [],
      traceEvents: [],
      codexIncrementalState: tail!.codexIncrementalState,
      messageAppend: tail!.messageAppend,
    });
    expect(await h.turns.getMessageCount("codex:tail")).toBe(4);
    expect((await h.turns.getAllMessages("codex:tail")).at(-1)?.content).toBe("Appended answer");

    // Child span whose parent appears later
    const baseTime = Date.parse("2026-07-20T08:00:02.000Z");
    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "codex:spans", rawId: "spans" }),
      [baseMessages[0]],
      [],
      [
        {
          index: 0,
          kind: "tool_call",
          source: "codex",
          title: "exec_command",
          detail: "{\"cmd\":\"npm test\"}",
          timestamp: new Date(baseTime).toISOString(),
          callId: "child-call",
          status: "completed",
          attributes: { tool: { canonicalName: "exec_command", executionEvidence: "runtime-confirmed", parentCallId: "parent-call", parsedFromCodeMode: true } },
        },
        {
          index: 1,
          kind: "tool_call",
          source: "codex",
          title: "exec",
          detail: "await tools.exec_command(...)",
          timestamp: new Date(baseTime + 1).toISOString(),
          callId: "parent-call",
          status: "completed",
          attributes: { tool: { canonicalName: "exec", executionEvidence: "recorded-request" } },
        },
      ],
    );
    const spanRows = await h.getSpanParentSummary();
    expect(spanRows).toHaveLength(2);
    expect(spanRows[0]).toMatchObject({ callId: "child-call", parentSpanId: spanRows[1].id, spanIndex: 0 });
    expect(spanRows[1]).toMatchObject({ callId: "parent-call", parentSpanId: null, spanIndex: 1 });
  });

  it("migrates session keys preserving user state, merges NULL timestamps safely, and cascades deletion", async () => {
    const legacyKey = "ssh:dev:codex:legacy-key";
    const targetKey = "ssh:dev:codex-cli:legacy-key";
    await h.sessions.upsertIndexedSession(makeSession({ sessionKey: legacyKey, rawId: "legacy-key" }), baseMessages);
    await h.sessions.setCustomTitle(legacyKey, "Preserved Title");
    await h.sessions.setFavorited(legacyKey, true);
    await h.sessions.markOpened(legacyKey);
    await h.sessions.addTag(legacyKey, "legacy-tag");
    await h.metadata.upsertSessionSyncBinding({
      localSessionKey: legacyKey,
      remoteSessionId: "remote-1",
      lastLocalRevision: "l1",
      lastRemoteRevision: "r1",
      lastSyncedAt: 300,
      direction: "upload",
    });

    // Case 1: merge into existing target where target.last_opened_at is NULL
    await h.sessions.upsertIndexedSession(makeSession({ sessionKey: targetKey, rawId: "legacy-key" }), baseMessages);
    await expect(h.sessions.migrateSessionKeyPreservingUserState(legacyKey, targetKey)).resolves.toBe(true);
    const merged = await h.sessions.getSession(targetKey);
    expect(merged).toMatchObject({
      customTitle: "Preserved Title",
      favorited: true,
      tags: expect.arrayContaining(["legacy-tag"]),
    });
    expect(merged?.lastOpenedAt).not.toBeNull();
    expect(await h.sessions.getSession(legacyKey)).toBeNull();
    expect(await h.metadata.getSessionSyncBindingForLocalKey(targetKey)).toMatchObject({ remoteSessionId: "remote-1" });

    // Cascade deletion of subagent descendants + orphan tag cleanup
    await h.sessions.upsertIndexedSession(makeSession({ sessionKey: "codex:parent", rawId: "parent", gitBranch: null }), baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:child",
      rawId: "child",
      isSubagent: true,
      parentSessionId: "parent",
      gitBranch: null,
    }), []);
    await h.sessions.addTag("codex:parent", "only-on-parent");
    const targets = await h.sessions.getSessionDeletionTargets(["codex:parent"]);
    expect(targets.map((t) => t.sessionKey)).toEqual(["codex:parent", "codex:child"]);
    expect(await h.sessions.deleteSessionRecords(["codex:parent"])).toEqual(["codex:parent", "codex:child"]);
    expect(await h.sessions.listTags()).not.toContain("only-on-parent");
  });

  it("separates automatic Codex tasks while keeping mixed and handed-off conversations visible", async () => {
    for (const [rawId, firstQuestion] of [
      ["worker", "You are working inside Orca on a task"],
      ["failed", "Call the herd_report tool now"],
      ["mixed", "[Orca: started]"],
      ["user", "[Conversation context carried over from an earlier agent]"],
    ]) {
      const messages = [{ ...baseMessages[0], content: firstQuestion }];
      if (rawId === "mixed") messages.push(...baseMessages.slice(1));
      await h.sessions.upsertIndexedSession(makeSession({ rawId, sessionKey: rawId, firstQuestion }), messages);
    }
    const ordinary = await h.search.searchSessionPage({ origin: "ordinary" });
    expect(ordinary.sessions.map(s => s.rawId).sort()).toEqual(["mixed", "user"]);
    expect(ordinary.originCounts).toEqual({ ordinary: 2, automatic: 2, agentRecall: 0, all: 4 });
    expect(await h.search.searchSessionPage({ origin: "automatic", offset: 2 })).toMatchObject({ totalCount: 2, sessions: [] });
    expect((await h.search.searchSessions({ origin: "automatic", query: "herd_report" })).map(s => s.rawId)).toEqual(["failed"]);
    expect((await h.sessions.listProjects({ origin: "automatic" }))[0]?.sessionCount).toBe(2);
    expect((await h.stats.getStats({ period: "allTime", origin: "automatic" })).total.sessionCount).toBe(2);
    expect(await h.search.searchSessions({ origin: "all" })).toHaveLength(4);
  });

  it("classifies >=3 recurring single-turn templates per project as automatic and reports automaticSessionCount", async () => {
    const prompt = "Check daily CalibraPM metrics and report anomalies";
    for (const [idx, ts] of [1000, 2000, 3000].entries()) {
      await h.sessions.upsertIndexedSession(makeSession({
        sessionKey: `antigravity:cron-${idx}`,
        rawId: `cron-${idx}`,
        source: "antigravity",
        projectPath: "/repo/CalibraPM",
        firstQuestion: prompt,
        timestamp: ts,
      }), [{ ...baseMessages[0], content: prompt }]);
    }
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "antigravity:human-follow-up",
      rawId: "human-follow-up",
      source: "antigravity",
      projectPath: "/repo/CalibraPM",
      firstQuestion: prompt,
      timestamp: 4000,
    }), [
      { ...baseMessages[0], content: prompt, timestamp: "2026-08-01T00:00:00.000Z" },
      { ...baseMessages[1], content: "Done checking.", timestamp: "2026-08-01T00:00:05.000Z" },
      { index: 2, role: "user", content: "Wait, inspect the spike in region EU", timestamp: "2026-08-01T00:01:00.000Z" },
    ]);

    const projects = await h.sessions.listProjects({ origin: "ordinary" });
    const calibra = projects.find((p) => p.path === "/repo/CalibraPM");
    expect(calibra).toMatchObject({ sessionCount: 1, automaticSessionCount: 3 });

    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:ar-created",
      rawId: "ar-created",
      source: "codex-cli",
      projectPath: "/repo/CalibraPM",
      firstQuestion: "Run AgentRecall summary",
      timestamp: 5000,
    }), [{ ...baseMessages[0], content: "Run AgentRecall summary", timestamp: "2026-08-01T00:02:00.000Z" }]);
    await h.invocations.begin({
      id: "inv-calibra-ar", initiator: "agentrecall", invocation: { surface: "workflow", ownerReference: { runId: "calibra" } },
      runtimeId: "codex", environmentId: "local", startedAt: 5000,
    });
    await h.invocations.bind("inv-calibra-ar", {
      runtimeId: "codex", environmentId: "local", sessionId: "ar-created", relation: "created", boundAt: 5001,
    });
    const allProjects = await h.sessions.listProjects({ origin: "all" });
    expect(allProjects.find((p) => p.path === "/repo/CalibraPM")).toMatchObject({
      sessionCount: 2,
      automaticSessionCount: 3,
    });

    const nonAutoAll = await h.search.searchSessionPage({
      origin: "all",
      excludeAutomatic: true,
      projectPath: "/repo/CalibraPM",
    });
    expect(nonAutoAll.totalCount).toBe(2);
    expect(nonAutoAll.sessions.map((s) => s.rawId).sort()).toEqual(["ar-created", "human-follow-up"]);

    const ordinary = await h.search.searchSessionPage({ origin: "ordinary", projectPath: "/repo/CalibraPM" });
    expect(ordinary.sessions.map((s) => s.rawId)).toEqual(["human-follow-up"]);
    const auto = await h.search.searchSessionPage({ origin: "automatic", projectPath: "/repo/CalibraPM" });
    expect(auto.sessions.map((s) => s.isAutomatic)).toEqual([true, true, true]);
  });

  it("returns the same cross-turn hits and ordering for list and page searches across visibility filters", async () => {
    for (const id of ["a", "b", "c"]) {
      await h.sessions.upsertIndexedSession(makeSession({
        sessionKey: `codex:${id}`, rawId: id, filePath: `/fixtures/${id}.jsonl`,
      }), baseMessages);
    }
    await h.sessions.setFavorited("codex:b", true);
    await h.sessions.setHidden("codex:c", true);
    const options = { query: "failure retry", limit: 1, sortBy: "smart" } as const;
    for (const [visibility, offset, expected] of [
      ["default", 1, "a"], ["favorites", 0, "b"], ["hidden", 0, "c"], ["default", 2, null],
    ] as const) {
      const filters = { ...options, visibility, offset };
      const page = await h.search.searchSessionPage(filters);
      expect(page.totalCount).toBe(visibility === "default" ? 2 : 1);
      expect(page.sessions.map((row) => row.rawId)).toEqual(expected ? [expected] : []);
      expect(await h.search.searchSessions(filters)).toEqual(page.sessions);
    }
  });

  it("ranks turns by clause coverage and counts each matching turn and message once across pages", async () => {
    for (let i = 0; i < 31; i++) {
      const rawId = String(i).padStart(2, "0");
      await h.sessions.upsertIndexedSession(makeSession({
        sessionKey: `codex:${rawId}`, rawId, filePath: `/fixtures/${rawId}.jsonl`,
      }), [
        { ...baseMessages[0], content: "检查日志" },
        { ...baseMessages[1], content: "查询 timeout" },
        { ...baseMessages[2], content: "查询" },
      ]);
    }
    const query = "查询 AND timeout";
    const first = await h.search.searchSessionPage({ query, limit: 30 });
    expect(first).toMatchObject({ totalCount: 31, hasMore: true });
    expect(first.sessions).toHaveLength(30);
    expect(await h.search.searchSessions({ query, limit: 8 })).toEqual(first.sessions.slice(0, 8));
    const last = await h.search.searchSessionPage({ query, limit: 30, offset: 30 });
    expect(last).toMatchObject({
      totalCount: 31, hasMore: false,
      sessions: [{
        rawId: "30", turnMatchCount: 2, messageMatchCount: 2, bestTurn: { turnIndex: 0 },
        matchHits: [{ messageIndex: 1, snippet: "查询 timeout" }, { messageIndex: 2, snippet: "查询" }],
      }],
    });
  });

  it("omits empty Codex sessions before source deduplication and pagination without removing their records", async () => {
    const originalTitle = "Codex search fixture";
    const shared = makeSession({ originalTitle, rawId: "shared" });
    await h.sessions.upsertIndexedSession({ ...shared, sessionKey: "codex:shared" }, []);
    await h.sessions.upsertIndexedSession({ ...shared, sessionKey: "codex-app:shared", source: "codex-app" }, baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      originalTitle, sessionKey: "codex:empty", rawId: "empty", timestamp: shared.timestamp + 60_000,
    }), []);
    await h.sessions.upsertIndexedSession(makeSession({
      originalTitle, sessionKey: "claude:empty", rawId: "empty", source: "claude-cli",
    }), []);

    const filters = { query: originalTitle, excludeEmptyCodexSessions: true };
    const page = await h.search.searchSessionPage({ ...filters, source: "codex", limit: 1 });
    expect(page.sessions.map(({ sessionKey }) => sessionKey)).toEqual(["codex-app:shared"]);
    expect(page).toMatchObject({ totalCount: 1, hasMore: false, originCounts: { all: 1 } });
    expect((await h.search.searchSessions({ excludeEmptyCodexSessions: true })).map(({ sessionKey }) => sessionKey).sort())
      .toEqual(["claude:empty", "codex-app:shared"]);
    expect(await h.sessions.getSession("codex:empty")).toMatchObject({ messageCount: 0 });
    expect((await h.search.searchSessions({ query: originalTitle })).map(({ sessionKey }) => sessionKey))
      .toContain("codex:empty");
  });

  it("detects exactly the source filter values that return visible local Sessions", async () => {
    const add = (
      sessionKey: string,
      source: IndexedSession["source"],
      overrides: Partial<IndexedSession> = {},
      messages = baseMessages,
    ) => h.sessions.upsertIndexedSession(makeSession({
      sessionKey,
      rawId: sessionKey.replace(":", "-"),
      source,
      filePath: `/fixtures/${sessionKey.replace(":", "-")}.jsonl`,
      ...overrides,
    }), messages);
    await add("claude-app:visible", "claude-app");
    await add("gemini:visible", "gemini-cli");
    await add("kimi:hidden", "kimi-cli");
    await h.sessions.setHidden("kimi:hidden", true);
    await add("qwen:deleted", "qwen-code");
    await h.sessions.deleteSessionRecord("qwen:deleted");
    await add("pi:team", "pi-cli");
    await h.markTeamSnapshot("pi:team");
    await add("cursor:subagent", "cursor-agent", { isSubagent: true, parentSessionId: "claude-app-visible" });
    await add("tcodex:empty", "tcodex-cli", {}, []);
    await add("codex:created", "codex-cli");
    await h.invocations.begin({
      id: "inv-detected", initiator: "agentrecall", invocation: { surface: "workflow", ownerReference: { runId: "detected" } },
      runtimeId: "codex", environmentId: "local", startedAt: 100,
    });
    await h.invocations.bind("inv-detected", {
      runtimeId: "codex", environmentId: "local", sessionId: "codex-created", relation: "created", boundAt: 101,
    });

    const visible = { excludeSubagents: true, excludeEmptyCodexSessions: true };
    const filterValues: SessionSourceFilter[] = ["claude", "codex", ...OPTIONAL_SESSION_SOURCE_DESCRIPTORS.map(({ id }) => id)];
    const expected = { all: ["claude", "codex", "gemini-cli"], ordinary: ["claude", "gemini-cli"], agentrecall: ["codex"] };
    for (const origin of ["all", "ordinary", "agentrecall"] as const) {
      const returning: SessionSourceFilter[] = [];
      for (const source of filterValues) {
        if ((await h.search.searchSessionPage({ ...visible, origin, source, limit: 1 })).totalCount > 0) returning.push(source);
      }
      expect(returning.sort()).toEqual(expected[origin]);
      expect((await h.search.listDetectedSources({ ...visible, origin })).sort()).toEqual(expected[origin]);
    }
    // Subagent and empty Codex-family rows answer their source filters only when the caller keeps them.
    expect((await h.search.listDetectedSources()).sort())
      .toEqual(["claude", "codex", "cursor-agent", "gemini-cli", "tcodex-cli"]);
  });

  it("matches search queries across FTS5 trigram, 2-char CJK, cross-turn AND, metadata, runtime origins, sorting, and Windows paths", async () => {
    const msg = (role: SessionMessage["role"], content: string, timestamp: string, index: number): SessionMessage => ({
      role, content, timestamp, index,
    });
    const mk = (key: string, title: string, ts: string, overrides: Partial<IndexedSession> = {}) =>
      makeSession({
        sessionKey: key,
        rawId: key.split(":").at(-1)!,
        projectPath: "/projects/search",
        filePath: `/fixtures/${key.replace(":", "-")}.jsonl`,
        originalTitle: title,
        firstQuestion: title,
        timestamp: Date.parse(ts),
        fileMtimeMs: Date.parse(ts),
        gitBranch: null,
        ...overrides,
      });

    await h.sessions.upsertIndexedSession(mk("codex:one", "登录故障排查", "2026-07-20T08:00:00.000Z"), [
      msg("user", "登录缓存失败，帮我定位", "2026-07-20T08:00:00.000Z", 0),
      msg("assistant", "问题来自过期 cache key", "2026-07-20T08:00:01.000Z", 1),
      msg("user", "please retry timeout handling", "2026-07-20T08:01:00.000Z", 2),
      msg("assistant", "retry timeout is now covered", "2026-07-20T08:01:01.000Z", 3),
    ]);
    await h.sessions.upsertIndexedSession(mk("codex:two", "缓存性能", "2026-07-21T08:00:00.000Z", { source: "claude-cli" }), [
      msg("user", "缓存需要优化", "2026-07-21T08:00:00.000Z", 0),
      msg("assistant", "没有登录失败", "2026-07-21T08:00:01.000Z", 1),
    ]);
    await h.sessions.upsertIndexedSession(mk("codex:subagent", "Subagent retry", "2026-07-22T08:00:00.000Z", { isSubagent: true, parentSessionId: "one" }), [
      msg("user", "retry timeout", "2026-07-22T08:00:00.000Z", 0),
    ]);
    await h.sessions.upsertIndexedSession(
      mk("codex:roles", "消息角色过滤", "2026-07-23T08:00:00.000Z"),
      [
        msg("user", "中文关键词只应命中对话", "2026-07-23T08:00:00.000Z", 0),
        msg("assistant", "已经理解", "2026-07-23T08:00:01.000Z", 1),
      ],
      [],
      [{ index: 0, kind: "tool_result", source: "codex", title: "工具输出", detail: "中文关键词也出现在工具结果中", timestamp: "2026-07-23T08:00:02.000Z", callId: "call-cn", status: "completed" }],
    );

    // 1. Single term FTS5 trigram match + best turn + message hits
    const retryPage = await h.search.searchSessionPage({ query: "retry", excludeSubagents: true, limit: 10 });
    expect(retryPage.totalCount).toBe(1);
    expect(retryPage.sessions[0]).toMatchObject({
      sessionKey: "codex:one",
      turnMatchCount: 1,
      bestTurn: { turnIndex: 1, sourceMessageIndex: 2 },
    });
    expect(retryPage.sessions[0].matchHits?.[0]).toMatchObject({ turnIndex: 1, messageIndex: 2, role: "user" });

    // 2. 2-char CJK AND + cross-turn mixed CJK/English
    const sameTurn = await h.search.searchSessionPage({ query: "登录 AND 失败", excludeSubagents: true });
    expect(sameTurn.sessions.map((s) => s.sessionKey).sort()).toEqual(["codex:one", "codex:two"]);

    const crossTurn = await h.search.searchSessionPage({ query: "登录 timeout", excludeSubagents: true });
    expect(crossTurn.sessions.map((s) => s.sessionKey)).toEqual(["codex:one"]);
    expect(crossTurn.sessions[0]).toMatchObject({ turnMatchCount: 2, metadataMatch: null });
    expect(crossTurn.sessions[0].matchHits?.map((hit) => [hit.turnIndex, hit.messageIndex])).toEqual([[0, 0], [1, 2]]);
    expect(await h.search.searchSessions({ query: "登录 timeout", excludeSubagents: true })).toEqual(crossTurn.sessions);

    // 3. Chinese 5-char trigram + tool exclusion
    const cnPage = await h.search.searchSessionPage({ query: "中文关键词", excludeSubagents: true });
    expect(cnPage.sessions.map((s) => s.sessionKey)).toEqual(["codex:roles"]);
    expect((await h.search.searchSessionPage({ query: "工具结果中", excludeSubagents: true })).sessions).toEqual([]);

    // 4. Metadata-only (title + ai_summary) returns zero partial message hits
    await h.sessions.setAiSummary("codex:two", "Quantum cache summary marker", "gpt-5");
    const summaryHit = await h.search.searchSessionPage({ query: "Quantum cache summary", excludeSubagents: true });
    expect(summaryHit.sessions.map((s) => s.sessionKey)).toEqual(["codex:two"]);
    expect(summaryHit.sessions[0]).toMatchObject({ metadataMatch: "summary", messageMatchCount: 0, matchHits: [] });

    // 5. Runtime invocations: originCounts, invocationSurfaceCounts, resolveRuntimeInvocationSession, channel conflict
    await h.invocations.begin({
      id: "inv-created",
      initiator: "agentrecall",
      invocation: { surface: "evaluation", role: "subject", ownerReference: { runId: "run-1", caseResultId: "case-1" } },
      runtimeId: "codex",
      channelId: "codex-default",
      environmentId: "local",
      startedAt: Date.parse("2026-07-20T08:00:00.000Z"),
    });
    await h.invocations.bind("inv-created", {
      runtimeId: "codex", channelId: "codex-default", environmentId: "local",
      sessionId: "one", turnId: "turn-1", relation: "created", boundAt: Date.parse("2026-07-20T08:00:01.000Z"),
    });
    await h.invocations.finish("inv-created", "completed", Date.parse("2026-07-20T08:00:02.000Z"));

    const ordinary = await h.search.searchSessionPage({ origin: "ordinary", excludeSubagents: true });
    expect(await h.search.searchSessionPage({
      query: "登录", origin: "agentrecall", invocationSurface: "evaluation", offset: 1, excludeSubagents: true,
    })).toMatchObject({
      sessions: [], totalCount: 1, hasMore: false, originCounts: { all: 2, ordinary: 1, agentRecall: 1 },
      invocationSurfaceCounts: { evaluation: 1 },
    });
    expect(ordinary.originCounts).toEqual({ ordinary: 2, automatic: 0, agentRecall: 1, all: 3 });
    expect(ordinary.invocationSurfaceCounts).toEqual({
      workflow: 0, evaluation: 1, team_chat: 0, agent: 0, skill: 0, system: 0, all: 1,
    });
    await expect(h.sessions.resolveRuntimeInvocationSession({ ownerReference: { runId: "run-1" } }))
      .resolves.toMatchObject({ status: "found", session: { sessionKey: "codex:one" } });

    // 6. Claude family merging + Windows drive-letter normalization
    await h.sessions.upsertIndexedSession(mk("claude:shared-win", "Win", "2026-07-24T08:00:00.000Z", {
      rawId: "shared-win", source: "claude-cli", projectPath: "C:\\repo",
    }), [msg("user", "win cli", "2026-07-24T08:00:00.000Z", 0)]);
    await h.sessions.upsertIndexedSession(mk("claude-app:shared-win", "Win", "2026-07-24T08:01:00.000Z", {
      rawId: "shared-win", source: "claude-app", projectPath: "C:\\repo",
    }), [msg("user", "win app", "2026-07-24T08:01:00.000Z", 0)]);
    await h.setSessionProjectPath("claude-app:shared-win", "c:\\repo");

    const winQuery = await h.search.searchSessionPage({ projectPath: "c:\\repo" });
    expect(winQuery.sessions).toHaveLength(1);
    expect(winQuery.sessions[0]).toMatchObject({
      sessionKey: "claude-app:shared-win",
      projectPath: "C:\\repo",
      availableSources: ["claude-app", "claude-cli"],
    });

    // 7. Sort modes: smart vs activity vs created + favorite priority ignoring pinned
    const dayMs = 86_400_000;
    const olderTs = new Date(Date.now() - 90 * dayMs).toISOString();
    const recentTs = new Date(Date.now() - dayMs).toISOString();
    await h.sessions.upsertIndexedSession(mk("codex:sort-exact", "needle", olderTs, { projectPath: "/projects/sort" }), [
      msg("user", "needle", olderTs, 0),
    ]);
    await h.sessions.upsertIndexedSession(mk("codex:sort-recent", "Unrelated current work", recentTs, {
      projectPath: "/projects/sort", firstQuestion: "needle pipeline broke after merge",
    }), [msg("user", "a recent message also mentions needle", recentTs, 0)]);

    expect((await h.search.searchSessionPage({ projectPath: "/projects/sort", sortBy: "created" })).sessions.map((s) => s.sessionKey))
      .toEqual(["codex:sort-exact", "codex:sort-recent"]);
    expect((await h.search.searchSessionPage({ projectPath: "/projects/sort", query: "needle", sortBy: "activity" })).sessions.map((s) => s.sessionKey))
      .toEqual(["codex:sort-exact", "codex:sort-recent"]);
    expect((await h.search.searchSessionPage({ projectPath: "/projects/sort", query: "needle", sortBy: "smart" })).sessions.map((s) => s.sessionKey))
      .toEqual(["codex:sort-recent", "codex:sort-exact"]);

    await h.sessions.setFavorited("codex:sort-exact", true);
    await h.setSessionPinned("codex:sort-recent", true);
    expect((await h.search.searchSessionPage({ projectPath: "/projects/sort" })).sessions.map((s) => s.sessionKey))
      .toEqual(["codex:sort-exact", "codex:sort-recent"]);
  });

  it("computes stats deduplication, subagent usage, negative cache clamping, DST boundaries, and trends identically", async () => {
    await h.sessions.upsertIndexedSession(makeSession(), baseMessages, baseTokens, baseTraces);
    // A subagent repeats the parent's call it was forked from and makes one call of its own.
    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "codex:subagent-a", rawId: "subagent-a", filePath: "/fixtures/sub.jsonl", isSubagent: true }),
      baseMessages,
      [
        baseTokens[0],
        { ...baseTokens[0], dedupeKey: "subagent-own", inputTokens: 900, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 900 },
      ],
      baseTraces,
    );

    const visible = await h.stats.getStats({ period: "allTime", excludeSubagents: true }, Date.parse("2026-07-20T12:00:00.000Z"));
    expect(visible.total.sessionCount).toBe(1);
    expect(visible.total.totalTokens).toBe(1075);
    expect(visible.dailyTokenUsage.reduce((sum, d) => sum + d.totalTokens, 0)).toBe(1075);

    const every = await h.stats.getStats({ period: "allTime" }, Date.parse("2026-07-20T12:00:00.000Z"));
    expect(every.total.sessionCount).toBe(2);
    expect(every.total.totalTokens).toBe(1075);

    const followingDay = Date.parse("2026-07-21T12:00:00.000Z");
    const todayStats = await h.stats.getStats({ period: "today", excludeSubagents: true }, followingDay);
    expect(todayStats.total.totalTokens).toBe(0);
    expect(todayStats.previousTotal?.totalTokens).toBe(1075);

    const trend = await h.stats.getStatsTrend({ period: "today", excludeSubagents: true }, Date.parse("2026-07-20T12:00:00.000Z"));
    expect(trend).toMatchObject({ period: "today", granularity: "day", buckets: [{ totalTokens: 1075 }] });

    // Negative cache_creation_input_tokens clamped to 0 in daily aggregates
    await h.sessions.deleteSessionRecords(["codex:session-a", "codex:subagent-a"]);
    await h.sessions.upsertIndexedSession(makeSession(), []);
    const bulkNow = Date.parse("2026-09-28T12:00:00Z");
    await h.insertBulkNegativeCacheTokenEvents("codex:session-a", bulkNow);
    const bulkStats = await h.stats.getStats({ period: "allTime", dailyHistoryDays: 30 }, bulkNow);
    expect(bulkStats.dailyTokenUsage.reduce((sum, d) => sum + d.totalTokens, 0)).toBe(1500);
    expect(bulkStats.dailyTokenUsage.reduce((sum, d) => sum + (d.cacheCreationInputTokens ?? 0), 0)).toBe(300);

    // Mid-day `now` cutoff on today's bucket and incremental cleanup on session deletion
    const middayDay = new Date(bulkNow);
    middayDay.setDate(middayDay.getDate() + 2);
    const morningCutoff = new Date(middayDay);
    morningCutoff.setHours(6, 0, 0, 0);
    const afternoonEvent = new Date(middayDay);
    afternoonEvent.setHours(18, 0, 0, 0);
    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "codex:midday", rawId: "midday" }),
      [],
      [{ ...baseTokens[0], dedupeKey: "midday-late", timestamp: afternoonEvent.getTime(), inputTokens: 400, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 400 }],
    );
    const beforeAfternoon = await h.stats.getStats({ period: "today", dailyHistoryDays: 7 }, morningCutoff.getTime());
    expect(beforeAfternoon.dailyTokenUsage.at(-1)?.totalTokens).toBe(0);
    const afterAfternoon = await h.stats.getStats({ period: "today", dailyHistoryDays: 7 }, afternoonEvent.getTime());
    expect(afterAfternoon.dailyTokenUsage.at(-1)?.totalTokens).toBe(400);
    await h.sessions.deleteSessionRecords(["codex:session-a", "codex:midday"]);
    const clearedStats = await h.stats.getStats({ period: "today", dailyHistoryDays: 30 }, afternoonEvent.getTime());
    expect(clearedStats.dailyTokenUsage.reduce((sum, d) => sum + d.totalTokens, 0)).toBe(0);

    // Cross-midnight duplicate dedupe_key must never double-count in daily rollups or getStatsTrend.
    const crossDay = new Date(middayDay);
    crossDay.setDate(crossDay.getDate() + 2);
    const prevNight = new Date(crossDay);
    prevNight.setDate(prevNight.getDate() - 1);
    prevNight.setHours(23, 59, 0, 0);
    const nextMorning = new Date(crossDay);
    nextMorning.setHours(0, 1, 0, 0);
    const crossNow = new Date(crossDay);
    crossNow.setHours(12, 0, 0, 0);

    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "claude:prev-night", rawId: "prev-night", source: "claude-app", filePath: "/tmp/prev.jsonl" }),
      [],
      [{ ...baseTokens[0], dedupeKey: "cross-midnight-key", timestamp: prevNight.getTime(), inputTokens: 1000, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1000 }],
    );
    // Warm rollup with prev-night first, then arrive higher-priority claude-cli on next-morning.
    await h.stats.getStatsTrend({ period: "today" }, crossNow.getTime());
    await h.sessions.upsertIndexedSession(
      makeSession({ sessionKey: "claude:next-morning", rawId: "next-morning", source: "claude-cli", filePath: "/tmp/next.jsonl" }),
      [],
      [{ ...baseTokens[0], dedupeKey: "cross-midnight-key", timestamp: nextMorning.getTime(), inputTokens: 1000, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1000 }],
    );
    const crossTrend = await h.stats.getStatsTrend({ period: "today" }, crossNow.getTime());
    expect(crossTrend.buckets.reduce((sum, b) => sum + b.totalTokens, 0)).toBe(1000);
    const crossStats = await h.stats.getStats({ period: "allTime", dailyHistoryDays: 7 }, crossNow.getTime());
    expect(crossStats.dailyTokenUsage.reduce((sum, d) => sum + d.totalTokens, 0)).toBe(1000);
    await h.sessions.deleteSessionRecords(["claude:prev-night", "claude:next-morning"]);
  });

  it("bounds descendant traversal and applies list copy ranking before following visible branches", async () => {
    for (const [sessionKey, rawId, parentSessionId] of [
      ["root", "root", "second"], ["first", "first", "root"], ["second", "second", "root"],
      ["a", "duplicate", "root"], ["b", "duplicate", "root"], ["nested", "nested", "duplicate"],
      ["hidden", "hidden", "root"], ["below-hidden", "below-hidden", "hidden"],
    ] as const) {
      await h.sessions.upsertIndexedSession(makeSession({
        sessionKey, rawId, parentSessionId, isSubagent: true, filePath: sessionKey,
        source: sessionKey === "a" ? "codex-app" : "codex-cli",
      }), [], [], []);
    }
    await h.sessions.setHidden("hidden", true);
    await h.sessions.setFavorited("second", true);
    const descendants = (sessionListLimit: number) => h.sessions.listDescendantSessions("root", { sessionListLimit });
    expect((await descendants(128)).map(row => row.sessionKey)).toEqual(["second", "first"]);
    expect(await descendants(1)).toHaveLength(1);
    expect((await h.sessions.listDescendantSessions("root")).map(row => row.sessionKey)).toContain("nested");
  });

  it("resolves session families, spawn turns, unmatched-turn fallbacks, and nested descendants identically", async () => {
    const msgs: SessionMessage[] = [
      { index: 0, role: "user", content: "first", timestamp: "2026-08-12T09:00:00.000Z", sourceTurnId: "turn-1" },
      { index: 1, role: "user", content: "delegate", timestamp: "2026-08-12T09:05:00.000Z", sourceTurnId: "turn-2" },
    ];
    const spawn = (childId: string, sourceTurnId = "turn-2"): SessionTraceEvent => ({
      index: 0,
      kind: "event",
      source: "codex",
      title: "agent · spawn_agent",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.tool",
      status: "completed",
      sourceTurnId,
      attributes: {
        codex: { rawType: "CollabAgentToolCall" },
        collaboration: { tool: "spawn_agent", receiverThreadIds: [childId] },
      },
    });
    await h.sessions.upsertIndexedSession(makeSession({ sessionKey: "codex:root", rawId: "root" }), msgs, [], [
      spawn("child"),
      { ...spawn("fallback-child", "unmatched-turn"), index: 1 },
    ]);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:child", rawId: "child", filePath: "/tmp/child.jsonl", isSubagent: true, parentSessionId: "root",
    }), msgs, [], [spawn("grandchild")]);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:fallback-child", rawId: "fallback-child", filePath: "/tmp/fallback.jsonl", isSubagent: true, parentSessionId: "root",
    }), [], [], []);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:grandchild", rawId: "grandchild", filePath: "/tmp/grandchild.jsonl", isSubagent: true, parentSessionId: "child",
    }), [], [], []);

    const rootFamily = await h.findSessionFamily("codex:root");
    expect(rootFamily.children.map((c) => c.sessionKey).sort()).toEqual(["codex:child", "codex:fallback-child"]);
    const childNode = rootFamily.children.find((c) => c.sessionKey === "codex:child")!;
    const fallbackNode = rootFamily.children.find((c) => c.sessionKey === "codex:fallback-child")!;
    expect(childNode.originTurnIndex).toBe(1);
    expect(fallbackNode.originTurnIndex).toBe(1);
    expect(childNode.children[0]).toMatchObject({ sessionKey: "codex:grandchild", originTurnIndex: 1 });
    expect((await h.findSessionFamily("codex:grandchild")).parentOriginTurnIndex).toBe(1);

    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:fork-child", rawId: "fork-child", filePath: "/tmp/fork.jsonl", isSubagent: false, parentSessionId: "root",
    }), [], [], []);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:hidden-child", rawId: "hidden-child", filePath: "/tmp/hidden.jsonl", isSubagent: true, parentSessionId: "root",
    }), [], [], []);
    await h.sessions.setHidden("codex:hidden-child", true);
    expect((await h.sessions.listDescendantSessions("codex:root")).map((s) => s.sessionKey).sort()).toEqual([
      "codex:child",
      "codex:fallback-child",
      "codex:grandchild",
    ]);

    await h.environments.upsertEnvironment({ id: "ssh-work", kind: "ssh", label: "Work SSH", host: "work" });
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "ssh:work:codex:root", rawId: "root", filePath: "/remote/root.jsonl", environmentId: "ssh-work",
    }), [], [], []);
    expect((await h.sessions.findSessionsByRawId("root", "local")).map((s) => s.sessionKey)).toEqual(["codex:root"]);
    expect((await h.sessions.findSessionsByRawId("root")).map((s) => s.sessionKey).sort()).toEqual([
      "codex:root",
      "ssh:work:codex:root",
    ]);
  });

  it("ranks sync copies before visibility and limits Hook lookups to local non-team families", async () => {
    await h.environments.upsertEnvironment({ id: "work", kind: "ssh", label: "Work", host: "work" });
    for (const session of [
      makeSession({ sessionKey: "app", source: "codex-app", filePath: path.resolve("fixtures/session-a.jsonl") }),
      makeSession({ sessionKey: "cli", filePath: "/fixtures/cli.jsonl" }),
      makeSession({ sessionKey: "ssh", environmentId: "work" }),
      makeSession({ sessionKey: "team", rawId: "team" }),
      makeSession({ sessionKey: "other", rawId: "other", filePath: "/fixtures/other.jsonl" }),
    ]) await h.sessions.upsertIndexedSession(session, []);
    await h.markTeamSnapshot("team");
    const candidates = await h.search.listSyncCandidates("unknown", "fixtures/./session-a.jsonl");
    expect(candidates.map((row) => row.sessionKey)).toEqual(["app"]);
    expect(await h.search.searchSessionPage({
      query: "login", environmentId: "work", projectPath: "/projects/agent-recall", source: "codex",
    })).toMatchObject({ totalCount: 1, sessions: [{ sessionKey: "ssh", availableSources: ["codex-cli"] }] });
    await h.sessions.setHidden("app", true);
    expect(await h.search.listSyncCandidates("session-a", "/fixtures/cli.jsonl")).toEqual([]);
    expect((await h.search.listSyncCandidates()).map((row) => row.sessionKey).sort()).toEqual(["other", "ssh"]);
  });

  it("matches projects, tags, freshness, metadata refresh, live status, channel collision, and DST boundaries", async () => {
    // Projects & tags: Windows drive unification vs POSIX case sensitivity
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:win-lower", rawId: "win-lower", projectPath: "c:\\repo", filePath: "c:\\repo\\s1.jsonl", fileMtimeMs: 200,
    }), baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:win-upper", rawId: "win-upper", projectPath: "C:\\repo", filePath: "C:\\repo\\s2.jsonl", fileMtimeMs: 300,
    }), baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:win-legacy", rawId: "win-legacy", projectPath: "C:\\repo", filePath: "c:\\repo\\legacy.jsonl", fileMtimeMs: 400,
    }), baseMessages);
    await h.setSessionProjectPath("codex:win-legacy", "c:\\repo");
    await h.sessions.addTag("codex:win-lower", "win-tag");
    await h.sessions.addTag("codex:win-legacy", "legacy-tag");
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:posix-upper", rawId: "posix-upper", projectPath: "/work/Repo", filePath: "/work/Repo/s1.jsonl", fileMtimeMs: 500,
    }), baseMessages);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:posix-lower", rawId: "posix-lower", projectPath: "/work/repo", filePath: "/work/repo/s2.jsonl", fileMtimeMs: 600,
    }), baseMessages);

    const projects = await h.sessions.listProjects();
    expect(projects.find((p) => p.path === "C:\\repo")?.sessionCount).toBe(3);
    expect(projects.some((p) => p.path === "c:\\repo")).toBe(false);
    expect(projects.filter((p) => p.path === "/work/Repo" || p.path === "/work/repo").map((p) => p.path).sort())
      .toEqual(["/work/Repo", "/work/repo"]);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:unassigned", rawId: "unassigned", projectPath: "", filePath: "/work/unassigned.jsonl", fileMtimeMs: 650,
    }), baseMessages);
    const unassignedPage = await h.search.searchSessionPage({ projectPath: "" });
    expect(unassignedPage.sessions.map((s) => s.sessionKey)).toEqual(["codex:unassigned"]);
    await expect(h.sessions.listTags({ projectPath: "c:\\repo" })).resolves.toEqual([
      "branch:feature/search", "legacy-tag", "win-tag",
    ]);
    const tagsByProject = await h.sessions.listTagsByProject();
    expect(tagsByProject.find((entry) => entry.projectPath === "C:\\repo")?.tags)
      .toEqual(["branch:feature/search", "legacy-tag", "win-tag"]);

    // Freshness, source availability, metadata refresh, and CodeWiz summary exclusion
    await expect(h.sessions.isIndexedSessionFresh(makeSession({
      sessionKey: "codex:win-lower", rawId: "win-lower", projectPath: "c:\\repo", filePath: "c:\\repo\\s1.jsonl", fileMtimeMs: 200,
    }))).resolves.toBe(true);
    await expect(h.sessions.isSessionContentFresh("codex:win-lower", 200, 100)).resolves.toBe(true);
    await h.sessions.setSessionSourceAvailable("codex:win-lower", false);
    expect((await h.sessions.getSession("codex:win-lower"))?.sourceAvailable).toBe(false);
    await h.sessions.touchIndexedAtIfMissing("codex:win-lower");
    expect((await h.sessions.getSession("codex:win-lower"))?.sourceAvailable).toBe(true);
    await h.sessions.refreshSessionSourceMetadata([{
      filePath: "c:\\repo\\s1.jsonl",
      rawId: "win-lower",
      source: "codex-cli",
      originalTitle: "Refreshed title",
      timestamp: Date.parse("2026-07-21T00:00:00.000Z"),
    }]);
    expect((await h.sessions.getSession("codex:win-lower"))?.originalTitle).toBe("Refreshed title");

    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codewiz:skip", rawId: "skip", source: "codewiz-cli", fileMtimeMs: 950,
    }), baseMessages);

    // 22 runtime invocations capped at 20 on list, full 22 on detail + channel collision refusal
    for (let i = 0; i < 22; i += 1) {
      const id = `inv-hist-${String(i).padStart(2, "0")}`;
      await h.invocations.begin({
        id, initiator: "agentrecall", invocation: { surface: "workflow", ownerReference: { runId: id } },
        runtimeId: "codex", environmentId: "local", startedAt: Date.parse("2026-07-20T08:00:00.000Z") + i,
      });
      await h.invocations.bind(id, {
        runtimeId: "codex", environmentId: "local", sessionId: "posix-upper",
        relation: i === 0 ? "created" : "continued", boundAt: Date.parse("2026-07-20T08:00:00.000Z") + i,
      });
      await h.invocations.finish(id, "completed", Date.parse("2026-07-20T08:01:00.000Z") + i);
    }
    const listPage = await h.search.searchSessionPage({ origin: "agentrecall" });
    expect(listPage.sessions.find((s) => s.sessionKey === "codex:posix-upper")?.runtimeInvocations).toHaveLength(20);
    expect((await h.sessions.getSession("codex:posix-upper"))?.runtimeInvocations).toHaveLength(22);

    // Channel collision refusal
    await h.invocations.begin({
      id: "inv-ch-a", initiator: "agentrecall", invocation: { surface: "workflow", ownerReference: { runId: "ch-a" } },
      runtimeId: "codex", channelId: "chan-a", environmentId: "local", startedAt: 100,
    });
    await h.invocations.bind("inv-ch-a", {
      runtimeId: "codex", channelId: "chan-a", environmentId: "local", sessionId: "posix-lower", relation: "created", boundAt: 101,
    });
    await h.invocations.begin({
      id: "inv-ch-b", initiator: "agentrecall", invocation: { surface: "workflow", ownerReference: { runId: "ch-b" } },
      runtimeId: "codex", channelId: "chan-b", environmentId: "local", startedAt: 102,
    });
    await h.invocations.bind("inv-ch-b", {
      runtimeId: "codex", channelId: "chan-b", environmentId: "local", sessionId: "posix-lower", relation: "created", boundAt: 103,
    });
    await expect(h.sessions.resolveRuntimeInvocationSession({ invocationId: "inv-ch-a" }))
      .resolves.toEqual({ status: "not_indexed", invocationId: "inv-ch-a" });

    // Live status open/closed + tag + pagination beyond end
    const now = Date.now();
    const staleAt = new Date(now - 25 * 60 * 60 * 1000).toISOString();
    const recentAt = new Date(now - 60 * 60 * 1000).toISOString();
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:stale-live", rawId: "stale-live", projectPath: "/projects/live", timestamp: Date.parse(staleAt), fileMtimeMs: Date.parse(staleAt),
    }), [{ role: "user", content: "old", timestamp: staleAt, index: 0 }]);
    await h.sessions.upsertIndexedSession(makeSession({
      sessionKey: "codex:recent-live", rawId: "recent-live", projectPath: "/projects/live", timestamp: Date.parse(recentAt), fileMtimeMs: Date.parse(recentAt),
    }), [{ role: "user", content: "recent", timestamp: recentAt, index: 0 }]);
    const liveKeys = ["codex:stale-live", "codex:recent-live"];
    expect((await h.search.searchSessionPage({ projectPath: "/projects/live", liveStatus: "open", liveSessionKeys: liveKeys })).sessions.map((s) => s.sessionKey))
      .toEqual(["codex:recent-live"]);
    expect((await h.search.searchSessionPage({ projectPath: "/projects/live", liveStatus: "closed", liveSessionKeys: liveKeys })).sessions.map((s) => s.sessionKey))
      .toEqual(["codex:stale-live"]);
    const pastEnd = await h.search.searchSessionPage({ projectPath: "/projects/live", limit: 2, offset: 10 });
    expect(pastEnd).toMatchObject({ sessions: [], totalCount: 2, hasMore: false });

    // Clear search index & delete by source
    await h.sessions.clearSearchIndex();
    expect(await h.turns.getMessageCount("codex:win-lower")).toBe(0);
    await h.sessions.deleteSessionsBySource(["codewiz-cli"]);
    expect(await h.sessions.getSession("codewiz:skip")).toBeNull();
  });
});

describe("SQLite incremental indexing write avoidance", () => {
  it("retains unchanged raw events and completed Turns without rewriting them", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    await db.initialize();
    const repo = new SqliteSessionRepository(db);
    try {
      await repo.upsertIndexedSession(makeSession(), baseMessages);
      const firstTurn = db.get<{ id: string }>("select id from session_turns order by turn_index limit 1")!.id;
      db.exec(`
        create temp table index_writes (table_name text, operation text, row_id text);
        create temp trigger capture_raw_ins after insert on session_raw_events begin
          insert into index_writes values ('session_raw_events', 'INSERT', cast(new.event_index as text));
        end;
        create temp trigger capture_raw_upd after update on session_raw_events begin
          insert into index_writes values ('session_raw_events', 'UPDATE', cast(new.event_index as text));
        end;
        create temp trigger capture_raw_del after delete on session_raw_events begin
          insert into index_writes values ('session_raw_events', 'DELETE', cast(old.event_index as text));
        end;
        create temp trigger capture_turn_ins after insert on session_turns begin
          insert into index_writes values ('session_turns', 'INSERT', new.id);
        end;
        create temp trigger capture_turn_upd after update on session_turns begin
          insert into index_writes values ('session_turns', 'UPDATE', new.id);
        end;
        create temp trigger capture_turn_del after delete on session_turns begin
          insert into index_writes values ('session_turns', 'DELETE', old.id);
        end;
      `);

      const appended: SessionMessage[] = [
        ...baseMessages,
        { role: "assistant", content: "Only the latest Turn changes.", timestamp: "2026-07-20T08:01:02.000Z", index: 3 },
      ];
      await repo.upsertIndexedSession(makeSession({ fileSize: 200 }), appended);
      expect(db.all("select operation from index_writes where table_name = 'session_raw_events'"))
        .toEqual([{ operation: "INSERT" }]);
      expect(db.all("select operation from index_writes where table_name = 'session_turns' and row_id = ?", firstTurn))
        .toEqual([]);

      db.exec("delete from index_writes");
      await repo.upsertIndexedSession(makeSession({ fileSize: 200 }), appended);
      expect(db.all("select * from index_writes")).toEqual([]);
      db.exec("INSERT INTO sessions_fts(sessions_fts) VALUES('integrity-check')");
      db.exec("INSERT INTO session_turns_fts(session_turns_fts) VALUES('integrity-check')");
    } finally {
      await db.close();
    }
  });

  it("persists and hydrates estimated costs across sessions, turns, and context samples while omitting unknown models", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    await db.initialize();
    try {
      const repo = new SqliteSessionRepository(db);
      const turnsRepo = new SqliteSessionTurnRepository(db);
      const pricedSession = makeSession({
        sessionKey: "claude:cost-1",
        rawId: "cost-1",
        source: "claude-cli",
        timestamp: Date.parse("2026-07-21T08:00:00.000Z"),
      });
      await repo.upsertIndexedSession(
        pricedSession,
        [
          { role: "user", content: "Turn 1", timestamp: "2026-07-21T08:00:00.000Z", index: 0 },
          { role: "assistant", content: "Done 1", timestamp: "2026-07-21T08:00:05.000Z", index: 1 },
          { role: "user", content: "Turn 2", timestamp: "2026-07-21T08:01:00.000Z", index: 2 },
          { role: "assistant", content: "Done 2", timestamp: "2026-07-21T08:01:05.000Z", index: 3 },
        ],
        [
          {
            timestamp: Date.parse("2026-07-21T08:00:04.000Z"),
            dedupeKey: "claude-code:m1",
            model: "claude-sonnet-4-6",
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cachedInputTokens: 500_000,
            cacheCreationInputTokens: 200_000,
            reasoningOutputTokens: 0,
            totalTokens: 1_800_000,
          },
          {
            timestamp: Date.parse("2026-07-21T08:01:04.000Z"),
            dedupeKey: "claude-code:m2",
            model: "unknown-private-model",
            inputTokens: 500,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 600,
          },
        ],
      );

      // Sonnet 4.6: 1M * $3 + 0.1M * $15 + 0.5M * $0.30 + 0.2M * $3.75 = $3 + $1.50 + $0.15 + $0.75 = $5.40
      const hydrated = await repo.getSession("claude:cost-1");
      expect(hydrated?.tokenUsage.estimatedCostUsd).toBeCloseTo(5.4, 6);
      expect(hydrated?.models).toEqual([
        { model: "claude-sonnet-4-6", calls: 1, totalTokens: 1_800_000, estimatedCostUsd: 5.4 },
        { model: "unknown-private-model", calls: 1, totalTokens: 600, estimatedCostUsd: null },
      ]);

      const turns = await turnsRepo.listSessionTurns("claude:cost-1");
      expect(turns).toHaveLength(2);
      expect(turns[0]?.estimatedCostUsd).toBeCloseTo(5.4, 6);
      expect(turns[0]?.models).toEqual(["claude-sonnet-4-6"]);
      expect(turns[1]?.estimatedCostUsd).toBeUndefined();
      expect(turns[1]?.models).toEqual(["unknown-private-model"]);

      const context = await turnsRepo.listSessionContext("claude:cost-1");
      expect(context).toHaveLength(2);
      expect(context[0]).toMatchObject({ model: "claude-sonnet-4-6" });
      expect(context[0]?.estimatedCostUsd).toBeCloseTo(5.4, 6);
      expect(context[1]).toMatchObject({ model: "unknown-private-model" });
      expect(context[1]?.estimatedCostUsd).toBeUndefined();

      // A session with only unknown-model events stays unpriced (undefined, not $0).
      await repo.upsertIndexedSession(
        makeSession({ sessionKey: "claude:cost-unknown", rawId: "cost-unknown", source: "claude-cli" }),
        [{ role: "user", content: "Hi", timestamp: "2026-07-21T09:00:00.000Z", index: 0 }],
        [{
          timestamp: Date.parse("2026-07-21T09:00:01.000Z"),
          dedupeKey: "claude-code:u1",
          model: "custom-unlisted-model",
          inputTokens: 1_000,
          outputTokens: 500,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 1_500,
        }],
      );
      const unpriced = await repo.getSession("claude:cost-unknown");
      expect(unpriced?.tokenUsage.estimatedCostUsd).toBeUndefined();

      // Re-indexing an existing token_events row in place (both metadata backfill and token-count updates)
      // must succeed without tripping daily_token_usage_dirty's PRIMARY KEY inside token_events_daily_au.
      await repo.upsertIndexedSession(
        makeSession({ sessionKey: "claude:cost-unknown", rawId: "cost-unknown", source: "claude-cli" }),
        [{ role: "user", content: "Hi", timestamp: "2026-07-21T09:00:00.000Z", index: 0 }],
        [
          {
            timestamp: Date.parse("2026-07-21T09:00:01.000Z"),
            dedupeKey: "claude-code:u1",
            model: "claude-opus-5.5",
            inputTokens: 1_000_000,
            outputTokens: 500_000,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 1_500_000,
          },
          {
            timestamp: Date.parse("2026-07-21T09:00:05.000Z"),
            dedupeKey: "claude-code:u2",
            model: "claude-opus-5-5",
            inputTokens: 500_000,
            outputTokens: 250_000,
            cachedInputTokens: 1_000_000,
            reasoningOutputTokens: 0,
            totalTokens: 1_750_000,
          },
        ],
      );
      const backfilled = await repo.getSession("claude:cost-unknown");
      // u1: 1M * $4 + 0.5M * $20 = $14.00; u2: 0.5M * $4 + 0.25M * $20 + 1M * $0.20 = $7.20 -> $21.20
      // Both token events ran inside the single user prompt ("Hi"), so prompt count is 1.
      expect(backfilled?.tokenUsage.estimatedCostUsd).toBeCloseTo(21.2, 6);
      expect(backfilled?.models).toEqual([
        { model: "claude-opus-5-5", calls: 1, totalTokens: 3_250_000, estimatedCostUsd: 21.2 },
      ]);

      const statsRepo = new SqliteSessionStatsRepository(db);
      const periodStats = await statsRepo.getStats(
        { period: "allTime" },
        Date.parse("2026-07-21T10:00:00.000Z"),
      );
      expect(periodStats.byModel).toEqual([
        expect.objectContaining({
          model: "claude-opus-5-5",
          sessionCount: 1,
          callCount: 1,
          totalTokens: 3_250_000,
          estimatedCostUsd: 21.2,
          cacheSavingsUsd: 3.8,
          evaluatedTurnCount: 1,
          cleanTurnCount: 1,
        }),
        expect.objectContaining({
          model: "claude-sonnet-4-6",
          sessionCount: 1,
          callCount: 1,
          totalTokens: 1_800_000,
          estimatedCostUsd: 5.4,
        }),
        expect.objectContaining({
          model: "unknown-private-model",
          sessionCount: 1,
          callCount: 1,
          totalTokens: 600,
          estimatedCostUsd: 0,
        }),
      ]);
    } finally {
      await db.close();
    }
  });

  it("judges each recently used agent on its own latest sessions regardless of period", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    await db.initialize();
    try {
      const repo = new SqliteSessionRepository(db);
      const day = (offset: number) => Date.parse("2026-07-01T08:00:00.000Z") + offset * 86_400_000;
      const index = async (source: "claude-cli" | "codex-cli", rawId: string, at: number) => {
        await repo.upsertIndexedSession(
          makeSession({ sessionKey: `${source}:${rawId}`, rawId, source, timestamp: at, fileMtimeMs: at + 60_000 }),
          [{ role: "user", content: "Hi", timestamp: new Date(at).toISOString(), index: 0 }],
          [{
            timestamp: at + 1_000,
            dedupeKey: `${rawId}:call`,
            model: "claude-sonnet-4-6",
            inputTokens: 1_000,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 1_100,
          }],
        );
      };
      // Claude Code was used long ago and recently; Codex only a month ago.
      await index("claude-cli", "old", day(0));
      await index("claude-cli", "mid", day(40));
      await index("claude-cli", "new", day(41));
      await index("codex-cli", "c1", day(10));

      const statsRepo = new SqliteSessionStatsRepository(db);
      const recent = await statsRepo.getRecentAgentObservability({ sessionsPerAgent: 2, minTurns: 1, maxAgents: 1 }, day(42));
      expect(recent.agents.map((agent) => agent.harnessId)).toEqual(["claude-code"]);
      expect(recent.agents[0]?.sessionKeys).toEqual(["claude-cli:new", "claude-cli:mid"]);
      expect(recent.agents[0]?.detail.sessions.map((row) => row.sessionKey).sort()).toEqual(["claude-cli:mid", "claude-cli:new"]);

      const both = await statsRepo.getRecentAgentObservability({ sessionsPerAgent: 2, minTurns: 1, maxAgents: 3 }, day(42));
      expect(both.agents.map((agent) => agent.harnessId)).toEqual(["claude-code", "codex"]);
      expect(both.agents[1]?.detail.sessions.map((row) => row.sessionKey)).toEqual(["codex-cli:c1"]);

      // Sessions too short to score are skipped rather than counted toward the agent's sample.
      const longOnly = await statsRepo.getRecentAgentObservability({ sessionsPerAgent: 2, minTurns: 2, maxAgents: 3 }, day(42));
      expect(longOnly.agents).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("matches multi-day sessions by token_events date window even after last_activity_at advances", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    await db.initialize();
    try {
      const repo = new SqliteSessionRepository(db);
      const day1 = Date.parse("2026-07-01T10:00:00.000Z");
      const day2 = Date.parse("2026-07-02T10:00:00.000Z");
      await repo.upsertIndexedSession(
        makeSession({
          sessionKey: "codex-cli:multiday",
          rawId: "multiday",
          source: "codex-cli",
          timestamp: day1,
          fileMtimeMs: day2,
        }),
        [{ role: "user", content: "Day 1 work", timestamp: new Date(day1).toISOString(), index: 0 }],
        [
          {
            timestamp: day1,
            dedupeKey: "multiday:d1",
            model: "gpt-5.4",
            inputTokens: 1_000,
            outputTokens: 200,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 1_200,
          },
          {
            timestamp: day2,
            dedupeKey: "multiday:d2",
            model: "gpt-5.4",
            inputTokens: 500,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 600,
          },
        ],
      );

      const searchRepo = new SqliteSessionSearchRepository(db);
      const day1Start = Date.parse("2026-07-01T00:00:00.000Z");
      const day1End = Date.parse("2026-07-01T23:59:59.999Z");
      const day3Start = Date.parse("2026-07-03T00:00:00.000Z");
      const day3End = Date.parse("2026-07-03T23:59:59.999Z");

      const hitsDay1 = await searchRepo.searchSessions({ dateFrom: day1Start, dateTo: day1End, excludeSubagents: true });
      expect(hitsDay1.map((item) => item.sessionKey)).toEqual(["codex-cli:multiday"]);
      const hitsDay3 = await searchRepo.searchSessions({ dateFrom: day3Start, dateTo: day3End, excludeSubagents: true });
      expect(hitsDay3).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("keeps dedupeAcrossHistory driving token_events_dedupe_idx and excludes hidden sessions", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    await db.initialize();
    try {
      const plan = db.all<{ detail: string }>(
        `EXPLAIN QUERY PLAN
         with target_keys as (
           select distinct events.dedupe_key
           from token_events events
           join local_sessions sessions on sessions.session_key = events.session_key
           where events.occurred_at >= 1 and events.occurred_at <= 2 and +sessions.hidden = 0
         ),
         ranked as (
           select events.occurred_at, events.total_tokens,
             row_number() over (partition by events.dedupe_key order by events.total_tokens desc, events.occurred_at asc, events.session_key asc) as row_rank
           from target_keys keys
           join token_events events on events.dedupe_key = keys.dedupe_key
           join local_sessions sessions on sessions.session_key = events.session_key
           where events.occurred_at <= 2 and +sessions.hidden = 0
         )
         select count(*) from ranked where row_rank = 1`,
      ).map((row) => row.detail);
      expect(plan.some((line) => line.includes("token_events_time_idx"))).toBe(true);
      expect(plan.some((line) => line.includes("token_events_dedupe_idx"))).toBe(true);
      expect(plan.some((line) => line.includes("sessions_catalog_activity_idx"))).toBe(false);

      const repo = new SqliteSessionRepository(db);
      const statsRepo = new SqliteSessionStatsRepository(db);
      const now = Date.parse("2026-07-05T12:00:00.000Z");
      const day = Date.parse("2026-07-04T12:00:00.000Z");
      await repo.upsertIndexedSession(
        makeSession({ sessionKey: "codex-cli:vis", rawId: "vis", timestamp: day, fileMtimeMs: day }),
        [{ role: "user", content: "visible", timestamp: new Date(day).toISOString(), index: 0 }],
        [{ timestamp: day, dedupeKey: "vis:1", model: "gpt-5.4", inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 120 }],
      );
      await repo.upsertIndexedSession(
        makeSession({ sessionKey: "codex-cli:hid", rawId: "hid", timestamp: day, fileMtimeMs: day }),
        [{ role: "user", content: "hidden", timestamp: new Date(day).toISOString(), index: 0 }],
        [{ timestamp: day, dedupeKey: "hid:1", model: "gpt-5.4", inputTokens: 500, outputTokens: 100, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 600 }],
      );
      db.run("update sessions set hidden = 1 where session_key = ?", "codex-cli:hid");
      db.run("insert or replace into daily_token_usage_meta (key, value) values ('tz_signature', 'stale')");

      const stats = await statsRepo.getStats({ period: "sevenDay", origin: "all", dailyHistoryDays: 7, excludeSubagents: true }, now);
      expect(stats.total.totalTokens).toBe(120);
      expect(stats.dailyTokenUsage.reduce((sum, entry) => sum + entry.totalTokens, 0)).toBe(120);
    } finally {
      await db.close();
    }
  });
});
