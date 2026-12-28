import { describe, expect, it } from "vitest";
import {
  buildContextTreemapTiles,
  buildSessionContextWaffle,
  observeCacheLifetimes,
  summarizeSessionPromptCalls,
  type RawHarnessCallRecord,
} from "./harness-observability";

describe("harness-observability", () => {
  it("sizes the session context waffle by the latest reported window", () => {
    const sample = {
      turnId: "t1", turnIndex: 0, occurredAt: "2026-12-08T10:00:00.000Z", inputTokens: 100_000,
      cachedInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 100, model: "gpt-5",
    };
    const attribution = { referencePromptTokens: 0, buckets: [] };
    const waffle = (reportedWindows: Array<number | undefined>) => buildSessionContextWaffle({
      samples: reportedWindows.map((reportedWindow, index) => ({
        ...sample,
        turnIndex: index,
        turnId: `turn-${index}`,
        inputTokens: sample.inputTokens + index * 10_000,
        ...(reportedWindow !== undefined ? { reportedWindow } : {}),
      })),
      attribution,
    });
    expect(waffle([800_000, 400_000])).toMatchObject({
      windowTokens: 400_000, freeTokens: 290_000, headroom: { estimatedCallsRemaining: 29 },
    });
    expect(waffle([828_400, undefined, -1]).windowTokens).toBe(828_400);
    expect(waffle([undefined]).windowTokens).toBe(272_000);
    expect(waffle([90_000])).toMatchObject({ windowTokens: 100_000, freeTokens: 0 });
  });

  it("maps a session context window onto 100 proportional waffle cells and predicts remaining calls before compaction", () => {
    const waffle = buildSessionContextWaffle({
      samples: [
        {
          turnId: "t1",
          turnIndex: 0,
          occurredAt: "2026-12-08T10:00:00.000Z",
          inputTokens: 4_000,
          cachedInputTokens: 36_000,
          cacheCreationInputTokens: 0,
          outputTokens: 500,
          model: "claude-opus-5-5",
        },
        {
          turnId: "t2",
          turnIndex: 1,
          occurredAt: "2026-12-08T10:01:00.000Z",
          inputTokens: 10_000,
          cachedInputTokens: 40_000,
          cacheCreationInputTokens: 0,
          outputTokens: 600,
          model: "claude-opus-5-5",
        },
        {
          turnId: "t3",
          turnIndex: 2,
          occurredAt: "2026-12-08T10:02:00.000Z",
          inputTokens: 10_000,
          cachedInputTokens: 50_000,
          cacheCreationInputTokens: 0,
          outputTokens: 700,
          model: "claude-opus-5-5",
        },
      ],
      attribution: {
        referencePromptTokens: 60_000,
        buckets: [
          { id: "tool_outputs", estimatedTokens: 24_000, sharePercent: 40, itemCount: 5 },
          { id: "dialogue_and_reasoning", estimatedTokens: 12_000, sharePercent: 20, itemCount: 6 },
          { id: "tool_and_mcp_schemas", estimatedTokens: 14_000, sharePercent: 23.3, itemCount: 20 },
          { id: "system_and_instructions", estimatedTokens: 10_000, sharePercent: 16.7, itemCount: 3 },
        ],
      },
      components: {
        status: "ok",
        source: "claude-cli",
        format: "claude",
        components: [
          { kind: "system_instructions", title: "System prompt", fidelity: "full", text: "S".repeat(6_000) },
          { kind: "developer_instructions", title: "CLAUDE.md", fidelity: "full", text: "C".repeat(4_000) },
          { kind: "tool_inventory", title: "Tools", fidelity: "listing", items: ["Read", "Edit", "Bash", "mcp__github__search", "mcp__slack__post"] },
        ],
      },
      primaryModel: "claude-opus-5-5",
    });

    expect(waffle.windowTokens).toBe(200_000);
    expect(waffle.usedTokens).toBe(60_000);
    expect(waffle.usedPercent).toBe(30);
    expect(waffle.freeTokens).toBe(140_000);
    expect(waffle.cells).toHaveLength(100);
    expect(waffle.cells.filter((c) => c === "free_space")).toHaveLength(70);
    expect(waffle.segments.some((s) => s.id === "mcp_tools" && s.tokens > 0)).toBe(true);
    expect(waffle.segments.some((s) => s.id === "project_instructions" && s.tokens > 0)).toBe(true);
    expect(waffle.headroom.medianGrowthTokens).toBe(10_000);
    expect(waffle.headroom.estimatedCallsRemaining).toBe(14);

    const tiles = buildContextTreemapTiles({
      waffle,
      topOffenders: [
        { id: "o1", turnId: "t1", toolName: "Read", targetLabel: "src/core/gateway.ts", estimatedTokens: 16_000 },
        { id: "o2", turnId: "t2", toolName: "Bash", targetLabel: "npm test", estimatedTokens: 8_000 },
      ],
      layerLabels: {
        system_prompt: "System",
        project_instructions: "CLAUDE.md",
        builtin_tools: "Tools",
        mcp_tools: "MCP",
        skills_and_memory: "Skills",
        dialogue: "Chat",
        tool_outputs: "Tool outputs",
        free_space: "Free",
      },
    });
    expect(tiles.some((t) => t.isFree)).toBe(true);
    expect(tiles.some((t) => t.label.includes("gateway.ts") && t.turnId === "t1")).toBe(true);
    expect(tiles.every((t) => t.wPct > 0 && t.hPct > 0)).toBe(true);
  });

  it("reports cache breaks with their cause, skipping compactions and sources without cache data", () => {
    const base = Date.parse("2026-12-08T09:00:00.000Z");
    const call = (minute: number, prompt: number, cached: number, model = "claude-opus-4-6"): RawHarnessCallRecord => ({
      source: "claude-cli",
      sessionKey: "claude:s1",
      occurredAtMs: base + minute * 60_000,
      model,
      inputTokens: prompt - cached,
      cachedInputTokens: cached,
      cacheCreationInputTokens: 0,
      outputTokens: 500,
      isSubagent: false,
    });
    const summary = summarizeSessionPromptCalls([
      call(0, 40_000, 0),
      call(1, 42_000, 39_000),
      call(2, 44_000, 2_000), // rewritten prefix two minutes later
      call(3, 46_000, 43_000),
      call(20, 48_000, 0), // idle past the 5-minute lifetime
      call(21, 50_000, 47_000),
      call(22, 51_000, 0, "claude-sonnet-4-5"), // different model, separate cache
      call(23, 52_000, 50_000, "claude-sonnet-4-5"),
      call(24, 30_000, 0, "claude-sonnet-4-5"), // compaction shrank the prompt
    ]);

    expect(summary.cacheBreaks.map((entry) => [entry.callIndex, entry.cause])).toEqual([
      [3, "prefix-changed"],
      [5, "idle-expired"],
      [7, "model-switch"],
    ]);
    const idle = summary.cacheBreaks[1]!;
    expect(idle.gapMs).toBe(17 * 60_000);
    expect(idle.extraCostUsd).toBeGreaterThan(0);

    // Opus 4.6 bills $5 plain input, $6.25 cache write and $0.50 cache read per million tokens.
    const extra = (missed: Partial<RawHarnessCallRecord>, model?: string) =>
      summarizeSessionPromptCalls([
        call(0, 100_000, 0, model), call(1, 100_000, 99_000, model), { ...call(2, 100_000, 0, model), ...missed },
      ]).cacheBreaks.at(-1)!.extraCostUsd;
    expect(extra({})).toBeCloseTo(0.45);
    expect(extra({ inputTokens: 0, cacheCreationInputTokens: 100_000 })).toBeCloseTo(0.575);
    expect(extra({}, "model-without-a-price")).toBe(0);

    const noCacheData = summarizeSessionPromptCalls([call(0, 40_000, 0), call(1, 42_000, 0), call(2, 44_000, 0)]);
    expect(noCacheData.cacheBreaks).toEqual([]);
  });

  const cachedCall = (minute: number, prompt: number, cached: number, overrides: Partial<RawHarnessCallRecord> = {}): RawHarnessCallRecord => ({
    source: "pi-desktop", sessionKey: "pi-desktop:s1", occurredAtMs: Date.parse("2026-12-08T09:00:00.000Z") + minute * 60_000,
    model: "claude-opus-5-6", inputTokens: prompt - cached, cachedInputTokens: cached, cacheCreationInputTokens: 0, outputTokens: 500, isSubagent: false, ...overrides,
  });

  it("compares a call only with the previous call of its own conversation", () => {
    const subagent = { conversationId: "call-1" };
    const summary = summarizeSessionPromptCalls([
      cachedCall(0, 40_000, 0),
      cachedCall(1, 41_000, 40_000),
      cachedCall(2, 12_000, 0, subagent),
      cachedCall(3, 42_000, 41_000),
      cachedCall(4, 13_000, 11_000, subagent),
      cachedCall(5, 14_000, 2_000, subagent),
      cachedCall(6, 43_000, 42_000),
    ]);
    expect(summary.cacheBreaks).toMatchObject([{ conversationId: "call-1", callIndex: 3, gapMs: 60_000, cachedTokens: 2_000 }]);
    expect(summary.callCount).toBe(7);
  });

  it("keeps what changed before a lost cache and how much earlier content is gone", () => {
    const change = { toolsAdded: 1, toolNames: ["Browser"] };
    const [tools, removed] = summarizeSessionPromptCalls([
      cachedCall(0, 40_000, 0),
      cachedCall(1, 42_000, 0, { contextChange: change }),
      cachedCall(2, 43_000, 42_000),
      cachedCall(3, 38_000, 9_000),
    ]).cacheBreaks;
    expect(tools).toMatchObject({ contextChange: change, removedTokens: 0 });
    // The previous call sent 43,000 tokens and its 500-token reply should have been added to them.
    expect(removed).toMatchObject({ contextChange: null, removedTokens: 5_500 });
  });

  it("learns from the record how long each agent and model keeps its cache", () => {
    const returns = (model: string, survived: number, lost: number) => Array.from({ length: survived + lost }, (_, index) => [
      cachedCall(0, 40_000, 0, { model }),
      cachedCall(20, 41_000, index < survived ? 40_000 : 0, { model }),
    ]);
    const lifetimes = observeCacheLifetimes([...returns("hour", 6, 1), ...returns("minutes", 1, 6), ...returns("rare", 2, 0)]);
    const cause = (model: string, minutes: number) => summarizeSessionPromptCalls(
      [cachedCall(0, 40_000, 0, { model }), cachedCall(1, 40_500, 40_000, { model }), cachedCall(1 + minutes, 41_000, 0, { model })], lifetimes,
    ).cacheBreaks.map((entry) => [entry.cause, entry.lifetimeMs / 60_000]);
    expect(cause("hour", 20)).toEqual([["prefix-changed", 60]]);
    expect(cause("hour", 61)).toEqual([["idle-expired", 60]]);
    expect(cause("minutes", 20)).toEqual([["idle-expired", 5]]);
    // Too few returns to tell, so the shorter lifetime is assumed.
    expect(cause("rare", 20)).toEqual([["idle-expired", 5]]);
  });
});
