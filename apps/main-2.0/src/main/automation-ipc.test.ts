import { describe, expect, it, vi } from "vitest";
import { AUTOMATION_CHANNELS } from "../shared/ipc/automation";
import type { McpServerDefinition, McpToolDefinition } from "../automation/engine/shared/mcp/types";
import type { NativeAutomationService } from "./services/automation-service";
import { McpAutomationModule } from "./services/mcp-automation-module";
import { registerAutomationIpc } from "./ipc/automation";

type FakeBuiltin = {
  isBuiltinId: (id: string) => boolean;
  resolve: () => Promise<McpServerDefinition>;
  saveDraft: (server: McpServerDefinition) => Promise<McpServerDefinition>;
  recordTest: (server: McpServerDefinition, tools: McpToolDefinition[], error?: string) => Promise<McpServerDefinition>;
  testEnv: () => Record<string, string>;
};

function setup(builtins?: FakeBuiltin[]) {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const send = vi.fn();
  const ipc = {
    handle: vi.fn((channel: string, handler: (...args: any[]) => unknown) => handlers.set(channel, handler)),
  };
  const hub = {
    updateConfiguredAgents: vi.fn((value) => ({ configuredAgents: value })),
    setMcpServers: vi.fn(),
    flushPersistence: vi.fn(async () => undefined),
    listConfiguredAgents: vi.fn(() => [{
      id: "agent-1", name: "Agent", description: "", runtimeAgentId: "codex", channelId: "codex-openai",
      modelId: "default", tags: [], mcpBindings: [{ serverId: "docs", toolAllowlist: [] }], createdAt: 1, updatedAt: 1,
    }]),
  };
  const registry = {
    upsert: vi.fn(async (value) => value),
    list: vi.fn(async (): Promise<McpServerDefinition[]> => []),
    recordTest: vi.fn(),
    delete: vi.fn(async () => true),
  };
  const mcpClients = {
    snapshot: vi.fn(() => ({ clients: [] })),
    setEnabled: vi.fn(() => ({ clients: [] })),
  };
  const discoverTools = vi.fn(async () => []);
  const mcp = new McpAutomationModule({
    registry: registry as never,
    runtime: hub as never,
    builtins: (builtins ?? []) as never,
    discoverTools,
    clients: mcpClients,
  });
  const service = {
    requireReady: vi.fn(async () => undefined),
    mcp,
  } as unknown as NativeAutomationService;
  const dispose = registerAutomationIpc({ ipc: ipc as never, service, send });
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)?.({}, ...args);
  return { handlers, invoke, hub, registry, service, discoverTools, mcpClients, send, dispose };
}

describe("registerAutomationIpc", () => {
  it("registers only AgentRecall-prefixed MCP channels", () => {
    const { handlers } = setup();
    expect([...handlers.keys()].length).toBeGreaterThan(10);
    expect([...handlers.keys()].every((channel) => channel.startsWith("automation:mcp:"))).toBe(true);
  });

  it("keeps HTTP header references through the IPC schema for save and test", async () => {
    const { invoke, registry } = setup();
    const server: McpServerDefinition = {
      id: "remote-http",
      name: "Remote HTTP",
      transport: "http",
      args: [],
      url: "https://example.test/mcp",
      env: {},
      headers: { Authorization: "HOST_HTTP_TOKEN" },
      enabled: true,
      tools: [{ name: "search_docs", inputSchema: { type: "object" }, readOnly: true }],
      disabledTools: [],
      status: "untested",
      createdAt: 1,
      updatedAt: 1,
    };

    await invoke(AUTOMATION_CHANNELS.mcpSave, server);
    expect(registry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: { Authorization: "HOST_HTTP_TOKEN" },
        tools: [expect.objectContaining({ name: "search_docs", readOnly: true })],
      }),
    );

    await invoke(AUTOMATION_CHANNELS.mcpTest, server);
    expect(registry.recordTest).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { Authorization: "HOST_HTTP_TOKEN" } }),
      [],
      undefined,
    );

    await expect(invoke(AUTOMATION_CHANNELS.mcpSecretSet, {
      serverId: "remote-docs",
      kind: "env",
      key: "bad-env-name",
      value: "secret",
    })).rejects.toThrow(/Environment variable/i);
  });

  it("rejects unsafe MCP URLs before touching the registry", async () => {
    const { invoke, registry } = setup();
    const server = {
      id: "docs",
      name: "Docs",
      transport: "http",
      url: "file:///tmp/secrets",
      args: [],
      env: {},
      enabled: true,
      tools: [],
      status: "untested",
      createdAt: 1,
      updatedAt: 1,
    };

    await expect(invoke(AUTOMATION_CHANNELS.mcpSave, server)).rejects.toThrow(/http/i);
    expect(registry.upsert).not.toHaveBeenCalled();
  });

  it("persists disabled tools through the mcpSave schema boundary", async () => {
    const { invoke, registry } = setup();
    const server = {
      id: "docs",
      name: "Docs",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      env: {},
      enabled: true,
      tools: [{ name: "search", inputSchema: {} }],
      disabledTools: ["search"],
      status: "untested",
      createdAt: 1,
      updatedAt: 1,
    };

    await invoke(AUTOMATION_CHANNELS.mcpSave, server);

    expect(registry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ disabledTools: ["search"] }),
    );
  });

  it("refreshes runtime MCP state and removes stale Agent bindings after deletion", async () => {
    const { invoke, hub, registry } = setup();

    await expect(invoke(AUTOMATION_CHANNELS.mcpDelete, "docs")).resolves.toBe(true);

    expect(registry.delete).toHaveBeenCalledWith("docs");
    expect(hub.setMcpServers).toHaveBeenCalledWith([]);
    expect(hub.updateConfiguredAgents).toHaveBeenCalledWith([
      expect.objectContaining({ id: "agent-1", mcpBindings: [] }),
    ]);
    expect(hub.flushPersistence).toHaveBeenCalledOnce();
  });

  it("updates an external MCP client connection through the main-process boundary", async () => {
    const { invoke, mcpClients } = setup();

    await expect(invoke(AUTOMATION_CHANNELS.mcpClientSet, {
      clientId: "codex",
      enabled: true,
    })).resolves.toEqual({ clients: [] });

    expect(mcpClients.setEnabled).toHaveBeenCalledWith({ clientId: "codex", enabled: true });
  });

  it("rejects malformed external MCP client requests", async () => {
    const { invoke, mcpClients } = setup();

    await expect(invoke(AUTOMATION_CHANNELS.mcpClientSet, {
      clientId: "codebuddy",
      enabled: "yes",
    })).rejects.toThrow();
    expect(mcpClients.setEnabled).not.toHaveBeenCalled();
  });

});

const BUILTIN_ID = "agent-recall-session-search";

function builtinServer(): McpServerDefinition {
  return {
    id: BUILTIN_ID,
    name: "agent-recall-v2",
    transport: "stdio",
    command: "node",
    args: ["/bin/agent-recall-mcp.mjs"],
    env: {},
    enabled: true,
    tools: [],
    disabledTools: [],
    status: "untested",
    createdAt: 1,
    updatedAt: 1,
    managed: true,
  };
}

function createBuiltin() {
  return {
    isBuiltinId: vi.fn((id: string) => id === BUILTIN_ID),
    resolve: vi.fn(async () => builtinServer()),
    saveDraft: vi.fn(async (server: McpServerDefinition) => ({
      ...builtinServer(),
      enabled: server.enabled,
      tools: server.tools,
      disabledTools: server.disabledTools,
    })),
    recordTest: vi.fn(async (server: McpServerDefinition, tools: McpToolDefinition[]) => ({
      ...builtinServer(),
      tools,
      disabledTools: server.disabledTools,
      status: "connected" as const,
    })),
    testEnv: () => ({}),
  };
}

describe("registerAutomationIpc with built-in session-search server", () => {
  it("merges the built-in server into the server list", async () => {
    const builtin = createBuiltin();
    const { invoke } = setup([builtin]);
    const servers = await invoke(AUTOMATION_CHANNELS.mcpList) as McpServerDefinition[];
    expect(builtin.resolve).toHaveBeenCalled();
    expect(servers).toEqual([expect.objectContaining({ id: BUILTIN_ID, managed: true })]);
  });

  it("routes saves for the built-in server to settings, never the user registry", async () => {
    const builtin = createBuiltin();
    const { invoke, registry } = setup([builtin]);
    const saved = await invoke(AUTOMATION_CHANNELS.mcpSave, {
      ...builtinServer(),
      enabled: false,
      tools: [{ name: "search_sessions", inputSchema: {} }],
    }) as McpServerDefinition;

    expect(registry.upsert).not.toHaveBeenCalled();
    expect(builtin.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ id: BUILTIN_ID }));
    expect(saved).toMatchObject({ id: BUILTIN_ID, managed: true, enabled: false });
  });

  it("tests the built-in server against its fixed launch config", async () => {
    const builtin = createBuiltin();
    const { invoke } = setup([builtin]);
    await invoke(AUTOMATION_CHANNELS.mcpTest, builtinServer());
    expect(builtin.recordTest).toHaveBeenCalled();
  });

  it("rejects deleting the built-in server", async () => {
    const builtin = createBuiltin();
    const { invoke, registry } = setup([builtin]);
    await expect(invoke(AUTOMATION_CHANNELS.mcpDelete, BUILTIN_ID)).rejects.toThrow(/cannot be deleted/i);
    expect(registry.delete).not.toHaveBeenCalled();
  });
});
