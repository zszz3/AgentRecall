import type { IpcRenderer } from "electron";
import type {
  McpCallLogEntry,
  McpExternalClientConnections,
  McpExternalClientUpdate,
  McpSecretDeleteRequest,
  McpSecretSetRequest,
  McpServerDefinition,
} from "../automation/contracts";
import { AUTOMATION_CHANNELS } from "../shared/ipc/automation";

export type AutomationIpcRenderer = Pick<IpcRenderer, "invoke" | "on" | "removeListener">;

export function createAutomationApi(ipc: AutomationIpcRenderer) {
  return {
    listMcpServers: (): Promise<McpServerDefinition[]> => ipc.invoke(AUTOMATION_CHANNELS.mcpList),
    saveMcpServer: (server: McpServerDefinition): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpSave, server),
    testMcpServer: (server: McpServerDefinition): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpTest, server),
    restartMcpServer: (serverId: string): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpRestart, serverId),
    deleteMcpServer: (serverId: string): Promise<boolean> => ipc.invoke(AUTOMATION_CHANNELS.mcpDelete, serverId),
    setMcpSecret: (request: McpSecretSetRequest): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpSecretSet, request),
    deleteMcpSecret: (request: McpSecretDeleteRequest): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpSecretDelete, request),
    authorizeMcpOAuth: (serverId: string): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpOAuthAuthorize, serverId),
    revokeMcpOAuth: (serverId: string): Promise<McpServerDefinition> => ipc.invoke(AUTOMATION_CHANNELS.mcpOAuthRevoke, serverId),
    getMcpClientConnections: (): Promise<McpExternalClientConnections> => ipc.invoke(AUTOMATION_CHANNELS.mcpClientConnections),
    setMcpClientConnection: (request: McpExternalClientUpdate): Promise<McpExternalClientConnections> => ipc.invoke(AUTOMATION_CHANNELS.mcpClientSet, request),
    listMcpCallLogs: (): Promise<McpCallLogEntry[]> => ipc.invoke(AUTOMATION_CHANNELS.mcpCallLogs),
    clearMcpCallLogs: (): Promise<McpCallLogEntry[]> => ipc.invoke(AUTOMATION_CHANNELS.mcpCallLogsClear),
    onMcpCallLogs: (callback: (logs: McpCallLogEntry[]) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, logs: McpCallLogEntry[]) => callback(logs);
      ipc.on(AUTOMATION_CHANNELS.mcpCallLogsChanged, listener);
      return () => ipc.removeListener(AUTOMATION_CHANNELS.mcpCallLogsChanged, listener);
    },
  };
}

export type AutomationApi = ReturnType<typeof createAutomationApi>;
