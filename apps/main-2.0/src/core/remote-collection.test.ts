import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryStore } from "./sqlite/test-session-store";
import { fetchRemoteSessionFilePayload, fetchRemoteSessionMessagePage, formatRemoteSyncProcessError, syncRemoteEnvironment, type RemoteSyncOptions } from "./remote-sync";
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
      await store.upsertEnvironment({ id: environment.id, kind: "ssh", label: environment.label, collectionTimeoutSeconds: 900, collectionMaxBufferMiB: 512 });
      await dependencies.refreshIndex("claude", "/synthetic/remote-session.jsonl", "synthetic");
      expect(runSsh).toHaveBeenCalledWith(expect.objectContaining({ collectionTimeoutSeconds: 900 }), expect.any(String), expect.objectContaining({ timeout: 900_000, maxBuffer: 512 * 1024 * 1024 }));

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
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true },
    { killed: true },
    { code: 1 },
  ])("hides WSL collection payloads for process failure %j", async (failure) => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind: "wsl", label: "Ubuntu failure", wslDistribution: "Ubuntu", collectionTimeoutSeconds: 600 });
    processMocks.execFile.mockImplementation((_cmd, _args, _options, callback) => {
      callback(Object.assign(new Error("synthetic process failure"), failure), '{"kind":"codex-session","secret":"private-session"}', "");
      return { stdin: { end: vi.fn() } };
    });
    try {
      const message = await syncRemoteEnvironment(store, environment).then(() => "unexpected success", (error: Error) => error.message);
      expect(message).toContain("payload output is hidden");
      expect(message).not.toContain("private-session");
      if ("killed" in failure && !("code" in failure)) expect(message).toContain("600s");
    } finally {
      await store.close();
    }
  });

  it("distinguishes buffer overflow from timeout and hides payloads in either output stream", () => {
    const options = { timeout: 600_000, maxBuffer: 256 * 1024 * 1024 };
    const payload = '{"kind":"qoder-project","secret":"private-session-content"}';
    const timeout = formatRemoteSyncProcessError({ killed: true }, payload, "", options);
    expect(timeout).toContain("600s");
    expect(timeout).not.toContain("private-session-content");
    const overflow = formatRemoteSyncProcessError({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, "", payload, options);
    expect(overflow).toContain("256 MiB");
    expect(overflow).not.toContain("timed out");
    expect(overflow).not.toContain("private-session-content");
  });
});
