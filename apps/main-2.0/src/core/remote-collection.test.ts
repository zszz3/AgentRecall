import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryStore } from "./sqlite/test-session-store";
import { fetchRemoteSessionFilePayload, fetchRemoteSessionMessagePage, syncRemoteEnvironment, type RemoteSyncOptions } from "./remote-sync";
import type { SessionSearchResult } from "./types";

const processMocks = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: processMocks.execFile,
}));

describe("environment collection execution limits", () => {
  afterEach(() => vi.resetAllMocks());

  it.each(["ssh", "wsl"] as const)("passes custom limits to the %s subprocess only for collection", async (kind) => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({
      kind, label: "test", host: "test.invalid", wslDistribution: "Ubuntu",
      collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256,
    });
    const end = vi.fn();
    processMocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
      callback(null, "", "");
      return { stdin: { end } };
    });
    try {
      await syncRemoteEnvironment(store, environment);
      expect(processMocks.execFile.mock.calls[0]?.[2]).toMatchObject({ timeout: 600_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
      expect(end).toHaveBeenCalled();
      await expect(fetchRemoteSessionFilePayload(environment, { source: "codex-cli", filePath: "/synthetic/session.jsonl" } as SessionSearchResult)).rejects.toThrow(/no payload/);
      expect(processMocks.execFile.mock.calls[1]?.[2]).toMatchObject({ timeout: 90_000, maxBuffer: 128 * 1024 * 1024 });
    } finally {
      await store.close();
    }
  });

  it("forwards limits to the injected SSH executor used by desktop refreshes", async () => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind: "ssh", label: "injected", collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256 });
    const runSsh = vi.fn<NonNullable<RemoteSyncOptions["runSsh"]>>(async () => "");
    try {
      await syncRemoteEnvironment(store, environment, { runSsh });
      expect(runSsh).toHaveBeenCalledWith(environment, expect.any(String), expect.objectContaining({ timeout: 600_000, maxBuffer: 256 * 1024 * 1024 }));
    } finally {
      await store.close();
    }
  });

  it("uses latest persisted limits for remote migration refresh", async () => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind: "ssh", label: "migration", host: "test.invalid", collectionTimeoutSeconds: 90, collectionMaxBufferMiB: 128 });
    const runSsh = vi.fn<NonNullable<RemoteSyncOptions["runSsh"]>>(async (_environment, _command) => "");
    const { createSessionMigrationCoordinator } = await import("../main/services/remote-session-migration");
    const coordinator = createSessionMigrationCoordinator({
      getStore: () => store,
      getSettings: () => ({ migrationCompleteTokenLimit: 64000, compressionConcurrency: 1 } as import("./platform").AppSettings),
      hydrateSettings: async () => ({ migrationCompleteTokenLimit: 64000, compressionConcurrency: 1 } as import("./platform").AppSettings),
      resolveSummaryEndpoint: async () => null,
      buildCodexExecEndpoint: () => { throw new Error("not used"); },
      remoteSessionAccess: {} as never,
      runSshSessionCommand: (env, command, options) => runSsh(env, command, options ?? { timeout: 90_000, maxBuffer: 128 * 1024 * 1024 }),
      runSshWithInput: async () => "",
      enabledRemoteOptionalSources: () => [], tempDir: () => ".",
      onIndexStatusUpdated: vi.fn(), onEnvironmentsUpdated: vi.fn(),
    });
    try {
      const dependencies = await coordinator.createSourceRemoteRestoreDependencies(environment, vi.fn());
      await store.upsertEnvironment({ id: environment.id, kind: "ssh", label: environment.label, collectionTimeoutSeconds: 900, collectionMaxBufferMiB: 256 });
      await dependencies.refreshIndex("claude", "/synthetic/remote-session.jsonl", "synthetic");
      expect(runSsh).toHaveBeenCalledWith(expect.objectContaining({ collectionTimeoutSeconds: 900 }), expect.any(String), expect.objectContaining({ timeout: 900_000, maxBuffer: 256 * 1024 * 1024 }));

    } finally {
      await store.close();
    }
  });

  it("preserves 90s detail-paging limits for WSL despite larger collection limits", async () => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind: "wsl", label: "Ubuntu pages", wslDistribution: "Ubuntu", collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256 });
    processMocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
      callback(null, JSON.stringify({ messages: [{ index: 0, role: "assistant", content: "ok", timestamp: "" }] }), "");
      return { stdin: { end: vi.fn() } };
    });
    try {
      await fetchRemoteSessionMessagePage(environment, { source: "codex-cli", filePath: "/synthetic/session.jsonl" } as SessionSearchResult);
      expect(processMocks.execFile.mock.calls[0]?.[2]).toMatchObject({ timeout: 90_000, maxBuffer: 128 * 1024 * 1024 });
    } finally {
      await store.close();
    }
  });

  it.each([
    ["wsl", { killed: true }, /600s/],
    ["ssh", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, /128 MiB/],
    ["wsl", { code: 1 }, /exit code 1/],
  ] as const)("reports %s collection failure %j without exposing either stream", async (kind, failure, reason) => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind, label: "Failure", host: "test.invalid", wslDistribution: "Ubuntu", collectionTimeoutSeconds: 600 });
    processMocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
      callback(Object.assign(new Error("private-command"), failure), '{"firstQuestion":"private-stdout"', "private-stderr");
      return { stdin: { end: vi.fn() } };
    });
    try {
      const message = await syncRemoteEnvironment(store, environment).then(() => "unexpected success", (error: Error) => error.message);
      expect(message).toMatch(reason);
      expect(message).toContain("payload output is hidden");
      expect(message).not.toMatch(/private-/);
      if ("code" in failure && typeof failure.code === "string") expect(message).not.toContain("timed out");
      expect((await store.getEnvironment(environment.id))?.lastError).toBe(message);
    } finally {
      await store.close();
    }
  });

  it("does not include malformed collector records in parse errors", async () => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind: "ssh", label: "Malformed output" });
    try {
      await expect(syncRemoteEnvironment(store, environment, {
        runSsh: async () => "private-session-output",
      })).rejects.toThrow("Invalid remote payload at line 1: invalid JSON");
      expect((await store.getEnvironment(environment.id))?.lastError).not.toContain("private-session-output");
    } finally {
      await store.close();
    }
  });
});
