import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readMcpAppSettings } from "./mcp-settings";
import { defaultSettings } from "./platform";

describe("readMcpAppSettings", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  });

  function createHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-settings-"));
    homes.push(home);
    return home;
  }

  function writeConfig(home: string, directory: string, settings: Record<string, unknown>): void {
    const configDirectory = path.join(home, "Library", "Application Support", directory);
    fs.mkdirSync(configDirectory, { recursive: true });
    fs.writeFileSync(path.join(configDirectory, "config.json"), JSON.stringify(settings));
  }

  it("reads the desktop app's settings and ignores the retired V1 app's config", () => {
    const home = createHome();
    writeConfig(home, "AgentRecall", { claudeBinary: "/opt/v1/claude" });
    writeConfig(home, "agent-recall-v2", { claudeBinary: "/opt/current/claude" });

    expect(readMcpAppSettings({ env: {}, home, platform: "darwin" }).claudeBinary).toBe("/opt/current/claude");
  });

  it("uses defaults instead of the V1 config when the desktop app has not saved settings", () => {
    const home = createHome();
    writeConfig(home, "AgentRecall", { claudeBinary: "/opt/v1/claude" });

    expect(readMcpAppSettings({ env: {}, home, platform: "darwin" }).claudeBinary).toBe(defaultSettings.claudeBinary);
  });
});
