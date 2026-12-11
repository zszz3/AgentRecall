export const AUTOMATION_CHANNELS = {
  mcpList: "automation:mcp:list",
  mcpSave: "automation:mcp:save",
  mcpTest: "automation:mcp:test",
  mcpRestart: "automation:mcp:restart",
  mcpDelete: "automation:mcp:delete",
  mcpSecretSet: "automation:mcp:secret:set",
  mcpSecretDelete: "automation:mcp:secret:delete",
  mcpOAuthAuthorize: "automation:mcp:oauth:authorize",
  mcpOAuthRevoke: "automation:mcp:oauth:revoke",
  mcpClientConnections: "automation:mcp:client-connections",
  mcpClientSet: "automation:mcp:client:set",
  mcpCallLogs: "automation:mcp:call-logs",
  mcpCallLogsClear: "automation:mcp:call-logs:clear",
  mcpCallLogsChanged: "automation:mcp:call-logs:changed",
} as const;

export interface AutomationHealth {
  state: "idle" | "initializing" | "ready" | "error" | "stopped";
  error?: string;
}
