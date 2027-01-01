// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionContextComponents } from "../../../../core/session-context-components";
import type { SessionContextSample, SessionTurnDetail } from "../../../../core/types";
import type { GatewayRequestRecord } from "../../../../shared/ipc/model-gateway";
import { ContextView } from "./context-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

describe("ContextView profiler", () => {
  it("renders wire-level context space attribution, top token offenders, and cache-bust root-cause diagnostics", async () => {
    const samples: SessionContextSample[] = [
      {
        turnId: "t1",
        turnIndex: 0,
        occurredAt: "2026-12-08T10:00:00.000Z",
        inputTokens: 1_500,
        cachedInputTokens: 42_000,
        cacheCreationInputTokens: 1_500,
        outputTokens: 600,
        model: "claude-opus-4-6",
      },
      {
        turnId: "t2",
        turnIndex: 1,
        occurredAt: "2026-12-08T10:15:00.000Z",
        inputTokens: 900,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 48_000,
        outputTokens: 700,
        model: "claude-opus-4-6",
      },
    ];

    const trajectory: SessionTurnDetail[] = [
      {
        id: "t1",
        turnIndex: 0,
        sourceMessageIndex: 0,
        synthetic: false,
        status: "completed",
        startedAt: "2026-12-08T10:00:00.000Z",
        endedAt: "2026-12-08T10:00:08.000Z",
        userPreview: "Inspect gateway",
        assistantPreview: "Done",
        inputTokens: 1_500,
        outputTokens: 600,
        cachedInputTokens: 42_000,
        reasoningOutputTokens: 0,
        totalTokens: 44_100,
        models: ["claude-opus-4-6"],
        errorCount: 0,
        toolNames: ["Read"],
        messageCount: 1,
        spanCount: 1,
        messages: [],
        spans: [
          {
            id: "sp-read-big",
            parentSpanId: null,
            spanIndex: 0,
            kind: "tool",
            name: "Read",
            status: "completed",
            startedAt: "2026-12-08T10:00:01.000Z",
            endedAt: "2026-12-08T10:00:02.000Z",
            callId: "c1",
            input: { file_path: "/repo/src/core/gateway-protocol.ts" },
            output: { text: "x".repeat(30_000) },
            error: null,
            attributes: { traceKind: "tool_call" },
          },
        ],
      },
    ];

    const gatewayRequests: GatewayRequestRecord[] = [
      {
        id: "gw-1",
        timestamp: Date.parse("2026-12-08T10:00:02.000Z"),
        agentId: "claude-code",
        sessionId: "claude:s1",
        incomingFormat: "anthropic",
        requestedModel: "claude-opus-4-6",
        upstreamProviderName: "Anthropic",
        upstreamModel: "claude-opus-4-6",
        fallbackUsed: false,
        statusCode: 200,
        ttftMs: 380,
        durationMs: 1_880,
        inputTokens: 1_500,
        cachedInputTokens: 42_000,
        outputTokens: 90,
        outputTokensPerSec: 60,
        wirePrompt: {
          systemChars: 15_000,
          toolSchemaChars: 25_000,
          toolCount: 22,
          dialogueChars: 10_000,
          toolResultChars: 50_000,
          messageCount: 4,
        },
        stopReason: "end_turn",
        error: null,
      },
    ];

    const contextComponents: SessionContextComponents = {
      status: "ok",
      source: "claude-cli",
      format: "claude",
      components: [
        {
          kind: "system_instructions",
          title: "Claude Code System Prompt",
          fidelity: "full",
          sourceHint: "system",
          text: "s".repeat(4_000),
        },
        {
          kind: "developer_instructions",
          title: "CLAUDE.md",
          fidelity: "full",
          sourceHint: "CLAUDE.md",
          text: "p".repeat(6_000),
        },
        {
          kind: "tool_inventory",
          title: "Active Tools",
          fidelity: "listing",
          sourceHint: "tools",
          items: ["Read", "Edit", "Bash", "mcp__github__get_pr", "mcp__linear__list_issues"],
        },
        {
          kind: "skill_listing",
          title: "Skills",
          fidelity: "listing",
          sourceHint: "skills",
          items: ["dsh-code-review", "agent-experience"],
        },
      ],
    };

    const onOpenTurn = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ContextView
          sessionKey="claude:s1"
          version="1"
          language="zh"
          matchedTurnId={null}
          onOpenTurn={onOpenTurn}
          loadContext={async () => samples}
          loadTrajectory={async () => trajectory}
          loadGatewayRequests={async () => gatewayRequests}
          loadContextComponents={async () => contextComponents}
        />,
      );
    });

    expect(host.querySelector(".context-gateway-strip")?.textContent).toContain("TTFT P50 380ms");
    expect(host.querySelector(".context-gateway-strip")?.textContent).toContain("60 tok/s");
    expect(host.querySelector(".context-attribution-card")?.textContent).toContain("网关报文字节实测");
    expect(host.querySelectorAll(".context-waffle-cell")).toHaveLength(100);
    expect(host.querySelector(".context-attribution-card")?.textContent).toContain("项目规范 (CLAUDE.md / AGENTS.md)");
    expect(host.querySelector(".context-attribution-card")?.textContent).toContain("MCP 工具与说明");
    expect(host.querySelector(".context-headroom-pill")?.textContent).toContain("预计还可运行");
    expect(host.querySelector(".context-diagnostics-card")?.textContent).toContain("超 5m 缓存过期");

    const bustBtn = host.querySelector<HTMLButtonElement>(".context-bust-row")!;
    await act(async () => bustBtn.click());
    expect(onOpenTurn).toHaveBeenCalledWith("t2");

    const offendersTab = [...host.querySelectorAll<HTMLButtonElement>(".context-diag-tab")]
      .find((el) => el.textContent?.includes("Top 上下文吞金"))!;
    await act(async () => offendersTab.click());
    expect(host.querySelector(".context-diagnostics-card")?.textContent).toContain("core/gateway-protocol.ts");

    const offenderBtn = host.querySelector<HTMLButtonElement>(".context-offender-row")!;
    await act(async () => offenderBtn.click());
    expect(onOpenTurn).toHaveBeenCalledWith("t1");

    // Single-column stacked breakdown mode renders full-width waffle attribution in a balanced grid when >2 items.
    expect(host.querySelector(".context-breakdown-grid")).not.toBeNull();
    expect(host.querySelector(".context-attr-grid")?.getAttribute("data-layout")).toBe("grid");
    const attrItems = [...host.querySelectorAll(".context-attr-item")];
    if (attrItems.length % 2 === 1) {
      expect(attrItems.at(-1)?.classList.contains("is-span-full")).toBe(true);
    }
  });

  it("clamps a final turn label near the right edge with text-anchor=end", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    const samples: SessionContextSample[] = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        turnId: "t1",
        turnIndex: 0,
        occurredAt: `2026-10-01T10:00:${String(idx).padStart(2, "0")}.000Z`,
        inputTokens: 10_000,
        cachedInputTokens: 20_000 * (idx + 1),
        cacheCreationInputTokens: 0,
        outputTokens: 500,
      })),
      {
        turnId: "t2",
        turnIndex: 1,
        occurredAt: "2026-10-01T10:01:00.000Z",
        inputTokens: 5_000,
        cachedInputTokens: 15_000,
        cacheCreationInputTokens: 0,
        outputTokens: 200,
      },
    ];
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ContextView
          sessionKey="antigravity:clip-check"
          version="1"
          language="zh"
          matchedTurnId={null}
          onOpenTurn={vi.fn()}
          loadContext={async () => samples}
          loadTrajectory={async () => []}
          loadGatewayRequests={async () => []}
          loadContextComponents={async () => null}
        />,
      );
    });
    const labels = [...host.querySelectorAll<SVGTextElement>(".context-turn-label")];
    const lastLabel = labels.at(-1);
    expect(lastLabel?.textContent).toBe("第 2 轮");
    expect(lastLabel?.getAttribute("text-anchor")).toBe("end");
  });

  it("renders a dash instead of totalTokens in the Output column when per-direction output is unavailable", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ContextView
          session={{
            sessionKey: "codex:fallback",
            rawId: "fallback",
            source: "codex-cli",
            projectPath: "/repo",
            filePath: "/repo/session.jsonl",
            originalTitle: "Fallback session",
            customTitle: null,
            displayTitle: "Fallback session",
            firstQuestion: "Check fallback",
            messageCount: 2,
            timestamp: 1000,
            lastActivityAt: 2000,
            fileMtimeMs: 2000,
            fileSize: 100,
            prUrl: null,
            prNumber: null,
            environmentId: "local",
            environmentKind: "local",
            environmentLabel: "Local",
            tokenUsage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 12_000_000 },
            models: [{ model: "gpt-6.3-astra", calls: 10, totalTokens: 12_000_000, estimatedCostUsd: 14.82 }],
            favorited: false,
            hidden: false,
            tags: [],
            matchSnippet: null,
            lastOpenedAt: null,
            lastResumedAt: null,
            aiSummary: null,
            aiSummaryStale: false,
          }}
          sessionKey="codex:fallback"
          version="1"
          language="zh"
          matchedTurnId={null}
          onOpenTurn={vi.fn()}
          loadContext={async () => []}
          loadTrajectory={async () => [{
            id: "t-fallback",
            turnIndex: 0,
            sourceMessageIndex: 0,
            synthetic: false,
            status: "completed",
            startedAt: "2026-12-08T10:00:00.000Z",
            endedAt: "2026-12-08T10:00:08.000Z",
            userPreview: "Inspect fallback",
            assistantPreview: "Done",
            inputTokens: 4_400_000,
            outputTokens: 120_000,
            cachedInputTokens: 800_000,
            reasoningOutputTokens: 0,
            totalTokens: 5_320_000,
            models: ["gpt-6.3-astra"],
            errorCount: 0,
            toolNames: ["Read"],
            messageCount: 1,
            spanCount: 0,
            messages: [{ messageIndex: 0, sourceMessageIndex: 0, role: "user", content: "Inspect fallback", timestamp: "2026-12-08T10:00:00.000Z" }],
            spans: [],
          }]}
          loadGatewayRequests={async () => []}
          loadContextComponents={async () => null}
        />,
      );
    });
    expect(host.querySelector(".context-stats")).toBeNull();
    expect(host.querySelector(".context-attribution-card")).toBeNull();
    const rowCells = [...host.querySelectorAll(".context-model-row:not(.is-head) > .context-model-cell")];
    expect(rowCells.at(-1)?.textContent).toBe("—");
    expect(host.querySelector(".context-model-row:not(.is-head)")?.textContent).not.toContain("12M");
  });

  it("adapts KPI columns and stacks sparse waffle attribution items", async () => {
    const samples: SessionContextSample[] = [
      {
        turnId: "t1",
        turnIndex: 0,
        occurredAt: "2026-12-08T10:00:00.000Z",
        inputTokens: 1_200,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        outputTokens: 300,
        model: "local-custom-model",
        reportedWindow: 200_000,
      },
    ];
    const trajectory: SessionTurnDetail[] = [
      {
        id: "t1",
        turnIndex: 0,
        sourceMessageIndex: 0,
        synthetic: false,
        status: "completed",
        startedAt: "2026-12-08T10:00:00.000Z",
        endedAt: "2026-12-08T10:00:05.000Z",
        userPreview: "Explain layout",
        assistantPreview: "Sure",
        inputTokens: 1_200,
        outputTokens: 300,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 1_500,
        models: ["local-custom-model"],
        errorCount: 0,
        toolNames: ["Read"],
        messageCount: 1,
        spanCount: 1,
        messages: [{ messageIndex: 0, sourceMessageIndex: 0, role: "user", content: "Explain layout ".repeat(300), timestamp: "2026-12-08T10:00:00.000Z" }],
        spans: [
          {
            id: "sp1",
            parentSpanId: null,
            spanIndex: 0,
            kind: "tool",
            name: "Read",
            status: "completed",
            startedAt: "2026-12-08T10:00:01.000Z",
            endedAt: "2026-12-08T10:00:02.000Z",
            callId: "c1",
            input: { file_path: "/repo/a.ts" },
            output: { text: "x".repeat(2_000) },
            error: null,
            attributes: { traceKind: "tool_call" },
          },
        ],
      },
    ];

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <ContextView
          sessionKey="codex:unpriced"
          version="1"
          language="zh"
          matchedTurnId={null}
          onOpenTurn={vi.fn()}
          loadContext={async () => samples}
          loadTrajectory={async () => trajectory}
          loadGatewayRequests={async () => []}
          loadContextComponents={async () => null}
        />,
      );
    });
    expect(host.querySelector(".context-stats")?.getAttribute("data-cols")).toBe("3");
    expect(host.querySelectorAll(".context-kpi-card")).toHaveLength(3);
    expect(host.querySelector(".context-attr-grid")?.getAttribute("data-layout")).toBe("grid");

    await act(async () => {
      root!.render(
        <ContextView
          session={{
            sessionKey: "codex:model-cost",
            rawId: "model-cost",
            source: "codex-cli",
            projectPath: "/repo",
            filePath: "/repo/session.jsonl",
            originalTitle: "Model cost fallback",
            customTitle: null,
            displayTitle: "Model cost fallback",
            firstQuestion: "Check cost",
            messageCount: 2,
            timestamp: 1000,
            lastActivityAt: 2000,
            fileMtimeMs: 2000,
            fileSize: 100,
            prUrl: null,
            prNumber: null,
            environmentId: "local",
            environmentKind: "local",
            environmentLabel: "Local",
            tokenUsage: { inputTokens: 12_000, outputTokens: 800, cachedInputTokens: 36_000, reasoningOutputTokens: 0, totalTokens: 48_800 },
            models: [
              { model: "local-custom-model", calls: 1, totalTokens: 30_000, estimatedCostUsd: 1.25 },
              { model: "other-local-model", calls: 1, totalTokens: 18_800, estimatedCostUsd: 0.75 },
            ],
            favorited: false,
            hidden: false,
            tags: [],
            matchSnippet: null,
            lastOpenedAt: null,
            lastResumedAt: null,
            aiSummary: null,
            aiSummaryStale: false,
          }}
          sessionKey="codex:model-cost"
          version="1"
          language="zh"
          matchedTurnId={null}
          onOpenTurn={vi.fn()}
          loadContext={async () => samples}
          loadTrajectory={async () => trajectory}
          loadGatewayRequests={async () => []}
          loadContextComponents={async () => null}
        />,
      );
    });
    expect(host.querySelector(".context-stats")?.getAttribute("data-cols")).toBe("4");
    expect(host.querySelectorAll(".context-kpi-card")).toHaveLength(4);
    expect(host.querySelector(".context-stats")?.textContent).toContain("$2.00");
  });
});
