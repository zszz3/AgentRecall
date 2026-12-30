import type { IpcRenderer } from "electron";
import { AGENT_MCP_IPC, type AgentMcpCatalog, type AgentMcpRef, type AgentMcpTools, type McpServerUsage } from "../shared/ipc/agent-mcp";

export function createAgentMcpApi(ipc: Pick<IpcRenderer, "invoke">) {
  return {
    listAgentMcpServers: (): Promise<AgentMcpCatalog> => ipc.invoke(AGENT_MCP_IPC.list.channel),
    getMcpUsage: (days: number): Promise<McpServerUsage[]> => ipc.invoke(AGENT_MCP_IPC.usage.channel, days),
    /** Null when the server was never asked and only the user may decide to start it. */
    getAgentMcpTools: (ref: AgentMcpRef, ask: boolean): Promise<AgentMcpTools | null> => ipc.invoke(AGENT_MCP_IPC.tools.channel, ref, ask),
    setAgentMcpEnabled: (ref: AgentMcpRef, enabled: boolean): Promise<AgentMcpCatalog> => ipc.invoke(AGENT_MCP_IPC.setEnabled.channel, ref, enabled),
    openAgentMcpFile: (file: string): Promise<void> => ipc.invoke(AGENT_MCP_IPC.open.channel, file),
    revealAgentMcpFile: (file: string): Promise<void> => ipc.invoke(AGENT_MCP_IPC.reveal.channel, file),
  };
}
