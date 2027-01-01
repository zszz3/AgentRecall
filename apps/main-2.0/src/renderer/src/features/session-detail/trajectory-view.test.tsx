// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionContextSample, SessionTraceSpan, SessionTurnDetail, SessionTurnMessage } from "../../../../core/types";
import { contextChart, sampleContextIndices } from "./context-chart";
import { TrajectoryView } from "./trajectory-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  // happy-dom lays nothing out; give the virtualized ledger a viewport to fill.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

function message(messageIndex: number, role: SessionTurnMessage["role"], content: string, timestamp: string): SessionTurnMessage {
  return { messageIndex, sourceMessageIndex: messageIndex, role, content, timestamp };
}

function call(id: string, spanIndex: number, overrides: Partial<SessionTraceSpan> = {}): SessionTraceSpan {
  return {
    id,
    parentSpanId: null,
    spanIndex,
    kind: "tool",
    name: "bash",
    status: "completed",
    startedAt: "2026-01-01T00:00:04Z",
    endedAt: "2026-01-01T00:00:06Z",
    callId: id,
    input: null,
    output: null,
    error: null,
    attributes: { traceKind: "tool_call" },
    ...overrides,
  };
}

function turn(id: string, turnIndex: number, messages: SessionTurnMessage[], spans: SessionTraceSpan[]): SessionTurnDetail {
  return {
    id,
    turnIndex,
    sourceMessageIndex: 0,
    synthetic: false,
    status: spans.some((span) => span.status === "failed") ? "failed" : "completed",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:00:10Z",
    userPreview: "",
    assistantPreview: "",
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 12_000,
    errorCount: 0,
    toolNames: [],
    messageCount: messages.length,
    spanCount: spans.length,
    messages,
    spans,
  };
}

const preview = [
  turn("t1", 0, [
    message(0, "user", "List the files", "2026-01-01T00:00:00Z"),
    message(1, "assistant", "Two files.", "2026-01-01T00:00:10Z"),
  ], [
    call("ls", 0, { input: { text: "ls -la" }, output: { text: "a.md b.md…" } }),
    call("cat", 1, {
      parentSpanId: "ls",
      input: { text: "cat a.md" },
      attributes: { traceKind: "tool_call", tool: { executionEvidence: "static-only" } },
    }),
  ]),
  turn("t2", 1, [message(0, "user", "Run the tests", "2026-01-01T00:00:00Z")], [
    call("step", 0, {
      kind: "event",
      name: "Model step",
      callId: null,
      startedAt: "2026-01-01T00:00:01Z",
      endedAt: "2026-01-01T00:00:03Z",
      attributes: { traceKind: "event", eventType: "deepseek.step" },
    }),
    call("test", 1, { status: "failed", input: { text: "npm test" }, error: "1 failed" }),
  ]),
];

const fullFirstTurn: SessionTurnDetail = {
  ...preview[0],
  spans: [
    { ...preview[0].spans[0], output: { text: "a.md\nb.md\nthe full listing" } },
    preview[0].spans[1],
  ],
};

async function render(options: {
  diagnosticSpanIds?: string[];
  loadTrajectory?: (sessionKey: string) => Promise<SessionTurnDetail[]>;
  onLoadTurn?: (turnId: string) => Promise<SessionTurnDetail | null>;
  loadContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
} = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const loadTrajectory = options.loadTrajectory ?? vi.fn(async () => preview);
  const onLoadTurn = options.onLoadTurn ?? vi.fn(async () => fullFirstTurn);
  const loadContext = options.loadContext ?? vi.fn(async () => []);
  await act(async () => {
    root!.render(
      <TrajectoryView
        diagnosticSpanIds={options.diagnosticSpanIds}
        sessionKey="deepseek:s1"
        version="1"
        language="en"
        matchedTurnId={null}
        findRequest={0}
        loadTrajectory={loadTrajectory}
        loadContext={loadContext}
        onLoadTurn={onLoadTurn}
      />,
    );
  });
  return { host, loadTrajectory, onLoadTurn, loadContext };
}

function rowTexts(element: HTMLElement): string[] {
  return [...element.querySelectorAll<HTMLElement>(".trajectory-ledger [data-row-kind]")].map((row) =>
    [...row.children].map((part) => part.textContent!.replace(/\s+/g, " ").trim()).filter(Boolean).join(" "));
}

function button(element: HTMLElement, label: string): HTMLButtonElement {
  const found = [...element.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

describe("TrajectoryView", () => {
  it("opens the requested tool call and navigates between diagnostic spans", async () => {
    const { host: element } = await render({ diagnosticSpanIds: ["test", "ls"], onLoadTurn: async (id) => preview.find((t) => t.id === id)! });
    const selected = () => element.querySelector('.trajectory-slot[data-evidence] [aria-current="true"]')?.textContent;
    expect(selected()).toContain("npm test");
    await act(async () => button(element, "Next evidence").click());
    expect(selected()).toContain("ls -la");
    expect(element.querySelector(".trajectory-inspector")?.textContent).toContain("a.md");
  });

  it("lists one line per message and call under each Turn, newest Turn last", async () => {
    const { host: element, loadTrajectory } = await render();

    expect(loadTrajectory).toHaveBeenCalledWith("deepseek:s1");
    expect(element.querySelector(".trajectory-count")?.textContent).toBe("2 Turns · 3 calls");
    expect(rowTexts(element)).toEqual([
      expect.stringMatching(/^Turn 1 List the files /),
      expect.stringMatching(/^Turn 2 Run the tests /),
    ]);
    await act(async () => button(element, "Unfold all").click());
    expect(rowTexts(element)).toEqual([
      expect.stringMatching(/^Turn 1 .*10s .*12K/),
      "User List the files",
      expect.stringMatching(/^Tool bash ls -la → a\.md b\.md… 2\.0s$/),
      expect.stringMatching(/^Subcall bash cat a\.md 2\.0s$/),
      "Assistant Two files.",
      expect.stringMatching(/^Turn 2 /),
      "User Run the tests",
      "Assistant (called tools only) 2.0s",
      expect.stringMatching(/^Tool bash npm test → 1 failed Failed 2\.0s$/),
    ]);
  });

  it("folds subcalls and calls from the toolbar and searches what is folded", async () => {
    const { host: element } = await render();
    await act(async () => button(element, "Unfold all").click());

    await act(async () => button(element, "Subcalls").click());
    expect(button(element, "Subcalls").getAttribute("aria-pressed")).toBe("false");
    expect(rowTexts(element)).toContainEqual(expect.stringMatching(/^Tool bash ls -la → a\.md b\.md… \+1 2\.0s$/));

    const search = element.querySelector<HTMLInputElement>(".trajectory-search input")!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(search, "cat a");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rowTexts(element)).toEqual([
      expect.stringMatching(/^Turn 1 /),
      expect.stringMatching(/^Tool bash ls -la/),
      expect.stringMatching(/^Subcall bash cat a\.md/),
    ]);

    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(search, "");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(element, "Calls").click());
    expect(rowTexts(element).some((text) => text.startsWith("Tool"))).toBe(false);
  });

  it("folds a Turn from its header to one line that says what was asked, and unfolds it again", async () => {
    vi.useFakeTimers();
    try {
      const { host: element } = await render();
      const header = () => element.querySelector<HTMLButtonElement>("button[data-row-kind=turn]")!;
      expect(header().getAttribute("aria-expanded")).toBe("false");
      expect(button(element, "Unfold all")).toBeDefined();

      // Single-turn unfold immediately reveals child rows and shifts subsequent Turn 2 down via FLIP.
      await act(async () => header().click());
      expect(header().getAttribute("aria-expanded")).toBe("true");
      expect(rowTexts(element)).toHaveLength(6);
      const turnSlots = () => [...element.querySelectorAll<HTMLElement>(".trajectory-slot")]
        .filter((slot) => slot.querySelector('button[data-row-kind="turn"]'));
      const secondAfterExpand = turnSlots()[1]!;
      expect(secondAfterExpand.dataset.shiftPhase).toBe("expand");
      expect(secondAfterExpand.dataset.shifting).toBeTruthy();
      expect((secondAfterExpand.firstElementChild as HTMLElement).style.getPropertyValue("--flip-from-y")).toBe("-128px");

      // Single-turn fold immediately removes child rows and shifts subsequent Turn 2 up from prior offset.
      await act(async () => header().click());
      expect(header().getAttribute("aria-expanded")).toBe("false");
      expect(rowTexts(element)).toEqual([
        expect.stringMatching(/^Turn 1 List the files .*2 calls/),
        expect.stringMatching(/^Turn 2 /),
      ]);
      const secondAfterCollapse = turnSlots()[1]!;
      expect(secondAfterCollapse.dataset.shiftPhase).toBe("collapse");
      expect(secondAfterCollapse.dataset.shifting).toBeTruthy();
      expect((secondAfterCollapse.firstElementChild as HTMLElement).style.getPropertyValue("--flip-from-y")).toBe("128px");

      await act(async () => { vi.advanceTimersByTime(230); });
      expect(element.querySelectorAll(".trajectory-slot[data-shifting]")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds and unfolds every Turn at once, and still searches what is folded", async () => {
    const { host: element } = await render();
    await act(async () => button(element, "Unfold all").click());

    await act(async () => button(element, "Fold all").click());
    expect(rowTexts(element)).toEqual([expect.stringMatching(/^Turn 1 /), expect.stringMatching(/^Turn 2 /)]);

    const search = element.querySelector<HTMLInputElement>(".trajectory-search input")!;
    const type = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, text);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("npm test");
    expect(rowTexts(element)).toEqual([expect.stringMatching(/^Turn 2 /), expect.stringMatching(/^Tool bash npm test/)]);
    expect(button(element, "Unfold all").disabled).toBe(true);

    await type("");
    expect(rowTexts(element)).toHaveLength(2);

    // The match the reader picked stays in sight, now among its neighbours.
    await type("npm test");
    await act(async () => element.querySelector<HTMLElement>("[data-row-kind=span]")!.click());
    await type("");
    expect(element.querySelector('[aria-current="true"]')?.textContent).toContain("npm test");
    expect(rowTexts(element)).toHaveLength(5);

    await act(async () => button(element, "Fold all").click());
    await act(async () => button(element, "Unfold all").click());
    expect(rowTexts(element)).toHaveLength(9);
  });

  it("unfolds the Turn of the evidence it moves to without losing count of the rest", async () => {
    const { host: element } = await render({ diagnosticSpanIds: ["test", "ls"], onLoadTurn: async (id) => preview.find((t) => t.id === id)! });
    await act(async () => button(element, "Fold all").click());
    expect(element.querySelector(".obs-head-controls")?.textContent).toContain("Evidence 1/2");

    await act(async () => button(element, "Next evidence").click());
    expect(element.querySelector(".obs-head-controls")?.textContent).toContain("Evidence 2/2");
    expect(element.querySelector('[aria-current="true"]')?.textContent).toContain("ls -la");
    expect(rowTexts(element)).toHaveLength(6);
  });

  it("opens a call with its full input and output from the loaded Turn", async () => {
    const { host: element, onLoadTurn } = await render();
    await act(async () => button(element, "Unfold all").click());

    const callRow = [...element.querySelectorAll<HTMLElement>("[data-row-kind=span]")][0];
    await act(async () => callRow.click());

    expect(onLoadTurn).toHaveBeenCalledWith("t1");
    expect(callRow.getAttribute("aria-current")).toBe("true");
    const inspector = element.querySelector<HTMLElement>(".trajectory-inspector")!;
    expect(inspector.querySelector("h3")?.textContent).toBe("bash");
    expect([...inspector.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual([
      "ls -la",
      "a.md\nb.md\nthe full listing",
    ]);

    await act(async () => button(inspector, "Close").click());
    expect(element.querySelector(".trajectory-inspector")).toBeNull();
  });

  it("summarizes JSON tool inputs cleanly in the ledger while preserving search", async () => {
    const jsonToolTurn = turn("t-json", 0, [], [
      call("j1", 0, {
        name: "run_command",
        input: { text: JSON.stringify({ CommandLine: "git status -sb", WaitMsBeforeAsync: 5000 }) },
      }),
    ]);
    const { host: element } = await render({ loadTrajectory: async () => [jsonToolTurn] });
    expect(rowTexts(element)[1]).toContain("git status -sb");
    expect(rowTexts(element)[1]).not.toContain("WaitMsBeforeAsync");
  });

  it("says why the trajectory could not load", async () => {
    const { host: element } = await render({
      loadTrajectory: async () => {
        throw new Error("Error invoking remote method 'session:trajectory': Error: database closed");
      },
    });

    expect(element.querySelector("[role=alert]")?.textContent).toContain("database closed");
    expect(element.querySelector("[role=alert]")?.textContent).not.toContain("invoking remote method");
  });

  it("draws the context each model call sent above the ledger and names the Turn under the pointer", async () => {
    const turnIds = preview.map((turn) => turn.id);
    const call = (turnIndex: number, occurredAt: string, cached: number): SessionContextSample => ({
      turnId: turnIds[turnIndex], turnIndex, occurredAt, inputTokens: 10, cachedInputTokens: cached, cacheCreationInputTokens: 0, outputTokens: 5,
    });
    const { loadContext } = await render({
      loadContext: vi.fn(async () => [
        call(0, "2026-11-23T08:00:01.000Z", 90_000),
        call(0, "2026-11-23T08:00:03.000Z", 180_000),
        call(1, "2026-11-23T08:01:01.000Z", 40_000),
      ]),
    });

    expect(loadContext).toHaveBeenCalledWith("deepseek:s1");
    expect(host!.querySelector(".trajectory-lanes")).toBeNull();
    // Context line is collapsed by default behind a toolbar toggle.
    expect(host!.querySelector(".trajectory-context")).toBeNull();
    await act(async () => button(host!, "Context").click());
    const chart = host!.querySelector<SVGSVGElement>(".trajectory-context svg")!;
    expect(host!.querySelector(".trajectory-context-label")?.textContent).toBe("Context180K");
    expect(host!.querySelectorAll(".trajectory-context-compaction")).toHaveLength(1);

    chart.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 80, width: 900, height: 80, x: 0, y: 0, toJSON: () => ({}) });
    act(() => {
      chart.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 890 }));
    });
    expect(host!.querySelector(".trajectory-context-tip")?.textContent).toBe("Turn 2 · context 40,010 · after a compaction");
  });

  it("opens at the message a search found, marks the keyword, and drops the old filter for the next hit", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const loaders = { loadTrajectory: async () => preview, loadContext: async () => [], onLoadTurn: async () => fullFirstTurn };
    const show = (target: { sessionKey: string; matchedTurnId: string | null; matchedMessageIndex: number | null; query: string }) =>
      act(async () => root!.render(<TrajectoryView version="1" language="en" findRequest={0} {...loaders} {...target} />));
    const current = () => host!.querySelector('[aria-current="true"]')?.textContent;

    await show({ sessionKey: "s1", matchedTurnId: "t1", matchedMessageIndex: 1, query: "files" });
    expect(current()).toContain("Two files.");
    expect([...host.querySelectorAll(".trajectory-inspector mark")].map((mark) => mark.textContent)).toEqual(["files"]);
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(host.querySelector(".trajectory-inspector mark"));

    const search = host.querySelector<HTMLInputElement>(".trajectory-search input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "npm");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await show({ sessionKey: "s1", matchedTurnId: "t1", matchedMessageIndex: 0, query: "list" });
    expect(search.value).toBe("");
    expect(current()).toContain("List the files");

    await show({ sessionKey: "s2", matchedTurnId: null, matchedMessageIndex: null, query: "" });
    expect(current()).toBeUndefined();
    expect(rowTexts(host)).toHaveLength(2);
  });

  it("leaves out the context line for a Session without usage per model call", async () => {
    await render();
    expect(host!.querySelector(".trajectory-context")).toBeNull();
    expect(host!.querySelector(".trajectory-overview")).toBeNull();
  });

  it("reuses cached trajectory and context across remounts and delays the loading text on cold reads", async () => {
    vi.useFakeTimers();
    try {
      let resolveTrajectory!: (value: SessionTurnDetail[]) => void;
      const api = {
        getSessionTrajectory: vi.fn(() => new Promise<SessionTurnDetail[]>((resolve) => {
          resolveTrajectory = resolve;
        })),
        getSessionContext: vi.fn(async () => []),
      };
      Object.defineProperty(window, "sessionSearch", { configurable: true, value: api });

      host = document.createElement("div");
      document.body.append(host);
      root = createRoot(host);
      await act(async () => {
        root!.render(
          <TrajectoryView
            sessionKey="deepseek:cached"
            version='[1,100]'
            language="en"
            matchedTurnId={null}
            findRequest={0}
            onLoadTurn={async () => fullFirstTurn}
          />,
        );
      });
      // Fast loads should not flash a loading message before the delay elapses.
      expect(host.textContent).not.toContain("Loading the trajectory");
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(host.textContent).toContain("Loading the trajectory");

      await act(async () => {
        resolveTrajectory(preview);
        await Promise.resolve();
      });
      expect(host.querySelector(".trajectory-count")?.textContent).toBe("2 Turns · 3 calls");

      // Unmount and remount the same session version: renders synchronously from cache with no new IPC.
      await act(async () => { root!.unmount(); });
      root = createRoot(host);
      await act(async () => {
        root!.render(
          <TrajectoryView
            sessionKey="deepseek:cached"
            version='[1,100]'
            language="en"
            matchedTurnId={null}
            findRequest={0}
            onLoadTurn={async () => fullFirstTurn}
          />,
        );
      });
      expect(host.querySelector(".trajectory-count")?.textContent).toBe("2 Turns · 3 calls");
      expect(api.getSessionTrajectory).toHaveBeenCalledTimes(1);
      expect(api.getSessionContext).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      Reflect.deleteProperty(window, "sessionSearch");
    }
  });

  it("shows model name and estimated cost on Turn dividers when available", async () => {
    const pricedTurns = preview.map((turn, index) => (
      index === 0 ? { ...turn, estimatedCostUsd: 0.64, models: ["claude-opus-5.5"] } : turn
    ));
    const { host: element } = await render({ loadTrajectory: async () => pricedTurns });
    expect(rowTexts(element)[0]).toMatch(/^Turn 1 .*claude-opus-5-5 12K tokens ~\$0\.64$/);
    expect(element.querySelector(".trajectory-turn-cost")?.textContent).toBe("~$0.64");
    expect(rowTexts(element)[1]).not.toContain("$");
  });

  it("downsamples dense context charts while preserving endpoints and compaction points", () => {
    const samples = Array.from({ length: 5000 }, (_, index) => ({
      turnId: `t-${Math.floor(index / 50)}`,
      turnIndex: Math.floor(index / 50),
      occurredAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
      inputTokens: index === 2500 ? 100 : 10_000 + (index % 50) * 100,
      cachedInputTokens: index === 2500 ? 100 : 90_000,
      cacheCreationInputTokens: 0,
      outputTokens: 500,
    }));
    const chart = contextChart(samples);
    const sampled = sampleContextIndices(chart.points, 400);
    expect(sampled[0]).toBe(0);
    expect(sampled[sampled.length - 1]).toBe(4999);
    expect(sampled).toContain(2500);
    expect(sampled.length).toBeLessThanOrEqual(410);
  });

  it("switches to the execution waterfall flamegraph, flags distinct consecutive failures, and opens bottleneck spans in the inspector", async () => {
    const thrashTurn: SessionTurnDetail = turn(
      "t-thrash",
      0,
      [
        message(0, "user", "Fix parser", "2026-01-01T00:00:00Z"),
        message(1, "assistant", "Still debugging", "2026-01-01T00:00:20Z"),
      ],
      [
        call("b1", 0, {
          name: "Bash",
          status: "failed",
          startedAt: "2026-01-01T00:00:02Z",
          endedAt: "2026-01-01T00:00:05Z",
          input: { command: "npm test" },
          error: "FAIL 1",
        }),
        call("b2", 1, {
          name: "Bash",
          status: "failed",
          startedAt: "2026-01-01T00:00:06Z",
          endedAt: "2026-01-01T00:00:09Z",
          input: { command: "npm test" },
          error: "FAIL 2",
        }),
        call("b3", 2, {
          name: "Bash",
          status: "failed",
          startedAt: "2026-01-01T00:00:10Z",
          endedAt: "2026-01-01T00:00:16Z",
          input: { command: "npm test" },
          error: "FAIL 3",
        }),
      ],
    );

    const { host: element, onLoadTurn } = await render({
      loadTrajectory: async () => [thrashTurn],
      onLoadTurn: vi.fn(async () => thrashTurn),
    });

    const diag = element.querySelector<HTMLElement>(".trajectory-diagnostics")!;
    expect(diag).not.toBeNull();
    expect(diag.textContent).toContain("Error storm");
    expect(diag.textContent).toContain("Bottleneck");

    // Switch to Waterfall view and click the bottleneck span bar.
    await act(async () => button(element, "Waterfall").click());
    expect(element.querySelector(".trajectory-waterfall")).not.toBeNull();
    const bottleneckBar = element.querySelector<HTMLButtonElement>(".trajectory-wf-bar[data-bottleneck='true']")!;
    expect(bottleneckBar).not.toBeNull();
    await act(async () => bottleneckBar.click());

    expect(onLoadTurn).toHaveBeenCalledWith("t-thrash");
    const inspector = element.querySelector<HTMLElement>(".trajectory-inspector")!;
    expect(inspector.textContent).toContain("Error storm");
    expect(inspector.textContent).toContain("FAIL 3");
  });

  it("animates only manually unfolded single turns and unmounts ContextLine after collapse", async () => {
    vi.useFakeTimers();
    try {
      const turnIds = preview.map((t) => t.id);
      const { host: element } = await render({
        loadContext: vi.fn(async () => [
          {
            turnId: turnIds[0],
            turnIndex: 0,
            occurredAt: "2026-11-23T08:00:01.000Z",
            inputTokens: 10,
            cachedInputTokens: 90_000,
            cacheCreationInputTokens: 0,
            outputTokens: 5,
          },
          {
            turnId: turnIds[1],
            turnIndex: 1,
            occurredAt: "2026-11-23T08:01:01.000Z",
            inputTokens: 10,
            cachedInputTokens: 120_000,
            cacheCreationInputTokens: 0,
            outputTokens: 5,
          },
        ]),
      });

      // Manual single-turn unfold marks only that turn's child slots as entering.
      const header = element.querySelector<HTMLButtonElement>("button[data-row-kind=turn]")!;
      await act(async () => header.click());
      const enteringSlots = element.querySelectorAll('.trajectory-slot[data-entering="true"]');
      expect(enteringSlots.length).toBeGreaterThan(0);

      // Clears entering flag once the short reveal window ends.
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(element.querySelectorAll('.trajectory-slot[data-entering="true"]')).toHaveLength(0);

      // Bulk Unfold all / Fold all skip entering & FLIP shifting animations.
      await act(async () => button(element, "Fold all").click());
      expect(element.querySelectorAll(".trajectory-slot[data-shifting]")).toHaveLength(0);
      await act(async () => button(element, "Unfold all").click());
      expect(element.querySelectorAll('.trajectory-slot[data-entering="true"]')).toHaveLength(0);
      expect(element.querySelectorAll(".trajectory-slot[data-shifting]")).toHaveLength(0);

      // ContextLine opens via Collapsible and unmounts after collapse settles.
      await act(async () => button(element, "Context").click());
      expect(element.querySelector(".trajectory-context")).not.toBeNull();
      await act(async () => button(element, "Context").click());
      await act(async () => { vi.advanceTimersByTime(260); });
      expect(element.querySelector(".trajectory-context")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
