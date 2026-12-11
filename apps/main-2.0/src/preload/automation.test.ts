import { describe, expect, it, vi } from "vitest";
import { AUTOMATION_CHANNELS } from "../shared/ipc/automation";
import { createAutomationApi } from "./automation";

describe("createAutomationApi", () => {
  it("updates one external MCP client connection through its dedicated channel", async () => {
    const ipc = { invoke: vi.fn(async () => ({ clients: [] })), on: vi.fn(), removeListener: vi.fn() };
    const api = createAutomationApi(ipc as never);
    const request = { clientId: "codex" as const, enabled: true };

    await api.listMcpServers();
    await api.setMcpClientConnection(request);

    expect(ipc.invoke.mock.calls).toEqual([
      [AUTOMATION_CHANNELS.mcpList],
      [AUTOMATION_CHANNELS.mcpClientSet, request],
    ]);
  });

  it("unsubscribes MCP call-log listeners with the same callback", () => {
    const ipc = { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() };
    const api = createAutomationApi(ipc as never);
    const unsubscribe = api.onMcpCallLogs(() => undefined);
    const listener = ipc.on.mock.calls[0]?.[1];

    unsubscribe();

    expect(ipc.removeListener).toHaveBeenCalledWith(AUTOMATION_CHANNELS.mcpCallLogsChanged, listener);
  });
});
