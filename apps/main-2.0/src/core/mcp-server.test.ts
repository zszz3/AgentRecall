import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SqliteDatabase, toSqliteConnectionUrl } from "./sqlite/database";
import { SQLITE_MIGRATIONS } from "./sqlite/schema";
import { SessionStore } from "./session-store";

// The V2 MCP binary is intentionally standalone and has no TypeScript declarations.
import {
  backendDataDirectory,
  getLatestSessions,
  openSqliteMcpDatabase,
  setVisibility,
  tagSession,
  toggleFavorite,
// @ts-expect-error -- untyped .mjs binary
} from "../../bin/agent-recall-mcp.mjs";

describe("standalone session MCP", () => {
  it("searches only the configured database", () => {
    const directory = path.join(os.tmpdir(), "custom-data");
    expect(backendDataDirectory(toSqliteConnectionUrl(path.join(directory, "agent-recall.sqlite")))).toBe(directory);
    expect(() => backendDataDirectory(toSqliteConnectionUrl(path.join(directory, "copy.sqlite")))).toThrow("copy.sqlite");
  });

  it("supports latest, tags, favorites, and visibility on a SQLite database", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentrecall-mcp-sqlite-"));
    const dbPath = path.join(dir, "agent-recall.sqlite");
    const sqlite = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    await sqlite.initialize();
    const store = new SessionStore(sqlite);
    const now = new Date("2026-10-15T08:00:00.000Z").getTime();
    await store.upsertIndexedSession(
      {
        sessionKey: "codex:sqlite-mcp-1",
        rawId: "sqlite-mcp-1",
        source: "codex-cli",
        environmentId: "local",
        storageEnvironmentId: "local",
        projectPath: "/repo/mcp-demo",
        filePath: "/repo/mcp-demo/session.jsonl",
        originalTitle: "SQLite MCP Session",
        firstQuestion: "检查网关认证失败",
        timestamp: now,
        fileMtimeMs: now + 500,
        fileSize: 512,
        prUrl: null,
        prNumber: null,
      },
      [
        { role: "user", content: "检查网关认证失败原因", timestamp: new Date(now).toISOString(), index: 0 },
        { role: "assistant", content: "发现 token_expiry 配置缺失。", timestamp: new Date(now + 100).toISOString(), index: 1 },
      ],
    );
    await store.close();

    const mcpDb = await openSqliteMcpDatabase(toSqliteConnectionUrl(dbPath));
    try {
      const latest = await getLatestSessions(mcpDb, { projectPath: "mcp-demo", limit: 5 });
      expect(latest.map((item: { sessionKey: string }) => item.sessionKey)).toEqual(["codex:sqlite-mcp-1"]);

      expect(await tagSession(mcpDb, { sessionKey: "codex:sqlite-mcp-1", action: "add", tag: "pinned-note" }))
        .toMatchObject({ ok: true, tags: ["pinned-note"] });
      expect(await tagSession(mcpDb, { sessionKey: "codex:sqlite-mcp-1", action: "remove", tag: "pinned-note" }))
        .toMatchObject({ ok: true, tags: [] });
      expect(await toggleFavorite(mcpDb, { sessionKey: "codex:sqlite-mcp-1", favorited: true }))
        .toMatchObject({ ok: true, favorited: true });
      expect(await setVisibility(mcpDb, { sessionKey: "codex:sqlite-mcp-1", visibility: "hidden" }))
        .toMatchObject({ ok: true, favorited: true, hidden: true });
      expect(await setVisibility(mcpDb, { sessionKey: "codex:sqlite-mcp-1", visibility: "default" }))
        .toMatchObject({ ok: true, favorited: true, hidden: false });
    } finally {
      await mcpDb.end();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
