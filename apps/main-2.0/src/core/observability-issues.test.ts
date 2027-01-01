import { describe, expect, it } from "vitest";
import {
  classifyToolFailure,
  groupIssues,
  inferCacheLossCause,
  summarizeCacheLossCauses,
  summarizeIssue,
  toolFailureText,
  type IssueEvent,
} from "./observability-issues";

const DAY = 86_400_000;
const now = new Date(2026, 11, 26, 18).getTime();

function event(overrides: Partial<IssueEvent> & { daysAgo?: number; sessionKey?: string; cost?: number } = {}): IssueEvent {
  const { daysAgo = 1, sessionKey = "pi:a", cost = 0, ...rest } = overrides;
  return {
    harnessId: "pi-desktop",
    kind: "timeout",
    tool: "Bash",
    signature: "",
    message: `timed out ${daysAgo} days ago`,
    occurrence: { sessionKey, turnId: `${sessionKey}:t`, turnIndex: 0, spanId: `${sessionKey}:${daysAgo}`, at: now - daysAgo * DAY, cost },
    ...rest,
  };
}

describe("toolFailureText", () => {
  it("finds the tool's own words wherever an agent records them", () => {
    // DeepSeek Harness repeats the arguments in the error and keeps the message in the output.
    expect(toolFailureText({ input: '{"file_path":"a.ts"}', output: 'Error: cannot read "a.ts": not found', error: '{"file_path":"a.ts"}' }))
      .toBe('Error: cannot read "a.ts": not found');
    // PI-Desktop stores the call and its result together in the input.
    expect(toolFailureText({
      input: JSON.stringify({ input: { command: "sleep 300" }, output: JSON.stringify({ code: "TOOL_TIMEOUT", error: { message: "bash timed out after 240000ms and was stopped" } }) }),
      output: "",
      error: "{ \"input\": …",
    })).toBe("bash timed out after 240000ms and was stopped");
    expect(toolFailureText({ input: '{"path":"x"}', output: "", error: '{\n  "path": "x"\n}\n\nError: file is locked' })).toBe("file is locked");
    expect(toolFailureText({ input: '{"input":{"url":"x"}}', output: "", error: '{"input":{"url":"x"}}' })).toBe("");
    // Oh My Pi records the content blocks of the result.
    const blocks = JSON.stringify([{ type: "text", text: "File not found: a.ts" }, { type: "image", data: "x" }, { type: "text", text: "Try b.ts" }], null, 2);
    expect(toolFailureText({ input: "{}", output: blocks, error: "" })).toBe("File not found: a.ts\nTry b.ts");
    expect(toolFailureText({ input: "{}", output: "", error: blocks })).toBe("File not found: a.ts\nTry b.ts");
    expect(toolFailureText({ input: "{}", output: "[Compression FAILED: busy]", error: "" })).toBe("[Compression FAILED: busy]");
    // Codex writes arguments and result into one text and may keep only the start of the result.
    const codex = (result: unknown) => `input:\n{\n  "title": "output:"\n}\n\noutput:\n${JSON.stringify(result, null, 2)}`;
    expect(toolFailureText({ input: "{}", output: "", error: codex({ content: [{ type: "text", text: "GitHub API error 403" }] }) })).toBe("GitHub API error 403");
    expect(toolFailureText({ input: "{}", output: codex({ preview: '{"content":[{"type":"text","text":"host is \\"down\\""},{"ty' }), error: "" })).toBe('host is "down"');
    expect(toolFailureText({ input: "{}", output: "", error: codex({}) })).toBe("");
    expect(toolFailureText({ input: "{}", output: "", error: 'input:\n{"title":"x"}' })).toBe("");
    // A result cut off while it was stored has no readable message left.
    expect(toolFailureText({ input: JSON.stringify({ input: {}, output: '{\n  "content": "cut o' }), output: "", error: "" })).toBe("");
    const cutBlocks = '[\n  {\n    "type": "text",\n    "text": "37 lines\\nHEAD\n\n[Indexed preview truncated: 9943 characters omitted]';
    expect(toolFailureText({ input: "{}", output: cutBlocks, error: cutBlocks })).toBe("");
  });
});

describe("classifyToolFailure", () => {
  it.each([
    ["Bash", "bash timed out after 240000ms and was stopped; the command did not finish", "timeout"],
    ["Bash", "Error: This action needs approval, and the \"Don't ask\" permission mode does not prompt.", "permission"],
    ["Edit", "anchors reference lines never displayed (1182). The current content is inlined", "editUnread"],
    ["Edit", "<tool_use_error>String to replace not found in file.</tool_use_error>", "editNoMatch"],
    ["edit", "This edit anchors to lines 5-9 of src/a.ts that [src/a.ts#1] never displayed", "editUnread"],
    ["read", "Path 'src/a.ts' not found", "fileMissing"],
    ["read_file", "file does not exist", "fileMissing"],
    ["read", 'Error: cannot read "/tmp/a.png": not found', "fileMissing"],
    ["TaskWait", "task not found", "taskMissing"],
    ["mcp_filesystem_read_file", "Access denied - path outside allowed directories: /tmp/a not in /work", "pathDenied"],
    ["TaskWait", "Validation failed for tool \"TaskWait\":\n  - job: must be object", "arguments"],
    ["bash", "Error: invalid justification: expected a non-empty sentence", "arguments"],
  ])("names a known failure of %s: %s", (tool, text, kind) => {
    expect(classifyToolFailure(tool, text)?.kind).toBe(kind);
  });

  it.each([
    ["Write", "Skipped because new user input is waiting."],
    ["Bash", "bash aborted"],
    ["Edit", "The user doesn't want to proceed with this tool use. The tool use was rejected."],
    ["Bash", "Exit code 1"],
    ["Bash", "Error: in prepare, no such column: task_json"],
    ["Bash", "cat: a.txt: No such file or directory"],
    ["Bash", "curl: (28) Operation timed out after 5000 milliseconds"],
    ["Read", ""],
  ])("does not report what the user stopped or what a command itself printed: %s · %s", (tool, text) => {
    expect(classifyToolFailure(tool, text)).toBeNull();
  });

  it.each([
    // AgentRecall's own bridge and backend put their words around the message.
    ['MCP bridge request failed with 400: {"ok":false,"error":"Session backend HTTP 404: Session not found."}', "Session not found."],
    ['MCP bridge request failed with 400: {"ok":false,"error":"[\\n  {\\n \\"code\\": \\"unrecognized_keys\\", \\"path\\": [], \\"message\\": \\"Unrecognized key: limit\\"\\n  }\\n]"}', "Unrecognized key: limit"],
    ['MCP tool returned an error:\n[\n  {\n    "path": [\n      "command",\n      "keys"\n    ],\n    "message": "expected array"\n  },\n  { "path": [], "message": "too long" }\n]', "command.keys: expected array; too long"],
    ["tool call error: tool call failed for `a/b`\n\nCaused by:\n    Mcp error: -32000: Session backend exited before becoming ready.", "Session backend exited before becoming ready."],
    ["[\n  broken value\n] and more", "broken value"],
    ['HTTP 429: {"error":{"message":"slow down"}}', "HTTP 429: slow down"],
    ["cannot read {a} of [1, 2]", "cannot read {a} of [1, 2]"],
    ['no match in [{"id":1}]', 'no match in [{"id":1}]'],
  ])("takes the message out of what is wrapped around it: %s", (text, message) => {
    expect(classifyToolFailure("mcp__a__b", text)?.message).toBe(message);
  });

  it("keeps an unknown error readable and gives reworded copies of it one signature", () => {
    const first = classifyToolFailure("fetch", 'Error: HTTP 402 for "https://a.example/x" at /work/a/b.ts:12');
    const second = classifyToolFailure("fetch", 'HTTP 503 for "https://b.example/y" at /tmp/c/d.ts:7');
    expect(first).toMatchObject({ kind: "other", message: 'HTTP 402 for "https://a.example/x" at /work/a/b.ts:12' });
    expect(second?.signature).toBe(first?.signature);
  });
});

describe("groupIssues", () => {
  it("keeps one problem per agent and drops what happened only once or twice in a single session", () => {
    const issues = groupIssues([
      event({ sessionKey: "pi:a", daysAgo: 3 }),
      event({ sessionKey: "pi:b", daysAgo: 1 }),
      event({ harnessId: "codex", sessionKey: "codex:a", daysAgo: 2 }),
      event({ harnessId: "codex", sessionKey: "codex:a", daysAgo: 1 }),
      ...[1, 2, 3].map((daysAgo) => event({ kind: "other", tool: "fetch", signature: "HTTP #", sessionKey: "pi:a", daysAgo })),
      event({ kind: "other", tool: "search", signature: "HTTP #", sessionKey: "pi:a" }),
    ]);
    expect(issues.map((issue) => [issue.harnessId, issue.kind, issue.tool, issue.occurrences.length])).toEqual([
      ["pi-desktop", "timeout", null, 2],
      ["pi-desktop", "other", "fetch", 3],
    ]);
    expect(issues[0]!.occurrences.map((item) => item.sessionKey)).toEqual(["pi:a", "pi:b"]);
    expect(issues[0]!.message).toBe("timed out 1 days ago");
    expect(new Set(issues.map((issue) => issue.key)).size).toBe(2);
  });
});

describe("summarizeIssue", () => {
  const issueOf = (days: number[], cost = 1) => groupIssues(days.map((daysAgo, index) => event({ daysAgo, cost, sessionKey: `pi:${index % 2}` })))[0]!;

  it("counts only what happened in the chosen range while the trend always covers 30 days", () => {
    const issue = issueOf([0.5, 2, 20], 100);
    expect(summarizeIssue(issue, now - 7 * DAY, now)).toMatchObject({ count: 2, sessionCount: 2, cost: 200, lastAt: now - 0.5 * DAY });
    const month = summarizeIssue(issue, null, now)!;
    expect(month.count).toBe(3);
    expect(month.daily).toHaveLength(30);
    expect([month.daily[29], month.daily[27], month.daily[9]]).toEqual([1, 1, 1]);
    expect(summarizeIssue(issue, now - 0.25 * DAY, now)).toBeNull();
  });

  it("marks a trend only when the last seven days clearly differ from the seven before", () => {
    const repeat = (count: number, daysAgo: number) => Array.from({ length: count }, () => daysAgo);
    const trend = (days: number[]) => summarizeIssue(issueOf(days), null, now)!.trend;
    expect(trend(repeat(3, 2))).toBe("new");
    expect(trend([...repeat(6, 2), ...repeat(3, 10)])).toBe("more");
    expect(trend([...repeat(3, 2), ...repeat(6, 10)])).toBe("less");
    expect(trend([...repeat(6, 2), ...repeat(5, 10)])).toBeNull();
    expect(trend(repeat(6, 20))).toBeNull();
  });
});

describe("cache loss causes", () => {
  const lost = { cause: "prefix-changed" as const, cachedTokens: 0, removedTokens: 0, contextChange: null };

  it.each([
    ["a model switch before anything else", { cause: "model-switch" as const, contextChange: { toolsAdded: 1 } }, true, "model"],
    ["another provider", { contextChange: { provider: true } }, true, "provider"],
    ["loaded tools", { contextChange: { toolsAdded: 2, toolNames: ["A", "B"] } }, true, "tools"],
    ["updated tools", { contextChange: { toolsUpdated: 6, toolsAdded: 3, toolNames: ["Bash"] } }, true, "toolset"],
    ["removed tools", { contextChange: { toolsRemoved: 3 } }, true, "toolset"],
    ["another list of usable tools", { contextChange: { sections: ["tool_activation"] } }, true, "toolset"],
    ["a changed instruction file", { cachedTokens: 9_000, contextChange: { sections: ["context"], edits: [
      { part: "toolCatalog" as const, added: 1, removed: 1, lines: [] }, { part: "file" as const, file: "CLAUDE.md", added: 1, removed: 0, lines: [] },
    ] } }, true, "instructions"],
    ["any other part of the prompt", { cachedTokens: 9_000, contextChange: { sections: ["runtime"], edits: [{ part: "models" as const, added: 0, removed: 1, lines: [] }] } }, true, "settings"],
    ["removed history behind an intact start", { cachedTokens: 9_000, removedTokens: 4_000 }, true, "history"],
    ["nothing changed, yet even the start was missed", { removedTokens: 4_000 }, true, "server"],
    ["the same from an agent that records no changes", {}, false, "start"],
    ["an intact start and no other trace", { cachedTokens: 9_000 }, true, "unknown"],
  ])("names %s", (_name, entry, recordsChanges, cause) => {
    expect(inferCacheLossCause({ ...lost, ...entry }, recordsChanges)).toBe(cause);
  });

  it("adds up occurrences and cost per cause, most frequent first", () => {
    const occurrence = (cause: "tools" | "server", cost: number) => ({
      ...event().occurrence, cost, modelCall: { cause } as never,
    });
    expect(summarizeCacheLossCauses([occurrence("tools", 5), occurrence("server", 1), occurrence("server", 2), event().occurrence])).toEqual([
      { cause: "server", count: 2, cost: 3 },
      { cause: "tools", count: 1, cost: 5 },
    ]);
  });
});
