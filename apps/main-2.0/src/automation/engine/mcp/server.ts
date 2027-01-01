import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { requestLocalSessionBackend } from "../../../main/session-backend-client";
import type { KnowledgeAction } from "../../../main/session-backend-host";

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: unknown;
}

const TOOL_ROUTES: Record<string, string> = {
  search_tools: "/mcp/gateway/tools/search",
  get_tool: "/mcp/gateway/tools/get",
  call_tool: "/mcp/gateway/tools/call",
  list_skills: "/mcp/gateway/skills/list",
  get_skill: "/mcp/gateway/skills/get",
  search_resources: "/mcp/gateway/resources/search",
  get_resource: "/mcp/gateway/resources/get",
  search_sessions: "/mcp/gateway/sessions/search",
  get_session: "/mcp/gateway/sessions/get",
};

/** Tools that only read local files, so the search backend answers them when no desktop is running. */
const BACKEND_ACTIONS: Record<string, KnowledgeAction> = {
  list_skills: "list-skills",
  get_skill: "get-skill",
  search_resources: "search-resources",
  get_resource: "get-resource",
};

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

export function mcpToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: "search_tools",
      description: "按关键词搜索或分页浏览 AgentRecall 中已开放的索引工具。传 query 可按工具名、来源名和说明匹配并排序；可通过 sourceId 限定工具源；完整参数请调用 get_tool。",
      inputSchema: objectSchema({
        query: { type: "string", maxLength: 200, description: "可选关键词（支持多词空格分隔），按工具名、来源名和说明匹配并排序；省略时按默认顺序分页浏览。" },
        sourceId: { type: "string", description: "可选的工具源 ID；省略时浏览全部已开放索引工具。" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        cursor: { type: "string", description: "上一页返回的 nextCursor。" },
      }),
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_tool",
      description: "根据 search_tools 返回的 toolRef 读取一个工具的完整说明和输入参数 Schema。",
      inputSchema: objectSchema({ toolRef: { type: "string", minLength: 1 } }, ["toolRef"]),
      annotations: { readOnlyHint: true },
    },
    {
      name: "call_tool",
      description: "调用已通过 AgentRecall MCP 页面启用的索引工具。先用 search_tools 获取 toolRef，再用 get_tool 查看参数。",
      inputSchema: objectSchema({
        toolRef: { type: "string", minLength: 1 },
        arguments: { type: "object", additionalProperties: true },
      }, ["toolRef"]),
    },
    {
      name: "list_skills",
      description: "列出 AgentRecall 已管理的 Skill 简要索引；需要完整说明时再调用 get_skill。",
      inputSchema: objectSchema({}),
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_skill",
      description: "根据 list_skills 返回的 managedId 读取一个 Skill 的完整 Markdown 说明。",
      inputSchema: objectSchema({ managedId: { type: "string", minLength: 1 } }, ["managedId"]),
      annotations: { readOnlyHint: true },
    },
    {
      name: "search_sessions",
      description: "排查报错或动手修改前，先查过去如何解决同类问题。本机结果先给 cards：从过往会话提炼的经验与决策（问题、做法、试过无效的做法、来源会话、轮次和日期），再给 sessions：多个词可分布在同一会话的不同轮次，带命中轮次的 turnIndex 和片段。包含全部词的会话不到 5 个时，后面补上最接近的会话，missingTerms 是其中没有出现的词，要核对是否相关。当前会话排在最后。本机结果的 indexUpdatedAt 是索引更新时间，之后写入的内容可能还搜不到。团队结果带命中轮次。用 get_session 读取原文。",
      inputSchema: objectSchema({
        query: { type: "string", maxLength: 1000, description: "优先用报错原文、函数名或几个关键词。用英文双引号匹配连续短语。" },
        scope: { type: "string", enum: ["local", "team"], default: "local" },
        teamId: { type: "string", description: "团队范围必填；本机范围不填。" },
        page: { type: "integer", minimum: 1, maximum: 4000, description: "仅团队支持分页，每页 50 项。" },
        includeTools: { type: "boolean", description: "仅团队：搜索工具输出，默认关闭。" },
        source: { type: "string" },
        project: { type: "string", description: "本机项目的文件夹名或完整路径，不区分大小写。文件夹名也包含该目录下的工作树。" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "本机默认 20，建议先取 5 条，再按命中轮次读取原文。团队固定每页 50 项。" },
      }),
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_session",
      description: "读取搜索返回的会话。本机会话按消息分页，传命中的 turnIndex 可从该轮开始读；团队会话默认列出轮次，再传 turnId 读取单轮。",
      inputSchema: objectSchema({
        record: { type: "integer", minimum: 0, maximum: 127, description: "团队分享中的会话序号，默认 0；可用命中的 record。" },
        turnId: { type: "string", description: "团队轮次 ID，从搜索命中或轮次列表获得。" },
        turnIndex: { type: "integer", minimum: 0, description: "仅本机：从该轮次开始读取，offset 从该轮第一条消息算起。" },
        indexVersion: { type: "string", minLength: 1, maxLength: 128, description: "仅本机：传回最近一次 search_sessions 的 indexVersion，可在 30 秒内按该次索引快速读取命中会话。失效会重新刷新。需要最新内容时省略。" },
        sessionKey: { type: "string", minLength: 1 },
        maxMessages: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      }, ["sessionKey"]),
      annotations: { readOnlyHint: true },
    },
    {
      name: "search_resources",
      description: "搜索可复用的操作说明：本机只有 AgentRecall 托管的 Skills，团队范围另含共享文档和指令。不含过往会话，查以前怎么做过用 search_sessions。返回摘要和 id，用 get_resource 读正文。",
      inputSchema: objectSchema({
        query: { type: "string", minLength: 1, maxLength: 1000 },
        scope: { type: "string", enum: ["local", "team"], default: "local", description: "team 搜本地团队工作副本。" },
        teamId: { type: "string", description: "团队范围必填。" },
        type: { type: "string", enum: ["skill", "document", "instruction"] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        offset: { type: "integer", minimum: 0, maximum: 200000 },
      }, ["query"]),
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_resource",
      description: "按资源搜索结果的 id、type 和范围读取正文；nextOffset 非空时可继续分页。",
      inputSchema: objectSchema({
        id: { type: "string", minLength: 1 }, type: { type: "string", enum: ["skill", "document", "instruction"] },
        scope: { type: "string", enum: ["local", "team"], default: "local" }, teamId: { type: "string" },
        offset: { type: "integer", minimum: 0, maximum: 2000000 },
        maxChars: { type: "integer", minimum: 1, maximum: 32000, default: 8000 },
      }, ["id", "type"]),
      annotations: { readOnlyHint: true },
    },
  ];
}

export function resolveBridgeDiscoveryPath(): string {
  if (process.env.AGENT_RECALL_MCP_BRIDGE) return process.env.AGENT_RECALL_MCP_BRIDGE;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "agent-recall-v2", "automation-mcp-bridge.json");
  if (process.platform === "win32") return path.join(process.env.APPDATA || os.homedir(), "agent-recall-v2", "automation-mcp-bridge.json");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "agent-recall-v2", "automation-mcp-bridge.json");
}

/** No desktop answers: its discovery file is missing, or was left behind by a crash. */
class DesktopNotRunningError extends Error {
  constructor(options?: ErrorOptions) {
    super(`AgentRecall is not running. Third-party tools and team sessions need it: open the desktop app first, then retry this tool call. `
      + `These tools work without it: ${["search_sessions", "get_session", ...Object.keys(BACKEND_ACTIONS)].join(", ")}.`, options);
  }
}

async function readBridgeDiscovery(): Promise<{ host: string; port: number; token: string }> {
  const discoveryPath = resolveBridgeDiscoveryPath();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(discoveryPath, "utf8")) as unknown;
  } catch (error) {
    throw new DesktopNotRunningError({ cause: error });
  }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  if (typeof record.host !== "string" || typeof record.port !== "number" || typeof record.token !== "string") {
    throw new Error("AgentRecall MCP bridge discovery file is invalid.");
  }
  return {
    host: record.host,
    port: record.port,
    token: record.token,
  };
}

async function callDesktop(route: string, body: Record<string, unknown>): Promise<unknown> {
  const discovery = await readBridgeDiscovery();
  let response: Response;
  try {
    response = await fetch(`http://${discovery.host}:${discovery.port}${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${discovery.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED") throw new DesktopNotRunningError({ cause: error });
    throw error;
  }
  const payload = (await response.json()) as unknown;
  if (!response.ok) throw new Error(`MCP bridge request failed with ${response.status}: ${JSON.stringify(payload)}`);
  return payload;
}

/**
 * Native IDs of the conversation making a call. Codex sends its thread and root session with every call.
 * Claude Code sets a variable when it starts this process, which `/clear` leaves behind; the only effect
 * is that the previous conversation is listed last.
 */
function callerSessionIds(meta: unknown): string[] {
  const { threadId, sessionId } = (meta && typeof meta === "object" ? meta : {}) as Record<string, unknown>;
  return [...new Set([threadId, sessionId, process.env.CLAUDE_CODE_SESSION_ID]
    .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256))];
}

export async function callMcpTool(name: string, args: unknown, meta?: unknown): Promise<unknown> {
  const route = TOOL_ROUTES[name];
  if (!route) throw new Error(`Unknown MCP tool: ${name}`);
  const body = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  if ((name === "search_sessions" || name === "get_session") && body.scope !== "team"
    && !(typeof body.sessionKey === "string" && body.sessionKey.startsWith("shared:"))) {
    if (name === "get_session") return requestLocalSessionBackend("get", body);
    const callers = callerSessionIds(meta);
    return requestLocalSessionBackend("search", callers.length > 0 ? { ...body, callerSessionIds: callers } : body);
  }
  try {
    return await callDesktop(route, body);
  } catch (error) {
    const action = BACKEND_ACTIONS[name];
    if (!action || !(error instanceof DesktopNotRunningError)) throw error;
    return requestLocalSessionBackend(action, body);
  }
}

export function serializeGatewayResult(name: string, result: unknown): string {
  return JSON.stringify(result, null, name === "search_sessions" || name === "get_session" ? 0 : 2);
}

interface StdioServerLifecycle {
  beginRequest(): void;
  endRequest(): void;
  beginStdoutWrite(): (() => void) | null;
}

let activeStdioServer: StdioServerLifecycle | null = null;

function writeJsonRpc(payload: unknown): void {
  const line = `${JSON.stringify(payload)}\n`;
  // Pipe writes are asynchronous; only count a response as delivered once its
  // write callback fires, so shutdown never truncates the last response.
  const finishWrite = activeStdioServer?.beginStdoutWrite();
  if (finishWrite) process.stdout.write(line, finishWrite);
  else process.stdout.write(line);
}

async function handleJsonRpc(request: JsonRpcRequest): Promise<void> {
  if (request.id === undefined) return;
  try {
    if (request.method === "initialize") {
      writeJsonRpc({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: {
            name: "agent-recall",
            version: "0.1.0",
          },
          // Clients may add this to the system prompt; tool descriptions are read
          // only once the Agent already considers a tool, too late to prompt a search.
          instructions: "AgentRecall 保存了本机编码 Agent 的历史会话和从中提炼的经验卡。排查报错、改动不熟悉的代码或做技术取舍之前，先用 search_sessions 搜索报错原文或任务关键词，看这个项目以前怎么解决、哪些做法无效、用户做过什么决定。结论较旧时先核对再用。",
        },
      });
      return;
    }
    if (request.method === "tools/list") {
      writeJsonRpc({
        jsonrpc: "2.0",
        id: request.id,
        result: { tools: mcpToolDefinitions() },
      });
      return;
    }
    if (request.method === "tools/call") {
      const params = request.params && typeof request.params === "object" ? (request.params as Record<string, unknown>) : {};
      const name = typeof params.name === "string" ? params.name : "";
      const result = await callMcpTool(name, params.arguments ?? {}, params._meta);
      const resultRecord = result && typeof result === "object" && !Array.isArray(result)
        ? result as Record<string, unknown>
        : undefined;
      const isError = resultRecord?.isError === true
        || Boolean(resultRecord && "ok" in resultRecord && !resultRecord.ok);
      writeJsonRpc({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [{ type: "text", text: serializeGatewayResult(name, result) }],
          isError,
        },
      });
      return;
    }
    writeJsonRpc({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: `Unknown method: ${request.method}` } });
  } catch (error) {
    writeJsonRpc({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

const STDIO_MCP_SHUTDOWN_DRAIN_MS = 5_000;

export interface StdioMcpServerOptions {
  stdin?: NodeJS.ReadableStream & { readableEnded: boolean; destroyed: boolean };
  stdout?: NodeJS.WritableStream;
  signalTarget?: { on(signal: NodeJS.Signals, listener: () => void): unknown };
  exit?: (code: number) => void;
  drainMs?: number;
}

function shutdownDrainMsFromEnvironment(): number {
  const raw = process.env.AGENT_RECALL_MCP_SHUTDOWN_DRAIN_MS?.trim();
  if (!raw) return STDIO_MCP_SHUTDOWN_DRAIN_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : STDIO_MCP_SHUTDOWN_DRAIN_MS;
}

export function startStdioMcpServer(options: StdioMcpServerOptions = {}): void {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const signalTarget = options.signalTarget ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const drainMs = options.drainMs ?? shutdownDrainMsFromEnvironment();
  let buffer = "";
  let inFlightRequests = 0;
  let pendingStdoutWrites = 0;
  let shutdownReason: string | null = null;
  let exited = false;
  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  const settle = () => {
    if (shutdownReason !== null && inFlightRequests <= 0 && pendingStdoutWrites <= 0) exitOnce(0);
  };
  const shutdown = (reason: string) => {
    if (shutdownReason !== null) return;
    shutdownReason = reason;
    if (inFlightRequests <= 0 && pendingStdoutWrites <= 0) {
      exitOnce(0);
      return;
    }
    // The host is already gone; give in-flight requests a bounded window to
    // flush their last responses, then stop instead of leaking the process.
    const drainTimer = setTimeout(() => exitOnce(0), drainMs);
    drainTimer.unref();
  };
  const lifecycle: StdioServerLifecycle = {
    beginRequest: () => {
      inFlightRequests += 1;
    },
    endRequest: () => {
      inFlightRequests -= 1;
      settle();
    },
    beginStdoutWrite: () => {
      pendingStdoutWrites += 1;
      return () => {
        pendingStdoutWrites -= 1;
        settle();
      };
    },
  };
  activeStdioServer = lifecycle;

  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    if (shutdownReason !== null) return;
    buffer += chunk;
    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) return;
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line) continue;
      lifecycle.beginRequest();
      void handleJsonRpc(JSON.parse(line) as JsonRpcRequest).finally(() => lifecycle.endRequest());
    }
  });
  // Hosts release stdio MCP servers by closing the pipes; without these
  // handlers the gateway entry outlives their client (issue #499).
  stdin.on("end", () => shutdown("stdin end"));
  stdin.on("close", () => shutdown("stdin close"));
  stdin.on("error", () => shutdown("stdin error"));
  stdout.on("error", () => shutdown("stdout error"));
  signalTarget.on("SIGTERM", () => shutdown("SIGTERM"));
  signalTarget.on("SIGINT", () => shutdown("SIGINT"));
  if (stdin.readableEnded || stdin.destroyed) shutdown("stdin already closed");
}
