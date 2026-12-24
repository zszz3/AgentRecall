import { describe, expect, it } from "vitest";
import type { GatewayRequestRecord } from "../shared/ipc/model-gateway";
import {
  analyzeCacheBustEvents,
  analyzeContextAttribution,
  analyzeSessionAnomalies,
  diagnoseTurns,
  diagnosticImpact,
  buildTrajectoryWaterfall,
} from "./session-observability";
import type { SessionContextSample, SessionTraceSpan, SessionTurnDetail } from "./types";

function makeSpan(overrides: Partial<SessionTraceSpan> & { id: string; name: string }): SessionTraceSpan {
  return {
    id: overrides.id,
    parentSpanId: overrides.parentSpanId ?? null,
    spanIndex: overrides.spanIndex ?? 0,
    kind: overrides.kind ?? "tool",
    name: overrides.name,
    status: overrides.status ?? "completed",
    startedAt: overrides.startedAt ?? "2026-12-08T10:00:01.000Z",
    endedAt: overrides.endedAt ?? "2026-12-08T10:00:02.000Z",
    callId: overrides.callId ?? overrides.id,
    input: overrides.input ?? null,
    output: overrides.output ?? null,
    error: overrides.error ?? null,
    attributes: overrides.attributes ?? {},
  };
}

function makeTurn(overrides: Partial<SessionTurnDetail> & { id: string; turnIndex: number }): SessionTurnDetail {
  return {
    id: overrides.id,
    turnIndex: overrides.turnIndex,
    sourceMessageIndex: overrides.sourceMessageIndex ?? overrides.turnIndex * 2,
    synthetic: overrides.synthetic ?? false,
    status: overrides.status ?? "completed",
    startedAt: overrides.startedAt ?? "2026-12-08T10:00:00.000Z",
    endedAt: overrides.endedAt ?? "2026-12-08T10:00:10.000Z",
    durationMs: overrides.durationMs ?? 10_000,
    timeToFirstTokenMs: overrides.timeToFirstTokenMs ?? null,
    userPreview: overrides.userPreview ?? "Fix bug",
    assistantPreview: overrides.assistantPreview ?? "Done",
    inputTokens: overrides.inputTokens ?? 2_000,
    outputTokens: overrides.outputTokens ?? 600,
    cachedInputTokens: overrides.cachedInputTokens ?? 24_000,
    cacheCreationInputTokens: overrides.cacheCreationInputTokens ?? 0,
    reasoningOutputTokens: overrides.reasoningOutputTokens ?? 0,
    totalTokens: overrides.totalTokens ?? 26_600,
    estimatedCostUsd: overrides.estimatedCostUsd ?? 0.08,
    models: overrides.models ?? ["claude-opus-5-5"],
    errorCount: overrides.errorCount ?? 0,
    toolNames: overrides.toolNames ?? [],
    messageCount: overrides.messageCount ?? 2,
    spanCount: overrides.spans?.length ?? 0,
    messages: overrides.messages ?? [
      {
        messageIndex: overrides.turnIndex * 2,
        sourceMessageIndex: overrides.turnIndex * 2,
        role: "user",
        content: "Please fix the failing test",
        timestamp: "2026-12-08T10:00:00.000Z",
      },
      {
        messageIndex: overrides.turnIndex * 2 + 1,
        sourceMessageIndex: overrides.turnIndex * 2 + 1,
        role: "assistant",
        content: "Updated the implementation.",
        timestamp: "2026-12-08T10:00:09.500Z",
      },
    ],
    spans: overrides.spans ?? [],
  };
}

describe("session-observability", () => {
  it("distinguishes progress from repeats and counts overlapping time and output only once", () => {
    const calls = [1, 2, 3].map((n) => makeSpan({
      id: String(n), name: "Bash", input: { command: "test" }, output: { text: "x".repeat(19000) },
    }));
    const diagnose = (spans: SessionTraceSpan[]) => diagnoseTurns([makeTurn({ id: "t", turnIndex: 0, spans })]).diagnostics;
    const findings = diagnose(calls);
    expect(findings.map((item) => item.rule)).toEqual(["repeat"]);
    const impact = diagnosticImpact(findings);
    expect(impact.duration).toBe(1000);
    expect(impact.tokens).toBeGreaterThanOrEqual(15000);
    expect(diagnosticImpact([...findings, ...findings])).toEqual(impact);
    const edit = makeSpan({ id: "edit", name: "Edit", input: { file_path: "app.ts" } });
    expect(diagnose([calls[0]!, edit, ...calls.slice(1)]).some((item) => item.rule === "repeat")).toBe(false);
    expect(diagnose(calls.map((span) => ({ ...span, output: { text: span.id } })))).toEqual([]);
    expect(diagnose(calls.flatMap((span) => [{ ...edit, id: "edit-" + span.id },
      { ...span, status: "failed" as const, output: null, error: "error " + span.id }]))).toEqual([]);
  });

  it("does not penalize reading 26 distinct files in a single turn, even with a large output", () => {
    const turn = makeTurn({ id: "review", turnIndex: 0, inputTokens: 90_000,
      spans: Array.from({ length: 26 }, (_, index) => makeSpan({
        id: String(index), name: "Read", input: { file_path: "src/" + index + ".ts" },
        output: { text: "x".repeat(index === 0 ? 52_000 : 3000) },
      })),
    });
    expect(analyzeSessionAnomalies([turn])).toMatchObject({ anomalies: [], healthScore: 100 });
    expect(diagnoseTurns([turn])).toMatchObject({ diagnostics: [], largeOutputs: [{ spanId: "0" }] });
  });

  it("detects edit-test thrashing doom loops while allowing paginated file reads", () => {
    const paginatedReads: SessionTraceSpan[] = [
      makeSpan({ id: "r1", spanIndex: 0, name: "Read", input: { file_path: "/repo/src/huge.ts", offset: 1, limit: 200 } }),
      makeSpan({ id: "r2", spanIndex: 1, name: "Read", input: { file_path: "/repo/src/huge.ts", offset: 201, limit: 200 } }),
      makeSpan({ id: "r3", spanIndex: 2, name: "Read", input: { file_path: "/repo/src/huge.ts", offset: 401, limit: 200 } }),
    ];

    const thrashSpans: SessionTraceSpan[] = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      thrashSpans.push(
        makeSpan({
          id: `edit-${cycle}`,
          spanIndex: 3 + cycle * 2,
          name: "Edit",
          input: { file_path: "/repo/src/parser.ts" },
        }),
        makeSpan({
          id: `test-${cycle}`,
          spanIndex: 4 + cycle * 2,
          name: "Bash",
          status: "failed",
          input: { command: "cd /repo && npm test" },
          error: "AssertionError: expected 1 to equal 2",
        }),
      );
    }

    const report = analyzeSessionAnomalies([
      makeTurn({ id: "t1", turnIndex: 0, spans: [...paginatedReads, ...thrashSpans] }),
    ]);

    const doomLoops = report.anomalies.filter((a) => a.kind === "doom_loop");
    expect(doomLoops).toHaveLength(1);
    expect(doomLoops[0]!.targetLabel).toBe("src/parser.ts");
    expect(doomLoops[0]!.count).toBe(3);
    expect(doomLoops[0]!.severity).toBe("critical");
    expect(report.healthScore).toBeLessThan(90);
  });

  it("attributes every failure once when a repeat, burst and high failure rate overlap", () => {
    const spans = ["same", "same", "same", "a", "b", "c", "", "d", "", "e"].map((error, index) =>
      makeSpan({ id: String(index), name: "Bash", input: { command: "test" },
        status: error ? "failed" : "completed", error: error || null }));
    const turn = makeTurn({ id: "t", turnIndex: 0, spans });
    const { bySpanId } = analyzeSessionAnomalies([turn]);
    expect([...bySpanId.values()].every((items) => items.length === 1)).toBe(true);
    const { diagnostics } = diagnoseTurns([turn]);
    const byFirstCall = diagnostics.sort((a, b) => a.evidence[0]!.spanId.localeCompare(b.evidence[0]!.spanId));
    expect(byFirstCall.map((item) => [item.rule, item.evidence.map((span) => span.spanId)])).toEqual([
      ["repeat", ["0", "1", "2"]],
      ["errors", ["3", "4", "5"]],
      ["errors", ["7"]],
      ["errors", ["9"]],
    ]);
  });

  it("does not report a tool-wide failure rate as a second occurrence for each burst", () => {
    const spans = Array.from({ length: 14 }, (_, n) => [0, 1, 2, 3].map((i) =>
      makeSpan({ id: n + "-" + i, name: "Read", status: i === 3 ? "completed" : "failed" }))).flat();
    const { diagnostics } = diagnoseTurns([makeTurn({ id: "t", turnIndex: 0, spans })]);
    expect(diagnostics).toHaveLength(14);
    expect(new Set(diagnostics.flatMap((d) => d.evidence.map((item) => item.spanId))).size).toBe(42);
  });

  it("keeps real tool failures separate from large outputs", () => {
    const giantLog = "x".repeat(52_000);
    const turn = makeTurn({
      id: "t1",
      turnIndex: 0,
      spans: [
        makeSpan({
          id: "mcp-1",
          spanIndex: 0,
          name: "mcp__github__search_code",
          status: "failed",
          error: "HTTP 502 Bad Gateway",
        }),
        makeSpan({
          id: "mcp-2",
          spanIndex: 1,
          name: "mcp__github__get_file",
          status: "failed",
          error: "HTTP 502 Bad Gateway",
        }),
        makeSpan({
          id: "mcp-3",
          spanIndex: 2,
          name: "mcp__github__list_pulls",
          status: "failed",
          error: "HTTP 502 Bad Gateway",
        }),
        makeSpan({
          id: "dump-1",
          spanIndex: 3,
          name: "Bash",
          input: { command: "cat build.log" },
          output: { text: giantLog },
        }),
      ],
    });

    const report = analyzeSessionAnomalies([turn]);
    expect(report.anomalies.some((a) => a.kind === "error_storm" && a.count === 3)).toBe(true);
    expect(report.anomalies).toHaveLength(1);
    expect(report.bySpanId.has("dump-1")).toBe(false);
  });

  it("classifies cache bust root causes: 5m TTL expiry, model switch, prefix mutation, and compaction", () => {
    const samples: SessionContextSample[] = [
      {
        turnId: "t1",
        turnIndex: 0,
        occurredAt: "2026-12-08T10:00:00.000Z",
        inputTokens: 1_000,
        cachedInputTokens: 45_000,
        cacheCreationInputTokens: 2_000,
        outputTokens: 500,
        model: "claude-opus-4-6",
      },
      // 12 minutes later on the same model -> 5m TTL expired!
      {
        turnId: "t2",
        turnIndex: 1,
        occurredAt: "2026-12-08T10:12:00.000Z",
        inputTokens: 800,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 48_000,
        outputTokens: 600,
        model: "claude-opus-4-6",
      },
      // Warm hit right after
      {
        turnId: "t2",
        turnIndex: 1,
        occurredAt: "2026-12-08T10:12:20.000Z",
        inputTokens: 500,
        cachedInputTokens: 48_800,
        cacheCreationInputTokens: 900,
        outputTokens: 400,
        model: "claude-opus-4-6",
      },
      // 30s later switched to Sonnet -> model_switch!
      {
        turnId: "t3",
        turnIndex: 2,
        occurredAt: "2026-12-08T10:12:50.000Z",
        inputTokens: 700,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 50_200,
        outputTokens: 450,
        model: "claude-sonnet-4-6",
      },
      // Warm hit on Sonnet
      {
        turnId: "t3",
        turnIndex: 2,
        occurredAt: "2026-12-08T10:13:10.000Z",
        inputTokens: 400,
        cachedInputTokens: 50_900,
        cacheCreationInputTokens: 500,
        outputTokens: 300,
        model: "claude-sonnet-4-6",
      },
      // 20s later same model, no compaction, yet full cache rewrite -> prefix_mutation!
      {
        turnId: "t4",
        turnIndex: 3,
        occurredAt: "2026-12-08T10:13:30.000Z",
        inputTokens: 600,
        cachedInputTokens: 4_000,
        cacheCreationInputTokens: 48_000,
        outputTokens: 400,
        model: "claude-sonnet-4-6",
      },
      // Compaction drops total from ~52.6K to 18K and rewrites cache -> compaction_rebuild!
      {
        turnId: "t5",
        turnIndex: 4,
        occurredAt: "2026-12-08T10:14:00.000Z",
        inputTokens: 500,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 17_500,
        outputTokens: 350,
        model: "claude-sonnet-4-6",
      },
    ];

    const busts = analyzeCacheBustEvents(samples);
    expect(busts.map((b) => b.reason)).toEqual([
      "ttl_expired",
      "model_switch",
      "prefix_mutation",
      "compaction_rebuild",
    ]);
    expect(busts[0]!.idleGapMs).toBe(12 * 60 * 1_000);
    expect(busts[0]!.extraCostUsd).not.toBeNull();
    expect(busts[0]!.extraCostUsd!).toBeGreaterThan(0.1);
    expect(busts[1]!.fromModel).toBe("claude-opus-4-6");
    expect(busts[1]!.toModel).toBe("claude-sonnet-4-6");
  });

  it("builds multi-lane waterfall tracks with parallel concurrency savings and bottleneck detection", () => {
    const turn = makeTurn({
      id: "t1",
      turnIndex: 0,
      startedAt: "2026-12-08T10:00:00.000Z",
      endedAt: "2026-12-08T10:00:10.000Z",
      durationMs: 10_000,
      timeToFirstTokenMs: 600,
      spans: [
        // Two overlapping 3s reads from t=2s..5s (saves 3s in parallel!)
        makeSpan({
          id: "s-read-a",
          spanIndex: 0,
          name: "Read",
          startedAt: "2026-12-08T10:00:02.000Z",
          endedAt: "2026-12-08T10:00:05.000Z",
          input: { file_path: "/repo/a.ts" },
        }),
        makeSpan({
          id: "s-read-b",
          spanIndex: 1,
          name: "Grep",
          startedAt: "2026-12-08T10:00:02.200Z",
          endedAt: "2026-12-08T10:00:05.000Z",
          input: { pattern: "LocalModelGateway" },
        }),
        // Bottleneck 3.5s test run from t=6s..9.5s
        makeSpan({
          id: "s-bash",
          spanIndex: 2,
          name: "Bash",
          startedAt: "2026-12-08T10:00:06.000Z",
          endedAt: "2026-12-08T10:00:09.500Z",
          input: { command: "vitest run" },
        }),
      ],
    });

    const waterfall = buildTrajectoryWaterfall([turn]);
    expect(waterfall.turns).toHaveLength(1);
    const track = waterfall.turns[0]!;
    expect(track.maxConcurrency).toBe(2);
    expect(track.parallelSavedMs).toBe(2_800);
    expect(track.toolBusyMs).toBe(6_500);
    expect(track.llmInferenceMs).toBe(3_500);
    expect(waterfall.slowestBar?.spanId).toBe("s-bash");
    expect(track.bars.some((b) => b.kind === "llm" && b.ttftRatio !== null)).toBe(true);
    expect(track.bars.find((b) => b.spanId === "s-bash")?.isBottleneck).toBe(true);
  });

  it("attributes context window tokens from wire-level Gateway payloads and ranks top offenders", () => {
    const turn = makeTurn({
      id: "t1",
      turnIndex: 0,
      spans: [
        makeSpan({
          id: "s-big",
          spanIndex: 0,
          name: "Read",
          input: { file_path: "/repo/src/core/gateway-protocol.ts" },
          output: { text: "a".repeat(24_000) },
        }),
      ],
    });
    const samples: SessionContextSample[] = [
      {
        turnId: "t1",
        turnIndex: 0,
        occurredAt: "2026-12-08T10:00:05.000Z",
        inputTokens: 4_000,
        cachedInputTokens: 36_000,
        cacheCreationInputTokens: 0,
        outputTokens: 800,
        model: "claude-opus-5-5",
      },
    ];
    const gatewayReq: GatewayRequestRecord = {
      id: "gw-1",
      timestamp: Date.parse("2026-12-08T10:00:04.000Z"),
      agentId: "claude-code",
      sessionId: "sess-123",
      incomingFormat: "anthropic",
      requestedModel: "claude-opus-5-5",
      upstreamProviderName: "Anthropic",
      upstreamModel: "claude-opus-5-5",
      fallbackUsed: false,
      statusCode: 200,
      ttftMs: 420,
      durationMs: 2_420,
      inputTokens: 4_000,
      cachedInputTokens: 36_000,
      outputTokens: 120,
      outputTokensPerSec: 60,
      wirePrompt: {
        systemChars: 20_000,
        toolSchemaChars: 30_000,
        toolCount: 28,
        dialogueChars: 10_000,
        toolResultChars: 40_000,
        messageCount: 6,
      },
      stopReason: "end_turn",
      error: null,
    };

    const attribution = analyzeContextAttribution({
      turns: [turn],
      samples,
      gatewayRequests: [gatewayReq],
      sessionRawId: "sess-123",
    });

    expect(attribution.precision).toBe("wire");
    expect(attribution.referencePromptTokens).toBe(40_000);
    expect(attribution.gateway?.p50TtftMs).toBe(420);
    expect(attribution.gateway?.avgTokensPerSec).toBe(60);
    const toolOutputsBucket = attribution.buckets.find((b) => b.id === "tool_outputs");
    expect(toolOutputsBucket?.sharePercent).toBe(40);
    expect(toolOutputsBucket?.estimatedTokens).toBe(16_000);
    expect(attribution.topOffenders).toHaveLength(1);
    expect(attribution.topOffenders[0]!.targetLabel).toBe("core/gateway-protocol.ts");
  });
});
