import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { IndexedSession, SessionMessage, SessionTraceEvent } from "./types";
import { loadCodexSessionRows } from "./session-loader";
import { findSqliteSessionFamily as findSessionFamily } from "./sqlite/session-family";
import { SqliteDatabase } from "./sqlite/database";
import { SqliteSessionRepository } from "./sqlite/session-repository";
import { SqliteSessionSearchRepository } from "./sqlite/session-search-repository";
import { SQLITE_MIGRATIONS } from "./sqlite/schema";

function session(overrides: Partial<IndexedSession>): IndexedSession {
  return {
    sessionKey: "codex:root",
    rawId: "root",
    source: "codex-cli",
    projectPath: "/repo",
    filePath: "/tmp/root.jsonl",
    originalTitle: "Root",
    firstQuestion: "Root",
    timestamp: Date.parse("2026-08-12T09:00:00.000Z"),
    fileMtimeMs: 1,
    fileSize: 1,
    prUrl: null,
    prNumber: null,
    ...overrides,
  };
}

describe("findSessionFamily", () => {
  let database: SqliteDatabase;
  let repository: SqliteSessionRepository;

  beforeEach(async () => {
    database = SqliteDatabase.open(":memory:", {
      migrations: SQLITE_MIGRATIONS,
    });
    await database.initialize();
    repository = new SqliteSessionRepository(database);
  });

  afterEach(async () => {
    await database.close();
  });

  it("navigates from a top-level fork only to its visible origin in the same environment and family", async () => {
    const loaded = loadCodexSessionRows("/tmp/fork.jsonl", [
      { type: "session_meta", payload: { id: "fork", cwd: "/repo", forked_from_id: "root", forked_from_ordinal_exclusive: 0 } },
      { type: "session_meta", payload: {
        id: "root", forked_from_id: "earlier-root", forked_from_ordinal_exclusive: 9,
        thread_source: "subagent", parent_thread_id: "earlier-root",
      } },
    ], { stat: { mtimeMs: 1, size: 1 } });
    if (!loaded) throw new Error("Expected a Codex fork session");
    const fork = loaded.session;
    await repository.upsertIndexedSession(fork, loaded.messages);
    await repository.upsertIndexedSession(session({ sessionKey: "ssh:other:codex-cli:root", environmentId: "other" }), []);
    await repository.upsertIndexedSession(session({ sessionKey: "tcodex:root", source: "tcodex-cli" }), []);

    await expect(findSessionFamily(database, fork.sessionKey)).resolves.toMatchObject({
      forkOrigin: { rawId: "root", sessionKey: null, title: null }, parent: null, children: [],
    });

    await repository.upsertIndexedSession(session({ source: "codex-app" }), []);
    await expect(findSessionFamily(database, fork.sessionKey)).resolves.toMatchObject({
      forkOrigin: { rawId: "root", sessionKey: "codex:root", title: "Root" }, parent: null, children: [],
    });
    await expect(findSessionFamily(database, "codex:root")).resolves.toMatchObject({ parent: null, children: [] });
    await expect(repository.getSession(fork.sessionKey)).resolves.toMatchObject({
      isSubagent: false, parentSessionId: null, forkedFromId: "root", forkedFromOrdinalExclusive: 0,
    });
    const catalog = new SqliteSessionSearchRepository(database);
    await expect(catalog.searchSessions({ excludeSubagents: true })).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionKey: fork.sessionKey, forkedFromId: "root" }),
    ]));

    database.run("UPDATE sessions SET hidden = 1 WHERE session_key = ?", "codex:root");
    await expect(findSessionFamily(database, fork.sessionKey)).resolves.toMatchObject({
      forkOrigin: { rawId: "root", sessionKey: null, title: null },
    });
  });

  it("reports the parent Turn that spawned each subagent", async () => {
    const messages: SessionMessage[] = [
      {
        index: 0,
        role: "user",
        content: "first",
        timestamp: "2026-08-12T09:00:00.000Z",
        sourceTurnId: "turn-1",
      },
      {
        index: 1,
        role: "user",
        content: "delegate",
        timestamp: "2026-08-12T09:05:00.000Z",
        sourceTurnId: "turn-2",
      },
    ];
    const traces: SessionTraceEvent[] = [
      {
        index: 0,
        kind: "event",
        source: "codex",
        title: "Session metadata",
        detail: "",
        timestamp: "2026-08-12T08:59:00.000Z",
        eventType: "codex.session.metadata",
        status: "completed",
      },
      {
        index: 1,
        kind: "event",
        source: "codex",
        title: "agent · spawn_agent",
        detail: "",
        timestamp: "2026-08-12T09:05:01.000Z",
        eventType: "codex.collaboration.tool",
        status: "completed",
        sourceTurnId: "turn-2",
        attributes: {
          codex: { rawType: "CollabAgentToolCall" },
          collaboration: { tool: "spawn_agent", receiverThreadIds: ["child"] },
        },
      },
    ];
    await repository.upsertIndexedSession(session({}), messages, [], traces);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child",
      rawId: "child",
      filePath: "/tmp/child.jsonl",
      originalTitle: "Child",
      firstQuestion: "Child",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);

    const rootFamily = await findSessionFamily(database, "codex:root");
    expect(rootFamily.children[0].originTurnIndex).toBe(1);
    const childFamily = await findSessionFamily(database, "codex:child");
    expect(childFamily.parentOriginTurnIndex).toBe(1);
    expect(childFamily.parent?.originTurnIndex).toBeNull();
  });

  it("recognizes the persisted subagent started activity as the spawn origin", async () => {
    const messages: SessionMessage[] = [
      {
        index: 0,
        role: "user",
        content: "first",
        timestamp: "2026-08-12T09:00:00.000Z",
        sourceTurnId: "turn-1",
      },
      {
        index: 1,
        role: "user",
        content: "delegate",
        timestamp: "2026-08-12T09:05:00.000Z",
        sourceTurnId: "turn-2",
      },
    ];
    const traces: SessionTraceEvent[] = [{
      index: 0,
      kind: "event",
      source: "codex",
      title: "subagent · started",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.activity",
      status: "completed",
      sourceTurnId: "turn-2",
      attributes: {
        codex: { rawType: "sub_agent_activity" },
        collaboration: { kind: "started", agentThreadId: "child" },
      },
    }];
    await repository.upsertIndexedSession(session({}), messages, [], traces);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child",
      rawId: "child",
      filePath: "/tmp/child.jsonl",
      originalTitle: "Child",
      firstQuestion: "Child",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);

    expect((await findSessionFamily(database, "codex:root")).children[0].originTurnIndex).toBe(1);
    expect((await findSessionFamily(database, "codex:child")).parentOriginTurnIndex).toBe(1);
  });

  it("falls back to the nearest visible parent Turn when a spawn source Turn is unmatched", async () => {
    const messages: SessionMessage[] = [
      {
        index: 0,
        role: "user",
        content: "first",
        timestamp: "2026-08-12T09:00:00.000Z",
        sourceTurnId: "turn-1",
      },
      {
        index: 1,
        role: "user",
        content: "delegate",
        timestamp: "2026-08-12T09:05:00.000Z",
        sourceTurnId: "turn-2",
      },
    ];
    const traces: SessionTraceEvent[] = [{
      index: 0,
      kind: "event",
      source: "codex",
      title: "agent · spawn_agent",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.tool",
      status: "completed",
      sourceTurnId: "unmatched-turn",
      attributes: {
        collaboration: { tool: "spawn_agent", receiverThreadIds: ["child"] },
      },
    }];
    await repository.upsertIndexedSession(session({}), messages, [], traces);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child",
      rawId: "child",
      filePath: "/tmp/child.jsonl",
      originalTitle: "Child",
      firstQuestion: "Child",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);

    expect((await findSessionFamily(database, "codex:root")).children[0].originTurnIndex).toBe(1);
    expect((await findSessionFamily(database, "codex:child")).parentOriginTurnIndex).toBe(1);
  });

  it("recognizes spawn_agent newThreadId and singular receiverThreadId", async () => {
    const messages: SessionMessage[] = [
      {
        index: 0,
        role: "user",
        content: "first",
        timestamp: "2026-08-12T09:00:00.000Z",
        sourceTurnId: "turn-1",
      },
      {
        index: 1,
        role: "user",
        content: "delegate",
        timestamp: "2026-08-12T09:05:00.000Z",
        sourceTurnId: "turn-2",
      },
    ];
    await repository.upsertIndexedSession(session({}), messages, [], [{
      index: 0,
      kind: "event",
      source: "codex",
      title: "agent · spawn_agent",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.tool",
      status: "completed",
      sourceTurnId: "turn-2",
      attributes: {
        collaboration: { tool: "spawn_agent", newThreadId: "child-new" },
      },
    }]);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child-new",
      rawId: "child-new",
      filePath: "/tmp/child-new.jsonl",
      originalTitle: "Child new",
      firstQuestion: "Child new",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);
    expect((await findSessionFamily(database, "codex:root")).children[0].originTurnIndex).toBe(1);

    await repository.upsertIndexedSession(session({
      sessionKey: "codex:root-singular",
      rawId: "root-singular",
      filePath: "/tmp/root-singular.jsonl",
      originalTitle: "Root singular",
      firstQuestion: "Root singular",
    }), messages, [], [{
      index: 0,
      kind: "event",
      source: "codex",
      title: "collab spawn",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.tool",
      status: "completed",
      sourceTurnId: "turn-2",
      attributes: {
        codex: { rawType: "collab_spawn_agent" },
        collaboration: { receiverThreadId: "child-singular" },
      },
    }]);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child-singular",
      rawId: "child-singular",
      filePath: "/tmp/child-singular.jsonl",
      originalTitle: "Child singular",
      firstQuestion: "Child singular",
      isSubagent: true,
      parentSessionId: "root-singular",
    }), [], [], []);
    expect((await findSessionFamily(database, "codex:root-singular")).children[0].originTurnIndex).toBe(1);
    expect((await findSessionFamily(database, "codex:child-singular")).parentOriginTurnIndex).toBe(1);
  });

  it("does not cross source or environment boundaries when resolving origin", async () => {
    const now = Date.now();
    database.run(`
      INSERT INTO environments (
        id, kind, label, host_alias, host, user, port, auth_mode,
        identity_file, enabled, sync_state, last_synced_at, last_error,
        created_at, updated_at
      ) VALUES (
        'ssh-dev', 'ssh', 'SSH dev', null, null, null, null, 'none',
        null, 1, 'idle', null, null, ?, ?
      )
    `, now, now);
    const messages: SessionMessage[] = [
      {
        index: 0,
        role: "user",
        content: "first",
        timestamp: "2026-08-12T09:00:00.000Z",
        sourceTurnId: "turn-1",
      },
      {
        index: 1,
        role: "user",
        content: "delegate",
        timestamp: "2026-08-12T09:05:00.000Z",
        sourceTurnId: "turn-2",
      },
    ];
    const spawn = (childId: string): SessionTraceEvent => ({
      index: 0,
      kind: "event",
      source: "codex",
      title: "agent · spawn_agent",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.tool",
      status: "completed",
      sourceTurnId: "turn-2",
      attributes: {
        collaboration: { tool: "spawn_agent", receiverThreadIds: [childId] },
      },
    });
    await repository.upsertIndexedSession(session({}), messages, [], [spawn("visible")]);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:visible",
      rawId: "visible",
      filePath: "/tmp/visible.jsonl",
      originalTitle: "Visible",
      firstQuestion: "Visible",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);
    await repository.upsertIndexedSession(session({
      sessionKey: "ssh:duplicate",
      rawId: "duplicate",
      filePath: "/tmp/ssh-duplicate.jsonl",
      originalTitle: "SSH duplicate",
      firstQuestion: "SSH duplicate",
      environmentId: "ssh-dev",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);
    await repository.upsertIndexedSession(session({
      sessionKey: "claude:duplicate",
      rawId: "duplicate",
      source: "claude-cli",
      filePath: "/tmp/claude-duplicate.jsonl",
      originalTitle: "Claude duplicate",
      firstQuestion: "Claude duplicate",
      isSubagent: true,
      parentSessionId: "root",
    }), [], [], []);

    const family = await findSessionFamily(database, "codex:root");
    expect(family.children.map((node) => node.sessionKey)).toEqual(["codex:visible"]);
    expect(family.children[0].originTurnIndex).toBe(1);
  });

  it("keeps nested descendant origins scoped to the current family", async () => {
    const messages: SessionMessage[] = [
      {
        index: 0,
        role: "user",
        content: "first",
        timestamp: "2026-08-12T09:00:00.000Z",
        sourceTurnId: "turn-1",
      },
      {
        index: 1,
        role: "user",
        content: "delegate",
        timestamp: "2026-08-12T09:05:00.000Z",
        sourceTurnId: "turn-2",
      },
    ];
    const spawn = (childId: string): SessionTraceEvent => ({
      index: 0,
      kind: "event",
      source: "codex",
      title: "agent · spawn_agent",
      detail: "",
      timestamp: "2026-08-12T09:05:01.000Z",
      eventType: "codex.collaboration.tool",
      status: "completed",
      sourceTurnId: "turn-2",
      attributes: {
        collaboration: { tool: "spawn_agent", newThreadId: childId },
      },
    });
    await repository.upsertIndexedSession(session({}), messages, [], [spawn("child")]);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child",
      rawId: "child",
      filePath: "/tmp/child.jsonl",
      originalTitle: "Child",
      firstQuestion: "Child",
      isSubagent: true,
      parentSessionId: "root",
    }), messages, [], [spawn("grandchild")]);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:grandchild",
      rawId: "grandchild",
      filePath: "/tmp/grandchild.jsonl",
      originalTitle: "Grandchild",
      firstQuestion: "Grandchild",
      isSubagent: true,
      parentSessionId: "child",
    }), [], [], []);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:unrelated",
      rawId: "unrelated",
      filePath: "/tmp/unrelated.jsonl",
      originalTitle: "Unrelated",
      firstQuestion: "Unrelated",
    }), messages, [], [spawn("other-child")]);

    const rootFamily = await findSessionFamily(database, "codex:root");
    expect(rootFamily.children[0].originTurnIndex).toBe(1);
    expect(rootFamily.children[0].children[0].originTurnIndex).toBe(1);
    expect((await findSessionFamily(database, "codex:grandchild")).parentOriginTurnIndex).toBe(1);
  });

  it("resolves Antigravity invoke_subagent role titles and deduplicates repeated Codex child titles", async () => {
    const parentMessages: SessionMessage[] = [
      { index: 0, role: "user", content: "audit repo", timestamp: "2026-08-12T09:00:00.000Z", sourceTurnId: "ag-t1" },
      { index: 1, role: "user", content: "spawn reviewers", timestamp: "2026-08-12T09:05:00.000Z", sourceTurnId: "ag-t2" },
    ];
    const agChildId = "2c293c56-a1d5-4522-b188-aab4508c06ef";
    await repository.upsertIndexedSession(session({
      sessionKey: "antigravity:parent",
      rawId: "parent",
      source: "antigravity",
      filePath: "/tmp/ag-parent.jsonl",
      originalTitle: "Full UI Audit",
      firstQuestion: "audit repo",
    }), parentMessages, [], [{
      index: 0,
      kind: "tool_call",
      source: "antigravity",
      title: "invoke_subagent · Library & Team Auditor",
      detail: JSON.stringify({ Role: "Library & Team Auditor", Prompt: "Audit library pages" }),
      timestamp: "2026-08-12T09:05:01.000Z",
      callId: "ag-call-1",
      sourceTurnId: "ag-t2",
    }, {
      index: 1,
      kind: "tool_result",
      source: "antigravity",
      title: "invoke_subagent · Library & Team Auditor",
      detail: JSON.stringify({ conversationId: agChildId }),
      timestamp: "2026-08-12T09:05:02.000Z",
      callId: "ag-call-1",
      sourceTurnId: "ag-t2",
      status: "completed",
    }]);
    await repository.upsertIndexedSession(session({
      sessionKey: `antigravity:${agChildId}`,
      rawId: agChildId,
      source: "antigravity",
      filePath: "/tmp/ag-child.jsonl",
      originalTitle: agChildId,
      firstQuestion: "",
      isSubagent: true,
      parentSessionId: "parent",
    }), [], [], []);

    const agFamily = await findSessionFamily(database, "antigravity:parent");
    expect(agFamily.children[0]).toMatchObject({
      rawId: agChildId,
      title: "Library & Team Auditor",
      originTurnIndex: 1,
    });

    await repository.upsertIndexedSession(session({
      sessionKey: "codex:parent-dup",
      rawId: "parent-dup",
      source: "codex-cli",
      filePath: "/tmp/codex-parent-dup.jsonl",
      originalTitle: "Find trending repos",
      firstQuestion: "Find trending repos",
    }), [{ index: 0, role: "user", content: "Find trending repos", timestamp: "2026-08-12T10:00:00.000Z", sourceTurnId: "cp-1" }], [], []);
    await repository.upsertIndexedSession(session({
      sessionKey: "codex:child-dup",
      rawId: "child-dup",
      source: "codex-cli",
      filePath: "/tmp/codex-child-dup.jsonl",
      originalTitle: "Find trending repos",
      firstQuestion: "Find trending repos",
      isSubagent: true,
      parentSessionId: "parent-dup",
    }), [
      { index: 0, role: "user", content: "Find trending repos", timestamp: "2026-08-12T10:00:00.000Z", sourceTurnId: "cc-1" },
      { index: 1, role: "user", content: "Check GitHub issues for Switchyard", timestamp: "2026-08-12T10:01:00.000Z", sourceTurnId: "cc-2" },
    ], [], [{
      index: 0,
      kind: "event",
      source: "codex",
      title: "collab",
      detail: "",
      timestamp: "2026-08-12T10:01:00.000Z",
      eventType: "codex.collaboration.message",
      status: "completed",
      sourceTurnId: "cc-2",
      attributes: {
        collaboration: { direction: "incoming", triggerTurn: true, messageType: "new_task" },
      },
    }]);

    const codexFamily = await findSessionFamily(database, "codex:parent-dup");
    expect(codexFamily.children[0].title).toBe("Check GitHub issues for Switchyard");
  });
});
