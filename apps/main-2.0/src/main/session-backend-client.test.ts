import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startSessionBackendHost, type SessionBackend } from "./session-backend-host";
import { connectDesktopSessionBackend, requestLocalSessionBackend } from "./session-backend-client";
import { readSessionBackendSettings } from "./session-backend-core";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function directory() {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), "agentrecall-desktop-backend-"));
  cleanups.push(() => fs.rm(value, { recursive: true, force: true }));
  return value;
}
const status = { running: false, indexed: 1, skipped: 0, total: 1, lastIndexedAt: 100, error: null };

describe("desktop session backend lease", () => {
  it.each(["0.1.0", "0.37.0"])("reuses one backend and releases the desktop without interrupting a search (%s)", async (appVersion) => {
    const userDataPath = await directory();
    const packagePath = await directory();
    await fs.mkdir(path.join(packagePath, "bin"));
    await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify({ version: appVersion }));
    // Use the installed client implementation with an isolated package identity,
    // so release-time versioning and the runner's cwd cannot change this fixture.
    const clientPath = fileURLToPath(new URL("../../bin/session-backend-client.cjs", import.meta.url));
    await fs.writeFile(path.join(packagePath, "bin", "session-backend-client.cjs"), `module.exports = require(${JSON.stringify(clientPath)});\n`);
    let finish!: (value: unknown) => void;
    const backend: SessionBackend = {
      connectionUrl: `sqlite:${path.join(userDataPath, "agent-recall.sqlite")}`,
      status: () => status,
      refresh: vi.fn(async () => status), search: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
      get: vi.fn(async () => ({ messages: [] })), readKnowledge: vi.fn(async () => ({})), compact: vi.fn(async () => "done" as const), close: vi.fn(async () => undefined),
    };
    const host = await startSessionBackendHost({ userDataPath, packagePath, appVersion, createBackend: async () => backend });
    cleanups.push(host.stop);
    const options = { userDataPath, packagePath, homeDir: userDataPath };
    const desktop = await connectDesktopSessionBackend({ ...options, onError: (message) => { throw new Error(message); } });
    expect(desktop.connectionUrl).toBe(backend.connectionUrl);
    await expect(desktop.refresh(false, () => undefined)).resolves.toEqual(status);
    const pending = requestLocalSessionBackend("search", { query: "fixture" }, options);
    await vi.waitFor(() => expect(backend.search).toHaveBeenCalledOnce());
    await desktop.stop();
    await desktop.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(backend.close).not.toHaveBeenCalled();
    finish([{ sessionKey: "codex:fixture" }]);
    await expect(pending).resolves.toEqual([{ sessionKey: "codex:fixture" }]);
    expect(backend.close).not.toHaveBeenCalled();
    await host.stop();
    expect(backend.close).toHaveBeenCalledOnce();
  });

  it("recovers refresh completion via /session/status when the long-running HTTP refresh socket times out across sleep/wake", async () => {
    const userDataPath = await directory();
    const packagePath = await directory();
    await fs.mkdir(path.join(packagePath, "bin"));
    await fs.writeFile(path.join(packagePath, "package.json"), JSON.stringify({ version: "2.5.0" }));
    const clientPath = fileURLToPath(new URL("../../bin/session-backend-client.cjs", import.meta.url));
    await fs.writeFile(
      path.join(packagePath, "bin", "session-backend-client.cjs"),
      `module.exports = require(${JSON.stringify(clientPath)});\n`,
    );

    let liveStatus = { running: true, indexed: 10, skipped: 20, total: 100, lastIndexedAt: null as number | null, error: null };
    let resolveBackendRefresh!: (value: typeof liveStatus) => void;
    const backend: SessionBackend = {
      connectionUrl: `sqlite:${path.join(userDataPath, "agent-recall.sqlite")}`,
      status: () => liveStatus,
      refresh: vi.fn(() => new Promise<typeof liveStatus>((resolve) => { resolveBackendRefresh = resolve; })),
      search: vi.fn(async () => []),
      get: vi.fn(async () => ({ messages: [] })),
      readKnowledge: vi.fn(async () => ({})), compact: vi.fn(async () => "done" as const),
      close: vi.fn(async () => undefined),
    };
    const host = await startSessionBackendHost({
      userDataPath,
      packagePath,
      appVersion: "2.5.0",
      createBackend: async () => backend,
    });
    cleanups.push(host.stop);

    const desktop = await connectDesktopSessionBackend({
      userDataPath,
      packagePath,
      homeDir: userDataPath,
      refreshTimeoutMs: 80,
      refreshStallTimeoutMs: 2_000,
      onError: () => undefined,
    });
    cleanups.push(() => desktop.stop());

    const progressUpdates: number[] = [];
    const refreshPromise = desktop.refresh(false, (s) => progressUpdates.push(s.indexed));

    // Let the initial 80ms HTTP `/session/refresh` call time out while indexing is still advancing.
    await new Promise((resolve) => setTimeout(resolve, 150));
    liveStatus = { running: true, indexed: 60, skipped: 20, total: 100, lastIndexedAt: null, error: null };
    await new Promise((resolve) => setTimeout(resolve, 550));
    const finishedStatus = { running: false, indexed: 80, skipped: 20, total: 100, lastIndexedAt: 999, error: null };
    liveStatus = finishedStatus;
    resolveBackendRefresh(finishedStatus);

    await expect(refreshPromise).resolves.toEqual(finishedStatus);
    expect(progressUpdates.length).toBeGreaterThan(0);
  });

  it("reads persisted source/MCP settings and fails closed on malformed configuration", async () => {
    const userDataPath = await directory();
    await fs.writeFile(path.join(userDataPath, "config.json"), JSON.stringify({ includeDeepSeekCli: true, sessionSearchMcpEnabled: false }));
    await expect(readSessionBackendSettings(userDataPath)).resolves.toMatchObject({ includeDeepSeekCli: true, sessionSearchMcpEnabled: false });
    await fs.writeFile(path.join(userDataPath, "config.json"), "{bad");
    await expect(readSessionBackendSettings(userDataPath)).rejects.toThrow();
    await fs.writeFile(path.join(userDataPath, "config.json"), JSON.stringify({ includeDeepSeekCli: "yes" }));
    await expect(readSessionBackendSettings(userDataPath)).rejects.toThrow(/布尔值/);
  });
});
