import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDefaultSessions, resolvePiDesktopDataDir } from "./session-loader";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (path: string) => import("node:sqlite").DatabaseSync;
};

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-pi-desktop-"));
  homes.push(home);
  return home;
}

const T0 = Date.parse("2026-12-01T10:00:00.000Z");

function createDatabase(dataDir: string, extraSql = ""): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, "pi.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE projects (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', project_id INTEGER, provider_id TEXT, model_id TEXT,
      title_source TEXT NOT NULL DEFAULT 'legacy', source TEXT, deleted_at INTEGER, last_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE session_import_origins (plugin_id TEXT NOT NULL, source_id TEXT NOT NULL, external_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE);
    CREATE TABLE session_collaboration_links (session_id TEXT PRIMARY KEY, created_by_session_id TEXT NOT NULL, plugin_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, model_id TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, usage_json TEXT, started_at INTEGER NOT NULL);
    CREATE TABLE messages (mid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT, created_at INTEGER NOT NULL, streaming INTEGER);
    INSERT INTO projects (id, path, name) VALUES (1, '/work/app', 'app'), (2, 'remote-project:abc', 'remote');
    INSERT INTO sessions (id, title, project_id, model_id, title_source, source, deleted_at, last_seq, created_at, updated_at) VALUES
      ('main', 'Untitled', 1, 'model-a', 'default', NULL, NULL, 9, ${T0}, ${T0 + 60_000}),
      ('child', 'Child task', 2, 'model-a', 'manual', NULL, NULL, 2, ${T0}, ${T0 + 30_000}),
      ('imported', 'Imported', NULL, NULL, 'manual', 'claude-code', NULL, 2, ${T0}, ${T0}),
      ('import-origin', 'Imported origin', NULL, NULL, 'manual', NULL, NULL, 2, ${T0}, ${T0}),
      ('deleted', 'Deleted', NULL, NULL, 'manual', NULL, ${T0}, 2, ${T0}, ${T0}),
      ('empty', 'Empty', NULL, NULL, 'manual', NULL, NULL, 0, ${T0}, ${T0});
    INSERT INTO session_import_origins VALUES ('pi.importer', 'codex', 'x', 'import-origin');
    INSERT INTO session_collaboration_links VALUES ('child', 'main', 'pi.collab', ${T0});
    ${extraSql}
  `);
  db.close();
}

function writeTranscript(dataDir: string, id: string, rows: unknown[], tail = ""): void {
  const filePath = path.join(dataDir, "sessions", `${id}.jsonl`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n${tail}`, "utf8");
}

function message(id: string, role: string, blocks: unknown[], meta: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { type: "message", id, role, createdAt: new Date(T0 + Number(id.replace(/\D/gu, "") || 0) * 1000).toISOString(), blocks, meta, ...extra };
}

function usage(operationId: string, inputTokens: number, outputTokens: number, extra: Record<string, unknown> = {}) {
  return { operationId, inputTokens, outputTokens, reasoningTokens: 0, totalTokens: inputTokens + outputTokens, costStatus: "unknown", ...extra };
}

function seedStore(dataDir: string): void {
  createDatabase(dataDir);
  writeTranscript(dataDir, "main", [
    { type: "session", schema: 2, sessionId: "main", createdAt: new Date(T0).toISOString() },
    message("m1", "user", [{ type: "text", text: "How do I fix the build?" }, { type: "attachment", kind: "image", name: "shot.png", data: null }], { status: "complete" }, {
      binaryStorage: { version: 1, data: ["A/B="], refs: [{ path: ["blocks", 1, "data"], image: 0 }] },
    }),
    message("m2", "system", [{ type: "text", text: "internal prompt" }], { modelSystem: true }),
    message("m3", "assistant", [{ type: "thinking", text: "Look at the compiler." }, { type: "text", text: "Draft answer" }], {
      status: "complete",
      modelId: "model-a",
      usage: usage("op-1", 100, 50, { cacheReadTokens: 400, cacheWriteTokens: 20, reasoningTokens: 10, costStatus: "reported", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } }),
    }),
    message("m4", "tool", [{
      type: "tool_call", callId: "call-1", name: "Bash", args: { command: "npm run build" },
      result: { content: [{ type: "text", text: "build ok" }] }, status: "success", durationMs: 1200,
    }], { status: "complete" }, { toolName: "Bash" }),
    message("m5", "assistant", [{ type: "text", text: "Subagent reply" }], {
      status: "complete", agentName: "explore", parentToolCallId: "call-1", usage: usage("op-sub", 30, 5, { modelId: "model-b" }),
    }),
    message("m6", "tool", [{ type: "tool_call", callId: "call-sub", name: "Read", args: { path: "a.ts" }, status: "success" }], {
      status: "complete", agentName: "explore", parentToolCallId: "call-1",
    }),
    message("m7", "assistant", [{ type: "text", text: "Retried answer" }], { status: "complete", usage: usage("op-1", 100, 40) }),
    message("m8", "assistant", [{ type: "text", text: "partial" }], { status: "streaming" }),
    { type: "tool_review_state", id: "r1", createdAt: new Date(T0).toISOString() },
    { type: "future_record", createdAt: new Date(T0).toISOString() },
    // A later line with the same id replaces the earlier draft in place.
    message("m3", "assistant", [{ type: "thinking", text: "Look at the compiler." }, { type: "text", text: "Final answer" }], {
      status: "complete",
      modelId: "model-a",
      usage: usage("op-1", 100, 50, { cacheReadTokens: 400, cacheWriteTokens: 20, reasoningTokens: 10, costStatus: "reported", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } }),
    }),
  ], '{"type":"message","id":"m9","role":"assistant","blo');
  writeTranscript(dataDir, "child", [
    { type: "session", schema: 1, sessionId: "child", createdAt: new Date(T0).toISOString() },
    message("c1", "user", [{ type: "text", text: "Check the tests" }], { status: "complete" }),
    message("c2", "assistant", [{ type: "text", text: "Tests pass" }], { status: "complete", usage: { inputTokens: 7, outputTokens: 3, reasoningTokens: 0, totalTokens: 10 } }),
  ]);
  for (const id of ["imported", "import-origin", "deleted", "empty"]) {
    writeTranscript(dataDir, id, [message("x1", "user", [{ type: "text", text: `should not index ${id}` }])]);
  }
}

describe("PI-Desktop sessions", () => {
  it("ties each model call to its conversation and to what the agent changed before it", () => {
    const home = tempHome();
    const dataDir = path.join(home, ".pi-desktop");
    createDatabase(dataDir);
    const reply = (id: string, providerId: string, meta: Record<string, unknown> = {}) => message(id, "assistant", [{ type: "text", text: id }], {
      status: "complete", modelId: "model-a", providerId, usage: usage(`op-${id}`, 100, 5, { modelId: "model-a", providerId }), ...meta,
    });
    const system = (id: string, change: Record<string, unknown>) => message(id, "system", [], {
      modelSystem: { version: 1, messageJson: JSON.stringify({ role: "system", content: "private prompt", timestamp: 1, ...change }) },
    });
    const tools = (...names: string[]) => names.map((name) => ({ name, description: "private description", parameters: {} }));
    writeTranscript(dataDir, "main", [
      message("m1", "user", [{ type: "text", text: "Start" }]),
      system("m2", { sections: { runtime: "a", "skill:one": "b" }, toolsAdded: tools("Read", "Bash") }),
      reply("m3", "north"),
      system("m4", { toolsAdded: tools("Browser", "Computer") }),
      system("m5", { sections: { context: "AGENTS.md changed", "skill:two": "c" }, toolsRemoved: [{ name: "Bash" }] }),
      reply("m6", "north", { agentName: "explore", parentToolCallId: "call-1" }),
      reply("m7", "north"),
      reply("m8", "south"),
      message("m9", "system", [], { modelSystem: { version: 1, messageJson: "not json" } }),
      reply("m10", "south"),
    ]);

    const loaded = loadDefaultSessions({ homeDir: home, includePiDesktop: true }).find((item) => item.session.rawId === "main")!;
    const calls = Object.fromEntries(loaded.tokenEvents!.map((event) => [event.dedupeKey, [event.conversationId, event.contextChange]]));
    expect(calls).toEqual({
      // The first system record describes the starting point rather than a change.
      "op-m3": [undefined, undefined],
      "op-m6": ["call-1", undefined],
      "op-m7": [undefined, {
        toolsAdded: 2, toolNames: ["Browser", "Computer"], route: "north", toolsRemoved: 1, sections: ["context", "skill"],
        edits: [{ part: "other", added: 1, removed: 0, lines: ["+ AGENTS.md changed"] }, { part: "skills", added: 1, removed: 0, lines: ["+ c"] }],
      }],
      "op-m8": [undefined, { provider: true }],
      "op-m10": [undefined, undefined],
    });
    expect(JSON.stringify(loaded.tokenEvents)).not.toContain("private");
  });

  it("keeps the changed lines of the system prompt and the tool calls that changed the request", () => {
    const home = tempHome();
    const dataDir = path.join(home, ".pi-desktop");
    createDatabase(dataDir);
    const reply = (id: string) => message(id, "assistant", [{ type: "text", text: id }], {
      status: "complete", modelId: "model-a", providerId: "north", usage: usage(`op-${id}`, 100, 5, { modelId: "model-a" }),
    });
    const system = (id: string, change: Record<string, unknown>) => message(id, "system", [], {
      modelSystem: { version: 1, messageJson: JSON.stringify({ role: "system", content: "", timestamp: 1, ...change }) },
    });
    const call = (id: string, name: string, args: unknown, details: unknown = {}) => message(id, "tool", [{
      type: "tool_call", callId: `call-${id}`, name, args, result: { content: [], details }, status: "success",
    }]);
    const context = (decisions: string, extra: string[] = []) => [
      "# On-demand tools", "- Browser: Opens pages", "", "# Project instructions", "", "## CLAUDE.md", "", "private rule", "## Plans",
      `Read the design first (decisions ${decisions}, private open questions).`, ...extra, "", "## docs/AGENTS.md", "", "private docs rule",
    ].join("\n");
    const models = (...names: string[]) => ["Available models for delegation:", ...names.map((name) => `- \`custom/${name}\` — relay, reasoning`), "", "private runtime rule"].join("\n");
    writeTranscript(dataDir, "main", [
      message("m1", "user", [{ type: "text", text: "Start" }]),
      system("m2", { sections: { runtime: models("a", "b"), context: context("D1-D17") }, toolsAdded: [{ name: "Read" }, { name: "Bash" }] }),
      reply("m3"),
      call("m4", "Bash", { command: "python3 - <<'EOF'\nf='CLAUDE.md'; rep(\"D1-D17,\", \"D1-D18,\")\nEOF" }),
      call("m5", "Read", { path: "/work/CLAUDE.md" }),
      message("m6", "user", [{ type: "text", text: "Next" }]),
      system("m7", { sections: { context: context("D1-D18", ["The owner chooses the server."]) } }),
      reply("m8"),
      system("m9", { sections: { runtime: models("a") } }),
      reply("m10"),
      call("m11", "ToolSearch", { query: "Browser" }, { addedToolNames: ["Browser"] }),
      call("m12", "TaskWait", {}),
      system("m13", { toolsAdded: [{ name: "Browser", description: "private description" }] }),
      reply("m14"),
      system("m15", { sections: { context: context("D1-D18", ["The owner chooses the server."]).replace("Browser: Opens", "Browser: Shows") } }),
      reply("m16"),
      // A change can be recorded ahead of the reply that asked for it; only its time says that it came later.
      system("m18", { toolsAdded: [{ name: "Computer" }] }),
      reply("m17"),
      call("m18-call", "ToolSearch", { query: "Computer" }, { addedToolNames: ["Computer"] }),
      reply("m19"),
      // An upgraded agent replaces the tools whose definitions changed.
      system("m20", { toolsRemoved: [{ name: "Bash" }, { name: "Computer" }, { name: "Read" }], toolsAdded: [{ name: "Shell" }, { name: "Bash" }, { name: "Computer" }] }),
      reply("m21"),
    ]);

    const loaded = loadDefaultSessions({ homeDir: home, includePiDesktop: true }).find((item) => item.session.rawId === "main")!;
    const changes = Object.fromEntries(loaded.tokenEvents!.map((event) => [event.dedupeKey, event.contextChange]));
    expect(changes["op-m8"]).toEqual({
      sections: ["context"],
      edits: [{
        part: "file", file: "CLAUDE.md", added: 2, removed: 1, callId: "call-m4",
        lines: ["- Read the design first (decisions D1-D17, private open questions).", "+ Read the design first (decisions D1-D18, private open questions).", "+ The owner chooses the server."],
      }],
    });
    expect(changes["op-m10"]).toEqual({ sections: ["runtime"], edits: [{ part: "models", added: 0, removed: 1, lines: ["- `custom/b` — relay, reasoning"] }] });
    expect(changes["op-m14"]).toEqual({ toolsAdded: 1, toolNames: ["Browser"], loadedBy: "call-m11", route: "north" });
    expect(changes["op-m16"]).toMatchObject({ edits: [{ part: "toolCatalog", added: 1, removed: 1 }] });
    expect(changes["op-m17"]).toBeUndefined();
    expect(changes["op-m19"]).toMatchObject({ toolNames: ["Computer"], loadedBy: "call-m18-call" });
    expect(changes["op-m21"]).toEqual({ toolsUpdated: 2, toolsAdded: 1, toolsRemoved: 1, toolNames: ["Bash", "Computer"], route: "north" });
    expect(JSON.stringify(changes)).not.toMatch(/private (?:rule|docs|runtime|description)/u);
  });

  it("indexes the packaged store's own sessions with conversation, traces and per-request usage", () => {
    const home = tempHome();
    const dataDir = path.join(home, ".pi-desktop");
    seedStore(dataDir);
    seedStore(path.join(home, ".pi-desktop-dev"));

    const loaded = loadDefaultSessions({ homeDir: home, includePiDesktop: true }).filter((item) => item.session.source === "pi-desktop");
    expect(loaded.map((item) => item.session.rawId).sort()).toEqual(["child", "main"]);
    expect(loaded.every((item) => item.session.filePath.startsWith(path.join(dataDir, "sessions")))).toBe(true);

    const main = loaded.find((item) => item.session.rawId === "main")!;
    expect(main.session).toMatchObject({
      sessionKey: "pi-desktop:main",
      filePath: path.join(dataDir, "sessions", "main.jsonl"),
      projectPath: "/work/app",
      originalTitle: "How do I fix the build?",
      firstQuestion: "How do I fix the build?",
      timestamp: T0 + 60_000,
      isSubagent: false,
    });
    expect(main.messages.map((item) => [item.role, item.content])).toEqual([
      ["user", "How do I fix the build?"],
      ["assistant", "Final answer"],
      ["assistant", "Retried answer"],
    ]);
    const traceEvents = main.traceEvents ?? [];
    const tokenEvents = main.tokenEvents ?? [];
    expect(traceEvents.map((event) => [event.kind, event.eventType, event.title, event.status, event.callId])).toEqual([
      ["event", "pi-desktop.thinking", "Thinking", "completed", null],
      ["tool_call", "tool", expect.stringContaining("npm run build"), "completed", "call-1"],
    ]);
    expect(traceEvents[1]?.detail).toContain("build ok");
    expect(traceEvents[1]?.attributes).toEqual({ durationMs: 1200 });

    expect(tokenEvents.map((event) => ({ key: event.dedupeKey, model: event.model, cost: event.estimatedCostUsd }))).toEqual([
      { key: "op-1", model: "model-a", cost: 0.3 },
      { key: "op-sub", model: "model-b", cost: undefined },
    ]);
    expect(tokenEvents[0]).toMatchObject({ inputTokens: 100, outputTokens: 40, reasoningOutputTokens: 10, cachedInputTokens: 400, cacheCreationInputTokens: 20 });
    expect(main.session.tokenUsage?.totalTokens).toBe(570 + 35);

    const child = loaded.find((item) => item.session.rawId === "child")!;
    expect(child.session).toMatchObject({ originalTitle: "Child task", projectPath: "", isSubagent: true, parentSessionId: "main" });
    expect(child.tokenEvents).toEqual([expect.objectContaining({ dedupeKey: "c2:0", model: "model-a", inputTokens: 7, outputTokens: 3 })]);
  });

  it("reindexes from each transcript and falls back to the database when the transcript is missing", () => {
    const home = tempHome();
    const dataDir = path.join(home, ".pi-desktop");
    createDatabase(dataDir, `
      INSERT INTO messages (id, session_id, seq, role, text, created_at, streaming) VALUES
        ('a', 'main', 1, 'user', 'Database question', ${T0}, NULL),
        ('b', 'main', 2, 'assistant', 'Database answer', ${T0 + 1000}, 0),
        ('c', 'main', 3, 'assistant', 'still streaming', ${T0 + 2000}, 1);
      INSERT INTO turns (id, session_id, model_id, input_tokens, output_tokens, usage_json, started_at) VALUES
        ('t1', 'main', 'model-a', 12, 4, NULL, ${T0});
    `);
    writeTranscript(dataDir, "child", [message("c1", "user", [{ type: "text", text: "Check the tests" }])]);
    const checked: Array<[string, number]> = [];

    const loaded = loadDefaultSessions({
      homeDir: home,
      includePiDesktop: true,
      shouldSkipFile: (filePath, _stat, dependencyMtimeMs = 0) => {
        checked.push([path.relative(dataDir, filePath), dependencyMtimeMs]);
        return filePath.endsWith("child.jsonl");
      },
    }).filter((item) => item.session.source === "pi-desktop");

    expect(checked).toEqual([["pi.sqlite", T0 + 60_000], [path.join("sessions", "child.jsonl"), T0 + 30_000]]);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.session.filePath).toBe(path.join(dataDir, "pi.sqlite"));
    expect(loaded[0]?.messages.map((item) => item.content)).toEqual(["Database question", "Database answer"]);
    expect(loaded[0]?.tokenEvents).toEqual([expect.objectContaining({ dedupeKey: "t1:0", inputTokens: 12, outputTokens: 4 })]);
  });

  it("resolves the data directory from the environment, the storage preference, then the default", () => {
    const home = tempHome();
    const userData = path.join(home, "Library", "Application Support", "PI-Desktop");
    const relocated = path.join(home, "relocated");
    expect(resolvePiDesktopDataDir(home, {}, "darwin")).toBe(path.join(home, ".pi-desktop"));

    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(userData, "storage-location.json"), JSON.stringify({ version: 1, roots: { data: relocated, browser: relocated } }));
    expect(resolvePiDesktopDataDir(home, {}, "darwin")).toBe(relocated);

    const override = path.join(home, "override");
    expect(resolvePiDesktopDataDir(home, { PI_DESKTOP_DATA_DIR: ` ${override} ` }, "darwin")).toBe(override);
    expect(resolvePiDesktopDataDir(home, { PI_DESKTOP_DATA_DIR: "  " }, "darwin")).toBe(relocated);

    const xdg = path.join(home, "xdg");
    fs.mkdirSync(path.join(xdg, "PI-Desktop"), { recursive: true });
    fs.writeFileSync(path.join(xdg, "PI-Desktop", "storage-location.json"), JSON.stringify({ version: 1, roots: { data: override } }));
    expect(resolvePiDesktopDataDir(home, { XDG_CONFIG_HOME: xdg }, "linux")).toBe(override);
  });
});
