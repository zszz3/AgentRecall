import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadOpenCodeSessions } from "./session-loader";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => import("node:sqlite").DatabaseSync };

function tmpDir(name: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agentrecall-opencode-v2-${name}-`));
}

describe("OpenCode session loading", () => {
  it("marks subagent sessions via session.parent_id", () => {
    const root = tmpDir("subagent");
    const shareDir = path.join(root, ".local", "share", "opencode");
    fs.mkdirSync(shareDir, { recursive: true });
    const dbPath = path.join(shareDir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const insertSession = db.prepare("INSERT INTO session (id, parent_id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)");
    insertSession.run("opencode-root", null, "/work/opencode-app", "Root session", 1_000, 2_000);
    insertSession.run("opencode-child", "opencode-root", "/work/opencode-app", "Subagent session", 1_100, 1_900);
    const insertMessage = db.prepare("INSERT INTO message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)");
    const insertPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)");
    insertMessage.run("msg-root-user", "opencode-root", "user", 1_100, JSON.stringify({ role: "user" }));
    insertPart.run("part-root-user", "msg-root-user", "opencode-root", 1_100, JSON.stringify({ type: "text", text: "Audit the auth flow" }));
    insertMessage.run("msg-child-user", "opencode-child", "user", 1_200, JSON.stringify({ role: "user" }));
    insertPart.run("part-child-user", "msg-child-user", "opencode-child", 1_200, JSON.stringify({ type: "text", text: "Inspect middleware" }));
    db.close();

    const loaded = loadOpenCodeSessions(root);

    expect(loaded).toHaveLength(2);
    const byKey = new Map(loaded.map((item) => [item.session.sessionKey, item.session]));
    expect(byKey.get("opencode:opencode-root")).toMatchObject({ isSubagent: false, parentSessionId: null });
    expect(byKey.get("opencode:opencode-child")).toMatchObject({
      sessionKey: "opencode:opencode-child",
      isSubagent: true,
      parentSessionId: "opencode-root",
    });

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("treats sessions as top-level when the schema has no parent_id column", () => {
    const root = tmpDir("legacy-schema");
    const shareDir = path.join(root, ".local", "share", "opencode");
    fs.mkdirSync(shareDir, { recursive: true });
    const dbPath = path.join(shareDir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        directory TEXT NOT NULL,
        title TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    db.prepare("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)").run(
      "opencode-legacy",
      "/work/opencode-app",
      "Legacy schema session",
      1_000,
      2_000,
    );
    db.prepare("INSERT INTO message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)").run(
      "msg-legacy-user",
      "opencode-legacy",
      "user",
      1_100,
      JSON.stringify({ role: "user" }),
    );
    db.close();

    const loaded = loadOpenCodeSessions(root);

    expect(loaded).toHaveLength(1);
    expect(loaded[0].session).toMatchObject({
      sessionKey: "opencode:opencode-legacy",
      isSubagent: false,
      parentSessionId: null,
    });

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("loads OpenCode v2 session_v2 and session_message rows while skipping empty model-switch drafts", () => {
    const root = tmpDir("v2-schema");
    const shareDir = path.join(root, ".local", "share", "opencode");
    fs.mkdirSync(shareDir, { recursive: true });
    const dbPath = path.join(shareDir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        directory TEXT,
        path TEXT,
        title TEXT NOT NULL DEFAULT '',
        tokens_input INTEGER NOT NULL DEFAULT 0,
        tokens_output INTEGER NOT NULL DEFAULT 0,
        tokens_reasoning INTEGER NOT NULL DEFAULT 0,
        tokens_cache_read INTEGER NOT NULL DEFAULT 0,
        tokens_cache_write INTEGER NOT NULL DEFAULT 0,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);

    const insertSession = db.prepare(
      "INSERT INTO session_v2 (id, parent_id, directory, title, tokens_input, tokens_output, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insertSession.run("ses_empty_draft", null, "/work/opencode-v2", "", 0, 0, 1_000, 1_500);
    insertSession.run("ses_active", null, "/work/opencode-v2", "", 1_200, 80, 2_000, 3_500);
    insertSession.run("ses_child", "ses_active", "/work/opencode-v2", "Child task", 200, 40, 2_500, 3_200);

    const insertMsg = db.prepare(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insertMsg.run(
      "msg_draft_switch",
      "ses_empty_draft",
      "model-switched",
      1,
      1_100,
      1_100,
      JSON.stringify({ time: { created: 1_100 }, model: { id: "deepseek-chat", providerID: "deepseek" } }),
    );
    insertMsg.run(
      "msg_user",
      "ses_active",
      "user",
      1,
      2_100,
      2_100,
      JSON.stringify({ time: { created: 2_100 }, text: "Check why opencode v2 failed to index", files: [] }),
    );
    insertMsg.run(
      "msg_assistant",
      "ses_active",
      "assistant",
      2,
      2_400,
      2_800,
      JSON.stringify({
        time: { created: 2_400, completed: 2_800 },
        model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
        content: [
          { type: "reasoning", text: "Inspecting SQLite table migration to session_v2", time: { created: 2_400, completed: 2_500 } },
          {
            type: "tool",
            id: "part_tool_1",
            tool: {
              id: "call_1",
              name: "bash",
              arguments: { command: "sqlite3 opencode.db .tables" },
              state: { status: "completed", output: "session_v2 session_message" },
            },
          },
          { type: "text", text: "OpenCode migrated its SQLite tables to session_v2 and session_message." },
        ],
        finish: "stop",
        cost: 0.042,
        tokens: { input: 1_200, output: 80, reasoning: 30, cache: { read: 400, write: 100 } },
      }),
    );
    insertMsg.run(
      "msg_idle",
      "ses_active",
      "idle",
      3,
      2_900,
      2_900,
      JSON.stringify({ time: { created: 2_900 }, outcome: "completed" }),
    );
    insertMsg.run(
      "msg_child_user",
      "ses_child",
      "user",
      1,
      2_600,
      2_600,
      JSON.stringify({ time: { created: 2_600 }, text: "Verify WAL freshness", files: [] }),
    );

    const loaded = loadOpenCodeSessions(root);
    db.close();

    expect(loaded.map((item) => item.session.rawId)).toEqual(["ses_child", "ses_active"]);
    const active = loaded.find((item) => item.session.rawId === "ses_active")!;
    expect(active.session).toMatchObject({
      sessionKey: "opencode:ses_active",
      source: "opencode-cli",
      projectPath: "/work/opencode-v2",
      originalTitle: "Check why opencode v2 failed to index",
      firstQuestion: "Check why opencode v2 failed to index",
      isSubagent: false,
      parentSessionId: null,
    });
    expect(active.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "Check why opencode v2 failed to index"],
      ["assistant", "OpenCode migrated its SQLite tables to session_v2 and session_message."],
    ]);
    expect(active.traceEvents?.map((e) => [e.kind, e.eventType, e.title, e.status])).toEqual([
      ["event", "reasoning", "Reasoning", "completed"],
      ["tool_call", "tool", expect.stringContaining("sqlite3 opencode.db .tables"), "completed"],
    ]);
    expect(active.tokenEvents).toEqual([
      expect.objectContaining({
        dedupeKey: "opencode:msg_assistant",
        model: "claude-sonnet-4-5",
        estimatedCostUsd: 0.042,
        inputTokens: 1_200,
        outputTokens: 80,
        cachedInputTokens: 500,
        reasoningOutputTokens: 30,
      }),
    ]);

    const child = loaded.find((item) => item.session.rawId === "ses_child")!;
    expect(child.session).toMatchObject({
      isSubagent: true,
      parentSessionId: "ses_active",
    });

    fs.rmSync(root, { recursive: true, force: true });
  });
});
