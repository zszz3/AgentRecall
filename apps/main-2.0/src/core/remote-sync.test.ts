import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { inflateRawSync, inflateSync, zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createInMemoryStore } from "./sqlite/test-session-store";
import { loadRemoteSessionDetailPayload } from "./remote-session-loader";
import {
  buildRemoteInteractiveSshArgs,
  buildRemoteSyncSshArgs,
  fetchRemoteSessionFilePayload,
  fetchRemoteSessionMessagePage,
  syncRemoteEnvironment,
  type RemoteSyncOptions,
} from "./remote-sync";
import { remoteSessionKey } from "./session-environment";
import type { SessionEnvironment } from "./types";

function decodeCollectorScript(command: string): string {
  const encoded = command.match(/b64decode\("([^"]+)"\)/)?.[1] ?? "";
  return inflateRawSync(Buffer.from(encoded, "base64")).toString("utf8");
}

function executePythonScript(
  script: string,
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number; args?: string[] } = {},
): string {
  const { args = [], maxBuffer = 128 * 1024 * 1024, env, ...execOptions } = options;
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...env, PYTHONIOENCODING: "utf-8" };
  if (process.platform === "win32" && env?.HOME) {
    mergedEnv.USERPROFILE = env.HOME;
    mergedEnv.HOMEDRIVE = "";
    mergedEnv.HOMEPATH = env.HOME;
  }
  return execFileSync(process.platform === "win32" ? "python" : "python3", ["-", ...args], {
    ...execOptions,
    maxBuffer,
    env: mergedEnv,
    input: script,
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf8",
  });
}

async function withSshFixture(run: (fixture: {
  store: ReturnType<typeof createInMemoryStore>;
  ssh: SessionEnvironment;
  home: string;
  runSsh: (env: SessionEnvironment, command: string) => Promise<string>;
}) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentrecall-ssh-index-"));
  const store = createInMemoryStore(path.join(home, "attachment-cache"));
  try {
    const ssh = await store.upsertEnvironment({ id: "fixture", kind: "ssh", label: "Fixture", hostAlias: "fixture", enabled: true });
    await run({ store, ssh, home, runSsh: async (_env, command) =>
      executePythonScript(decodeCollectorScript(command), { env: { HOME: home, USERPROFILE: home } }) });
  } finally {
    await store.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function codexLog(id: string, answers: string[]): Buffer {
  const timestamp = "2026-10-01T00:00:00Z";
  const rows = [
    { type: "session_meta", timestamp, payload: { id, cwd: "/workspace", source: "cli" } },
    ...["安装", ...answers].map((content, index) => ({
      type: "response_item", timestamp, payload: {
        type: "message", role: index === 0 ? "user" : "assistant",
        content: [{ type: index === 0 ? "input_text" : "output_text", text: content }],
      },
    })),
  ];
  return Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
}

describe("remote sync", () => {
  it("keeps polling visible after a successful WSL sync", async () => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({
      id: "wsl-ubuntu",
      kind: "wsl",
      label: "WSL · Ubuntu",
      wslDistribution: "Ubuntu",
      enabled: true,
    });
    await store.updateEnvironmentSyncState(environment.id, "polling", { lastError: "temporary watcher failure" });
    try {
      await syncRemoteEnvironment(store, environment, { runSsh: async () => "" });
      await expect(store.getEnvironment(environment.id)).resolves.toMatchObject({ syncState: "polling", lastError: null });
    } finally {
      await store.close();
    }
  });

  it("separates interactive SSH PTY args from machine-readable sync args", () => {
    const environment = {
      id: "ssh:test",
      kind: "ssh",
      label: "test",
      hostAlias: "devbox",
      host: null,
      user: null,
      port: null,
      authMode: "none",
      identityFile: null,
      enabled: true,
    } as SessionEnvironment;
    expect(buildRemoteSyncSshArgs(environment, "echo ok")).not.toContain("-tt");
    const args = buildRemoteInteractiveSshArgs(environment, "echo ok");
    expect(args.filter((arg) => arg === "-tt")).toHaveLength(1);
    expect(args).not.toContain("BatchMode=yes");
    expect(args).toContain("ConnectTimeout=10");
    expect(args.indexOf("-tt")).toBeLessThan(args.indexOf("--"));
    expect(args.slice(args.indexOf("--"))).toEqual(["--", "devbox", "echo ok"]);

    const passwordArgs = buildRemoteInteractiveSshArgs({
      ...environment,
      hostAlias: null,
      host: "devbox.example.com",
      authMode: "password",
    }, "echo ok");
    expect(passwordArgs).toContain("PreferredAuthentications=password,keyboard-interactive");
    expect(passwordArgs).not.toContain("BatchMode=yes");
  });

  it.each(["ssh", "wsl"] as const)("keeps Codex parent and child sessions distinct and prunes Guardian reviews during %s sync", async (kind) => {
    const store = createInMemoryStore();
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-remote-codex-"));
    const parentId = "parent-session";
    const childId = "child-session";
    const guardianId = "guardian-review-session";
    const parentPath = path.join(tempHome, ".codex", "sessions", "2026", "08", "20", "parent.jsonl");
    const childPath = path.join(tempHome, ".codex", "sessions", "2026", "08", "20", "child.jsonl");
    const guardianPath = path.join(tempHome, ".codex", "sessions", "2026", "08", "20", "guardian.jsonl");
    const sessionIdOnlyPath = path.join(tempHome, ".codex", "sessions", "2026", "08", "20", "session-id-only.jsonl");
    const writeJsonl = (filePath: string, rows: unknown[]) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");
    };

    try {
      writeJsonl(parentPath, [
        {
          type: "session_meta",
          timestamp: "2026-08-20T06:31:06.970Z",
          payload: { id: parentId, cwd: "/workspace/parent", source: "user" },
        },
        {
          type: "response_item",
          timestamp: "2026-08-20T06:32:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "parent question" }],
          },
        },
      ]);
      writeJsonl(childPath, [
        {
          type: "session_meta",
          timestamp: "2026-08-20T06:33:00.000Z",
          payload: {
            id: childId,
            session_id: parentId,
            forked_from_id: parentId,
            cwd: "<local-workspace>",
            thread_source: "subagent",
            parent_thread_id: parentId,
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: parentId,
                  depth: 1,
                },
              },
            },
          },
        },
        {
          type: "session_meta",
          timestamp: "2026-08-20T06:33:30.000Z",
          payload: {
            id: childId,
            session_id: parentId,
            cwd: "/workspace/child",
          },
        },
        {
          type: "session_meta",
          timestamp: "2026-08-20T06:31:06.970Z",
          payload: {
            id: parentId,
            session_id: parentId,
            cwd: "/workspace/parent",
            thread_source: "user",
            source: "user",
          },
        },
        {
          type: "response_item",
          timestamp: "2026-08-20T06:34:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "child task" }],
          },
        },
      ]);
      writeJsonl(sessionIdOnlyPath, [
        {
          type: "session_meta",
          timestamp: "2026-08-20T06:35:00.000Z",
          payload: {
            session_id: "semantic-session-id",
            forked_from_id: parentId,
            forked_from_ordinal_exclusive: 8,
            cwd: "/workspace/legacy",
          },
        },
        {
          type: "response_item",
          timestamp: "2026-08-20T06:36:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "legacy identity question" }],
          },
        },
      ]);
      writeJsonl(guardianPath, [
        {
          type: "session_meta",
          timestamp: "2026-08-20T06:37:00.000Z",
          payload: {
            id: guardianId,
            cwd: "/workspace/parent",
            thread_source: "guardian_review",
            parent_thread_id: parentId,
          },
        },
        {
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "review prompt" }] },
        },
      ]);
      writeJsonl(path.join(path.dirname(guardianPath), "guardian-duplicate-id.jsonl"), [
        {
          type: "session_meta",
          payload: { id: parentId, thread_source: "guardian_review" },
        },
      ]);
      fs.utimesSync(parentPath, new Date(2_000), new Date(2_000));
      fs.utimesSync(childPath, new Date(1_000), new Date(1_000));

      const environment = await store.upsertEnvironment({
        id: `${kind}-devbox`,
        kind,
        label: "devbox",
        ...(kind === "ssh"
          ? { hostAlias: "devbox", host: "devbox.example.com", authMode: "none" as const }
          : { wslDistribution: "Ubuntu" }),
        enabled: true,
      });
      await store.upsertIndexedSessionSummary({
        sessionKey: `${kind}:${environment.id}:codex-cli:${guardianId}`,
        rawId: guardianId,
        source: "codex-cli",
        projectPath: "/workspace/parent",
        filePath: guardianPath,
        originalTitle: "review prompt",
        firstQuestion: "review prompt",
        timestamp: Date.parse("2026-08-20T06:37:00.000Z"),
        fileMtimeMs: fs.statSync(guardianPath).mtimeMs,
        fileSize: fs.statSync(guardianPath).size,
        prUrl: null,
        prNumber: null,
        environmentId: environment.id,
        environmentKind: kind,
        environmentLabel: environment.label,
      }, 1);
      await syncRemoteEnvironment(store, environment, {
        runSsh: async (_environment, command) => executePythonScript(
          decodeCollectorScript(command),
          { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
        ),
      });

      await expect(store.getSession(`${kind}:${environment.id}:codex-cli:${parentId}`)).resolves.toMatchObject({
        rawId: parentId,
        projectPath: "/workspace/parent",
        isSubagent: false,
        parentSessionId: null,
      });
      await expect(store.getSession(`${kind}:${environment.id}:codex-cli:${childId}`)).resolves.toMatchObject({
        rawId: childId,
        projectPath: "/workspace/child",
        isSubagent: true,
        parentSessionId: parentId,
        timestamp: Date.parse("2026-08-20T06:33:00.000Z"),
      });
      await expect(store.getSession(`${kind}:${environment.id}:codex-cli:session-id-only`)).resolves.toMatchObject({
        rawId: "session-id-only",
        projectPath: "/workspace/legacy",
        isSubagent: false,
        parentSessionId: null,
        forkedFromId: parentId,
        forkedFromOrdinalExclusive: 8,
      });
      await expect(store.getSessionFamily(remoteSessionKey(environment, "codex-cli", "session-id-only"))).resolves.toMatchObject({
        forkOrigin: { rawId: parentId, sessionKey: remoteSessionKey(environment, "codex-cli", parentId) },
        parent: null,
      });
      await expect(store.getSession(`${kind}:${environment.id}:codex-cli:semantic-session-id`)).resolves.toBeNull();
      await expect(store.getSession(`${kind}:${environment.id}:codex-cli:${guardianId}`)).resolves.toBeNull();
      expect(fs.existsSync(guardianPath)).toBe(true);
      const rootSessions = await store.searchSessions({
        environmentId: environment.id,
        excludeSubagents: true,
      });
      expect(rootSessions).toEqual(expect.arrayContaining([
        expect.objectContaining({ rawId: parentId }),
        expect.objectContaining({ rawId: "session-id-only" }),
      ]));
      expect(rootSessions).toHaveLength(2);
    } finally {
      await store.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps CodeWiz subagent sessions linked to their parent during remote collection", async () => {
    const store = createInMemoryStore();
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-remote-codewiz-"));
    const codewizDir = path.join(tempHome, ".local", "share", "codewiz");
    fs.mkdirSync(codewizDir, { recursive: true });
    const codewizDbPath = path.join(codewizDir, "opencode.db");
    executePythonScript(String.raw`
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.executescript('''
CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER, parent_id TEXT);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
''')
db.execute("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)", ("codewiz-parent", "/repo/codewiz", "CodeWiz parent", 1780560000000, 1780560600000))
db.execute("INSERT INTO session (id, directory, title, time_created, time_updated, parent_id) VALUES (?, ?, ?, ?, ?, ?)", ("codewiz-child", "/repo/codewiz", "CodeWiz child", 1780560000000, 1780560600000, "codewiz-parent"))
db.execute("INSERT INTO message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)", ("cw-user", "codewiz-parent", "user", 1780560060000, json.dumps({"role": "user"})))
db.execute("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)", ("cw-user-part", "cw-user", "codewiz-parent", 1780560060000, json.dumps({"type": "text", "text": "codewiz parent question"})))
db.execute("INSERT INTO message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)", ("cw-child-user", "codewiz-child", "user", 1780560060000, json.dumps({"role": "user"})))
db.execute("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)", ("cw-child-user-part", "cw-child-user", "codewiz-child", 1780560060000, json.dumps({"type": "text", "text": "codewiz child question"})))
db.commit()
db.close()
`, { args: [codewizDbPath] });

    try {
      const environment = await store.upsertEnvironment({
        id: "ssh-devbox",
        kind: "ssh",
        label: "devbox",
        hostAlias: "devbox",
        host: "devbox.example.com",
        authMode: "none",
        enabled: true,
      });
      await syncRemoteEnvironment(store, environment, {
        runSsh: async (_environment, command) => executePythonScript(
          decodeCollectorScript(command),
          { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
        ),
      });

      await expect(store.getSession(`ssh:${environment.id}:codewiz:codewiz-parent`)).resolves.toMatchObject({
        rawId: "codewiz-parent",
        isSubagent: false,
        parentSessionId: null,
      });
      await expect(store.getSession(`ssh:${environment.id}:codewiz:codewiz-child`)).resolves.toMatchObject({
        rawId: "codewiz-child",
        isSubagent: true,
        parentSessionId: "codewiz-parent",
      });
      const rootSessions = await store.searchSessions({
        environmentId: environment.id,
        excludeSubagents: true,
      });
      expect(rootSessions).toHaveLength(1);
      expect(rootSessions[0]?.rawId).toBe("codewiz-parent");
    } finally {
      await store.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("collects Qoder project sessions from the remote collector when Qoder is enabled", async () => {
    const store = createInMemoryStore();
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-remote-qoder-"));
    const projectDir = path.join(tempHome, ".qoder", "cache", "projects", "repo-qoder-1a2b3c4d");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "qoder-session.jsonl"), [
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "qoder remote question" }] }, timestamp: "2026-06-04T08:01:00.000Z" }),
      JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "qoder remote answer" }] }, timestamp: "2026-06-04T08:01:05.000Z" }),
    ].join("\n"));

    try {
      const environment = await store.upsertEnvironment({
        id: "ssh-devbox",
        kind: "ssh",
        label: "devbox",
        hostAlias: "devbox",
        host: "devbox.example.com",
        authMode: "none",
        enabled: true,
      });
      await syncRemoteEnvironment(store, environment, {
        enabledOptionalSources: ["qoder"],
        runSsh: async (_environment, command) => executePythonScript(
          decodeCollectorScript(command),
          { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
        ),
      });

      const sessions = await store.searchSessions({ environmentId: environment.id });
      expect(sessions).toEqual([
        expect.objectContaining({ source: "qoder", firstQuestion: "qoder remote question" }),
      ]);
    } finally {
      await store.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("collects OpenCode sessions from the remote opencode.db with subagent relations", async () => {
    const store = createInMemoryStore();
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-remote-opencode-"));
    const opencodeDir = path.join(tempHome, ".local", "share", "opencode");
    fs.mkdirSync(opencodeDir, { recursive: true });
    const opencodeDbPath = path.join(opencodeDir, "opencode.db");
    executePythonScript(String.raw`
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.executescript('''
CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL, title TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER, parent_id TEXT);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
''')
db.execute("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)", ("opencode-parent", "/repo/opencode", "OpenCode parent", 1780560000000, 1780560600000))
db.execute("INSERT INTO session (id, directory, title, time_created, time_updated, parent_id) VALUES (?, ?, ?, ?, ?, ?)", ("opencode-child", "/repo/opencode", "OpenCode child", 1780560000000, 1780560600000, "opencode-parent"))
db.execute("INSERT INTO message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)", ("oc-user", "opencode-parent", "user", 1780560060000, json.dumps({"role": "user"})))
db.execute("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)", ("oc-user-part", "oc-user", "opencode-parent", 1780560060000, json.dumps({"type": "text", "text": "opencode parent question"})))
db.execute("INSERT INTO message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)", ("oc-child-user", "opencode-child", "user", 1780560060000, json.dumps({"role": "user"})))
db.execute("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)", ("oc-child-user-part", "oc-child-user", "opencode-child", 1780560060000, json.dumps({"type": "text", "text": "opencode child question"})))
db.commit()
db.close()
`, { args: [opencodeDbPath] });

    try {
      const environment = await store.upsertEnvironment({
        id: "ssh-devbox",
        kind: "ssh",
        label: "devbox",
        hostAlias: "devbox",
        host: "devbox.example.com",
        authMode: "none",
        enabled: true,
      });
      await syncRemoteEnvironment(store, environment, {
        runSsh: async (_environment, command) => executePythonScript(
          decodeCollectorScript(command),
          { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
        ),
      });

      await expect(store.getSession(`ssh:${environment.id}:opencode-cli:opencode-parent`)).resolves.toMatchObject({
        rawId: "opencode-parent",
        source: "opencode-cli",
        isSubagent: false,
        parentSessionId: null,
      });
      await expect(store.getSession(`ssh:${environment.id}:opencode-cli:opencode-child`)).resolves.toMatchObject({
        rawId: "opencode-child",
        source: "opencode-cli",
        isSubagent: true,
        parentSessionId: "opencode-parent",
      });
      const rootSessions = await store.searchSessions({
        environmentId: environment.id,
        excludeSubagents: true,
      });
      expect(rootSessions).toHaveLength(1);
      expect(rootSessions[0]?.rawId).toBe("opencode-parent");

      fs.rmSync(opencodeDbPath, { force: true });
      executePythonScript(String.raw`
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.executescript('''
CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT NOT NULL DEFAULT '', tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, time_created INTEGER NOT NULL, time_updated INTEGER, parent_id TEXT);
CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
''')
db.execute("INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)", ("oc-v2-empty", "/repo/opencode", "", 1780560000000, 1780560100000))
db.execute("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", ("m-empty", "oc-v2-empty", "model-switched", 1, 1780560100000, 1780560100000, json.dumps({"model": {"id": "deepseek-chat"}})))
db.execute("INSERT INTO session_v2 (id, directory, title, tokens_input, tokens_output, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)", ("oc-v2-main", "/repo/opencode", "", 500, 40, 1780560200000, 1780560700000))
db.execute("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", ("m-u1", "oc-v2-main", "user", 1, 1780560210000, 1780560210000, json.dumps({"time": {"created": 1780560210000}, "text": "opencode v2 remote question"})))
db.execute("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", ("m-a1", "oc-v2-main", "assistant", 2, 1780560250000, 1780560260000, json.dumps({"time": {"created": 1780560250000}, "model": {"id": "claude-sonnet-4-5"}, "cost": 0.02, "tokens": {"input": 500, "output": 40}, "content": [{"type": "reasoning", "text": "hidden thought"}, {"type": "text", "text": "opencode v2 remote reply"}]})))
db.commit()
db.close()
`, { args: [opencodeDbPath] });

      await syncRemoteEnvironment(store, environment, {
        runSsh: async (_environment, command) => executePythonScript(
          decodeCollectorScript(command),
          { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
        ),
      });

      await expect(store.getSession(`ssh:${environment.id}:opencode-cli:oc-v2-empty`)).resolves.toBeNull();
      const v2Main = await store.getSession(`ssh:${environment.id}:opencode-cli:oc-v2-main`);
      expect(v2Main).toMatchObject({
        rawId: "oc-v2-main",
        firstQuestion: "opencode v2 remote question",
        messageCount: 2,
      });
      const page = await fetchRemoteSessionMessagePage(environment, v2Main!, 0, 10, {
        runSsh: async (_environment, command) => executePythonScript(
          decodeCollectorScript(command),
          { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
        ),
      });
      expect(page.map((m) => [m.role, m.content])).toEqual([
        ["user", "opencode v2 remote question"],
        ["assistant", "opencode v2 remote reply"],
      ]);
    } finally {
      await store.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("collects omp sessions over SSH and WSL only when enabled, keeping header ids and subagent links", async () => {
    const store = createInMemoryStore();
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-v2-remote-omp-"));
    const parentId = "01a00000-0000-7000-8000-00000000a001";
    const childId = "01a00000-0000-7000-8000-00000000c001";
    const stem = `2026-11-27T14-03-03-110Z_${parentId}`;
    const bucket = path.join(tempHome, ".omp", "agent", "sessions", "--repo--");
    const writeJsonl = (filePath: string, rows: unknown[]) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");
    };
    const message = (id: string, parent: string | null, role: string, text: string, extra: Record<string, unknown> = {}) => ({
      type: "message", id, parentId: parent, timestamp: "2026-11-27T14:03:04.000Z",
      message: { role, content: [{ type: "text", text }], ...extra },
    });
    writeJsonl(path.join(bucket, `${stem}.jsonl`), [
      { type: "title", v: 1, title: "Fix the build", source: "auto", updatedAt: "2026-11-27T14:05:00.000Z", pad: "   " },
      { type: "session", version: 3, id: parentId, timestamp: "2026-11-27T14:03:03.110Z", cwd: "/repo" },
      message("u1", null, "user", "first question"),
      message("a1", "u1", "assistant", "first answer", { usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 } }),
      message("u2a", "a1", "user", "abandoned branch"),
      message("u2b", "a1", "user", "second question"),
      { type: "model_usage", id: "mu1", parentId: "u2b", timestamp: "2026-11-27T14:03:06.000Z", usage: { input: 2, output: 1 } },
      message("a2b", "mu1", "assistant", "second answer"),
    ]);
    writeJsonl(path.join(bucket, stem, "AgentX.jsonl"), [
      { type: "session", version: 3, id: childId, timestamp: "2026-11-27T14:04:00.000Z", cwd: "/repo" },
      message("c1", null, "user", "child task"),
      message("c2", "c1", "assistant", "child done"),
    ]);
    // Spills in the artifacts folder are not sessions.
    writeJsonl(path.join(bucket, stem, "local", "spill.jsonl"), [{ line: 1 }]);
    const runSsh = async (_environment: SessionEnvironment, command: string) => executePythonScript(
      decodeCollectorScript(command),
      { env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome } },
    );

    try {
      const ssh = await store.upsertEnvironment({
        id: "ssh-devbox", kind: "ssh", label: "devbox", hostAlias: "devbox", host: "devbox.example.com", authMode: "none", enabled: true,
      });
      await syncRemoteEnvironment(store, ssh, { runSsh });
      await expect(store.getSession(`ssh:${ssh.id}:omp-cli:${parentId}`)).resolves.toBeNull();

      await syncRemoteEnvironment(store, ssh, { runSsh, enabledOptionalSources: ["omp-cli"] });
      const parent = await store.getSession(`ssh:${ssh.id}:omp-cli:${parentId}`);
      expect(parent).toMatchObject({
        rawId: parentId,
        source: "omp-cli",
        projectPath: "/repo",
        originalTitle: "Fix the build",
        timestamp: Date.parse("2026-11-27T14:03:03.110Z"),
        messageCount: 4,
        isSubagent: false,
      });
      await expect(store.getSession(`ssh:${ssh.id}:omp-cli:${childId}`)).resolves.toMatchObject({
        rawId: childId,
        isSubagent: true,
        parentSessionId: parentId,
      });
      const rootSessions = await store.searchSessions({ environmentId: ssh.id, excludeSubagents: true });
      expect(rootSessions.map((session) => session.rawId)).toEqual([parentId]);
      const page = await fetchRemoteSessionMessagePage(ssh, parent!, 0, 10, { runSsh });
      expect(page.map((item) => item.content)).toEqual(["first question", "first answer", "second question", "second answer"]);

      const wsl = await store.upsertEnvironment({
        id: "wsl-ubuntu", kind: "wsl", label: "WSL · Ubuntu", wslDistribution: "Ubuntu", enabled: true,
      });
      await syncRemoteEnvironment(store, wsl, { runSsh, enabledOptionalSources: ["omp-cli"] });
      await expect(store.getSession(`wsl:${wsl.id}:omp-cli:${parentId}`)).resolves.toMatchObject({ rawId: parentId, environmentKind: "wsl" });
      await expect(store.getSession(`wsl:${wsl.id}:omp-cli:${childId}`)).resolves.toMatchObject({ parentSessionId: parentId });
    } finally {
      await store.close();
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  }, 30_000);
  it("indexes only committed SSH message changes, retaining offline matches across interruptions", () =>
    withSshFixture(async ({ store, ssh, home, runSsh }) => {
      const dir = path.join(home, ".codex", "sessions");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "conversation.jsonl");
      const key = "ssh:fixture:codex-cli:search";
      const transfers: Array<Array<[string, string]>> = [];
      let interrupt = false;
      const sync = () => syncRemoteEnvironment(store, ssh, { runSsh: async (env, command) => {
        const output = await runSsh(env, command);
        if (output.startsWith('{"offset":')) {
          if (interrupt) throw new Error("test connection closed");
          transfers.push(JSON.parse(inflateSync(Buffer.from(JSON.parse(output).messages, "base64")).toString("utf8")));
        }
        return output;
      } });
      fs.writeFileSync(file, codexLog("search", ["请先卸载旧工具"]));
      await sync();
      const [hit] = await store.searchSessions({ query: "卸载" });
      expect(hit).toMatchObject({ sessionKey: key, matchHits: [expect.objectContaining({ messageIndex: 1, role: "assistant" })] });
      await expect(store.getMessages(key, 1, 1)).resolves.toMatchObject([{ content: "请先卸载旧工具" }]);
      await sync();
      expect(transfers).toHaveLength(1);
      fs.writeFileSync(file, codexLog("search", ["请先卸载旧工具", "append-marker"]));
      interrupt = true;
      await expect(sync()).rejects.toThrow("connection closed");
      expect(await store.searchSessions({ query: "append-marker" })).toHaveLength(0);
      interrupt = false;
      await sync();
      expect(transfers.at(-1)).toEqual([["assistant", "append-marker"]]);
      expect(await store.searchSessions({ query: "append-marker" })).toHaveLength(1);
      fs.writeFileSync(file, codexLog("search", ["新的回复"]));
      await sync();
      expect(await store.searchSessions({ query: "卸载" })).toHaveLength(0);
      expect(await store.searchSessions({ query: "新的回复" })).toHaveLength(1);
    }), 30_000);

  it("prefers plain Codex logs by native id and opens the same search result after compression", () =>
    withSshFixture(async ({ store, ssh, home, runSsh }) => {
      const dir = path.join(home, ".codex", "sessions");
      fs.mkdirSync(dir, { recursive: true });
      const plain = path.join(dir, "rollout.jsonl");
      const other = path.join(dir, "different-name.jsonl.zst");
      const contents = codexLog("native-id", ["第二条", "第三条"]);
      fs.writeFileSync(plain, contents);
      fs.writeFileSync(other, zstdCompressSync(codexLog("native-id", ["older snapshot"])));
      const compressedOnly = path.join(dir, "only.jsonl.zst");
      fs.writeFileSync(compressedOnly, zstdCompressSync(codexLog("compressed-only", ["仅压缩日志"])));
      await syncRemoteEnvironment(store, ssh, { runSsh });
      expect(await store.searchSessions({ environmentId: ssh.id })).toHaveLength(2);
      const [only] = await store.searchSessions({ query: "仅压缩" });
      await expect(fetchRemoteSessionMessagePage(ssh, only, 1, 1, { runSsh })).resolves.toMatchObject([{ content: "仅压缩日志" }]);
      const [session] = await store.searchSessions({ query: "第二条" });
      expect(session).toMatchObject({ filePath: plain, messageCount: 3 });
      fs.unlinkSync(other);
      fs.renameSync(plain, plain + ".previous");
      const firstLine = contents.indexOf(10) + 1;
      fs.writeFileSync(plain + ".zst", Buffer.concat([
        zstdCompressSync(contents.subarray(0, firstLine)), zstdCompressSync(contents.subarray(firstLine)),
      ]));
      await expect(fetchRemoteSessionMessagePage(ssh, session, 2, 1, { runSsh })).resolves.toMatchObject([{ index: 2, content: "第三条" }]);
      const payload = await fetchRemoteSessionFilePayload(ssh, session, { runSsh });
      expect(payload).toMatchObject({ path: plain + ".zst", content: contents.toString() });
      const loaded = loadRemoteSessionDetailPayload(ssh, payload, session);
      expect(loaded?.session.sessionKey).toBe(session.sessionKey);
      expect(loaded?.messages.map(message => message.content)).toEqual(["安装", "第二条", "第三条"]);
      await syncRemoteEnvironment(store, ssh, { runSsh });
      const matches = await store.searchSessions({ query: "第二条" });
      expect(matches).toMatchObject([{ sessionKey: session.sessionKey, filePath: plain + ".zst" }]);
      await expect(fetchRemoteSessionMessagePage(ssh, matches[0], 0, 1, { runSsh })).resolves.toMatchObject([{ content: "安装" }]);
      fs.writeFileSync(plain + ".zst", zstdCompressSync(codexLog("other-id", ["other text"])));
      await expect(fetchRemoteSessionMessagePage(ssh, session, 0, 1, { runSsh })).rejects.toThrow();
      fs.writeFileSync(plain + ".zst", Buffer.from("not a frame"));
      await expect(syncRemoteEnvironment(store, ssh, { runSsh })).rejects.toThrow(/compressed Codex/);
    }), 30_000);

  it("retries a large appended message with the whole connection buffer and keeps the previous version on overflow", () =>
    withSshFixture(async ({ store, ssh, home, runSsh }) => {
      const environment = { ...ssh, collectionMaxBufferMiB: 1 };
      const root = path.join(home, ".codex", "sessions");
      fs.mkdirSync(root, { recursive: true });
      const write = (id: string, answers: string[]) => fs.writeFileSync(path.join(root, id + ".jsonl"), codexLog(id, answers));
      const sync = () => syncRemoteEnvironment(store, environment, { runSsh });
      write("large", ["initial"]);
      write("small", ["initial"]);
      await sync();
      const long = "完整消息".repeat(36_000);
      write("large", ["initial", long]);
      write("small", ["initial", "small change"]);
      await sync();
      const key = "ssh:fixture:codex-cli:large";
      expect((await store.getMessages(key, 2, 1))[0]?.content).toBe(long);
      write("large", ["initial", long, long.repeat(2)]);
      await expect(sync()).rejects.toThrow(/exceeds the collection buffer/);
      expect(await store.getMessages(key, 3, 1)).toEqual([]);
      expect((await store.getMessages(key, 2, 1))[0]?.content).toBe(long);
    }), 30_000);

  it("indexes Antigravity desktop and CLI independently, with preferred transcripts, annotations and ordered messages", () =>
    withSshFixture(async ({ store, ssh, home, runSsh }) => {
      const id = "shared-conversation-id";
      for (const source of ["antigravity", "antigravity-cli"]) {
        const root = path.join(home, ".gemini", source);
        const logs = path.join(root, "brain", id, ".system_generated", "logs");
        fs.mkdirSync(logs, { recursive: true });
        fs.mkdirSync(path.join(root, "annotations"));
        fs.writeFileSync(path.join(root, "annotations", id + ".pbtxt"), 'title: "' + source + ' title"');
        const image = path.join(logs, "image.png");
        fs.writeFileSync(image, "synthetic file on the SSH host");
        const rows = [
          { step_index: 1, type: "PLANNER_RESPONSE", content: source + " 正文检索", created_at: "2026-11-01T01:01:01Z" },
          { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>建立索引</USER_REQUEST>", created_at: "2026-11-01T01:01:00Z",
            media: [{ mime_type: "image/png", path: image }] },
        ];
        fs.writeFileSync(path.join(logs, "transcript.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
        if (source === "antigravity") {
          fs.copyFileSync(path.join(logs, "transcript.jsonl"), path.join(logs, "transcript_full.jsonl"));
          fs.writeFileSync(path.join(logs, "transcript.jsonl"), "{}");
        }
      }
      await syncRemoteEnvironment(store, ssh, { runSsh });
      expect(await store.searchSessions({ environmentId: ssh.id })).toHaveLength(0);
      await syncRemoteEnvironment(store, ssh, { runSsh, enabledOptionalSources: ["antigravity-cli"] });
      expect(await store.searchSessions({ query: "正文检索" })).toMatchObject([{ source: "antigravity-cli" }]);
      const both = { runSsh, enabledOptionalSources: ["antigravity", "antigravity-cli"] } satisfies RemoteSyncOptions;
      await syncRemoteEnvironment(store, ssh, both);
      const results = await store.searchSessions({ query: "正文检索" });
      expect(results).toHaveLength(2);
      for (const result of results) {
        expect(result).toMatchObject({ sessionKey: `ssh:fixture:${result.source}:${id}`, originalTitle: result.source + " title", messageCount: 2 });
        await expect(store.getMessages(result.sessionKey)).resolves.toMatchObject([
          { role: "user", content: "建立索引", attachments: [{ status: "missing" }] }, { role: "assistant" },
        ]);
        await expect(fetchRemoteSessionMessagePage(ssh, result, 1, 1, { runSsh })).resolves.toMatchObject([{ content: result.source + " 正文检索" }]);
      }
      await expect(syncRemoteEnvironment(store, ssh, both)).resolves.toMatchObject({ indexed: 0 });
      const dbDir = path.join(home, ".gemini", "antigravity", "conversations");
      fs.mkdirSync(dbDir);
      const db = new DatabaseSync(path.join(dbDir, id + ".db"));
      try {
        db.exec("PRAGMA journal_mode=WAL; CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
        // field 1 -> workspace, field 1 -> URI; field 5 -> parent conversation.
        const uri = Buffer.from("file:///remote/project");
        const parent = Buffer.from("desktop-parent");
        const metadata = Buffer.concat([Buffer.from([10, uri.length + 2, 10, uri.length]), uri, Buffer.from([42, parent.length]), parent]);
        db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(metadata);
        await expect(syncRemoteEnvironment(store, ssh, both)).resolves.toMatchObject({ indexed: 1 });
        await expect(store.getSession(`ssh:fixture:antigravity:${id}`)).resolves.toMatchObject({
          projectPath: "/remote/project", parentSessionId: "desktop-parent",
        });
      } finally {
        db.close();
      }
    }), 30_000);

});
