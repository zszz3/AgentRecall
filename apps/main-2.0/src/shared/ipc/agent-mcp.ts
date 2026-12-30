import { z } from "zod";
import { defineIpcRequest } from "./contract";

export type { McpProblem, McpServerUsage, McpSessionUsage } from "../../core/mcp-usage";
export type { AgentMcpCatalog, AgentMcpLocation, AgentMcpProblem, AgentMcpRef, AgentMcpServer } from "../../core/agent-mcp-servers";

export interface AgentMcpTool { name: string; description: string }
/** What a server said it can do, and when it was asked. */
export interface AgentMcpTools { tools: AgentMcpTool[]; readAt: number }

const file = z.string().min(1).max(4_096);
const ref = z.object({ agent: z.string().min(1).max(100), file, name: z.string().min(1).max(500), project: file.nullable() }).strict();

export const AGENT_MCP_IPC = {
  list: defineIpcRequest("agent-mcp:list", z.tuple([])),
  usage: defineIpcRequest("agent-mcp:usage", z.tuple([z.number().int().min(1).max(3650)])),
  tools: defineIpcRequest("agent-mcp:tools", z.tuple([ref, z.boolean()])),
  setEnabled: defineIpcRequest("agent-mcp:set-enabled", z.tuple([ref, z.boolean()])),
  open: defineIpcRequest("agent-mcp:open", z.tuple([file])),
  reveal: defineIpcRequest("agent-mcp:reveal", z.tuple([file])),
};
