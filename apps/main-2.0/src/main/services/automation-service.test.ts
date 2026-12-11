import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { AgentHub } from "../../automation/engine/main/hub/agent-hub";
import type { StartMcpBridgeOptions } from "../../automation/engine/main/bridges/mcp-bridge";
import type { SqliteDatabase } from "../../core/sqlite/database";
import type { McpRegistryRepository } from "../../core/storage/repositories";
import { BuiltinSkillMcpServer } from "../../automation/engine/main/mcp-builtin-server";
import { NativeAutomationService, type AutomationServiceOptions } from "./automation-service";

function fixture(optionOverrides: Partial<AutomationServiceOptions> = {}) {
  const calls: string[] = [];
  const hub = {
    loadModelChannels: vi.fn(async () => { calls.push("channels"); }),
    loadPersistedState: vi.fn(async () => { calls.push("database"); }),
    setMcpServers: vi.fn(() => { calls.push("mcp"); }),
    initialize: vi.fn(async () => { calls.push("runtime"); }),
    refreshDiscoverableModelCatalogs: vi.fn(async () => undefined),
    snapshot: vi.fn(() => ({ channels: [] })),
    shutdown: vi.fn(async () => { calls.push("hub-stop"); }),
  } as unknown as AgentHub;
  const registry = {
    list: vi.fn(async () => []),
    close: vi.fn(() => { calls.push("registry-close"); }),
  } as unknown as McpRegistryRepository;
  const database = {
    run: vi.fn(() => ({ changes: 0, lastInsertRowid: 0 })),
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
      homePath: "/home/dev",
      appDataPath: "/app-data",
      ...optionOverrides,
    },
    {
      hub,
      registry,
      startRouter: vi.fn(async () => {
        calls.push("router");
        return { host: "127.0.0.1", port: 1, baseUrl: "http://127.0.0.1:1", stop: async () => { calls.push("router-stop"); } };
      }),
      setRouterBaseUrl: vi.fn(),
      startBridge,
    },
  );
  return { service, calls, hub, registry, startBridge, database };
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

  it("initializes the native engine once in dependency order", async () => {
    const { service, calls, hub, startBridge } = fixture();

    await Promise.all([service.initialize(), service.initialize()]);

    expect(calls).toEqual(["channels", "database", "mcp", "router", "bridge", "runtime"]);
    expect(hub.loadModelChannels).toHaveBeenCalledWith(path.join("/user-data", "runtime-channels.json"));
    expect(hub.loadPersistedState).toHaveBeenCalledWith(expect.any(Object));
    expect(startBridge).toHaveBeenCalledOnce();
    expect(hub.refreshDiscoverableModelCatalogs).not.toHaveBeenCalled();
    await expect(service.requireReady()).resolves.toBeUndefined();
  });

  it("flushes runtime state before bridge and registry shutdown", async () => {
    const { service, calls } = fixture();
    await service.initialize();

    await service.shutdown();
    await service.shutdown();

    expect(calls.slice(-4)).toEqual(["hub-stop", "bridge-stop", "router-stop", "registry-close"]);
    await expect(service.requireReady()).rejects.toThrow(/stopped/i);
  });
});
