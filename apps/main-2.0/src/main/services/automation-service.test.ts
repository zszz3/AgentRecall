import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { StartMcpBridgeOptions } from "../../automation/engine/main/bridges/mcp-bridge";
import type { SqliteDatabase } from "../../core/sqlite/database";
import type { McpRegistryRepository } from "../../core/storage/repositories";
import { BuiltinSkillMcpServer } from "../../automation/engine/main/mcp-builtin-server";
import { NativeAutomationService, type AutomationServiceOptions } from "./automation-service";

function fixture(optionOverrides: Partial<AutomationServiceOptions> = {}) {
  const calls: string[] = [];
  const registry = {
    list: vi.fn(async () => []),
    close: vi.fn(() => { calls.push("registry-close"); }),
  } as unknown as McpRegistryRepository;
  const database = {
    run: vi.fn(() => { calls.push("settle-invocations"); return { changes: 0, lastInsertRowid: 0 }; }),
  } as unknown as SqliteDatabase;
  const startBridge = vi.fn(async (_options: StartMcpBridgeOptions) => {
    calls.push("bridge");
    return {
      host: "127.0.0.1",
      port: 2,
      token: "test-token",
      discoveryPath: "/user-data/automation-mcp-bridge.json",
      stop: async () => { calls.push("bridge-stop"); },
    };
  });
  const service = new NativeAutomationService(
    {
      database,
      userDataPath: "/user-data",
      ...optionOverrides,
    },
    {
      registry,
      startBridge,
    },
  );
  return { service, calls, registry, startBridge, database };
}

describe("NativeAutomationService", () => {
  it("publishes the managed Skill server as a separate project built-in", async () => {
    const skillBuiltin = new BuiltinSkillMcpServer({
      isEnabled: () => true,
      setEnabled: async (next) => next,
      launchConfig: () => ({
        id: "agent-recall-skills",
        name: "AgentRecall Skills",
        command: "node",
        args: ["/bin/agent-recall-skill-mcp.mjs"],
      }),
      readRuntime: () => undefined,
      writeRuntime: () => undefined,
    });
    const { service } = fixture({ builtinSkills: skillBuiltin });

    expect((await service.mcp.list()).map((server) => server.id)).toEqual([
      "agent-recall-skills",
    ]);
  });

  it("settles historical invocations and starts the bridge once", async () => {
    const { service, calls, startBridge } = fixture();

    await Promise.all([service.initialize(), service.initialize()]);

    expect(calls).toEqual(["settle-invocations", "bridge"]);
    expect(startBridge).toHaveBeenCalledOnce();
    expect(startBridge.mock.calls[0]![0].discoveryPath).toBe(path.join("/user-data", "automation-mcp-bridge.json"));
    await expect(service.requireReady()).resolves.toBeUndefined();
  });

  it("stops the bridge before closing the registry", async () => {
    const { service, calls } = fixture();
    await service.initialize();

    await service.shutdown();
    await service.shutdown();

    expect(calls.slice(-2)).toEqual(["bridge-stop", "registry-close"]);
    await expect(service.requireReady()).rejects.toThrow(/stopped/i);
  });
});
