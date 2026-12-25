import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSearchResult } from "../../core/types";
import { SessionCommandService, type SessionCommandServiceDependencies } from "./session-command-service";

const platform = vi.hoisted(() => ({
  openResumeInTerminal: vi.fn(async () => undefined),
  probeDeepSeekWeb: vi.fn(async () => true),
  openDeepSeekWebInTerminal: vi.fn(async () => undefined),
  revealInFileManager: vi.fn(async () => undefined),
  waitForDeepSeekWeb: vi.fn(async () => true),
}));

vi.mock("../../core/platform", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../core/platform")>(),
  ...platform,
}));

const session = {
  sessionKey: "deepseek:s1",
  rawId: "s1",
  source: "deepseek-cli",
  environmentKind: "local",
  environmentId: "local",
  projectPath: "/work",
  filePath: "/work/session.v4.jsonl.zstd",
} as SessionSearchResult;

function createService(desktopRunning: boolean) {
  const dependencies = {
    loadLiveSessions: vi.fn(),
    store: { getSession: vi.fn(async () => session), markResumed: vi.fn(async () => undefined) },
    remoteAccess: { requireSshArgs: vi.fn(async () => undefined) },
    getSettings: vi.fn(() => ({})),
    openDeepSeekWebSession: vi.fn(async () => undefined),
    activateRunningDeepSeekDesktop: vi.fn(async () => desktopRunning),
  };
  const service = new SessionCommandService(dependencies as unknown as SessionCommandServiceDependencies);
  return { service, dependencies };
}

describe("SessionCommandService DeepSeek Harness resume", () => {
  beforeEach(() => vi.clearAllMocks());

  it("brings a running Desktop forward instead of starting the terminal Web server", async () => {
    const { service, dependencies } = createService(true);

    await expect(service.resume("deepseek:s1")).resolves.toEqual({ route: "desktop-app" });

    expect(platform.probeDeepSeekWeb).not.toHaveBeenCalled();
    expect(platform.openDeepSeekWebInTerminal).not.toHaveBeenCalled();
    expect(dependencies.openDeepSeekWebSession).not.toHaveBeenCalled();
    expect(dependencies.store.markResumed).not.toHaveBeenCalled();
  });

  it("opens the session in the terminal Web UI when Desktop is not running", async () => {
    const { service, dependencies } = createService(false);
    platform.probeDeepSeekWeb.mockResolvedValueOnce(false);

    await expect(service.resume("deepseek:s1")).resolves.toEqual({ route: "resume" });

    expect(platform.openDeepSeekWebInTerminal).toHaveBeenCalledWith("/work", {});
    expect(dependencies.openDeepSeekWebSession).toHaveBeenCalledWith("s1");
  });

  it("reveals the session transcript file instead of the project directory and falls back only when the file is gone", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-reveal-"));
    try {
      const projectDir = path.join(tempDir, "game-work");
      const sessionFile = path.join(tempDir, "logs", "transcript_full.jsonl");
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(sessionFile, "{}", "utf8");

      const { service, dependencies } = createService(false);
      dependencies.store.getSession.mockResolvedValue({
        ...session,
        source: "antigravity",
        projectPath: projectDir,
        filePath: sessionFile,
      });

      await expect(service.reveal(session.sessionKey)).resolves.toBe(true);
      expect(platform.revealInFileManager).toHaveBeenLastCalledWith(sessionFile);

      fs.rmSync(sessionFile);
      await expect(service.reveal(session.sessionKey)).resolves.toBe(true);
      expect(platform.revealInFileManager).toHaveBeenLastCalledWith(projectDir);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

it.runIf(process.platform === "linux")("retries a local terminal resume without scanning live processes or marking a failed launch", async () => {
  const { service, dependencies } = createService(false);
  dependencies.store.getSession.mockResolvedValue({ ...session, source: "claude-cli" });
  platform.openResumeInTerminal.mockRejectedValueOnce(new Error("terminal missing"));
  await expect(service.resume(session.sessionKey)).rejects.toThrow("terminal missing");
  expect(dependencies.store.markResumed).not.toHaveBeenCalled();
  await expect(service.resume(session.sessionKey)).resolves.toEqual({ route: "resume" });
  expect(dependencies.store.markResumed).toHaveBeenCalledWith(session.sessionKey);
  expect(dependencies.loadLiveSessions).not.toHaveBeenCalled();
});
