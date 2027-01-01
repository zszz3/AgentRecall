// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionSearchResult, SessionTurnSummary } from "../../../../core/types";
import { DetailPanel } from "./detail-panel";

const session: SessionSearchResult = {
  sessionKey: "pi:test-session",
  rawId: "test-session",
  source: "pi-cli",
  projectPath: "",
  filePath: "C:\\fixtures\\test-session.jsonl",
  originalTitle: "Test session",
  firstQuestion: "first question",
  timestamp: Date.parse("2026-08-10T10:00:00.000Z"),
  fileMtimeMs: Date.parse("2026-08-10T10:00:01.000Z"),
  fileSize: 1_024,
  prUrl: null,
  prNumber: null,
  environmentId: "local",
  environmentKind: "local",
  environmentLabel: "Local",
  tokenUsage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
  customTitle: null,
  displayTitle: "Test session",
  favorited: false,
  hidden: false,
  tags: [],
  matchSnippet: null,
  lastOpenedAt: null,
  lastResumedAt: null,
  lastActivityAt: Date.parse("2026-08-10T10:00:01.000Z"),
  messageCount: 2,
  aiSummary: null,
  aiSummaryStale: false,
};

const turn: SessionTurnSummary = {
  id: "turn-1",
  turnIndex: 0,
  sourceMessageIndex: 0,
  sourceTurnId: "turn-1",
  synthetic: false,
  status: "completed",
  startedAt: "2026-08-10T10:00:00.000Z",
  endedAt: "2026-08-10T10:00:01.000Z",
  userPreview: "user question",
  assistantPreview: "assistant answer",
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
  errorCount: 0,
  toolNames: [],
  messageCount: 2,
  spanCount: 0,
};

describe("DetailPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    Object.defineProperty(HTMLElement.prototype, "scrollBy", { configurable: true, value: vi.fn() });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function viewTab(label: string): HTMLButtonElement {
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Session view"] [role="tab"]')]
      .find((button) => button.textContent === label);
    if (!tab) throw new Error(`Missing view ${label}`);
    return tab;
  }

  async function renderPanel(overrides: Partial<Parameters<typeof DetailPanel>[0]> = {}) {
    await act(async () => root.render(
      <DetailPanel
        session={session} turns={null} turnsLoading={false} matchedTurnId={null}
        onLoadTurn={async () => null} onLoadTrajectory={async () => []} onLoadContext={async () => []}
        messages={[]} matchedContextMessages={[]} matchedMessageIndex={null} traceEvents={[]}
        loading={false} actionStatus={null} query="" liveState="closed" language="en"
        revealLabel="Explorer" showItermAction={false} messagePageSize={100} olderMessageCount={0}
        onClose={vi.fn()} onShowMore={vi.fn()} onRename={vi.fn()} onAddTag={vi.fn()} onRemoveTag={vi.fn()}
        canResume={false} canMigrate={false}
        migrationTitle="" onResume={vi.fn()} onResumeIterm={vi.fn()} onMigrate={vi.fn()}
        onCopyResume={vi.fn()} onCopyMarkdown={vi.fn()} onExportMarkdown={vi.fn()} onExportJson={vi.fn()}
        onCopyPlain={vi.fn()} onDelete={vi.fn()} onReveal={vi.fn()}
        sessionFamily={{ parent: null, children: [], truncated: false }}
        {...overrides}
      />,
    ));
  }

  it("opens the trajectory for a diagnostic and reports unavailable evidence after a reindex", async () => {
    await renderPanel({ turns: [turn], diagnosticSpanIds: ["removed"] });
    expect(viewTab("Trajectory").getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("Evidence unavailable");
  });

  it("resets the conversation scroll when opening or switching sessions", async () => {
    const flushFrame = () => act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    const scrollTo = vi.mocked(HTMLElement.prototype.scrollTo);
    await renderPanel({ turns: [turn] });
    await flushFrame();
    const body = container.querySelector<HTMLDivElement>(".detail-body")!;
    expect(scrollTo.mock.contexts.at(-1)).toBe(body);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0 });

    scrollTo.mockClear();
    await renderPanel({
      session: { ...session, sessionKey: "pi:message-session" },
      messages: [{ role: "user", content: "Start here", index: 0, timestamp: "2026-08-10T10:00:00.000Z" }],
    });
    await flushFrame();
    expect(scrollTo.mock.contexts.at(-1)).toBe(body);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0 });
  });

  it("makes the parent label part of the button that opens the parent session", async () => {
    const onOpenFamilySession = vi.fn();
    await renderPanel({
      onOpenFamilySession,
      sessionFamily: {
        parent: { ...session, sessionKey: "pi:parent", rawId: "parent", title: "Parent conversation" },
        parentOriginTurnIndex: 2,
        children: [],
        truncated: false,
      },
    });

    const button = [...container.querySelectorAll("button")]
      .find((element) => element.textContent?.startsWith("Parent session · started in Turn 3"));
    expect(button?.textContent).toContain("Parent conversation");
    await act(async () => button?.querySelector<HTMLElement>(".subagent-relation-label")?.click());
    expect(onOpenFamilySession).toHaveBeenCalledExactlyOnceWith("pi:parent");
  });

  it("opens the fork origin separately from subagents and renders no link when it is unavailable", async () => {
    const onOpenFamilySession = vi.fn();
    const fork = { ...session, sessionKey: "codex:fork", rawId: "fork", source: "codex-cli" as const, forkedFromId: "origin" };
    const family = { parent: null, children: [], truncated: false };
    await renderPanel({
      session: fork, onOpenFamilySession,
      sessionFamily: { ...family, forkOrigin: { rawId: "origin", sessionKey: "codex:origin", title: "Origin session" } },
    });
    expect(container.textContent).toContain("Forked from");
    expect(container.textContent).not.toContain("Subagent sessions");
    const link = [...container.querySelectorAll("button")].find((button) => button.textContent === "Origin session");
    expect(link).toBeDefined();
    await act(async () => link?.click());
    expect(onOpenFamilySession).toHaveBeenCalledExactlyOnceWith("codex:origin");

    await renderPanel({
      session: fork, onOpenFamilySession,
      sessionFamily: { ...family, forkOrigin: { rawId: "origin", sessionKey: null, title: null } },
    });
    expect(container.textContent).toContain("Source session is not available");
    expect(container.querySelector(".subagent-session-card")).toBeNull();
  });

  it("keeps primary session actions top-level, groups secondary actions in the More menu outside scroller, and keeps CodeWiz summary read-only", async () => {
    const onExportMarkdown = vi.fn();
    const onDelete = vi.fn();
    await renderPanel({
      turns: Array.from({ length: 101 }, (_, i) => ({ ...turn, id: `turn-${i}`, turnIndex: i })),
      onExportMarkdown,
      onDelete,
    });
    const actionButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".detail-action-group > button")];
    expect(actionButtons().some((button) => button.textContent?.includes("Explorer"))).toBe(true);
    expect(actionButtons().some((button) => button.textContent?.includes("Add Tag"))).toBe(true);
    expect(actionButtons().some((button) => button.textContent?.includes("More"))).toBe(true);
    expect(actionButtons().some((button) => button.textContent?.includes("AI Summary"))).toBe(false);

    const trigger = container.querySelector<HTMLButtonElement>('button[title="More actions"]')!;
    await act(async () => trigger.click());
    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="More actions"]')!;
    expect(menu.closest(".detail-body")).toBeNull();
    const menuItems = () => [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    for (const label of ["Migrate to…", "Copy MD", "Export MD (Complete record)", "Export JSON", "Copy Text", "Delete"]) {
      expect(menuItems().some((button) => button.textContent?.includes(label))).toBe(true);
    }
    await act(async () => menuItems().find((button) => button.textContent?.includes("Export MD (Complete record)"))!.click());
    expect(onExportMarkdown).toHaveBeenLastCalledWith(true);

    await act(async () => trigger.click());
    const deleteMenu = document.querySelector<HTMLElement>('[role="menu"][aria-label="More actions"]')!;
    await act(async () => [...deleteMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent?.includes("Delete"))!.click());
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("renders Open in Antigravity primary action when resume is unavailable and openApp is supported", async () => {
    const onOpenApp = vi.fn();
    await renderPanel({
      session: { ...session, source: "antigravity" },
      canResume: false,
      canOpenApp: true,
      onOpenApp,
      turns: [turn],
    });
    const openBtn = container.querySelector<HTMLButtonElement>(".detail-action-group > button.primary");
    expect(openBtn?.textContent).toContain("Open in Antigravity");
    await act(async () => openBtn?.click());
    expect(onOpenApp).toHaveBeenCalledOnce();
  });

  it("lists AgentRecall invocation history, switches views with Ctrl+F, and keeps virtualized turns outside chrome", async () => {
    const loadTrajectory = vi.fn(async () => [{ ...turn, messages: [], spans: [] }]);
    const loadContext = vi.fn(async () => [{
      turnId: turn.id, turnIndex: 0, occurredAt: "2026-08-10T10:00:01.000Z",
      inputTokens: 50, cachedInputTokens: 1_000, cacheCreationInputTokens: 0, outputTokens: 10,
    }]);

    await renderPanel({
      session: {
        ...session,
        createdByAgentRecall: true,
        runtimeInvocations: [{
          invocationId: "inv-1", surface: "evaluation", role: "subject", ownerReference: { runId: "run-1" },
          runtimeId: "codex", channelId: "codex-default", environmentId: "local", status: "completed",
          startedAt: 1, finishedAt: 2, relation: "created", runtimeSessionId: "test-session", runtimeTurnId: "turn-1",
        }, {
          invocationId: "legacy-wf", surface: "workflow", role: "node", ownerReference: { workflowId: "wf-1" },
          runtimeId: "codex", channelId: "codex-default", environmentId: "local", status: "completed",
          startedAt: 1, finishedAt: 2, relation: "created", runtimeSessionId: "test-session", runtimeTurnId: null,
        }],
      },
      turns: Array.from({ length: 101 }, (_, i) => ({ ...turn, id: `turn-${i}`, turnIndex: i })),
      onLoadTrajectory: loadTrajectory,
      onLoadContext: loadContext,
    });

    expect([...container.querySelectorAll(".runtime-invocation-history-item > span:first-child")].map((item) => item.textContent))
      .toEqual(["Evaluation · Subject", "Workflow · Node"]);

    expect([...container.querySelectorAll('[role="tablist"][aria-label="Session view"] [role="tab"]')]
      .map((tab) => tab.textContent)).toEqual(["Turns", "Trajectory", "Context"]);
    expect(viewTab("Turns").getAttribute("aria-selected")).toBe("true");
    await act(async () => viewTab("Trajectory").click());
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(container.querySelector(".trajectory-search input"));

    await act(async () => viewTab("Context").click());
    expect(loadContext).toHaveBeenCalledWith(session.sessionKey);

    await renderPanel({ session: { ...session, sessionKey: "pi:another-session" }, turns: Array.from({ length: 101 }, (_, i) => ({ ...turn, id: `turn-${i}`, turnIndex: i })) });
    expect(viewTab("Turns").getAttribute("aria-selected")).toBe("true");
    const turnList = container.querySelector(".turn-list");
    expect(turnList?.getAttribute("data-virtualized")).toBe("true");
    expect(turnList?.closest(".detail-body-chrome")).toBeNull();
  });

  it("shows pending indicator during Ctrl+F debounce, flushes on Enter, and scrolls to match in non-turn view", async () => {
    vi.useFakeTimers();
    try {
      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;
      await renderPanel({
        turns: null,
        messages: [
          { index: 0, role: "user", content: "alpha prompt", timestamp: "2026-07-02T09:00:00Z" },
          { index: 1, role: "assistant", content: "needle answer here", timestamp: "2026-07-02T09:00:05Z" },
        ],
      });

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
      });
      const input = container.querySelector<HTMLInputElement>(".panel-search-input")!;
      expect(input).toBeTruthy();

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "needle");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      // Must NOT flash "No matches" while debounce is pending.
      expect(container.querySelector(".panel-search-count")?.textContent).toBe("…");

      // Pressing Enter before 180ms flushes the debounced search immediately.
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".panel-search-count")?.textContent).toBe("1/1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows estimated cost in the detail header, Turns view, and Context view while omitting it when unpriced", async () => {
    const pricedSession: SessionSearchResult = {
      ...session,
      sessionKey: "claude:priced-detail",
      source: "claude-cli",
      tokenUsage: {
        inputTokens: 100_000,
        outputTokens: 20_000,
        cachedInputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 120_000,
        estimatedCostUsd: 1.86,
      },
      models: [
        { model: "claude-sonnet-4-6", calls: 4, totalTokens: 100_000, estimatedCostUsd: 1.8 },
        { model: "deepseek-flash", calls: 1, totalTokens: 20_000, estimatedCostUsd: 0.06 },
      ],
    };
    const pricedTurn: SessionTurnSummary = {
      ...turn,
      totalTokens: 60_000,
      estimatedCostUsd: 0.64,
      models: ["claude-sonnet-4-6"],
    };
    await renderPanel({
      session: pricedSession,
      turns: [pricedTurn],
      onLoadTrajectory: async () => [{ ...pricedTurn, messages: [], spans: [] }],
      onLoadContext: async () => [
        {
          turnId: pricedTurn.id,
          turnIndex: 0,
          occurredAt: "2026-08-10T10:00:01.000Z",
          inputTokens: 10_000,
          cachedInputTokens: 40_000,
          cacheCreationInputTokens: 0,
          outputTokens: 1_000,
          model: "claude-sonnet-4-6",
          estimatedCostUsd: 0.057,
        },
      ],
    });
    expect(container.querySelector(".detail-meta-cost")?.textContent).toBe("~$1.86");
    expect(container.querySelector(".detail-meta-cost")?.getAttribute("title")).toContain("claude-sonnet-4-6 $1.80 · deepseek-flash $0.06");
    expect([...container.querySelectorAll(".detail-model-chip")].map((node) => node.textContent)).toEqual([
      "claude-sonnet-4-6 · 1 prompt · 100K · $1.80 · 97%",
      "deepseek-flash · 1 prompt · 20K · $0.06 · 3%",
    ]);

    await act(async () => viewTab("Turns").click());
    expect(container.querySelector(".turn-card-meta")?.textContent).toContain("claude-sonnet-4-6");
    expect(container.querySelector(".turn-card-cost")?.textContent).toBe("~$0.64");

    // Clicking a model pill jumps straight to the Context & Model Spend tab
    await act(async () => container.querySelector<HTMLButtonElement>(".detail-model-chip")!.click());
    expect(viewTab("Context").getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector(".context-stats")?.textContent).toContain("Est. cost~$0.06");
    expect(container.querySelector(".context-model-table")?.textContent).toContain("claude-sonnet-4-6");
    const svg = container.querySelector<SVGSVGElement>(".context-chart svg")!;
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 300, width: 200, height: 300, x: 0, y: 0, toJSON: () => ({}) });
    await act(async () => {
      svg.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 1 }));
    });
    expect(container.querySelector(".context-tip")?.textContent).toContain("claude-sonnet-4-6 · ~$0.06");

    // Alias model IDs (e.g. claude-opus-5.5 and claude-opus-5-5) merge into one telemetry pill with cache savings.
    await renderPanel({
      session: {
        ...pricedSession,
        tokenUsage: {
          inputTokens: 100_000,
          outputTokens: 20_000,
          cachedInputTokens: 1_000_000,
          cacheCreationInputTokens: 50_000,
          reasoningOutputTokens: 0,
          totalTokens: 1_170_000,
          estimatedCostUsd: 1.09,
        },
        models: [
          { model: "anthropic/claude-sonnet-4.6", calls: 2, totalTokens: 600_000, estimatedCostUsd: 0.55 },
          { model: "claude-sonnet-4-6", calls: 2, totalTokens: 570_000, estimatedCostUsd: 0.54 },
        ],
      },
      turns: [pricedTurn],
    });
    expect([...container.querySelectorAll(".detail-model-chip")].map((node) => node.textContent)).toEqual([
      "claude-sonnet-4-6 · 1 prompt",
    ]);
    expect(container.querySelector(".detail-telemetry-saved")?.textContent).toBe("Saved $2.70");
    expect(container.querySelector(".detail-meta-cost")?.getAttribute("title")).toContain("Est. cache savings: $2.70");

    // Unpriced sessions render no cost marker anywhere in header or telemetry strip.
    await renderPanel({ session, turns: [turn] });
    expect(container.querySelector(".detail-header")?.textContent).not.toContain("$");
    expect(container.querySelector(".detail-telemetry-strip")).toBeNull();
  });

  it("renders inline without modal backdrop, omits favorite button, and scopes keyboard shortcuts to focus", async () => {
    const scrollBy = vi.mocked(HTMLElement.prototype.scrollBy);
    scrollBy.mockClear();
    const outsideInput = document.createElement("input");
    document.body.append(outsideInput);
    outsideInput.focus();

    try {
      await renderPanel({ inline: true, turns: [turn] });
      expect(container.querySelector(".detail-backdrop")).toBeNull();
      expect(container.querySelector(".detail.detail-inline")).not.toBeNull();
      expect(container.querySelector(".favorite-button")).toBeNull();
      expect(container.querySelector('button[aria-label="Close"]')).not.toBeNull();
      expect([...container.querySelectorAll('[role="tablist"][aria-label="Session view"] [role="tab"]')]
        .map((tab) => tab.textContent)).toEqual(["Turns", "Trajectory", "Context"]);
      await act(async () => viewTab("Turns").click());

      // While focus is outside the inline reading stage, Ctrl+F and ArrowDown leave sidebar controls alone.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".panel-search-input")).toBeNull();
      expect(scrollBy).not.toHaveBeenCalled();

      // Once focus is inside the inline reading stage, Ctrl+F opens in-conversation search.
      const inlineSection = container.querySelector<HTMLElement>(".detail-inline")!;
      inlineSection.focus();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(container.querySelector(".panel-search-input")).not.toBeNull();
    } finally {
      outsideInput.remove();
    }
  });
});
