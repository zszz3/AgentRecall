import { describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OPTIONAL_SESSION_SOURCE_DESCRIPTORS } from "./session-sources";
import type { SessionSearchResult } from "./types";
import { defaultGlobalShortcut, globalShortcutOptions, normalizeGlobalShortcut } from "./shortcuts";
import { defaultTerminalFor, normalizeTerminal, terminalOptionsFor } from "./terminal-options";
import { spawnDetached } from "./platform/shell-quoting";
import {
  OPTIONAL_SOURCES_DEFAULT_ON_VERSION,
  defaultSettings,
  getMigrationResumeProcessSpec,
  openDeepSeekWebInTerminal,
  openMigrationResumeInTerminal,
  openResumeInTerminal,
  getRemoteMigrationCliVersionCommand,
  getResumeCommand,
  getResumeProcessSpec,
  getSafeMigrationResumeCommand,
  inspectMigrationCli,
  mergeAppSettings,
  planStoredSourceSettingsMigration,
  stampExperienceCardsEnabledAt,
  normalizeWslPollingIntervalMs,
  remoteMigrationSettings,
} from "./platform";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});

describe("app settings", () => {
  it("offers Linux terminals and preserves existing shortcut choices", () => {
    expect(terminalOptionsFor("linux")).toEqual(["SystemTerminal", "Konsole", "GnomeTerminal"]);
    expect(normalizeTerminal("iTerm", "linux")).toBe("SystemTerminal");
    expect(defaultTerminalFor("win32")).toBe("PowerShell");
    expect(defaultTerminalFor("darwin")).toBe("Terminal");
    expect(defaultGlobalShortcut("linux")).toBe("Ctrl+Alt+Space");
    expect(globalShortcutOptions("linux").map(option => option.label)).toEqual(["Alt + Space", "Ctrl + Alt + Space", "Disabled"]);
    expect(normalizeGlobalShortcut("Alt+Space", "linux")).toBe("Alt+Space");
    expect(normalizeGlobalShortcut("", "linux")).toBe("");
    expect(normalizeGlobalShortcut("CommandOrControl+Alt+Space", "linux")).toBe("Ctrl+Alt+Space");
  });

  it("tries other Linux terminals only when the default is missing", async () => {
    const missing = Object.assign(new Error("not installed"), { code: "ENOENT" });
    const launch = vi.fn().mockRejectedValueOnce(missing).mockResolvedValue(undefined);
    const deps = { platform: "linux" as const, spawnDetached: launch };
    await openMigrationResumeInTerminal("codex", "test", "", defaultSettings, deps);
    expect(launch.mock.calls.map(([name]) => name)).toEqual(["x-terminal-emulator", "konsole"]);
    launch.mockReset().mockRejectedValue(missing);
    await expect(openMigrationResumeInTerminal("claude", "test", "", { ...defaultSettings, defaultTerminal: "GnomeTerminal" }, deps))
      .rejects.toThrow(/gnome-terminal.*Settings/);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith("gnome-terminal", ["--", "claude", "--resume", "test"], undefined);
    launch.mockClear();
    await expect(openMigrationResumeInTerminal("codex", "test", "", defaultSettings, deps)).rejects.toThrow(/copy the resume command/);
    expect(launch.mock.calls.map(([name]) => name)).toEqual(["x-terminal-emulator", "konsole", "gnome-terminal"]);
    launch.mockReset().mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    await expect(openMigrationResumeInTerminal("codex", "test", "", defaultSettings, deps)).rejects.toThrow("permission denied");
    expect(launch).toHaveBeenCalledTimes(1);
    launch.mockClear();
    await expect(openMigrationResumeInTerminal("claude", "test", path.join(__filename, "missing"), defaultSettings, deps))
      .rejects.toThrow(/directory/);
    expect(launch).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")("falls back when the default terminal disappears after PATH lookup", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "recall-terminal-"));
    const terminal = path.join(root, "x-terminal-emulator");
    const launch = vi.fn(async () => {});
    const missing = Object.assign(new Error("terminal link target disappeared"), { code: "ENOENT" });
    vi.mocked(realpath).mockRejectedValueOnce(missing);
    try {
      writeFileSync(terminal, "", { mode: 0o700 });
      vi.stubEnv("PATH", root);
      await openMigrationResumeInTerminal("codex", "test", "", defaultSettings, { platform: "linux", spawnDetached: launch });
      expect(realpath).toHaveBeenCalledWith(terminal);
      expect(launch).toHaveBeenCalledExactlyOnceWith("konsole", ["-e", "codex", "resume", "test"], undefined);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("opens DeepSeek Web without a working directory when its saved project is missing on Linux", async () => {
    const launch = vi.fn(async () => {});
    const settings = { ...defaultSettings, defaultTerminal: "Konsole" as const };
    await openDeepSeekWebInTerminal(path.join(__filename, "missing"), settings, { platform: "linux", spawnDetached: launch });
    expect(launch).toHaveBeenCalledExactlyOnceWith("konsole", ["-e", settings.deepseekBinary, "--profile", "web"], undefined);
  });

  it.runIf(process.platform !== "win32")("rejects a missing local CLI before opening the terminal and runs an installed CLI in the project", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "recall-terminal-"));
    const cwd = path.join(root, "project 'one'");
    mkdirSync(cwd);
    const bin = path.join(cwd, "bin");
    mkdirSync(bin);
    const cli = path.join(bin, "record cli");
    const recorded = path.join(cwd, "argv");
    const originalPlatform = process.platform;
    try {
      // Simulate a terminal server whose working directory differs from the caller's.
      writeFileSync(path.join(root, "konsole"), '#!/bin/sh\nshift\ncd / && exec "$@"\n', { mode: 0o700 });
      Object.defineProperty(process, "platform", { value: "linux" });
      vi.stubEnv("PATH", `${root}${path.delimiter}bin`);
      const rawId = "one 'two' $three";
      const session = { source: "claude-cli", rawId, displayTitle: "测试\n终端", projectPath: cwd } as SessionSearchResult;
      const settings = { ...defaultSettings, defaultTerminal: "Konsole" as const, claudeBinary: "record cli" };
      await expect(openResumeInTerminal(session, settings)).rejects.toThrow(/Cannot run record cli.*Check the CLI path/);
      writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > argv\n', { mode: 0o700 });
      await openResumeInTerminal(session, settings);
      await vi.waitFor(() => expect(readFileSync(recorded, "utf8")).toBe([cwd, "--resume", rawId, ""].join("\n")));
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("builds agy --resume commands for Antigravity CLI sessions across POSIX and Windows shells", () => {
    const session = {
      source: "antigravity-cli",
      rawId: "b31a44b1-8807-416b-b0ac-c0f3471cb886",
      projectPath: "/repo/my app",
    } as SessionSearchResult;
    expect(getResumeCommand(session, defaultSettings, { platform: "darwin" })).toBe(
      "cd '/repo/my app' && agy --resume b31a44b1-8807-416b-b0ac-c0f3471cb886",
    );
    expect(getResumeCommand(session, defaultSettings, { platform: "darwin", skipPermissions: true })).toBe(
      "cd '/repo/my app' && agy --resume b31a44b1-8807-416b-b0ac-c0f3471cb886 --dangerously-skip-permissions",
    );
    expect(getResumeCommand({ ...session, projectPath: "" }, defaultSettings, { platform: "darwin" })).toBe(
      "agy --resume b31a44b1-8807-416b-b0ac-c0f3471cb886",
    );
    expect(
      getResumeCommand(
        { ...session, projectPath: "C:\\workspace\\repo" },
        { ...defaultSettings, defaultTerminal: "PowerShell" },
        { platform: "win32" },
      ),
    ).toBe("cd 'C:\\workspace\\repo'; agy --resume b31a44b1-8807-416b-b0ac-c0f3471cb886");
  });

  it("inspects agy and passes one quoted handoff prompt to the chosen terminal", async () => {
    const homeDir = path.resolve("test home");
    const dir = path.join(homeDir, ".gemini", "antigravity-cli", "handoffs");
    const prompt = `Read the migrated session handoff file at ${path.join(dir, "session.md")} and continue this conversation. Acknowledge once loaded and wait for my next instruction.`;
    const args = ["--add-dir", dir, "-i", prompt];
    const settings = { ...defaultSettings, antigravityCliBinary: "test-agy" };
    const probe = vi.fn(async () => "agy 1.3.5-preview.1");
    await inspectMigrationCli("antigravity", settings, probe);
    expect(probe).toHaveBeenCalledWith("test-agy", ["--version"]);
    for (const terminal of ["Cmd", "PowerShell", "Terminal", "iTerm", "Warp"] as const) {
      const platform = terminal === "Cmd" || terminal === "PowerShell" ? "win32" : "darwin";
      const snapshot = { ...settings, defaultTerminal: terminal };
      const spec = getMigrationResumeProcessSpec("antigravity", "session", "", snapshot, { platform, homeDir });
      expect(spec.args).toEqual(args);
      const quote = terminal === "Cmd" ? '"' : "'";
      const quoted = `${quote}${prompt}${quote}`;
      expect(spec.displayCommand).toContain(quoted);
      expect(getSafeMigrationResumeCommand("antigravity", "session", "", snapshot, { platform, homeDir })).toContain(quoted);
      const launch = vi.fn(async (_command: string, _args: string[]) => {});
      await openMigrationResumeInTerminal("antigravity", "session", "", snapshot, {
        platform, homeDir, runProcess: launch, spawnDetached: launch, resolveMacApplicationName: async () => "iTerm2",
      });
      const command = launch.mock.calls[0][1].at(-1)!;
      if (terminal === "Cmd") {
        const encoded = command.match(/-EncodedCommand (\S+)/)![1];
        expect(Buffer.from(encoded, "base64").toString("utf16le")).toContain(`--add-dir '${dir}' -i '${prompt}'`);
      } else {
        expect(command).toContain(platform === "darwin" ? quoted.replaceAll("\\", "\\\\") : quoted);
      }
    }
    const spawnDetached = vi.fn(async () => {});
    await openMigrationResumeInTerminal("antigravity", "session", "", { ...settings, defaultTerminal: "Konsole" }, { platform: "linux", homeDir, spawnDetached });
    expect(spawnDetached).toHaveBeenCalledWith("konsole", ["-e", "test-agy", ...args], undefined);
  });

  it("resumes Oh My Pi sessions with omp --resume locally, over SSH and in WSL", () => {
    const rawId = "01a21d51-1646-7278-bbd8-acf55f0ec704";
    const session = { source: "omp-cli", rawId, projectPath: "/repo/my app" } as SessionSearchResult;
    const settings = { ...defaultSettings, ompBinary: "omp-test" };
    expect(getResumeProcessSpec(session, settings, { platform: "darwin" })).toMatchObject({
      command: "omp-test",
      args: ["--resume", rawId],
      cwd: "/repo/my app",
    });
    expect(getResumeCommand(session, settings, { platform: "darwin", skipPermissions: true }))
      .toBe(`cd '/repo/my app' && omp-test --resume ${rawId} --auto-approve`);

    // Remote hosts resolve the stable `omp` name instead of the local binary setting.
    const remote = { ...session, projectPath: "/repo" };
    const ssh = getResumeProcessSpec(remote, settings, { platform: "darwin", sshArgs: ["-tt", "--", "alice@example.com"] });
    expect(ssh.command).toBe("ssh");
    expect(ssh.args.at(-1)).toContain(`cd /repo && omp --resume ${rawId}`);
    expect(ssh.args.join(" ")).not.toContain("omp-test");
    const wsl = getResumeProcessSpec(remote, settings, { platform: "win32", wslDistribution: "Ubuntu" });
    expect(wsl).toMatchObject({ command: "wsl.exe", args: expect.arrayContaining(["--distribution", "Ubuntu"]) });
    expect(wsl.args.at(-1)).toContain(`cd /repo && omp --resume ${rawId}`);

    expect(getMigrationResumeProcessSpec("omp", rawId, "/repo", settings, { platform: "darwin" }))
      .toMatchObject({ command: "omp-test", args: ["--resume", rawId], cwd: "/repo" });
    expect(getSafeMigrationResumeCommand("omp", rawId, "/repo", settings, { platform: "darwin" }))
      .toBe(`cd /repo && omp-test --resume ${rawId}`);
  });

  it("probes omp --version without a minimum version", async () => {
    const settings = { ...defaultSettings, ompBinary: "omp-test" };
    const runner = vi.fn(async () => "omp/19.2.1\n");
    await expect(inspectMigrationCli("omp", settings, runner)).resolves.toBeUndefined();
    expect(runner).toHaveBeenCalledWith("omp-test", ["--version"]);
    await expect(inspectMigrationCli("omp", settings, async () => "19.2.1\n"))
      .rejects.toThrow("Oh My Pi CLI returned an unparseable version for omp from omp-test --version.");
  });

  it("keeps the WSL polling fallback within safe bounds", () => {
    expect(normalizeWslPollingIntervalMs(1)).toBe(5_000);
    expect(normalizeWslPollingIntervalMs(60_001.4)).toBe(60_001);
    expect(normalizeWslPollingIntervalMs(9_000_000)).toBe(3_600_000);
    expect(mergeAppSettings(defaultSettings, { wslPollingIntervalMs: 1 }).wslPollingIntervalMs).toBe(5_000);
  });
  it("keeps NVM as the fallback for migration CLI probes over SSH", () => {
    const command = getRemoteMigrationCliVersionCommand("codex", ["--version"]);
    expect(command).toContain('if [ -s "$HOME/.nvm/nvm.sh" ]');
    expect(command).toContain("codex --version");
  });

  it("gates ZCode migration on the local database instead of a CLI version", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agent-recall-zcode-inspect-"));
    try {
      await expect(inspectMigrationCli("zcode", defaultSettings, undefined, { homeDir: root }))
        .rejects.toThrow(/ZCode database not found/);

      const dbDir = path.join(root, ".zcode", "cli", "db");
      mkdirSync(dbDir, { recursive: true });
      writeFileSync(path.join(dbDir, "db.sqlite"), "");
      await expect(inspectMigrationCli("zcode", defaultSettings, undefined, { homeDir: root }))
        .rejects.toThrow(/ZCode task index not found/);

      const taskIndexDir = path.join(root, ".zcode", "v2");
      mkdirSync(taskIndexDir, { recursive: true });
      writeFileSync(path.join(taskIndexDir, "tasks-index.sqlite"), "");
      await expect(inspectMigrationCli("zcode", defaultSettings, undefined, { homeDir: root })).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("probes bare migration CLI names through the user shell PATH", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agent-recall-migration-cli-"));
    const appBin = path.join(root, "app-bin");
    const userBin = path.join(root, "user-bin");
    const shell = path.join(root, "test-shell");
    const previous = {
      path: process.env.PATH,
      shell: process.env.SHELL,
      userBin: process.env.AGENT_RECALL_TEST_CLI_BIN,
    };
    try {
      mkdirSync(appBin);
      mkdirSync(userBin);
      writeFileSync(path.join(appBin, "claude"), "#!/bin/sh\nexit 9\n");
      writeFileSync(path.join(userBin, "claude"), "#!/bin/sh\nprintf '2.1.233 (Claude Code)\\n'\n");
      // Startup files print unrelated paths around the lookup result.
      writeFileSync(
        shell,
        "#!/bin/sh\nprintf 'Restored session from /Users/example/.zsh_history\\n'\n"
          + "printf '%s/claude\\n' \"$AGENT_RECALL_TEST_CLI_BIN\"\nprintf '/opt/homebrew/bin/node\\n'\n",
      );
      chmodSync(path.join(appBin, "claude"), 0o755);
      chmodSync(path.join(userBin, "claude"), 0o755);
      chmodSync(shell, 0o755);
      process.env.PATH = appBin;
      process.env.SHELL = shell;
      process.env.AGENT_RECALL_TEST_CLI_BIN = userBin;

      await expect(inspectMigrationCli("claude", defaultSettings)).resolves.toBeUndefined();
    } finally {
      if (previous.path === undefined) delete process.env.PATH;
      else process.env.PATH = previous.path;
      if (previous.shell === undefined) delete process.env.SHELL;
      else process.env.SHELL = previous.shell;
      if (previous.userBin === undefined) delete process.env.AGENT_RECALL_TEST_CLI_BIN;
      else process.env.AGENT_RECALL_TEST_CLI_BIN = previous.userBin;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs SSH migration probes and interactive resumes through the user's login shell", () => {
    const probeCommand = getRemoteMigrationCliVersionCommand("codex", ["--version"]);
    expect(probeCommand).toContain('exec "$SHELL" -lic');
    const shellBranch = probeCommand.slice(
      probeCommand.indexOf('exec "$SHELL" -lic'),
      probeCommand.indexOf("; fi;"),
    );
    expect(shellBranch).toContain('. "$HOME/.nvm/nvm.sh"');

    const session = {
      source: "codex-cli",
      rawId: "codex-1",
      projectPath: "/repo",
    } as SessionSearchResult;
    const remoteSettings = {
      ...defaultSettings,
      codexBinary: "/local-only/codex",
      claudeBinary: "/local-only/claude",
    };
    const command = getResumeCommand(session, remoteSettings, {
      platform: "darwin",
      sshArgs: ["-tt", "--", "alice@example.com"],
    });

    expect(command).not.toContain("/local-only/codex");
    expect(command).toContain("ssh -tt -- 'alice@example.com'");
    expect(command).toContain('exec "$SHELL" -lic');
    expect(command).toContain("cd /repo && codex resume codex-1");

    const claudeCommand = getResumeCommand({
      ...session,
      source: "claude-cli",
      rawId: "claude-1",
    }, remoteSettings, {
      platform: "darwin",
      sshArgs: ["-tt", "--", "alice@example.com"],
    });
    expect(claudeCommand).not.toContain("/local-only/claude");
    expect(claudeCommand).toContain("claude --resume claude-1");

    const windowsCommand = getResumeCommand(session, {
      ...remoteSettings,
      defaultTerminal: "Cmd",
    }, {
      platform: "win32",
      sshArgs: ["-tt", "--", "alice@example.com"],
    });
    expect(windowsCommand).toContain('ssh -tt -- "alice@example.com"');
    expect(windowsCommand).toContain('$SHELL');
    expect(windowsCommand).toContain("^&^&");
  });

  it("indexes every optional source by default while accepting an explicit disable", () => {
    const disabled = OPTIONAL_SESSION_SOURCE_DESCRIPTORS
      .map((descriptor) => descriptor.optionalSetting)
      .filter((key) => !defaultSettings[key]);
    expect(disabled).toEqual([]);
    expect(mergeAppSettings(defaultSettings, { includeWorkBuddy: false }).includeWorkBuddy).toBe(false);
  });

  it("enables every optional source once when upgrading legacy persisted settings", () => {
    const legacyStored = {
      includeOpenCode: false,
      includeGeminiCli: false,
      includeQoder: false,
      includeQoderIde: true,
      includeStepcode: true,
      stepcodeBinary: "stepcode",
    };
    const firstMigration = planStoredSourceSettingsMigration(legacyStored);
    expect(firstMigration.deleteKeys).toEqual(["includeStepcode", "stepcodeBinary", "includeQoderIde"]);
    expect(firstMigration.set.optionalSourcesDefaultOnVersion).toBe(OPTIONAL_SOURCES_DEFAULT_ON_VERSION);
    for (const descriptor of OPTIONAL_SESSION_SOURCE_DESCRIPTORS) {
      expect(firstMigration.set[descriptor.optionalSetting]).toBe(true);
    }

    const migratedStored = { ...legacyStored, ...firstMigration.set, includeWorkBuddy: false };
    for (const key of firstMigration.deleteKeys) delete migratedStored[key as keyof typeof migratedStored];

    expect(planStoredSourceSettingsMigration(migratedStored)).toEqual({ set: {}, deleteKeys: [] });
    const normalized = mergeAppSettings(defaultSettings, migratedStored);
    expect(normalized.includeWorkBuddy).toBe(false);
    expect(normalized.includeOpenCode).toBe(true);
    expect("optionalSourcesDefaultOnVersion" in normalized).toBe(false);
  });

  it("keeps Dynamic Island alerts disabled by default while allowing opt-in", () => {
    expect(defaultSettings.islandEnabled).toBe(false);
    expect(mergeAppSettings(defaultSettings, {}).islandEnabled).toBe(false);
    expect(mergeAppSettings(defaultSettings, { islandEnabled: true }).islandEnabled).toBe(true);
  });

  it("starts every summary source on the machine's own config directory", () => {
    expect(defaultSettings.summarySource).toBe("codex");
    expect(defaultSettings.summaryCodexConfigDir).toBe("");
    expect(defaultSettings.summaryClaudeConfigDir).toBe("");
    expect(defaultSettings.summaryCodexModel).toBe("");
    expect(defaultSettings.summaryClaudeModel).toBe("");
  });

  it("keeps the Codex and Claude summary directories independent of each other", () => {
    const merged = mergeAppSettings(defaultSettings, { summaryClaudeConfigDir: "~/alt-claude" });
    expect(merged.summaryClaudeConfigDir).toBe("~/alt-claude");
    // Pointing the Claude source somewhere must not drag the Codex source along with it, or the
    // two sources stop being independent the moment the user switches between them.
    expect(merged.summaryCodexConfigDir).toBe("");
    expect(merged.apiConfig.customConfigDir).toBe(defaultSettings.apiConfig.customConfigDir);
    expect(merged.claudeApiConfig.customConfigDir).toBe(defaultSettings.claudeApiConfig.customConfigDir);
  });

  it("keeps an unrecognized reasoning effort out of the summary request", () => {
    expect(mergeAppSettings(defaultSettings, { summaryReasoningEffort: "high" }).summaryReasoningEffort)
      .toBe("high");
    // "" is the real "let the model decide" choice, so anything unknown has to land there rather
    // than on an arbitrary level the upstream may reject.
    expect(mergeAppSettings(defaultSettings, { summaryReasoningEffort: "" }).summaryReasoningEffort).toBe("");
    expect(
      mergeAppSettings(defaultSettings, { summaryReasoningEffort: "turbo" as never }).summaryReasoningEffort,
    ).toBe("");
  });

  it("seeds the summary effort from the retired memory setting and drops the legacy keys", () => {
    const legacy: Record<string, unknown> = {
      ...defaultSettings,
      openVikingExtractionReasoningEffort: "ultra",
      openVikingMemoryEnabled: true,
    };
    delete legacy.summaryReasoningEffort;

    const merged = mergeAppSettings(legacy as unknown as typeof defaultSettings, {});

    expect(merged.summaryReasoningEffort).toBe("ultra");
    expect(Object.keys(merged).filter((key) => key.startsWith("openViking"))).toEqual([]);
  });

  it("keeps experience cards off by default and stamps the time they are turned on", () => {
    expect(defaultSettings.experienceCardsEnabled).toBe(false);
    const now = new Date("2026-11-12T08:00:00.000Z");
    const enable = (previous: typeof defaultSettings, at: Date) =>
      stampExperienceCardsEnabledAt(previous, mergeAppSettings(previous, { experienceCardsEnabled: true }), at);
    const enabled = enable(defaultSettings, now);
    expect(enabled).toMatchObject({ experienceCardsEnabled: true, experienceCardsEnabledAt: now.toISOString() });
    // Saving again while on must not move the start of extraction forward.
    expect(enable(enabled, new Date("2026-11-13T00:00:00.000Z")).experienceCardsEnabledAt).toBe(now.toISOString());
    const disabled = mergeAppSettings(enabled, { experienceCardsEnabled: false });
    expect(enable(disabled, new Date("2026-11-20T00:00:00.000Z")).experienceCardsEnabledAt).toBe("2026-11-20T00:00:00.000Z");
  });

  it("drops the settings of the removed Eval feature on the next save", () => {
    const legacy = { ...defaultSettings, evalEnabled: true, evalMcpEnabled: true, evalScriptCommandsEnabled: true };

    const merged = mergeAppSettings(legacy, { autoCheckUpdates: false });

    expect(merged.autoCheckUpdates).toBe(false);
    expect(merged).not.toHaveProperty("evalEnabled");
    expect(merged).not.toHaveProperty("evalMcpEnabled");
    expect(merged).not.toHaveProperty("evalScriptCommandsEnabled");
  });

  it("drops the retired quota visibility toggles on the next save", () => {
    const legacy = { ...defaultSettings, hideCodexQuota: true, hideClaudeQuota: true, hideAntigravityQuota: true };

    const merged = mergeAppSettings(legacy, {});

    expect(merged).not.toHaveProperty("hideCodexQuota");
    expect(merged).not.toHaveProperty("hideClaudeQuota");
    expect(merged).not.toHaveProperty("hideAntigravityQuota");
  });

  it("drops the StepCode and separate Qoder IDE settings that older settings files still carry", () => {
    const legacy = { ...defaultSettings, includeStepcode: true, stepcodeBinary: "/opt/stepcode", includeQoderIde: true };

    const merged = mergeAppSettings(legacy, { includeQoder: true });

    expect(merged.includeQoder).toBe(true);
    expect(merged).not.toHaveProperty("includeStepcode");
    expect(merged).not.toHaveProperty("stepcodeBinary");
    expect(merged).not.toHaveProperty("includeQoderIde");
  });

  it("normalizes the AgentRecall model and drops the Runtime channels it replaced", () => {
    const legacy = { ...defaultSettings, skillAiRuntimeId: "api-1", experienceCardsChannelId: "api-1" };

    const merged = mergeAppSettings(legacy, {
      agentModel: { provider: " custom ", model: " qwen3 ", baseUrl: "http://127.0.0.1:11434/v1/", api: "openai-completions" },
    });

    expect(merged.agentModel).toEqual({ provider: "custom", model: "qwen3", baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" });
    expect(merged).not.toHaveProperty("skillAiRuntimeId");
    expect(merged).not.toHaveProperty("experienceCardsChannelId");
    expect(mergeAppSettings(defaultSettings, { agentModel: { api: "gemini" } as never }).agentModel)
      .toEqual({ provider: "", model: "", baseUrl: "", api: "openai-completions" });
  });

  it("trims the summary directories so a stray space is not read as a custom path", () => {
    const merged = mergeAppSettings(defaultSettings, {
      summaryCodexConfigDir: "  ",
      summaryClaudeModel: "  claude-opus-4-8  ",
    });
    expect(merged.summaryCodexConfigDir).toBe("");
    expect(merged.summaryClaudeModel).toBe("claude-opus-4-8");
  });
});

describe("remote migration CLI settings", () => {
  it("uses target PATH names instead of persisted local paths", () => {
    const settings = remoteMigrationSettings({
      ...defaultSettings,
      claudeBinary: "C:\\Program Files\\Claude\\claude.exe",
      codexBinary: "C:\\Program Files\\Codex\\codex.exe",
      codeBuddyBinary: "C:\\CodeBuddy\\codebuddy.exe",
      codeWizBinary: "C:\\CodeWiz\\codewiz.exe",
      cursorBinary: "C:\\Cursor\\cursor-agent.exe",
      tclaudeBinary: "C:\\Tencent\\tclaude.exe",
      tcodexBinary: "C:\\Tencent\\tcodex.exe",
      deepseekBinary: "C:\\DeepSeek\\dsh.exe",
      ompBinary: "C:\\Users\\me\\AppData\\Local\\omp\\omp.exe",
    });
    expect(settings).toMatchObject({
      claudeBinary: "claude", codexBinary: "codex", codeBuddyBinary: "codebuddy",
      codeWizBinary: "codewiz", cursorBinary: "cursor-agent", tclaudeBinary: "tclaude",
      tcodexBinary: "tcodex", deepseekBinary: "dsh", ompBinary: "omp",
    });
  });
});


it("keeps named provider data out of generic settings reads and writes", () => {
  const withLibrary = { ...defaultSettings, providerLibrary: { version: 1, entries: [] } };
  expect(mergeAppSettings(defaultSettings, withLibrary)).not.toHaveProperty("providerLibrary");
  expect(mergeAppSettings(withLibrary, { autoCheckUpdates: false })).not.toHaveProperty("providerLibrary");
});

it("hides background Windows CLI probes while keeping interactive resume terminal launches visible", async () => {
  const { EventEmitter } = await import("node:events");
  const execFileCalls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const spawnCalls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  vi.resetModules();
  vi.doMock("node:child_process", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:child_process")>()),
    execFile: (command: string, args: string[], options: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      execFileCalls.push({ command, args, options });
      cb(null, "C:\\tools\\codex.exe\r\n", "");
    },
    spawn: (command: string, args: string[], options: unknown) => {
      spawnCalls.push({ command, args, options });
      type MockEmitter = InstanceType<typeof EventEmitter>;
      const child = new EventEmitter() as MockEmitter & {
        stdout: MockEmitter & { setEncoding?: (enc: string) => void };
        stderr: MockEmitter & { setEncoding?: (enc: string) => void };
        unref: () => void;
      };
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
      child.unref = () => undefined;
      queueMicrotask(() => {
        if (command === "powershell.exe") {
          child.stdout.emit("data", "codex 0.141.0\n");
          child.emit("close", 0);
        } else {
          child.emit("spawn");
        }
      });
      return child;
    },
  }));

  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const mockedPlatform = await import("./platform");
    await mockedPlatform.inspectMigrationCli("codex", mockedPlatform.defaultSettings);
    await mockedPlatform.openResumeInTerminal(
      {
        source: "codex-cli",
        rawId: "codex-1",
        projectPath: "",
      } as SessionSearchResult,
      mockedPlatform.defaultSettings,
    );

    expect(execFileCalls[0]).toMatchObject({
      command: "where.exe",
      args: ["codex"],
      options: expect.objectContaining({ windowsHide: true }),
    });
    expect(spawnCalls[0]).toMatchObject({
      command: "powershell.exe",
      options: expect.objectContaining({ windowsHide: true }),
    });
    // Console shells cannot be spawned detached (they would get no console), so the visible
    // terminal is created by a hidden PowerShell `Start-Process` launcher.
    expect(spawnCalls).toHaveLength(1);
    const launcher = execFileCalls[1];
    expect(launcher).toMatchObject({ command: "powershell.exe", options: expect.objectContaining({ windowsHide: true }) });
    const script = Buffer.from(launcher.args[launcher.args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
    expect(script).toContain("Start-Process -FilePath 'pwsh.exe'");
    expect(script).toContain("codex resume codex-1");
  } finally {
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }
});

it.runIf(process.platform === "win32")("starts Windows console shells in their own console with arguments intact", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-recall-console-launch-"));
  const output = path.join(dir, "out.txt");
  try {
    // A space-separated command with an apostrophe crosses both the PowerShell and MSVC quoting layers.
    await spawnDetached("cmd.exe", ["/d", "/c", `echo it's launched> ${output}`], dir);
    // The shell runs as an independent process with no completion signal; poll its output file.
    const deadline = Date.now() + 10_000;
    while (!existsSync(output) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readFileSync(output, "utf8").trim()).toBe("it's launched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
