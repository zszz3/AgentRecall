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
    expect(host.querySelector(".context-offenders-card")?.textContent).toContain("core/gateway-protocol.ts");
    expect(host.querySelector(".context-busts-card")?.textContent).toContain("超 5m 缓存过期");

    const offenderBtn = host.querySelector<HTMLButtonElement>(".context-offender-row")!;
    await act(async () => offenderBtn.click());
    expect(onOpenTurn).toHaveBeenCalledWith("t1");

    const bustBtn = host.querySelector<HTMLButtonElement>(".context-bust-row")!;
    await act(async () => bustBtn.click());
    expect(onOpenTurn).toHaveBeenCalledWith("t2");
  });
});
