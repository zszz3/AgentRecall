import { describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../../core/platform";
import { createInMemoryStore } from "../../core/sqlite/test-session-store";
import type { SessionEnvironment } from "../../core/types";
import { createSessionIndexingRuntime } from "./session-indexing-runtime";
import { SshCommandService } from "./ssh-command-service";
import type { SshCredentialService } from "./ssh-credential-service";

const watch = vi.hoisted(() => ({ syncEnvironment: null as null | ((environment: SessionEnvironment) => Promise<void>) }));
vi.mock("../../core/remote-watch", () => ({
  RemoteWatchManager: class {
    constructor(options: { syncEnvironment: (environment: SessionEnvironment) => Promise<void> }) { watch.syncEnvironment = options.syncEnvironment; }
    start() {}
    stop() {}
    stopAll() {}
  },
}));

describe("desktop remote collection wiring", () => {
  it("uses persisted collection limits for startup, manual refresh and watcher refresh through the injected SSH service", async () => {
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({
      kind: "ssh", label: "synthetic", host: "test.invalid", authMode: "password",
      collectionTimeoutSeconds: 600, collectionMaxBufferMiB: 256,
    });
    const ssh = new SshCommandService({ getPassword: () => null });
    const run = vi.spyOn(ssh, "run").mockResolvedValue("");
    const runtime = createSessionIndexingRuntime({
      mainDir: ".", isQuitting: () => false, getStore: () => store, getSettings: () => defaultSettings,
      getSessionBackend: () => null, sshCommandService: ssh,
      sshCredentialService: { saveForEnvironment: vi.fn(), deletePassword: vi.fn() } as unknown as SshCredentialService,
      sendIndexStatus: vi.fn(), sendEnvironmentsUpdated: vi.fn(), onIndexCompleted: vi.fn(),
    });
    try {
      const lifecycle = runtime.ensureRemoteEnvironmentLifecycle();
      await lifecycle.startEnabledEnvironments({ includePasswordAuthenticated: true });
      await lifecycle.waitForIdle(environment.id);
      await lifecycle.refreshEnvironment(environment.id);
      await watch.syncEnvironment!(environment);
      expect(run).toHaveBeenCalledTimes(3);
      for (const call of run.mock.calls) {
        expect(call[2]).toMatchObject({ timeout: 600_000, maxBuffer: 256 * 1024 * 1024 });
      }
    } finally {
      runtime.stop();
      await store.close();
      vi.restoreAllMocks();
    }
  });
});
