import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteDatabase } from "./database";
import { SQLITE_MIGRATIONS } from "./schema";
import { SqliteEnvironmentRepository } from "./environment-repository";

describe("SqliteDatabase & schema", () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(async () => {
    for (const db of openDbs.splice(0)) {
      await db.close().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDbPath(name = "agent-recall.sqlite"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-recall-sqlite-test-"));
    tempDirs.push(dir);
    return path.join(dir, name);
  }

  it("enables WAL, foreign keys, applies migrations idempotently, and rolls back failed migrations", async () => {
    const dbPath = makeTempDbPath();
    const db = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();
    await db.initialize();

    expect(db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode).toBe("wal");
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    expect(db.all<{ version: number }>("SELECT version FROM schema_migrations")).toEqual(
      SQLITE_MIGRATIONS.map(({ version }) => ({ version })),
    );
    // Local environment is seeded automatically
    expect(db.get<{ id: string; kind: string }>("SELECT id, kind FROM environments WHERE id = 'local'"))
      .toEqual({ id: "local", kind: "local" });

    // Reopening with a failing next migration rolls back without recording it.
    await db.close();
    const broken = SqliteDatabase.open(dbPath, {
      migrations: [
        ...SQLITE_MIGRATIONS,
        {
          version: SQLITE_MIGRATIONS.at(-1)!.version + 1,
          name: "broken migration",
          statements: [
            "CREATE TABLE temp_should_rollback (id INTEGER PRIMARY KEY)",
            "THIS IS INVALID SQL",
          ],
        },
      ],
    });
    openDbs.push(broken);
    await expect(broken.initialize()).rejects.toThrow();
    expect(broken.all<{ version: number }>("SELECT version FROM schema_migrations")).toEqual(
      SQLITE_MIGRATIONS.map(({ version }) => ({ version })),
    );
    expect(
      broken.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'temp_should_rollback'",
      ),
    ).toBeUndefined();
  });

  it("invalidates existing local Codex checkpoints once when adding fork metadata", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.slice(0, 1) });
    openDbs.push(legacy);
    await legacy.initialize();
    const insertSession = `INSERT INTO sessions (
      session_key, raw_id, source, environment_id, project_path, file_path, original_title,
      first_question, started_at, file_mtime_ms, file_size, indexed_at, content_indexed_mtime_ms
    ) VALUES (?, 'example', ?, 'local', '', '/example.jsonl', 'Kept title', '', 100, 100, 42, 100, 100)`;
    legacy.run(insertSession, "codex:example", "codex-cli");
    legacy.run(insertSession, "claude:example", "claude-cli");
    await legacy.close();

    const db = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();
    expect(db.all(`SELECT session_key, original_title, forked_from_id, content_indexed_mtime_ms
      FROM local_sessions ORDER BY session_key`)).toEqual([
      { session_key: "claude:example", original_title: "Kept title", forked_from_id: null, content_indexed_mtime_ms: 100 },
      { session_key: "codex:example", original_title: "Kept title", forked_from_id: null, content_indexed_mtime_ms: 0 },
    ]);
  });

  it.each([
    { startingVersion: "v3", migrationCount: 3, preview: false, usageCheckpoint: 0, imageCheckpoint: 0 },
    { startingVersion: "main v4", migrationCount: 4, preview: false, usageCheckpoint: 100, imageCheckpoint: 0 },
    { startingVersion: "preview v4", migrationCount: 3, preview: true, usageCheckpoint: 0, imageCheckpoint: 100 },
    { startingVersion: "preview v5", migrationCount: 4, preview: false, usageCheckpoint: 100, imageCheckpoint: 100 },
    { startingVersion: "main v10", migrationCount: 10, preview: false, usageCheckpoint: 100, imageCheckpoint: 0 },
    { startingVersion: "preview v11", migrationCount: 11, preview: false, usageCheckpoint: 100, imageCheckpoint: 100 },
    { startingVersion: "main v12", migrationCount: 12, preview: false, usageCheckpoint: 100, imageCheckpoint: 0 },
  ])("refreshes only outstanding usage and OMP image checkpoints from $startingVersion", async ({
    startingVersion, migrationCount, preview, usageCheckpoint, imageCheckpoint,
  }) => {
    const dbPath = makeTempDbPath();
    const migrations = SQLITE_MIGRATIONS.slice(0, migrationCount)
      .filter(({ version }) => startingVersion !== "main v12" || version !== 11);
    if (preview) {
      // The fixture models a preview database after OMP images were reindexed.
      migrations.push({ version: 4, name: "Refresh locally indexed OMP image attachments", statements: [] });
    }
    if (startingVersion === "preview v5") {
      migrations.push({ version: 5, name: "Refresh OMP images and reconcile preview migration history", statements: [] });
    }
    const legacy = SqliteDatabase.open(dbPath, { migrations });
    openDbs.push(legacy);
    await legacy.initialize();
    const insertSession = `INSERT INTO sessions (
      session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
      original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at, content_indexed_mtime_ms
    ) VALUES (?, ?, ?, 'local', ?, '', '/example.jsonl', 'Kept title', '', 100, 100, 42, 100, 100)`;
    legacy.run(insertSession, "omp-image", "local-image", "omp-cli", "local");
    legacy.run(insertSession, "omp-text", "local-text", "omp-cli", "local");
    legacy.run(insertSession, "omp-remote", "remote-image", "omp-cli", "ssh-devbox");
    legacy.run(insertSession, "pi-image", "local-image", "pi-cli", "local");
    for (const key of ["omp-image", "omp-remote", "pi-image"]) {
      legacy.run(`INSERT INTO session_attachments (
        session_key, attachment_id, message_index, file_name, mime_type, preview_kind, status
      ) VALUES (?, 'image', 0, 'image.png', 'image/png', 'image', 'available')`, key);
    }
    for (const source of ["deepseek-cli", "antigravity-cli", "antigravity", "claude-cli"]) {
      legacy.run(insertSession, source, "example", source, "local");
    }
    await legacy.close();

    // Version 29 rereads every local Pi and OMP session, which would hide what the earlier versions select.
    const upgraded = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.filter(({ version }) => version < 29) });
    openDbs.push(upgraded);
    await upgraded.initialize();
    expect(upgraded.get(`SELECT summary_content_digest, ai_summary_content_digest
      FROM sessions WHERE session_key = 'omp-image'`)).toEqual({
      summary_content_digest: null,
      ai_summary_content_digest: null,
    });
    expect(upgraded.all(`SELECT session_key, original_title, content_indexed_mtime_ms FROM local_sessions ORDER BY session_key`))
      .toEqual([
        { session_key: "antigravity", original_title: "Kept title", content_indexed_mtime_ms: usageCheckpoint },
        { session_key: "antigravity-cli", original_title: "Kept title", content_indexed_mtime_ms: usageCheckpoint },
        { session_key: "claude-cli", original_title: "Kept title", content_indexed_mtime_ms: 100 },
        { session_key: "deepseek-cli", original_title: "Kept title", content_indexed_mtime_ms: usageCheckpoint },
        { session_key: "omp-image", original_title: "Kept title", content_indexed_mtime_ms: imageCheckpoint },
        { session_key: "omp-remote", original_title: "Kept title", content_indexed_mtime_ms: 100 },
        { session_key: "omp-text", original_title: "Kept title", content_indexed_mtime_ms: 100 },
        { session_key: "pi-image", original_title: "Kept title", content_indexed_mtime_ms: 100 },
      ]);
  });

  it("rereads only the local transcripts whose loaders learned to read more", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.filter(({ version }) => version < 23) });
    openDbs.push(legacy);
    await legacy.initialize();
    for (const [key, source, storage] of [["pi", "pi-desktop", "local"], ["pi-remote", "pi-desktop", "ssh-devbox"], ["codex", "codex-cli", "local"], ["omp", "omp-cli", "local"], ["omp-remote", "omp-cli", "ssh-devbox"], ["zcode", "zcode-cli", "local"]]) {
      legacy.run(`INSERT INTO sessions (
        session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
        original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at, content_indexed_mtime_ms
      ) VALUES (?, ?, ?, 'local', ?, '', '/example.jsonl', 'Kept title', '', 100, 100, 42, 100, 100)`, key, key, source, storage);
    }
    legacy.run("INSERT INTO token_events (session_key, dedupe_key, occurred_at) VALUES ('pi', 'call', 100)");
    await legacy.close();

    const db = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();
    expect(db.all("SELECT session_key, content_indexed_mtime_ms FROM sessions ORDER BY session_key")).toEqual([
      { session_key: "codex", content_indexed_mtime_ms: 0 },
      { session_key: "omp", content_indexed_mtime_ms: 0 },
      { session_key: "omp-remote", content_indexed_mtime_ms: 100 },
      { session_key: "pi", content_indexed_mtime_ms: 0 },
      { session_key: "pi-remote", content_indexed_mtime_ms: 100 },
      { session_key: "zcode", content_indexed_mtime_ms: 0 },
    ]);
    expect(db.all("SELECT conversation_id, context_change FROM token_events")).toEqual([{ conversation_id: null, context_change: null }]);
  });

  it("v31 resets only local Antigravity sessions whose project_path pointed at a transcript file", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.filter(({ version }) => version < 31) });
    openDbs.push(legacy);
    await legacy.initialize();
    const rows: Array<[string, string, string]> = [
      ["ag-bad", "antigravity", "/home/.gemini/antigravity/brain/abc/.system_generated/logs/transcript_full.jsonl"],
      ["ag-ok", "antigravity", "/proj"],
      ["ag-cli-bad", "antigravity-cli", "/home/.gemini/antigravity-cli/brain/xyz/.system_generated/logs/transcript.jsonl"],
    ];
    for (const [key, source, projectPath] of rows) {
      legacy.run(`INSERT INTO sessions (
        session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
        original_title, first_question, started_at, file_mtime_ms, file_size, total_tokens, indexed_at, content_indexed_mtime_ms
      ) VALUES (?, ?, ?, 'local', 'local', ?, '/example.jsonl', 'Title', '', 100, 100, 42, 10, 100, 100)`, key, key, source, projectPath);
    }
    await legacy.close();

    const db = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();
    expect(db.all("SELECT session_key, content_indexed_mtime_ms FROM sessions ORDER BY session_key")).toEqual([
      { session_key: "ag-bad", content_indexed_mtime_ms: 0 },
      { session_key: "ag-cli-bad", content_indexed_mtime_ms: 0 },
      { session_key: "ag-ok", content_indexed_mtime_ms: 100 },
    ]);
  });

  it("v30 resets only zero-token local Codex sessions", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.filter(({ version }) => version < 30) });
    openDbs.push(legacy);
    await legacy.initialize();
    const rows: Array<[string, string, string, number]> = [
      ["codex-zero", "codex-cli", "/proj", 0],
      ["codex-paid", "codex-app", "/proj", 500],
      ["codex-remote", "codex-cli", "/proj", 0],
    ];
    for (const [key, source, projectPath, totalTokens] of rows) {
      const storage = key === "codex-remote" ? "ssh-devbox" : "local";
      legacy.run(`INSERT INTO sessions (
        session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
        original_title, first_question, started_at, file_mtime_ms, file_size, total_tokens, indexed_at, content_indexed_mtime_ms
      ) VALUES (?, ?, ?, 'local', ?, ?, '/example.jsonl', 'Title', '', 100, 100, 42, ?, 100, 100)`, key, key, source, storage, projectPath, totalTokens);
    }
    await legacy.close();

    const db = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();
    expect(db.all("SELECT session_key, content_indexed_mtime_ms FROM sessions ORDER BY session_key")).toEqual([
      { session_key: "codex-paid", content_indexed_mtime_ms: 100 },
      { session_key: "codex-remote", content_indexed_mtime_ms: 100 },
      { session_key: "codex-zero", content_indexed_mtime_ms: 0 },
    ]);
  });

  it.each(["main v4", "preview v5"])("retries experience card extractions blocked by model setup after $startingVersion", async (startingVersion) => {
    const dbPath = makeTempDbPath();
    const migrations = SQLITE_MIGRATIONS.slice(0, 4);
    if (startingVersion === "preview v5") {
      migrations.push({ version: 5, name: "Refresh OMP images and reconcile preview migration history", statements: [] });
    }
    const legacy = SqliteDatabase.open(dbPath, { migrations });
    openDbs.push(legacy);
    await legacy.initialize();
    const failures = {
      key: "The model call failed: 401: invalid api key",
      offline: "The model call failed: Connection error.: getaddrinfo ENOTFOUND api.deepseek.com",
      reply: "The model reply was not valid JSON.",
    };
    for (const [name, error] of Object.entries(failures)) {
      legacy.run(`INSERT INTO sessions (
        session_key, raw_id, source, environment_id, project_path, file_path, original_title,
        first_question, started_at, file_mtime_ms, file_size, indexed_at
      ) VALUES (?, ?, 'codex-cli', 'local', '', '/example.jsonl', '', '', 100, 100, 42, 100)`, name, name);
      legacy.run(`INSERT INTO memory_extraction_state (session_key, status, attempts, next_retry_at, last_error, updated_at)
        VALUES (?, 'failed', 5, NULL, ?, 100)`, name, error);
    }
    await legacy.close();

    const db = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();
    expect(db.all("SELECT session_key, status, attempts FROM memory_extraction_state ORDER BY session_key")).toEqual([
      { session_key: "key", status: "pending", attempts: 0 },
      { session_key: "offline", status: "pending", attempts: 0 },
      { session_key: "reply", status: "failed", attempts: 5 },
    ]);
  });

  it("upgrades existing SSH and WSL environments with defaults and persists edited collection limits across reopen", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.slice(0, 2) });
    openDbs.push(legacy);
    await legacy.initialize();
    for (const kind of ["ssh", "wsl"]) {
      legacy.run(`INSERT INTO environments (id, kind, label, auth_mode, created_at, updated_at) VALUES (?, ?, ?, 'none', 1, 1)`, kind, kind, kind);
    }
    await legacy.close();
    const upgraded = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(upgraded);
    await upgraded.initialize();
    const environments = new SqliteEnvironmentRepository(upgraded);
    for (const id of ["ssh", "wsl"]) {
      expect(await environments.getEnvironment(id)).toMatchObject({ collectionTimeoutSeconds: 90, collectionMaxBufferMiB: 128 });
    }
    await environments.upsertEnvironment({ id: "ssh", kind: "ssh", label: "SSH", collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256 });
    await upgraded.close();
    const reopened = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(reopened);
    await reopened.initialize();
    expect(await new SqliteEnvironmentRepository(reopened).getEnvironment("ssh"))
      .toMatchObject({ collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256 });
    expect(() => reopened.run("UPDATE environments SET collection_max_buffer_mib = 257 WHERE id = 'ssh'"))
      .toThrow(/CHECK constraint/i);
  });

  it("supports nested savepoints and serializes concurrent async transactions cleanly", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();

    // Nested savepoint rolls back inner work while preserving outer work
    db.transactionSync((outer) => {
      outer.run("INSERT INTO tags (name) VALUES (?)", "outer-tag");
      expect(() =>
        db.transactionSync((inner) => {
          inner.run("INSERT INTO tags (name) VALUES (?)", "inner-tag");
          throw new Error("boom");
        }),
      ).toThrow("boom");
    });
    expect(db.all<{ name: string }>("SELECT name FROM tags")).toEqual([{ name: "outer-tag" }]);

    // 25 concurrent async transactions on one instance serialize with zero transaction-nesting errors
    await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        db.transaction(async (tx) => {
          await Promise.resolve();
          tx.run("INSERT INTO tags (name) VALUES (?)", `async-tag-${index}`);
        }),
      ),
    );
    expect(db.get<{ count: number }>("SELECT count(*) AS count FROM tags")?.count).toBe(26);
  });

  it("handles concurrent multi-connection WAL writes and reads without SQLITE_BUSY", async () => {
    const dbPath = makeTempDbPath();
    const primary = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(primary);
    await primary.initialize();

    const writers = [
      primary,
      SqliteDatabase.open(dbPath),
      SqliteDatabase.open(dbPath),
      SqliteDatabase.open(dbPath),
    ];
    for (const writer of writers.slice(1)) openDbs.push(writer);

    await Promise.all(
      writers.flatMap((conn, writerIndex) =>
        Array.from({ length: 20 }, (_, i) =>
          conn.transaction(async (tx) => {
            tx.run("INSERT INTO tags (name) VALUES (?)", `w${writerIndex}-t${i}`);
            const current = tx.get<{ count: number }>("SELECT count(*) AS count FROM tags");
            expect(Number(current?.count ?? 0)).toBeGreaterThan(0);
          }),
        ),
      ),
    );

    expect(primary.get<{ count: number }>("SELECT count(*) AS count FROM tags")?.count).toBe(80);
  });

  it("handles real multi-thread WAL concurrent writes across Worker threads without SQLITE_BUSY", async () => {
    const dbPath = makeTempDbPath("multi-thread.sqlite");
    const primary = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(primary);
    await primary.initialize();

    const workerScript = `
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(workerData.dbPath, { timeout: 10000 });
      db.exec("PRAGMA busy_timeout = 10000");
      db.exec("PRAGMA foreign_keys = ON");
      const stmt = db.prepare("INSERT INTO tags (name) VALUES (?)");
      for (let i = 0; i < workerData.count; i += 1) {
        db.exec("BEGIN IMMEDIATE");
        try {
          stmt.run(\`mt-\${workerData.workerId}-\${i}\`);
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      }
      db.close();
      parentPort.postMessage("ok");
    `;

    const runWorker = (workerId: number, count: number) =>
      new Promise<void>((resolve, reject) => {
        const worker = new Worker(workerScript, {
          eval: true,
          workerData: { dbPath, workerId, count },
        });
        worker.once("message", () => resolve());
        worker.once("error", reject);
        worker.once("exit", (code) => {
          if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
        });
      });

    // Run 3 real OS worker threads writing 50 rows each concurrently alongside main-thread reads/writes.
    await Promise.all([
      runWorker(1, 50),
      runWorker(2, 50),
      runWorker(3, 50),
      (async () => {
        for (let i = 0; i < 20; i += 1) {
          primary.transactionSync((tx) => {
            tx.run("INSERT INTO tags (name) VALUES (?)", `main-${i}`);
          });
          await new Promise((r) => setTimeout(r, 1));
        }
      })(),
    ]);

    expect(primary.get<{ count: number }>("SELECT count(*) AS count FROM tags")?.count).toBe(170);
  });

  it("keeps FTS5 trigram indexes synchronized across INSERT/UPDATE/DELETE and deletes orphan memory cards", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();

    db.run(
      `INSERT INTO sessions (
        session_key, raw_id, source, environment_id, project_path, file_path,
        original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at
      ) VALUES (?, ?, 'codex-cli', 'local', '/repo/app', '/tmp/s1.jsonl', ?, ?, 1000, 1, 10, 1000)`,
      "local:s1",
      "raw-1",
      "Fix useMcpRegistry 中文排查",
      "Why does ECONNREFUSED happen?",
    );
    db.run(
      `INSERT INTO sessions (
        session_key, raw_id, source, environment_id, project_path, file_path,
        original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at
      ) VALUES (?, ?, 'codex-cli', 'local', '/repo/app', '/tmp/s2.jsonl', 'Second', 'Q2', 2000, 1, 10, 2000)`,
      "local:s2",
      "raw-2",
    );
    db.run(
      `INSERT INTO session_turns (
        id, session_key, turn_index, search_text, derivation_version
      ) VALUES ('turn-1', 'local:s1', 0, 'Stack trace: ECONNREFUSED on 127.0.0.1 中文日志', 1)`,
    );

    // FTS5 trigram substring matches (English code identifier + Chinese)
    expect(
      db.all<{ session_key: string }>(
        `SELECT s.session_key FROM sessions_fts f JOIN sessions s ON s.rowid = f.rowid
         WHERE sessions_fts MATCH '"McpReg"'`,
      ),
    ).toEqual([{ session_key: "local:s1" }]);
    expect(
      db.all<{ id: string }>(
        `SELECT t.id FROM session_turns_fts f JOIN session_turns t ON t.rowid = f.rowid
         WHERE session_turns_fts MATCH '"中文日"'`,
      ),
    ).toEqual([{ id: "turn-1" }]);

    // Update triggers update FTS5
    db.run("UPDATE sessions SET custom_title = 'Renamed OAuth 授权' WHERE session_key = 'local:s1'");
    expect(
      db.all<{ session_key: string }>(
        `SELECT s.session_key FROM sessions_fts f JOIN sessions s ON s.rowid = f.rowid
         WHERE sessions_fts MATCH '"OAuth"'`,
      ),
    ).toEqual([{ session_key: "local:s1" }]);

    // Memory cards + orphan deletion trigger
    db.run(
      `INSERT INTO memory_cards (
        id, project_path, kind, problem, solution, search_text, created_at, updated_at
      ) VALUES
        ('card-orphan', '/repo/app', 'experience', 'P1', 'S1', 'SQLITE_BUSY 解决经验', 1000, 1000),
        ('card-shared', '/repo/app', 'decision', 'P2', 'S2', 'WAL 模式决策', 1000, 1000)`,
    );
    db.run(
      `INSERT INTO memory_card_sources (card_id, session_key, first_turn_index, last_turn_index, created_at)
       VALUES
         ('card-orphan', 'local:s1', 0, 1, 1000),
         ('card-shared', 'local:s1', 0, 1, 1000),
         ('card-shared', 'local:s2', 0, 0, 1000)`,
    );
    expect(
      db.all<{ id: string }>(
        `SELECT c.id FROM memory_cards_fts f JOIN memory_cards c ON c.rowid = f.rowid
         WHERE memory_cards_fts MATCH '"SQLITE_BUSY"'`,
      ),
    ).toEqual([{ id: "card-orphan" }]);

    // Deleting session local:s1 cascades to memory_card_sources -> deletes card-orphan, keeps card-shared!
    db.run("DELETE FROM sessions WHERE session_key = 'local:s1'");
    expect(db.all<{ id: string }>("SELECT id FROM memory_cards")).toEqual([{ id: "card-shared" }]);

    // Verify FTS5 integrity after inserts, updates, and cascade deletes
    db.exec("INSERT INTO sessions_fts(sessions_fts) VALUES ('integrity-check')");
    db.exec("INSERT INTO session_turns_fts(session_turns_fts) VALUES ('integrity-check')");
    db.exec("INSERT INTO memory_cards_fts(memory_cards_fts) VALUES ('integrity-check')");
  });

  it("creates session family, collaboration span, and context indexes used by query plans", async () => {
    const db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    openDbs.push(db);
    await db.initialize();

    const planText = (sql: string, ...params: (string | number)[]) =>
      db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((row) => row.detail).join("\n");

    expect(planText(
      `SELECT session_key FROM local_sessions WHERE environment_id = ? AND source = ? AND parent_session_id = ? AND hidden = 0`,
      "local",
      "deepseek-cli",
      "parent-1",
    )).toContain("sessions_family_parent_idx");
    expect(planText(
      `SELECT session_key FROM local_sessions WHERE environment_id = ? AND raw_id = ?`,
      "local",
      "raw-1",
    )).toContain("sessions_family_raw_idx");
    expect(planText(
      `SELECT count(*) FROM trace_spans WHERE turn_id = ? AND kind = 'tool'`,
      "turn-1",
    )).toContain("trace_spans_turn_kind_idx");
    expect(planText(
      `SELECT 1 FROM trace_spans WHERE turn_id = ? AND kind = 'event' AND json_extract(attributes, '$.collaboration') IS NOT NULL AND json_extract(attributes, '$.eventType') = 'codex.collaboration.message'`,
      "turn-1",
    )).toContain("trace_spans_collab_idx");
    expect(planText(
      `SELECT occurred_at FROM token_events WHERE session_key = ? ORDER BY occurred_at, dedupe_key`,
      "deepseek:s1",
    )).toContain("token_events_session_time_idx");
    expect(planText(
      `SELECT max(coalesce(ended_at, started_at)) FROM session_turns WHERE session_key = ?`,
      "deepseek:s1",
    )).toContain("session_turns_activity_idx");
    expect(planText(
      `SELECT total_tokens, error_count, started_at, ended_at FROM session_turns WHERE synthetic = 0`,
    )).toContain("COVERING INDEX session_turns_baseline_idx");
    expect(planText(
      `SELECT 1 FROM session_turns WHERE session_key = ? AND derivation_version < ?`,
      "deepseek:s1",
      "2",
    )).toContain("COVERING INDEX session_turns_derivation_idx");
    expect(planText(
      `SELECT 1 FROM runtime_session_bindings WHERE environment_id = ? AND runtime_session_id = ?`,
      "local",
      "raw-1",
    )).toContain("COVERING INDEX runtime_session_bindings_lookup_idx");
    expect(planText(
      `SELECT session_key FROM local_sessions WHERE file_path = ?`,
      "/tmp/session.jsonl",
    )).toContain("sessions_file_path_idx");
    expect(planText(
      `SELECT session_key FROM local_sessions WHERE raw_id = ? ORDER BY file_mtime_ms DESC LIMIT 1`,
      "raw-1",
    )).toContain("sessions_raw_id_idx");
    expect(planText(
      `SELECT sessions.session_key
       FROM local_sessions sessions
       JOIN environments ON environments.id = sessions.environment_id
       WHERE likely(sessions.hidden = 0)
         AND sessions.file_mtime_ms >= ?
         AND sessions.source <> 'codewiz-cli'
         AND (sessions.ai_summary IS NULL OR sessions.file_mtime_ms > coalesce(sessions.ai_summary_basis, 0))
       ORDER BY sessions.file_mtime_ms DESC
       LIMIT ?`,
      1_000,
      25,
    )).toContain("sessions_mtime_idx");
  });

  it("backfills only local token-bearing sessions once when adding model and estimated cost columns", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.slice(0, 9) });
    openDbs.push(legacy);
    await legacy.initialize();
    legacy.run(
      `INSERT INTO environments (id, kind, label, auth_mode, created_at, updated_at)
       VALUES ('ssh:box', 'ssh', 'Box', 'none', 1, 1)`,
    );
    const insertSession = `INSERT INTO sessions (
      session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
      original_title, first_question, started_at, file_mtime_ms, file_size, total_tokens,
      indexed_at, content_indexed_mtime_ms
    ) VALUES (?, ?, 'claude-cli', ?, ?, '', '/example.jsonl', 'Kept', '', 100, 100, 42, ?, 100, 100)`;
    legacy.run(insertSession, "claude:priced", "priced", "local", "local", 12_000);
    legacy.run(insertSession, "claude:empty", "empty", "local", "local", 0);
    legacy.run(insertSession, "ssh:claude:remote", "remote", "ssh:box", "ssh:box", 8_000);
    await legacy.close();

    const upgraded = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(upgraded);
    await upgraded.initialize();
    expect(upgraded.all(
      `SELECT session_key, content_indexed_mtime_ms, estimated_cost_usd
       FROM local_sessions ORDER BY session_key`,
    )).toEqual([
      { session_key: "claude:empty", content_indexed_mtime_ms: 100, estimated_cost_usd: null },
      { session_key: "claude:priced", content_indexed_mtime_ms: 0, estimated_cost_usd: null },
      { session_key: "ssh:claude:remote", content_indexed_mtime_ms: 100, estimated_cost_usd: null },
    ]);
  });

  it("returns local StepCode rows to native sources for re-reading and keeps other and team rows", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.filter(({ version }) => version < 16) });
    openDbs.push(legacy);
    await legacy.initialize();
    legacy.run(
      `INSERT INTO team_session_snapshots (cache_key, repository, asset_id, digest, metadata, source)
       VALUES ('team-cache', 'team/repo', 1, 'digest', '{}', 'stepcode-claude')`,
    );
    const insertSession = `INSERT INTO sessions (
      session_key, raw_id, source, environment_id, project_path, file_path, original_title,
      first_question, started_at, file_mtime_ms, file_size, indexed_at, content_indexed_mtime_ms, team_snapshot_key
    ) VALUES (?, 'example', ?, 'local', '', '/example.jsonl', 'Kept', '', 100, 100, 42, 100, 100, ?)`;
    legacy.run(insertSession, "stepcode-claude:example", "stepcode-claude", null);
    legacy.run(insertSession, "stepcode:example", "stepcode-codex", null);
    legacy.run(insertSession, "claude:example", "claude-cli", null);
    legacy.run(insertSession, "team:example", "stepcode-claude", "team-cache");
    await legacy.close();

    const upgraded = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(upgraded);
    await upgraded.initialize();
    expect(upgraded.all(
      "SELECT session_key, source, content_indexed_mtime_ms FROM sessions ORDER BY session_key",
    )).toEqual([
      { session_key: "claude:example", source: "claude-cli", content_indexed_mtime_ms: 100 },
      { session_key: "stepcode-claude:example", source: "claude-cli", content_indexed_mtime_ms: 0 },
      { session_key: "stepcode:example", source: "codex-cli", content_indexed_mtime_ms: 0 },
      { session_key: "team:example", source: "stepcode-claude", content_indexed_mtime_ms: 100 },
    ]);
  });

  it("backfills and maintains precomputed session activity and turn summary columns across v19 upgrade", async () => {
    const dbPath = makeTempDbPath();
    const legacy = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS.slice(0, 18) });
    openDbs.push(legacy);
    await legacy.initialize();
    legacy.run(
      `INSERT INTO sessions (
        session_key, raw_id, source, environment_id, project_path, file_path,
        original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at, content_indexed_mtime_ms
      ) VALUES ('codex:s1', 's1', 'codex-cli', 'local', '/repo', '/s1.jsonl', 'Title', 'Q', 1000, 1500, 42, 1600, 1500)`,
    );
    legacy.run(
      `INSERT INTO session_turns (
        id, session_key, turn_index, status, started_at, ended_at,
        user_text, assistant_text, tool_text, search_text, derivation_version
      ) VALUES ('t1', 'codex:s1', 0, 'completed', 2000, 2500, 'u', 'a', '', 'u a', 7)`,
    );
    legacy.run(
      `INSERT INTO turn_messages (turn_id, message_index, role, content)
       VALUES ('t1', 0, 'user', 'u'), ('t1', 1, 'assistant', 'a')`,
    );
    legacy.run(
      `INSERT INTO trace_spans (id, turn_id, span_index, kind, name, status, attributes)
       VALUES
         ('sp1', 't1', 0, 'tool', 'shell', 'completed', '{}'),
         ('sp2', 't1', 1, 'event', 'collab', 'completed', '{"eventType":"codex.collaboration.message","collaboration":{"direction":"incoming","triggerTurn":true,"messageType":"new_task"}}')`,
    );
    await legacy.close();

    const upgraded = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(upgraded);
    await upgraded.initialize();

    expect(upgraded.get("SELECT last_activity_at FROM local_sessions WHERE session_key = 'codex:s1'")).toEqual({
      last_activity_at: 2500,
    });
    expect(upgraded.get(
      "SELECT message_count, span_count, agent_triggered, subagent_execution_start FROM session_turns WHERE id = 't1'",
    )).toEqual({
      message_count: 2,
      span_count: 1,
      agent_triggered: 1,
      subagent_execution_start: 1,
    });

    upgraded.run("DELETE FROM trace_spans WHERE id = 'sp2'");
    upgraded.run("DELETE FROM turn_messages WHERE turn_id = 't1' AND message_index = 1");
    expect(upgraded.get(
      "SELECT message_count, span_count, agent_triggered, subagent_execution_start FROM session_turns WHERE id = 't1'",
    )).toEqual({
      message_count: 1,
      span_count: 1,
      agent_triggered: 0,
      subagent_execution_start: 0,
    });

    upgraded.run("DELETE FROM session_turns WHERE id = 't1'");
    expect(upgraded.get("SELECT last_activity_at FROM local_sessions WHERE session_key = 'codex:s1'")).toEqual({
      last_activity_at: 1500,
    });
  });

  it("reconciles preview v19 databases onto v20 without duplicate column errors and creates missing embeddings/window objects", async () => {
    const dbPath = makeTempDbPath("preview-v19.sqlite");
    const migration19 = SQLITE_MIGRATIONS.find(({ version }) => version === 19)!;
    const previewMigrations = [
      ...SQLITE_MIGRATIONS.slice(0, 15),
      { version: 16, name: "Re-derive Qoder model names from tier ids", statements: [] },
      { version: 17, name: "Drop indexed sessions of the removed StepCode source", statements: [] },
      { version: 18, name: migration19.name, statements: migration19.statements },
      { version: 19, name: "Add covering indexes for workbench model turn health and recent agent observability", statements: [] },
    ];
    const preview = SqliteDatabase.open(dbPath, { migrations: previewMigrations });
    openDbs.push(preview);
    await preview.initialize();
    await preview.close();

    const upgraded = SqliteDatabase.open(dbPath, { migrations: SQLITE_MIGRATIONS });
    openDbs.push(upgraded);
    await upgraded.initialize();

    expect(upgraded.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'question_embeddings'",
    )).toEqual({ name: "question_embeddings" });
    expect(upgraded.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'codex_turn_window_idx'",
    )).toEqual({ name: "codex_turn_window_idx" });
    expect(upgraded.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'session_turns_model_health_idx'",
    )).toEqual({ name: "session_turns_model_health_idx" });
  });
});
