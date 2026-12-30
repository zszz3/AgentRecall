import { expect, it } from "vitest";
import { mcpCallTarget, summarizeMcpCalls, type McpCallRecord } from "./mcp-usage";

it("tells which server and tool a call went to in every way agents write it", () => {
  const servers = ["agent-recall", "agent-recall-extra", "file system"];
  expect(mcpCallTarget("mcp__node_repl__js", "", servers)).toEqual({ server: "node_repl", tool: "js" });
  expect(mcpCallTarget("mcp__agent-recall__get_session", "", servers)).toEqual({ server: "agent-recall", tool: "get_session" });
  // PI-Desktop and Antigravity join the names with one underscore, which only the configured names can split.
  expect(mcpCallTarget("mcp_agent_recall_search_sessions", "", servers)).toEqual({ server: "agent-recall", tool: "search_sessions" });
  expect(mcpCallTarget("mcp_agent_recall_extra_run", "", servers)).toEqual({ server: "agent-recall-extra", tool: "run" });
  expect(mcpCallTarget("mcp_file_system_read", "", servers)).toEqual({ server: "file system", tool: "read" });
  expect(mcpCallTarget("mcp_agentherd_herd_ack", "", servers)).toEqual({ server: "agentherd", tool: "herd_ack" });
  // DeepSeek Harness sends every call through one tool; long arguments are cut off while they are stored.
  expect(mcpCallTarget("mcp_bridge_call", '{"connector":"agent-recall","tool":"get_session","arguments":{}}', servers)).toEqual({ server: "agent-recall", tool: "get_session" });
  expect(mcpCallTarget("mcp_bridge_call", '{"tool": "js", "connector": "node_repl", "arguments": {"code": "aaa', servers)).toEqual({ server: "node_repl", tool: "js" });
  expect(mcpCallTarget("mcp_bridge_list_tools", "{}", servers)).toBeNull();
});

const noon = new Date(2026, 11, 29, 12).getTime();
const DAY = 86_400_000;
let id = 0;
function call(overrides: Partial<McpCallRecord>): McpCallRecord {
  return {
    server: "filesystem", tool: "read", source: "pi-desktop", occurredAt: noon, sessionKey: "a", sessionTitle: "A", projectPath: "/work/a",
    spanId: String(id += 1), failure: null, ...overrides,
  };
}

it("sums up the calls of a server by day, reason, Session and tool", () => {
  const denied = "Access denied - path outside allowed directories: /x/1.png not in /allowed";
  const [usage, other] = summarizeMcpCalls([
    call({ occurredAt: noon - DAY }),
    call({ failure: denied, occurredAt: noon - 2 }),
    call({ failure: denied.replace("1.png", "2.png"), sessionKey: "b", sessionTitle: "B", occurredAt: noon - 1 }),
    call({ failure: denied, occurredAt: noon, tool: "stat", spanId: "last" }),
    call({ failure: "Unknown MCP tool: serch" }),
    // The user or the agent stopped it: a call, but nothing that is wrong with the server.
    call({ failure: "Request cancelled" }),
    // These never reached the server.
    call({ failure: "Error: Skipped because new user input is waiting." }),
    call({ failure: "Call ToolSearch to activate mcp_filesystem_read before using it." }),
    call({ server: "File_System", tool: "read" }),
    call({ server: "FILESYSTEM", source: "zcode-cli" }),
  ]);

  expect(usage).toMatchObject({ server: "filesystem", calls: 7, failures: 4, lastUsedAt: noon });
  expect(usage!.days).toEqual([
    { day: new Date(2026, 11, 28).getTime(), calls: 1, failures: 0 },
    { day: new Date(2026, 11, 29).getTime(), calls: 6, failures: 4 },
  ]);
  expect(usage!.problems.map(({ kind, count, message }) => [kind, count, message])).toEqual([["pathDenied", 3, denied], ["toolMissing", 1, "Unknown MCP tool: serch"]]);
  expect(usage!.problems[0]!.sessions).toEqual([
    { sessionKey: "a", title: "A", source: "pi-desktop", projectPath: "/work/a", lastAt: noon, count: 2, failures: 2, spanId: "last", tools: ["stat", "read"] },
    expect.objectContaining({ sessionKey: "b", count: 1 }),
  ]);
  expect(usage!.sessions.map(({ sessionKey, count, failures }) => [sessionKey, count, failures])).toEqual([["a", 6, 3], ["b", 1, 1]]);
  expect(usage!.tools).toEqual([{ name: "read", calls: 6, failures: 3 }, { name: "stat", calls: 1, failures: 1 }]);
  expect(other).toMatchObject({ server: "File_System", calls: 1 });
});

it("puts the ways servers word one reason together", () => {
  const [usage] = summarizeMcpCalls([
    "TimeoutError: locator.click: Timeout 30000ms exceeded.", "MCP tool returned an error:\nTimeout waiting for locator combobox >> nth=2.", "browser 命令 screenshot 超时（10000ms）",
    "tools/call timed out after 60000ms",
    'MCP bridge request failed with 400: {"ok":false,"error":"[{\\"path\\":[\\"query\\"],\\"message\\":\\"Too small: expected string to have >=1 characters\\"}]"}',
    "Tool input failed inputSchema validation", "Session backend HTTP 400: 读取参数无效，请检查 sessionKey 和消息分页。",
    "fetch failed",
  ].map((failure, index) => call({ failure, occurredAt: noon - index })));
  expect(usage!.problems.map(({ kind, count, message }) => [kind, count, message])).toEqual([
    ["timeout", 4, "TimeoutError: locator.click: Timeout 30000ms exceeded."],
    ["arguments", 3, "query: Too small: expected string to have >=1 characters"],
    ["other", 1, "fetch failed"],
  ]);
});
