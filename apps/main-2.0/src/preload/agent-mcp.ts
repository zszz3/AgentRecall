import type { IpcRenderer } from "electron";
import { AGENT_MCP_IPC, type AgentMcpCatalog, type McpServerUsage } from "../shared/ipc/agent-mcp";

export function createAgentMcpApi(ipc: Pick<IpcRenderer, "invoke">) {
  return {
    listAgentMcpServers: (): Promise<AgentMcpCatalog> => ipc.invoke(AGENT_MCP_IPC.list.channel),
    getMcpUsage: (days: number): Promise<McpServerUsage[]> => ipc.invoke(AGENT_MCP_IPC.usage.channel, days),
    openAgentMcpFile: (file: string): Promise<void> => ipc.invoke(AGENT_MCP_IPC.open.channel, file),
    revealAgentMcpFile: (file: string): Promise<void> => ipc.invoke(AGENT_MCP_IPC.reveal.channel, file),
  };
}
