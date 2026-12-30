import { classifyToolFailure, toolCallParts, type IssueKind } from "./observability-issues";
import type { SessionSource } from "./types";

/** One MCP call found in an indexed Session. `failure` is what the call reported when it failed. */
export interface McpCallRecord {
  server: string;
  tool: string;
  source: SessionSource;
  occurredAt: number;
  sessionKey: string;
  sessionTitle: string;
  projectPath: string;
  spanId: string;
  failure: string | null;
}

export interface McpSessionUsage {
  sessionKey: string;
  title: string;
  source: SessionSource;
  projectPath: string;
  lastAt: number;
  count: number;
  failures: number;
  /** The latest of these calls. */
  spanId: string;
  tools: string[];
}

export interface McpProblem {
  key: string;
  kind: IssueKind | "toolMissing";
  /** What the latest of these calls reported. */
  message: string;
  count: number;
  lastAt: number;
  sessions: McpSessionUsage[];
}

export interface McpServerUsage {
  server: string;
  calls: number;
  failures: number;
  lastUsedAt: number;
  sources: SessionSource[];
  /** Days with calls, by local midnight, oldest first. */
  days: Array<{ day: number; calls: number; failures: number }>;
  problems: McpProblem[];
  sessions: McpSessionUsage[];
  tools: Array<{ name: string; calls: number; failures: number }>;
}

/** The agent answered these itself; they never reached the server. */
const NEVER_SENT = /^(?:error:\s*)*(?:skipped because|call toolsearch to activate)/iu;
/** How MCP servers word these reasons. The rules for all tools leave them out because commands print the same words. */
const MCP_REASONS: ReadonlyArray<readonly [RegExp, McpProblem["kind"]]> = [
  [/^unknown (?:mcp )?tool\b|^tool \S+ (?:not found|does not exist)/iu, "toolMissing"],
  [/timeout \d+\s*ms exceeded|timeout waiting for|connect timeout|超时/iu, "timeout"],
  [/unrecognized keys?:|invalid (?:input|option): expected|too (?:small|big): expected|failed inputschema validation|参数无效/iu, "arguments"],
];

/** Agents spell one server differently: `agent-recall`, `agent_recall`. */
export function mcpServerKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9\u0080-\uffff]+/gu, "-");
}

function argument(input: string, key: string): string {
  const parsed = toolCallParts(input).input;
  if (parsed && typeof parsed === "object") {
    const value = (parsed as Record<string, unknown>)[key];
    return typeof value === "string" ? value : "";
  }
  return new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]+)"`, "u").exec(input)?.[1] ?? "";
}

/** The server and tool behind a recorded tool name; null when the call names no server. */
export function mcpCallTarget(name: string, input: string, servers: readonly string[]): { server: string; tool: string } | null {
  const separated = /^mcp__(.+?)__(.+)$/u.exec(name);
  if (separated) return { server: separated[1]!, tool: separated[2]! };
  if (name === "mcp_bridge_call") {
    const server = argument(input, "connector");
    return server ? { server, tool: argument(input, "tool") } : null;
  }
  if (!name.startsWith("mcp_") || name === "mcp_bridge_list_tools" || name === "mcp_registry_status") return null;
  const rest = name.slice("mcp_".length);
  const configured = servers
    .map((server) => ({ server, prefix: `${mcpServerKey(server).replace(/-/gu, "_")}_` }))
    .filter(({ prefix }) => rest.toLowerCase().startsWith(prefix))
    .sort((left, right) => right.prefix.length - left.prefix.length)[0];
  if (configured) return { server: configured.server, tool: rest.slice(configured.prefix.length) };
  const split = rest.indexOf("_");
  return split > 0 ? { server: rest.slice(0, split), tool: rest.slice(split + 1) } : null;
}

function bySession(calls: ReadonlyArray<McpCallRecord & { isFailure: boolean }>): McpSessionUsage[] {
  const sessions = new Map<string, McpSessionUsage>();
  for (const call of calls) {
    let session = sessions.get(call.sessionKey);
    if (!session) {
      session = {
        sessionKey: call.sessionKey, title: call.sessionTitle, source: call.source, projectPath: call.projectPath,
        lastAt: call.occurredAt, count: 0, failures: 0, spanId: call.spanId, tools: [],
      };
      sessions.set(call.sessionKey, session);
    }
    session.count += 1;
    if (call.isFailure) session.failures += 1;
    if (!session.tools.includes(call.tool)) session.tools.push(call.tool);
  }
  return [...sessions.values()];
}

/** What each server was used for and why its calls failed, busiest server first. */
export function summarizeMcpCalls(records: readonly McpCallRecord[]): McpServerUsage[] {
  const servers = new Map<string, McpCallRecord[]>();
  for (const record of [...records].sort((left, right) => right.occurredAt - left.occurredAt)) {
    if (record.failure && NEVER_SENT.test(record.failure)) continue;
    const key = mcpServerKey(record.server);
    const calls = servers.get(key);
    if (calls) calls.push(record);
    else servers.set(key, [record]);
  }
  return [...servers.values()].map((records): McpServerUsage => {
    const days = new Map<number, { day: number; calls: number; failures: number }>();
    const tools = new Map<string, { name: string; calls: number; failures: number }>();
    const problems = new Map<string, Omit<McpProblem, "key" | "count" | "lastAt" | "sessions"> & { calls: Array<McpCallRecord & { isFailure: true }> }>();
    const calls = records.map((record) => {
      const failure = record.failure === null ? null : classifyToolFailure(record.tool, record.failure);
      const day = new Date(record.occurredAt).setHours(0, 0, 0, 0);
      const counters = [
        days.get(day) ?? days.set(day, { day, calls: 0, failures: 0 }).get(day)!,
        tools.get(record.tool) ?? tools.set(record.tool, { name: record.tool, calls: 0, failures: 0 }).get(record.tool)!,
      ];
      for (const counter of counters) {
        counter.calls += 1;
        if (failure) counter.failures += 1;
      }
      if (failure) {
        const kind = failure.kind === "other" ? MCP_REASONS.find(([pattern]) => pattern.test(failure.message))?.[1] ?? "other" : failure.kind;
        const key = kind === "other" ? `other:${failure.signature}` : kind;
        const problem = problems.get(key);
        if (problem) problem.calls.push({ ...record, isFailure: true });
        else problems.set(key, { kind, message: failure.message, calls: [{ ...record, isFailure: true }] });
      }
      return { ...record, isFailure: failure !== null };
    });
    return {
      server: records[0]!.server, calls: calls.length, failures: calls.filter(({ isFailure }) => isFailure).length, lastUsedAt: records[0]!.occurredAt,
      sources: [...new Set(records.map(({ source }) => source))],
      days: [...days.values()].reverse(),
      problems: [...problems].map(([key, problem]) => ({
        key, kind: problem.kind, message: problem.message, count: problem.calls.length, lastAt: problem.calls[0]!.occurredAt, sessions: bySession(problem.calls),
      })).sort((left, right) => right.count - left.count || right.lastAt - left.lastAt),
      sessions: bySession(calls),
      tools: [...tools.values()].sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name)),
    };
  }).sort((left, right) => right.calls - left.calls);
}
