import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { request as httpRequest } from "node:http";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSessionBackendHost, type SessionBackend } from "./session-backend-host";
import { AUTO_INDEX_REFRESH_INTERVAL_MS, STORAGE_COMPACTION_IDLE_INTERVAL_MS } from "../core/refresh-policy";
import { defaultSettings } from "../core/platform";
import { SqliteDatabase } from "../core/sqlite/database";
import { SessionStore } from "../core/session-store";
import { createSessionBackend } from "./session-backend-core";
import { LocalSessionIndexService } from "./services/local-session-index-service";
import { openInitializedSqliteDatabase, resolveSqliteDatabasePath } from "./services/sqlite-storage";

const directories: string[] = [];
const hosts: Array<Awaited<ReturnType<typeof startSessionBackendHost>>> = [];

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(overrides: Partial<SessionBackend> = {}) {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), "agentrecall-backend-host-"));
  directories.push(userDataPath);
  const backend: SessionBackend = {
    connectionUrl: "postgresql://synthetic-secret@localhost/test",
    refresh: vi.fn(async () => backend.status()),
    status: () => ({ running: false, indexed: 1, skipped: 0, total: 1, lastIndexedAt: null, error: null }),
    search: vi.fn(async (input) => ({ input })),
    get: vi.fn(async () => ({ session: "synthetic" })),
    readKnowledge: vi.fn(async (action, input) => ({ action, input })),
    compact: vi.fn(async () => "done" as const),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
  return {
    backend,
    options: { userDataPath, packagePath: "/synthetic/package", appVersion: "0.0.0-test", createBackend: vi.fn(async () => backend) },
  };
}

async function start(options: Parameters<typeof startSessionBackendHost>[0]) {
  const host = await startSessionBackendHost(options);
  hosts.push(host);
  const discovery = JSON.parse(await fs.readFile(path.join(options.userDataPath, "session-backend.json"), "utf8")) as { token: string };
  return {
    ...host,
    token: discovery.token,
    call(operation: string, input: unknown = {}, extra: { token?: string; method?: string; raw?: string } = {}) {
      return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const request = httpRequest({
          host: "127.0.0.1", port: host.port, path: `/session/${operation}`,
          method: extra.method ?? "POST",
          headers: { authorization: `Bearer ${extra.token ?? discovery.token}`, "content-type": "application/json" },
        }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
            catch (error) { reject(error); }
          });
        });
        request.on("error", reject);
        request.end(extra.raw ?? JSON.stringify(input));
      });
    },
  };
}

describe("session backend host", () => {
  it.each(["no such module: fts5", "no such tokenizer: trigram", "disk I/O error"])("handles SQLite startup failure: %s", async message => {
    const { options: { userDataPath } } = await fixture();
    const probe = vi.spyOn(SqliteDatabase.prototype, "exec").mockImplementationOnce(() => { throw new Error(message); });
    const startup = createSessionBackend({ userDataPath, homeDir: userDataPath, workerPath: "unused" });
    await expect(startup).rejects.toThrow(message === "disk I/O error" ? message : /Node.js.*FTS5.*trigram/);
    expect(probe).toHaveBeenCalledWith(expect.stringMatching(/temp\..*fts5.*trigram/i));
  });

  it("serves healthy sessions with a safe warning after partial indexing and fails closed on fatal errors", async () => {
    const { options } = await fixture();
    const { userDataPath } = options;
    const database = await openInitializedSqliteDatabase(resolveSqliteDatabasePath(userDataPath));
    const store = new SessionStore(database, Promise.resolve());
    const sessionKey = "codex-cli:healthy";
    try {
      await store.upsertIndexedSession({
        sessionKey, rawId: "healthy", source: "codex-cli", projectPath: "/repo", filePath: "/fixture/healthy.jsonl",
        originalTitle: "Release checklist", firstQuestion: "Release checklist", timestamp: 1000,
        fileMtimeMs: 1, fileSize: 1, prUrl: null, prNumber: null,
      }, [{ role: "user", content: "Release checklist", timestamp: "2026-01-01T00:00:00Z", index: 0 }]);
    } finally {
      await store.close();
    }

    const ok = { running: false, indexed: 0, skipped: 2, total: 2, lastIndexedAt: 1000, error: null };
    const partial = { ...ok, failedSessions: 1, error: "Diagnostic log: /private/fixture.log" };
    const run = vi.spyOn(LocalSessionIndexService.prototype, "run").mockResolvedValue(partial);
    const host = await start({ ...options, createBackend: () => createSessionBackend({
      userDataPath, homeDir: userDataPath, workerPath: path.join(userDataPath, "unused.js"),
    }) });
    const search = () => host.call("search", { query: "checklist" });
    const result = await search();
    expect(result).toMatchObject({ status: 200, body: { sessions: [{ sessionKey }], warning: expect.stringContaining("1") } });
    expect(result.body).not.toHaveProperty("indexVersion");
    expect(JSON.stringify(result.body)).not.toContain("/private/");
    expect((await host.call("status")).body.indexStatus).toMatchObject(partial);
    expect(await host.call("get", { sessionKey })).toMatchObject({ status: 200, body: { sessionKey, warning: result.body.warning } });

    run.mockResolvedValueOnce(ok);
    await host.call("refresh");
    const healthy = await search();
    expect(healthy).toMatchObject({ status: 200, body: { sessions: [{ sessionKey }] } });
    expect(healthy.body).not.toHaveProperty("warning");

    run.mockResolvedValueOnce({ ...partial, total: 1, skipped: 1 });
    expect((await host.call("search", { query: "absent" })).status).toBe(500);
    run.mockResolvedValueOnce({ ...ok, error: "Unknown index failure" });
    expect((await search()).status).toBe(500);
    run.mockRejectedValueOnce(new Error("Worker unavailable"));
    expect((await search()).status).toBe(500);
    run.mockClear();
    await host.call("get", { sessionKey, indexVersion: healthy.body.indexVersion });
    expect(run).toHaveBeenCalledOnce();
  });

  it("answers hits before refreshing and waits whenever the index cannot be trusted", async () => {
    const { options } = await fixture();
    const { userDataPath } = options;
    const database = await openInitializedSqliteDatabase(resolveSqliteDatabasePath(userDataPath));
    const store = new SessionStore(database, Promise.resolve());
    const add = (rawId: string) => store.upsertIndexedSession({
      sessionKey: `codex-cli:${rawId}`, rawId, source: "codex-cli", projectPath: "/repo", filePath: `/fixture/${rawId}.jsonl`,
      originalTitle: rawId, firstQuestion: rawId, timestamp: 1000, fileMtimeMs: 1, fileSize: 1, prUrl: null, prNumber: null,
    }, [{ role: "user", content: rawId, timestamp: "2026-01-01T00:00:00Z", index: 0 }]);
    const ok = { running: false, indexed: 0, skipped: 1, total: 1, lastIndexedAt: 1000, error: null };
    const run = vi.spyOn(LocalSessionIndexService.prototype, "run").mockResolvedValue(ok);
    const slow = () => {
      const gate = deferred<typeof ok>();
      run.mockImplementationOnce(() => gate.promise);
      return gate;
    };
    const settled = (promise: Promise<unknown>) => Promise.race([
      promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 700)),
    ]);
    let elapsed = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    try {
      await add("existing");
      const host = await start({ ...options, createBackend: () => createSessionBackend({
        userDataPath, homeDir: userDataPath, workerPath: path.join(userDataPath, "unused.js"),
      }) });
      const search = (query: string) => host.call("search", { query });

      let gate = slow();
      const first = search("existing");
      expect(await settled(first)).toBe(false);
      gate.resolve(ok);
      expect((await first).body).not.toHaveProperty("warning");

      run.mockClear();
      expect((await search("existing")).body.sessions).toHaveLength(1);
      expect(run).not.toHaveBeenCalled();

      elapsed += 6_000;
      gate = slow();
      const early = await search("existing");
      expect(early).toMatchObject({ status: 200, body: { sessions: [{ sessionKey: "codex-cli:existing" }], indexUpdatedAt: expect.any(String) } });
      expect(early.body).not.toHaveProperty("warning");
      await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect((await search("existing")).status).toBe(200);
      expect(run).toHaveBeenCalledOnce();
      const missing = search("arriving");
      expect(await settled(missing)).toBe(false);
      await add("arriving");
      gate.resolve(ok);
      expect((await missing).body).toMatchObject({ sessions: [{ sessionKey: "codex-cli:arriving" }] });

      // A partial match does not prove that no session has every word.
      gate = slow();
      const partial = search("existing later");
      expect(await settled(partial)).toBe(false);
      await add("existing later");
      gate.resolve(ok);
      const { sessions } = (await partial).body as { sessions: Array<{ sessionKey: string; missingTerms?: string[] }> };
      expect(sessions.map(({ sessionKey, missingTerms }) => [sessionKey, missingTerms])).toEqual([["codex-cli:existing later", undefined]]);

      elapsed += 6_000;
      gate = slow();
      expect((await search("existing")).status).toBe(200);
      gate.resolve({ ...ok, error: "Unknown index failure" } as never);
      await vi.waitFor(async () => expect((await host.call("status")).body.indexStatus).toMatchObject({ error: "Unknown index failure" }));
      gate = slow();
      const afterFailure = search("existing");
      expect(await settled(afterFailure)).toBe(false);
      gate.resolve(ok);
      expect((await afterFailure).status).toBe(200);

      await fs.writeFile(path.join(userDataPath, "config.json"), JSON.stringify({ includeDeepSeekCli: !defaultSettings.includeDeepSeekCli }));
      gate = slow();
      const toggled = search("existing");
      expect(await settled(toggled)).toBe(false);
      gate.resolve(ok);
      expect((await toggled).body).not.toHaveProperty("warning");
    } finally {
      await store.close();
    }
  });

  it("reuses only a current local search hit and rechecks permissions, the file and the index", async () => {
    const { options } = await fixture();
    const { userDataPath } = options;
    const filePath = path.join(userDataPath, "fixture.jsonl");
    const sessionKey = "codex-cli:fixture";
    await fs.writeFile(filePath, "test");
    const file = await fs.stat(filePath);
    const database = await openInitializedSqliteDatabase(resolveSqliteDatabasePath(userDataPath));
    const store = new SessionStore(database);
    try {
      await store.upsertIndexedSession({
        sessionKey, rawId: "fixture", source: "codex-cli", projectPath: userDataPath, filePath,
        originalTitle: "fixture", firstQuestion: "fixture", timestamp: 1000,
        fileMtimeMs: file.mtimeMs, fileSize: file.size, prUrl: null, prNumber: null,
      }, [{ role: "user", content: "fixture", timestamp: "2026-01-01T00:00:00Z", index: 0 }]);
      const run = vi.spyOn(LocalSessionIndexService.prototype, "run").mockResolvedValue({
        running: false, indexed: 0, skipped: 1, total: 1, lastIndexedAt: 1000, error: null,
      });
      const host = await start({ ...options, createBackend: () => createSessionBackend({
        userDataPath, homeDir: userDataPath, workerPath: path.join(userDataPath, "unused.js"),
      }) });
      const search = async () => {
        const { body } = await host.call("search", { query: "fixture" });
        expect(body.indexVersion).toEqual(expect.any(String));
        run.mockClear();
        return { sessionKey, indexVersion: body.indexVersion };
      };
      const hit = await search();
      expect(await host.call("get", { ...hit, turnIndex: 0 })).toMatchObject({ status: 200, body: { messages: [{ content: "fixture" }] } });
      const runtime = path.join(userDataPath, "mcp-runtime.json");
      await fs.writeFile(runtime, JSON.stringify({ disabledTools: ["get_session"] }));
      expect((await host.call("get", hit)).status).toBe(403);
      await fs.writeFile(runtime, "{}");
      expect(run).not.toHaveBeenCalled();
      await host.call("get", { sessionKey });
      expect(run).toHaveBeenCalledOnce();

      const old = await search();
      await search();
      await host.call("get", old);
      expect(run).toHaveBeenCalledOnce();
      const expired = await search();
      const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31_000);
      await host.call("get", expired);
      clock.mockRestore();
      expect(run).toHaveBeenCalledOnce();
      const other = await search();
      expect((await host.call("get", { ...other, sessionKey: "other" })).status).toBe(404);
      expect(run).toHaveBeenCalledOnce();
      const edited = await search();
      database.run("update sessions set custom_title = 'renamed' where session_key = ?", sessionKey);
      expect((await host.call("get", edited)).body.title).toBe("renamed");
      expect(run).toHaveBeenCalledOnce();
      const concurrent = await search();
      vi.spyOn(SessionStore.prototype, "getMessages").mockImplementationOnce(async () => {
        await host.call("refresh");
        return [];
      });
      expect((await host.call("get", concurrent)).body.messages).toMatchObject([{ content: "fixture" }]);
      expect(run).toHaveBeenCalledTimes(2);
      const config = path.join(userDataPath, "config.json");
      await fs.writeFile(config, JSON.stringify({ includeDeepSeekCli: true }));
      const toggled = await search();
      await fs.writeFile(config, JSON.stringify({ includeDeepSeekCli: false }));
      await host.call("get", toggled);
      expect(run).toHaveBeenCalledOnce();
      const changed = await search();
      await fs.appendFile(filePath, "updated");
      await host.call("get", changed);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await store.close();
    }
  });

  it("serves Skills and resources without a desktop and honours their switches", async () => {
    const { options: { userDataPath, packagePath, appVersion } } = await fixture();
    vi.stubEnv("AGENTRECALL_HOME", path.join(userDataPath, "workspace"));
    await fs.mkdir(path.join(userDataPath, "skills", "deploy"), { recursive: true });
    await fs.writeFile(path.join(userDataPath, "skills", "deploy", "SKILL.md"), "---\nname: Deploy\ndescription: 部署流程\n---\n先备份再发布。\n");
    const host = await start({ userDataPath, packagePath, appVersion,
      createBackend: () => createSessionBackend({ userDataPath, homeDir: userDataPath, workerPath: "unused" }) });
    expect(await host.call("list-skills")).toEqual({ status: 200, body: [{ managedId: "deploy", name: "Deploy", description: "部署流程" }] });
    expect((await host.call("get-skill", { managedId: "deploy" })).body.markdown).toContain("先备份");
    expect((await host.call("search-resources", { query: "备份" })).body.items).toMatchObject([{ id: "deploy", type: "skill" }]);
    expect((await host.call("get-resource", { id: "deploy", type: "skill" })).body.content).toContain("先备份");

    expect(await host.call("get-skill", { managedId: "missing" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("missing") } });
    expect(await host.call("search-resources", { query: "x", scope: "team" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("teamId") } });
    expect(await host.call("search-resources", { query: "x", unknown: true })).toMatchObject({ status: 400 });

    const disable = (tools: string[]) => fs.writeFile(path.join(userDataPath, "skill-mcp-runtime.json"), JSON.stringify({ disabledTools: tools }));
    await disable(["list_skills"]);
    expect((await host.call("list-skills")).status).toBe(403);
    expect((await host.call("search-resources", { query: "备份" })).status).toBe(403);
    expect((await host.call("get-resource", { id: "deploy", type: "skill" })).status).toBe(200);
    await disable(["get_skill"]);
    expect((await host.call("get-resource", { id: "deploy", type: "skill" })).status).toBe(403);
    await disable([]);
    await fs.writeFile(path.join(userDataPath, "config.json"), JSON.stringify({ skillMcpEnabled: false }));
    expect((await host.call("get-skill", { managedId: "deploy" })).status).toBe(403);
  });

  it("holds one creator lock throughout startup and serving, then releases ownership", async () => {
    const { options, backend } = await fixture();
    const gate = deferred<SessionBackend>();
    const creating = vi.fn(() => gate.promise);
    const first = start({ ...options, createBackend: creating });
    await vi.waitFor(() => expect(creating).toHaveBeenCalledOnce());
    await expect(startSessionBackendHost(options)).rejects.toThrow("already owned");
    expect(options.createBackend).not.toHaveBeenCalled();
    gate.resolve(backend);
    const host = await first;
    await expect(startSessionBackendHost(options)).rejects.toThrow("already owned");
    if (process.platform !== "win32") {
      const stat = await fs.stat(path.join(options.userDataPath, "session-backend.json"));
      expect(stat.mode & 0o777).toBe(0o600);
    }
    expect(host.token).toMatch(/^[a-f0-9]{64}$/);
    await host.stop();
    const replacement = await start(options);
    expect((await replacement.call("status")).status).toBe(200);
  });

  it("reports an unwritable data directory instead of another owner", async () => {
    const { options } = await fixture();
    vi.spyOn(lockfile, "lock").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
    const error = await startSessionBackendHost(options).then(() => null, (reason: Error) => reason);
    expect(error?.message).toContain("EPERM");
    expect(error?.message).toContain(options.userDataPath);
    expect(error?.message).not.toContain("already owned");
    expect(options.createBackend).not.toHaveBeenCalled();
  });

  it("authenticates and bounds HTTP input/output without exposing backend errors", async () => {
    const { options, backend } = await fixture();
    const host = await start(options);
    expect((await host.call("status", {}, { token: "bad" })).status).toBe(401);
    expect((await host.call("status", {}, { method: "GET" })).status).toBe(405);
    expect((await host.call("unknown")).status).toBe(404);
    expect((await host.call("search", {}, { raw: "{" })).status).toBe(400);
    expect((await host.call("search", {}, { raw: JSON.stringify("x".repeat(33 * 1024)) })).status).toBe(413);
    expect(backend.search).not.toHaveBeenCalled();
    expect((await host.call("refresh", { retryFailures: "yes" })).status).toBe(400);
    await host.call("refresh", { retryFailures: true });
    expect(backend.refresh).toHaveBeenCalledWith(true);
    const result = await host.call("search", { query: "synthetic" });
    expect(result).toEqual({ status: 200, body: { input: { query: "synthetic" } } });
    vi.mocked(backend.get).mockResolvedValueOnce({ content: "x".repeat(1024 * 1024) });
    expect((await host.call("get")).status).toBe(413);
    vi.mocked(backend.search).mockRejectedValueOnce(new Error(backend.connectionUrl));
    const error = await host.call("search");
    expect(error.status).toBe(500);
    expect(JSON.stringify(error)).not.toContain("synthetic-secret");
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toContain("synthetic-secret");
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toContain("postgresql://");
  });

  it("leases protect desktop use, renew only existing leases, and release without stopping", async () => {
    const { options, backend } = await fixture();
    const host = await start({ ...options, leaseTimeoutMs: 250 });
    const attached = await host.call("attach");
    expect(attached.body.connectionUrl).toBe(backend.connectionUrl);
    const leaseId = attached.body.leaseId;
    expect((await host.call("attach", { leaseId: "forged" })).status).toBe(409);
    expect((await host.call("release", { leaseId: "forged" })).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect((await host.call("status")).body.desktopClients).toBe(1);
    expect((await host.call("stop")).status).toBe(409);
    expect((await host.call("attach", { leaseId })).body.leaseId).toBe(leaseId);
    expect((await host.call("release", { leaseId })).status).toBe(200);
    expect(backend.close).not.toHaveBeenCalled();
    expect((await host.call("status")).body.desktopClients).toBe(0);
    await host.stop();
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("keeps the backend alive after five idle minutes without any desktop client", async () => {
    const { options, backend } = await fixture();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const host = await start(options);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(backend.close).not.toHaveBeenCalled();
    expect((await host.call("status")).body.desktopClients).toBe(0);
    expect((await host.call("search", { query: "still available" })).status).toBe(200);
    await host.stop();
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("expires an abandoned desktop lease without stopping the endpoint", async () => {
    const { options, backend } = await fixture();
    const host = await start({ ...options, leaseTimeoutMs: 40 });
    await host.call("attach");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await host.call("status")).body.desktopClients).toBe(0);
    expect(backend.close).not.toHaveBeenCalled();
    expect((await host.call("stop")).status).toBe(200);
    await host.closed;
    expect(backend.close).toHaveBeenCalledOnce();
    await expect(host.call("status")).rejects.toThrow();
    await expect(fs.access(path.join(options.userDataPath, "session-backend.json"))).rejects.toThrow();
  });

  it("refreshes without a desktop, recovers from failure, skips overlaps, and drains before stopping", async () => {
    const gate = deferred<ReturnType<SessionBackend["status"]>>();
    const { options, backend } = await fixture({ refresh: vi.fn(() => gate.promise) });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await start(options);
    const leaseId = (await host.call("attach")).body.leaseId;
    await vi.advanceTimersByTimeAsync(AUTO_INDEX_REFRESH_INTERVAL_MS);
    expect(backend.refresh).not.toHaveBeenCalled();
    await host.call("release", { leaseId });
    vi.mocked(backend.refresh).mockRejectedValueOnce(new Error(backend.connectionUrl));
    await vi.advanceTimersByTimeAsync(AUTO_INDEX_REFRESH_INTERVAL_MS);
    expect(backend.refresh).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Background indexing failed"));
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toContain("synthetic-secret");
    await vi.advanceTimersByTimeAsync(AUTO_INDEX_REFRESH_INTERVAL_MS);
    expect(backend.refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(AUTO_INDEX_REFRESH_INTERVAL_MS);
    expect(backend.refresh).toHaveBeenCalledTimes(2);
    expect((await host.call("stop")).status).toBe(409);
    const stopping = host.stop();
    expect(backend.close).not.toHaveBeenCalled();
    gate.resolve(backend.status());
    await stopping;
    await vi.advanceTimersByTimeAsync(AUTO_INDEX_REFRESH_INTERVAL_MS);
    expect(backend.refresh).toHaveBeenCalledTimes(2);
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("packs payloads while idle, reclaims space only without a desktop, then stops checking", async () => {
    const compact = vi.fn<SessionBackend["compact"]>()
      .mockResolvedValueOnce("payloads").mockResolvedValueOnce("space").mockResolvedValueOnce("space").mockResolvedValue("done");
    const { options } = await fixture({ compact });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await start(options);
    const leaseId = (await host.call("attach")).body.leaseId;
    await vi.advanceTimersByTimeAsync(STORAGE_COMPACTION_IDLE_INTERVAL_MS);
    expect(compact.mock.calls).toEqual([[false], [false]]);
    await host.call("release", { leaseId });
    await vi.advanceTimersByTimeAsync(STORAGE_COMPACTION_IDLE_INTERVAL_MS);
    expect(compact.mock.calls.slice(2)).toEqual([[false], [true]]);
    await vi.advanceTimersByTimeAsync(STORAGE_COMPACTION_IDLE_INTERVAL_MS * 3);
    expect(compact).toHaveBeenCalledTimes(4);
  });

  it("holds a desktop attach and refuses to stop until space reclaiming finishes", async () => {
    const gate = deferred<"done">();
    const { options } = await fixture({ compact: vi.fn(async (reclaimSpace: boolean) => reclaimSpace ? gate.promise : "space" as const) });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await start(options);
    await vi.advanceTimersByTimeAsync(STORAGE_COMPACTION_IDLE_INTERVAL_MS);
    expect((await host.call("stop")).status).toBe(409);
    let attached = false;
    const attach = host.call("attach").then((response) => { attached = true; return response; });
    expect((await host.call("search")).status).toBe(200);
    expect(attached).toBe(false);
    gate.resolve("done");
    expect((await attach).status).toBe(200);
  });

  it("reports a failed compaction once and leaves the backend serving", async () => {
    const compact = vi.fn(async () => { throw new Error("disk full"); });
    const { options } = await fixture({ compact });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await start(options);
    await vi.advanceTimersByTimeAsync(STORAGE_COMPACTION_IDLE_INTERVAL_MS * 3);
    expect(compact).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Storage compaction failed: disk full"));
    expect((await host.call("search")).status).toBe(200);
  });

  it("rejects stop during active requests and remains available after they settle", async () => {
    const gate = deferred<unknown>();
    const { options, backend } = await fixture({ search: vi.fn(() => gate.promise) });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const host = await start(options);
    const pending = host.call("search");
    await vi.waitFor(() => expect(backend.search).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(AUTO_INDEX_REFRESH_INTERVAL_MS);
    expect(backend.refresh).not.toHaveBeenCalled();
    expect(backend.close).not.toHaveBeenCalled();
    expect((await host.call("stop")).status).toBe(409);
    gate.resolve({ found: true });
    expect((await pending).body).toEqual({ found: true });
    expect(backend.close).not.toHaveBeenCalled();
    await host.stop();
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("direct stop waits for requests and is idempotent", async () => {
    const gate = deferred<unknown>();
    const { options, backend } = await fixture({ get: vi.fn(() => gate.promise) });
    const host = await start(options);
    const pending = host.call("get");
    await vi.waitFor(() => expect(backend.get).toHaveBeenCalledOnce());
    const first = host.stop();
    expect(host.stop()).toBe(first);
    expect(backend.close).not.toHaveBeenCalled();
    gate.resolve({ found: true });
    expect((await pending).status).toBe(200);
    await first;
    await host.closed;
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("HTTP stop responds before closing and does not deadlock on its own request", async () => {
    const { options, backend } = await fixture();
    const host = await start(options);
    expect(await host.call("stop")).toEqual({ status: 200, body: { stopped: true } });
    await host.closed;
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("startup failure releases the lock and does not remove discovery owned by another token", async () => {
    const { options } = await fixture();
    const discoveryPath = path.join(options.userDataPath, "session-backend.json");
    await fs.writeFile(discoveryPath, JSON.stringify({ token: "other-owner" }));
    await expect(startSessionBackendHost({ ...options, createBackend: async () => { throw new Error("synthetic failure"); } }))
      .rejects.toThrow("synthetic failure");
    expect(JSON.parse(await fs.readFile(discoveryPath, "utf8"))).toEqual({ token: "other-owner" });
    const host = await start(options);
    expect((await host.call("status")).status).toBe(200);
  });

  it("closes a created backend if publishing discovery fails", async () => {
    const { options, backend } = await fixture();
    vi.mocked(backend.close).mockRejectedValueOnce(new Error(`Synthetic close failure: ${backend.connectionUrl}`));
    await fs.mkdir(path.join(options.userDataPath, "session-backend.json"));
    await expect(startSessionBackendHost(options)).rejects.toThrow();
    expect(backend.close).toHaveBeenCalledOnce();
    const diagnostics = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(diagnostics).toContain("Backend close failed");
    expect(diagnostics).toContain("Discovery cleanup failed");
    expect(diagnostics).toContain("Startup cleanup failed");
    expect(diagnostics).not.toContain("synthetic-secret");
    expect(diagnostics).not.toContain("postgresql://");
    await fs.rm(path.join(options.userDataPath, "session-backend.json"), { recursive: true });
    const host = await start(options);
    expect((await host.call("status")).status).toBe(200);
  });

  it("times out an incomplete authenticated body so it cannot hold the backend indefinitely", async () => {
    const { options, backend } = await fixture();
    const host = await start(options);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
    const pending = new Promise<number>((resolve, reject) => {
      const request = httpRequest({
        host: "127.0.0.1", port: host.port, path: "/session/search", method: "POST",
        headers: { authorization: `Bearer ${host.token}`, "content-length": "100" },
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode!));
      });
      request.on("error", reject);
      request.write("{");
    });
    await host.call("status");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toBe(408);
    expect(backend.search).not.toHaveBeenCalled();
    await host.stop();
    vi.useRealTimers();
  });
});
