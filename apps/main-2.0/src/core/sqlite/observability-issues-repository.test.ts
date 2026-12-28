import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IndexedSession, SessionTraceEvent, TokenUsageEvent } from "../types";
import { SqliteDatabase } from "./database";
import { SqliteObservabilityIssuesRepository } from "./observability-issues-repository";
import { SQLITE_MIGRATIONS } from "./schema";
import { SqliteSessionRepository } from "./session-repository";

const now = Date.parse("2026-12-26T12:00:00Z");
const MINUTE = 60_000;

describe("SqliteObservabilityIssuesRepository", () => {
  let db: SqliteDatabase;
  let repository: SqliteObservabilityIssuesRepository;

  beforeEach(async () => {
    db = SqliteDatabase.open(":memory:", { migrations: SQLITE_MIGRATIONS });
    await db.initialize();
    repository = new SqliteObservabilityIssuesRepository(db);
  });

  afterEach(() => db.close());

  /** One Turn that starts `daysAgo` days before now, with a tool call and its result every minute. */
  async function addSession(
    id: string,
    calls: Array<{ tool: string; input: string; output: string; failed?: boolean }>,
    { daysAgo = 1, tokens = [], ...session }: Partial<IndexedSession> & { daysAgo?: number; tokens?: TokenUsageEvent[] } = {},
  ): Promise<number> {
    const start = now - daysAgo * 86_400_000;
    const traces = calls.flatMap(({ tool, input, output, failed }, index): SessionTraceEvent[] => {
      const at = start + (index + 1) * MINUTE;
      const common = { source: "claude" as const, callId: `${id}-${index}` };
      return [
        { ...common, index: index * 2, kind: "tool_call", title: tool, detail: input, timestamp: new Date(at).toISOString(), status: "unknown" },
        { ...common, index: index * 2 + 1, kind: "tool_result", title: "tool output", detail: output, timestamp: new Date(at + 30_000).toISOString(), status: failed ? "failed" : "completed" },
      ];
    });
    await new SqliteSessionRepository(db).upsertIndexedSession(
      {
        sessionKey: `claude:${id}`, rawId: id, source: "claude-cli", projectPath: "/work", filePath: `/fixtures/${id}.jsonl`,
        originalTitle: `Session ${id}`, firstQuestion: "", timestamp: start, fileMtimeMs: 1, fileSize: 1,
        prUrl: null, prNumber: null, gitBranch: null, ...session,
      },
      [
        { role: "user", content: `Question ${id}`, timestamp: new Date(start).toISOString(), index: 0 },
        { role: "assistant", content: "Done", timestamp: new Date(start + 60 * MINUTE).toISOString(), index: 1 },
      ],
      tokens,
      traces,
    );
    return start;
  }

  const timeout = { tool: "Bash", input: '{"command":"npm test"}', output: "Command timed out after 2m 0.0s", failed: true };

  it("collects the same failure across main sessions and points at each call", async () => {
    await addSession("a", [{ tool: "Write", input: '{"content":"say \\"hi\\" and more","file_path":"src/a.ts","rest":"cut o', output: "fine" }, timeout], { daysAgo: 3 });
    const start = await addSession("b", [timeout]);
    await addSession("child", [timeout], { isSubagent: true, parentSessionId: "a" });
    await addSession("old", [timeout], { daysAgo: 40 });

    const report = await repository.list("thirtyDay", now);
    expect(report.agents).toEqual([{ harnessId: "claude-code", label: "Claude Code", iconSource: "claude-cli" }]);
    expect(report.issues).toHaveLength(1);
    expect(report.issues[0]).toMatchObject({ kind: "timeout", harnessId: "claude-code", message: "Command timed out after 2m 0.0s" });
    expect(report.issues[0]!.occurrences.map((item) => [item.sessionKey, item.at, item.cost])).toEqual([
      ["claude:a", now - 3 * 86_400_000 + 2 * MINUTE, 30_000],
      ["claude:b", start + MINUTE, 30_000],
    ]);
    expect(report.issues[0]!.occurrences.map((item) => item.subject)).toEqual(["npm test", "npm test"]);
    expect(report.sessionTitles).toEqual({ "claude:a": "Session a", "claude:b": "Session b" });

    expect((await repository.steps(report.issues[0]!.occurrences[0]!)).steps.map((step) => step.input)).toEqual(["src/a.ts", "npm test"]);

    const everything = await repository.list("allTime", now);
    expect(everything.issues[0]!.occurrences.map((item) => item.sessionKey)).toEqual(["claude:old", "claude:a", "claude:b"]);
  });

  it("counts a read only when the same request returned exactly the same content", async () => {
    // Long enough to be stored compressed; the change is in the middle, where stored summaries do not look.
    const file = (middle: string) => `${"a".repeat(2_000)}${middle}${"z".repeat(2_000)}`;
    const read = (path: string, output: string) => ({ tool: "Read", input: JSON.stringify({ file_path: path }), output });
    const calls = [read("a.ts", file("1")), read("b.ts", file("1")), read("a.ts", file("2")), read("a.ts", file("2")), read("c.ts", "short"), read("c.ts", "short")];
    await addSession("a", calls);
    await addSession("b", calls);

    const { issues } = await repository.list("thirtyDay", now);
    expect(issues.map((issue) => [issue.kind, issue.message, issue.occurrences.length])).toEqual([["reread", "a.ts", 2]]);
    expect(issues[0]!.occurrences[0]!.cost).toBe(file("2").length);
  });

  it("tells why an agent that records its changes lost the cache, and points at the subagent it happened in", async () => {
    const start = now - 86_400_000;
    const call = (id: string, minute: number, cachedInputTokens: number, extra: Partial<TokenUsageEvent> = {}): TokenUsageEvent => ({
      timestamp: start + minute * MINUTE, dedupeKey: `${id}-${minute}`, model: "claude-opus-5-6",
      inputTokens: 100_000 - cachedInputTokens, cachedInputTokens, outputTokens: 10, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 100_010, ...extra,
    });
    for (const id of ["a", "b"]) {
      await addSession(id, [{ tool: "Bash", input: "{}", output: "ok" }, { tool: "Task", input: "{}", output: "ok" }, { tool: "Bash", input: "{}", output: "ok" }], {
        sessionKey: `pi-desktop:${id}`, source: "pi-desktop",
        tokens: [
          call(id, 1, 95_000), call(id, 2, 0, { contextChange: { toolsAdded: 7, toolNames: ["Browser"] } }), call(id, 3, 95_000),
          call(id, 4, 0), call(id, 5, 95_000), call(id, 6, 90_000, { conversationId: `${id}-1` }), call(id, 7, 20_000, { conversationId: `${id}-1` }),
        ],
      });
    }
    const lost = (await repository.list("thirtyDay", now)).issues.find((issue) => issue.kind === "cacheLost")!;
    const inFirst = lost.occurrences.filter((item) => item.sessionKey === "pi-desktop:a");
    expect(inFirst.map((item) => [item.modelCall!.cause, item.modelCall!.isSubagent])).toEqual([["tools", false], ["server", false], ["unknown", true]]);
    expect(inFirst[0]!.modelCall!.change).toEqual({ toolsAdded: 7, toolNames: ["Browser"] });
    const around = await repository.steps(inFirst[2]!);
    expect(around.steps.find((step) => step.spanId === inFirst[2]!.spanId)?.name).toBe("Task");

    const { at, modelCall } = inFirst[2]!;
    const bySubagent = await repository.steps({ ...inFirst[2]!, around: { at, previousAt: at - modelCall!.gapMs, isSubagent: true, callIds: [], toolNames: [] } });
    expect(bySubagent.steps.map((step) => step.name)).toEqual(["Task"]);
  });

  it("shows what ran between the two model calls and what caused the loss", async () => {
    const start = now - 86_400_000;
    const call = (id: string, minute: number, promptTokens: number, cachedInputTokens: number, extra: Partial<TokenUsageEvent> = {}): TokenUsageEvent => ({
      timestamp: start + minute * MINUTE + 1_000, dedupeKey: `${id}-${minute}`, model: "claude-opus-5-6", inputTokens: 0, cachedInputTokens, outputTokens: 10,
      cacheCreationInputTokens: promptTokens - cachedInputTokens, reasoningOutputTokens: 0, totalTokens: promptTokens + 10, ...extra,
    });
    const loadsTool = { toolsAdded: 1, toolNames: ["Browser"], route: "north" };
    const steps = Array.from({ length: 9 }, (_, index) => ({ tool: "Bash", input: JSON.stringify({ command: `step ${index + 1}` }), output: "ok" }));
    steps[5] = { tool: "TaskWait", input: '{"timeoutSeconds":600}', output: "ok" };
    steps[7] = { ...timeout, tool: "Browser" };
    for (const id of ["a", "b"]) {
      await addSession(id, steps, {
        sessionKey: `pi-desktop:${id}`, source: "pi-desktop",
        tokens: [
          call(id, 0, 24_000, 0), call(id, 1, 100_000, 95_000, { contextChange: loadsTool }), call(id, 4, 100_000, 95_000),
          call(id, 6, 101_000, 0, { contextChange: { ...loadsTool, loadedBy: `${id}-0` } }), call(id, 8, 102_000, 100_000, { contextChange: loadsTool }),
          // Replacing definitions is not a load.
          call(id, 9, 103_000, 101_000, { contextChange: { ...loadsTool, toolsUpdated: 2 } }),
        ],
      });
    }
    const lost = (await repository.list("thirtyDay", now)).issues.find((issue) => issue.kind === "cacheLost")!;
    const occurrence = lost.occurrences.find((item) => item.sessionKey === "pi-desktop:a")!;
    expect(occurrence.modelCall).toMatchObject({
      cause: "tools", cachedTokens: 0, previousCachedTokens: 95_000,
      // Both sessions loaded tools three times and lost the cache once.
      toolLoads: { total: 6, lost: 2 },
    });
    expect(occurrence.modelCall!.costUsd).toBeGreaterThan(occurrence.modelCall!.previousCostUsd);

    const { at, modelCall } = occurrence;
    const around = await repository.steps({ ...occurrence, around: { at, previousAt: at - modelCall!.gapMs, isSubagent: false, callIds: ["a-0"], toolNames: ["Browser"] } });
    // The call that loaded the tool ran earlier; afterwards only its uses show what came of it.
    expect(around.steps.map((step) => step.input)).toEqual(["step 1", "step 5", "", "npm test"]);
    expect(around.causeSpanIds).toEqual([around.steps[0]!.spanId]);
    expect(around.steps[3]).toMatchObject({ name: "Browser", failed: true, result: "Command timed out after 2m 0.0s" });
    expect(around).toMatchObject({ question: "Question a", questionAt: start });
  });

  it("names the tool of a call whose arguments hold no command, path or query", async () => {
    const wait = { tool: "TaskWait", input: '{"job":{"id":"52200858"}}', output: "task not found", failed: true };
    await addSession("a", [wait]);
    await addSession("b", [wait]);
    const [missing] = (await repository.list("thirtyDay", now)).issues;
    expect(missing).toMatchObject({ kind: "taskMissing", tool: null });
    expect(missing!.occurrences.map((item) => item.subject)).toEqual(["TaskWait", "TaskWait"]);
  });

  it("names the file of a result recorded apart from its call", async () => {
    const start = now - 86_400_000;
    const file = "/work/src/deep/a.ts";
    const read = (index: number): SessionTraceEvent => ({
      index, kind: "tool_result", source: "antigravity", title: `read_file · ${file}`, detail: "same line\n".repeat(40),
      timestamp: new Date(start + index * MINUTE).toISOString(), status: "completed", callId: `result-${index}`,
    });
    for (const id of ["a", "b"]) {
      await new SqliteSessionRepository(db).upsertIndexedSession({
        sessionKey: `antigravity:${id}`, rawId: id, source: "antigravity", projectPath: "/work", filePath: `/fixtures/${id}.db`, originalTitle: id, firstQuestion: "",
        timestamp: start, fileMtimeMs: 1, fileSize: 1, prUrl: null, prNumber: null, gitBranch: null,
      }, [{ role: "user", content: "Read", timestamp: new Date(start).toISOString(), index: 0 }], [], [read(1), read(2)]);
    }
    const reread = (await repository.list("thirtyDay", now)).issues.find((issue) => issue.kind === "reread")!;
    expect(reread).toMatchObject({ message: "deep/a.ts" });
    expect(reread.occurrences.map((item) => item.subject)).toEqual([file, file]);
    expect((await repository.steps(reread.occurrences[0]!)).steps.map((step) => step.input)).toEqual([file, file]);
  });

  it("places a lost cache at the tool call that followed it and shows the steps around it", async () => {
    const start = now - 86_400_000;
    const call = (minute: number, cachedInputTokens: number, model = "claude-opus-5-5"): TokenUsageEvent => ({
      timestamp: start + minute * MINUTE - 1_000, dedupeKey: `call-${minute}-${cachedInputTokens}`, model,
      inputTokens: 100_000 - cachedInputTokens, cachedInputTokens, outputTokens: 10, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 100_010,
    });
    const steps = Array.from({ length: 12 }, (_, index) => ({ tool: "Bash", input: JSON.stringify({ command: `step ${index + 1}` }), output: "ok" }));
    steps[11] = { ...timeout };
    const tokens = [call(1, 95_000), call(3, 0), call(4, 95_000), call(5, 95_000), call(7, 0), call(9, 0), call(10, 0, "claude-sonnet-5")];
    for (const id of ["a", "b"]) await addSession(id, steps, { tokens: tokens.map((token) => ({ ...token, dedupeKey: `${id}-${token.dedupeKey}` })) });

    const { issues } = await repository.list("thirtyDay", now);
    const lost = issues.find((issue) => issue.kind === "cacheLost")!;
    expect(lost.message).toBe("");
    const inFirst = lost.occurrences.filter((item) => item.sessionKey === "claude:a");
    expect(inFirst.map((item) => item.modelCall!.cause)).toEqual(["start", "start", "start", "model"]);
    expect(inFirst[0]).toMatchObject({ turnIndex: 0, modelCall: { promptTokens: 100_000, cachedTokens: 0, gapMs: 2 * MINUTE } });
    expect(inFirst[3]!.modelCall).toMatchObject({ previousModel: "claude-opus-5-5", model: "claude-sonnet-5" });
    expect(inFirst[0]!.cost).toBeGreaterThan(0);

    const around = await repository.steps({ turnId: inFirst[0]!.turnId, spanId: inFirst[0]!.spanId });
    expect(around.question).toBe("Question a");
    expect(around.steps.map((step) => step.input)).toEqual(["step 1", "step 2", "step 3", "step 4", "step 5", "step 6"]);
    expect(around.steps.find((step) => step.spanId === inFirst[0]!.spanId)?.input).toBe("step 3");

    const failed = issues.find((issue) => issue.kind === "timeout")!.occurrences[0]!;
    const last = (await repository.steps(failed)).steps;
    expect(last.map((step) => step.input)).toEqual(["step 7", "step 8", "step 9", "step 10", "step 11", "npm test"]);
    expect(last.at(-1)).toMatchObject({ failed: true, durationMs: 30_000, result: "Command timed out after 2m 0.0s" });
    expect(last[0]!.result).toBe("");
    expect(await repository.steps({ turnId: failed.turnId, spanId: null })).toMatchObject({ question: "Question a", steps: [] });
  });
});
