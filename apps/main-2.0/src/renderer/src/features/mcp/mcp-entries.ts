import { mcpServerKey } from "../../../../core/mcp-usage";
import type { McpServerDefinition } from "../../../../automation/contracts";
import type { AgentMcpLocation, AgentMcpRef, AgentMcpServer, McpProblem, McpServerUsage } from "../../../../shared/ipc/agent-mcp";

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

/** One agent that has the server, with every place where it declares it. */
export interface EntryAgent {
  agent: string;
  places: Array<AgentMcpLocation & { name: string }>;
  isOn: boolean;
  /** The declarations that can be switched from here; empty when only the agent itself can do it. */
  switchable: AgentMcpRef[];
}

export function entryAgents({ configs, builtin }: McpEntry): EntryAgent[] {
  const agents = new Map<string, EntryAgent>();
  for (const { name, locations } of configs) {
    for (const location of locations) {
      const { agent } = location;
      const item = agents.get(agent) ?? agents.set(agent, { agent, places: [], isOn: false, switchable: [] }).get(agent)!;
      item.places.push({ ...location, name });
      item.isOn ||= !location.disabled;
      // Codex is connected to AgentRecall in its own dialog, which would undo a switch set here.
      if (location.canSwitch && !(builtin.length > 0 && agent === "Codex")) item.switchable.push({ agent, file: location.file, name, project: location.project });
    }
  }
  return [...agents.values()];
}

/** Whether any agent can use the server. AgentRecall serves its own tools, so there its switch decides for every agent. */
export function isEntryOn({ configs, source, builtin }: McpEntry): boolean {
  if (builtin.length > 0) return builtin.some(({ enabled }) => enabled);
  return configs.some(({ disabled }) => !disabled) || Boolean(source?.enabled);
}

/** The state of the one switch in the list; null when there is nothing that can be switched from here. */
export function entrySwitch(entry: McpEntry): boolean | null {
  if (entry.builtin.length > 0) return isEntryOn(entry);
  const agents = entryAgents(entry).filter(({ switchable }) => switchable.length > 0);
  if (agents.length === 0 && !entry.source) return null;
  return agents.some(({ isOn }) => isOn) || Boolean(entry.source?.enabled);
}

/** Nothing on this machine declares the server any more; only its past calls are left. */
export function isEntryGone({ configs, source, builtin }: McpEntry): boolean {
  return configs.length === 0 && !source && builtin.length === 0;
}

/** The program of a server that should run but cannot, because the program does not exist. */
export function missingProgram({ configs }: McpEntry): string | null {
  return configs.find(({ commandMissing, disabled }) => commandMissing && !disabled)?.command ?? null;
}

/** The declaration to ask what the server can do; null when AgentRecall knows already or nothing can be started. */
export function askableRef({ configs, source, builtin }: McpEntry): AgentMcpRef | null {
  if (builtin.length > 0 || source?.tools.length) return null;
  const places = configs.filter(({ commandMissing }) => !commandMissing).flatMap(({ name, locations }) => locations.map((location) => ({ name, location })));
  const best = places.find(({ location }) => !location.disabled && location.scope === "user") ?? places[0];
  return best ? { agent: best.location.agent, file: best.location.file, name: best.name, project: best.location.project } : null;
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
