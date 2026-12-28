import type { IpcMain } from "electron";
import { z } from "zod";
import type {
  McpExternalClientUpdate,
  McpSecretDeleteRequest,
  McpSecretSetRequest,
  McpServerDefinition,
} from "../../automation/contracts";
import { AUTOMATION_CHANNELS } from "../../shared/ipc/automation";
import type { NativeAutomationService } from "../services/automation-service";

const idSchema = z.string().trim().min(1).max(256);
const mcpExternalClientUpdateSchema = z.object({
  clientId: z.enum(["codex", "claude", "omp", "cursor", "gemini", "opencode", "qwen", "zcode"]),
  enabled: z.boolean(),
  transport: z.enum(["http", "stdio"]).optional(),
  allowedServerIds: z.array(idSchema).max(200).nullable().optional(),
}).strict();
const mcpSecretSetSchema = z.object({
  serverId: idSchema,
  kind: z.enum(["env", "header"]),
  key: z.string().trim().min(1).max(256),
  value: z.string().min(1).max(16_384),
}).strict().superRefine((secret, context) => {
  if (secret.kind === "env" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret.key)) {
    context.addIssue({
      code: "custom",
      path: ["key"],
      message: "Environment variable secret name must match /^[A-Za-z_][A-Za-z0-9_]*$/.",
    });
  }
});
const mcpSecretDeleteSchema = z.object({
  serverId: idSchema,
  kind: z.enum(["env", "header"]),
  key: z.string().trim().min(1).max(256),
}).strict();
const mcpToolSchema = z.object({
  name: idSchema,
  description: z.string().max(20_000).optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  readOnly: z.boolean().optional(),
});
const mcpServerSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(200),
  transport: z.enum(["stdio", "http"]),
  command: z.string().trim().max(8_192).optional(),
  args: z.array(z.string().max(8_192)).max(200),
  url: z.string().trim().max(8_192).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(512)),
  headers: z.record(z.string().max(512), z.string().max(512)).optional(),
  enabled: z.boolean(),
  exposureMode: z.enum(["indexed", "direct"]).optional(),
  tools: z.array(mcpToolSchema).max(5_000),
  disabledTools: z.array(z.string().max(8_192)).max(5_000).optional(),
  status: z.enum(["untested", "connected", "error"]),
  lastError: z.string().max(20_000).optional(),
  lastTestedAt: z.number().finite().optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
}).superRefine((server, context) => {
  if (server.transport === "stdio" && !server.command) {
    context.addIssue({ code: "custom", path: ["command"], message: "MCP stdio command is required." });
  }
  if (server.transport === "http") {
    try {
      const protocol = new URL(server.url ?? "").protocol;
      if (protocol !== "http:" && protocol !== "https:") throw new Error("unsupported");
    } catch {
      context.addIssue({ code: "custom", path: ["url"], message: "MCP URL must use http or https." });
    }
  }
});

interface RegisterAutomationIpcOptions {
  ipc: Pick<IpcMain, "handle">;
  service: NativeAutomationService;
  send: (channel: string, payload: unknown) => void;
}

export function registerAutomationIpc({ ipc, service, send }: RegisterAutomationIpcOptions): () => void {
  const ready = <Args extends unknown[], Result>(
    channel: string,
    handler: (...args: Args) => Result | Promise<Result>,
  ): void => {
    ipc.handle(channel, async (_event, ...args: Args) => {
      await service.requireReady();
      return handler(...args);
    });
  };

  ready(AUTOMATION_CHANNELS.mcpList, () => service.mcp.list());
  ready(AUTOMATION_CHANNELS.mcpSave, (value: unknown) =>
    service.mcp.save(mcpServerSchema.parse(value) as McpServerDefinition));
  ready(AUTOMATION_CHANNELS.mcpTest, (value: unknown) =>
    service.mcp.test(mcpServerSchema.parse(value) as McpServerDefinition));
  ready(AUTOMATION_CHANNELS.mcpRestart, (value: unknown) =>
    service.mcp.restart(idSchema.parse(value)));
  ready(AUTOMATION_CHANNELS.mcpDelete, (value: unknown) =>
    service.mcp.delete(idSchema.parse(value)));
  ready(AUTOMATION_CHANNELS.mcpSecretSet, (value: unknown) =>
    service.mcp.setSecret(mcpSecretSetSchema.parse(value) as McpSecretSetRequest));
  ready(AUTOMATION_CHANNELS.mcpSecretDelete, (value: unknown) =>
    service.mcp.deleteSecret(mcpSecretDeleteSchema.parse(value) as McpSecretDeleteRequest));
  ready(AUTOMATION_CHANNELS.mcpOAuthAuthorize, (value: unknown) =>
    service.mcp.authorizeOAuth(idSchema.parse(value)));
  ready(AUTOMATION_CHANNELS.mcpOAuthRevoke, (value: unknown) =>
    service.mcp.revokeOAuth(idSchema.parse(value)));
  ready(AUTOMATION_CHANNELS.mcpClientConnections, () => service.mcp.clientConnections());
  ready(AUTOMATION_CHANNELS.mcpClientSet, (value: unknown) =>
    service.mcp.setClientConnection(mcpExternalClientUpdateSchema.parse(value) as McpExternalClientUpdate));
  ready(AUTOMATION_CHANNELS.mcpCallLogs, () => service.mcp.listCallLogs());
  ready(AUTOMATION_CHANNELS.mcpCallLogsClear, () => service.mcp.clearCallLogs());

  const unsubscribeCallLogs = service.mcp.onCallLogsChanged?.((logs) => send(AUTOMATION_CHANNELS.mcpCallLogsChanged, logs));
  return () => {
    unsubscribeCallLogs?.();
  };
}
