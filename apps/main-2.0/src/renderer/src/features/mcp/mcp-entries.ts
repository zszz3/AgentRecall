import { mcpServerKey } from "../../../../core/mcp-usage";
import type { McpServerDefinition } from "../../../../automation/contracts";
import type { AgentMcpServer, McpProblem, McpServerUsage } from "../../../../shared/ipc/agent-mcp";

/** The name under which agents reach AgentRecall's own tools. */
export const AGENT_RECALL_KEY = "agent-recall";

/** One MCP server, whichever agents have it and however each of them writes its name. */
export interface McpEntry {
  key: string;
  name: string;
  configs: AgentMcpServer[];
  usage: McpServerUsage | null;
  /** The copy AgentRecall runs for every connected agent. */
  source: McpServerDefinition | null;
  /** AgentRecall's own tools; filled only for its own entry. */
  builtin: McpServerDefinition[];
}

export function buildMcpEntries({ servers, usage, sources }: {
  servers: readonly AgentMcpServer[];
  usage: readonly McpServerUsage[];
  sources: readonly McpServerDefinition[];
}): McpEntry[] {
  const entries = new Map<string, McpEntry>();
  const entryFor = (name: string): McpEntry => {
    const key = mcpServerKey(name);
    let entry = entries.get(key);
    if (!entry) {
      entry = { key, name, configs: [], usage: null, source: null, builtin: [] };
      entries.set(key, entry);
    }
    return entry;
  };
  const builtin = sources.filter(({ managed }) => managed);
  if (builtin.length > 0) entryFor(AGENT_RECALL_KEY).builtin = builtin;
  for (const server of servers) entryFor(server.name).configs.push(server);
  for (const source of sources) if (!source.managed) entryFor(source.name).source = source;
  for (const item of usage) entryFor(item.server).usage = item;
  return [...entries.values()].sort((left, right) => (right.usage?.calls ?? 0) - (left.usage?.calls ?? 0) || left.name.localeCompare(right.name));
}

/** The folders a server named when it refused a path. */
export function allowedFolders({ kind, message }: McpProblem): string | null {
  if (kind !== "pathDenied") return null;
  return /allowed roots: (.+)$/iu.exec(message)?.[1]?.trim() ?? / not in (.+)$/iu.exec(message)?.[1]?.trim() ?? null;
}

/** A command line without the folder of its program, which only gets in the way of reading it. */
export function commandLine(server: Pick<AgentMcpServer, "command" | "args" | "url">): string {
  if (!server.command) return server.url ?? "";
  return [server.command.split(/[\\/]/u).at(-1), ...server.args].join(" ");
}

/** The same server as a source of AgentRecall's gateway, off until the user has checked it; null when there is nothing to run. */
export function gatewaySourceFrom(server: AgentMcpServer, now: number): McpServerDefinition | null {
  if (!server.command && !server.url) return null;
  return {
    id: `agent-${mcpServerKey(server.name).replace(/^-+|-+$/gu, "") || "mcp"}`,
    name: server.name, transport: server.transport,
    ...(server.command
      ? { command: server.command, args: server.args, env: Object.fromEntries(server.envNames.map((name) => [name, name])) }
      : { args: [], env: {}, url: server.url!, headers: Object.fromEntries(server.headerNames.map((name) => [name, name])) }),
    enabled: false, tools: [], disabledTools: [], status: "untested", createdAt: now, updatedAt: now,
  };
}
