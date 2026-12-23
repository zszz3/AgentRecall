// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedSearch } from "../../../../core/storage/types";
import { customDateRangeFromInputs, naturalDateRange } from "./date-presets";
import { buildSessionScopeFilters } from "./session-scope-filters";
import { SessionsPage, type SessionsPageActions, type SessionsPageModel } from "./sessions-page";

describe("SessionsPage search tools", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value) });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { platform: "darwin" } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows the workbench model and period as a removable filter outside the keyword box", async () => {
    const model = createModel();
    const clearModelUsage = vi.fn();
    model.activeScopeFilters = buildSessionScopeFilters({
      language: "en", environment: null, project: null, tag: undefined,
      modelUsage: { model: "gpt-5", range: { period: "sevenDay", since: 0, until: 604800000 } },
      clearModelUsage, clearEnvironment: vi.fn(), clearProject: vi.fn(), clearTag: vi.fn(),
    });
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));
    const chip = container.querySelector<HTMLButtonElement>(".scope-filter-chip")!;
    expect(chip.textContent).toContain("gpt-5 · 7D");
    expect(container.querySelector<HTMLInputElement>(".searchbox input")?.value).toBe("");
    await act(async () => chip.click());
    expect(clearModelUsage).toHaveBeenCalledOnce();
  });

  it("resizes the session sidebar and persists its independent width", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    await act(async () => root.render(<SessionsPage model={createModel()} actions={createActions()} />));
    const handle = container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize session sidebar"]')!;
    expect(handle).not.toBeNull();
    const before = Number(handle.getAttribute("aria-valuenow"));
    await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(Number(handle.getAttribute("aria-valuenow"))).toBe(before + 16);
    expect(localStorage.getItem("agent-recall-sessions-pane")).toBe(String(before + 16));
  });

  it("updates disclosure accessibility immediately and preserves child filters while animating", async () => {
    const actions = createActions();
    const model = createModel();
    model.sidebarSections.sources = true;
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    const parent = [...container.querySelectorAll<HTMLButtonElement>(".section-header")]
      .find((button) => button.textContent === "Sources")!;
    const disclosure = parent.nextElementSibling!;
    const child = disclosure.querySelector<HTMLButtonElement>(".nav-group button")!;
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(disclosure.hasAttribute("inert")).toBe(false);
    await act(async () => child.click());
    expect(actions.setSource).toHaveBeenCalledWith("all");
    parent.focus();
    await act(async () => parent.click());
    expect(actions.toggleSidebarSection).toHaveBeenCalledWith("sources");
    await act(async () => root.render(<SessionsPage model={{ ...model,
      sidebarSections: { ...model.sidebarSections, sources: false },
    }} actions={actions} />));
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure.getAttribute("aria-hidden")).toBe("true");
    expect(disclosure.hasAttribute("inert")).toBe(true);
    expect(disclosure.contains(child)).toBe(true);
    expect(document.activeElement).toBe(parent);
  });

  it("exposes the complete long branch label without changing the row structure", async () => {
    const model = createModel();
    const tag = "refactor/" + "frontend-storage-foundation".repeat(12);
    model.sessions[0]!.tags = ["branch:" + tag];
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));
    const label = container.querySelector(".row-tags .branch-tag");
    expect(label?.getAttribute("title")).toBe(tag);
    expect(label?.textContent).toBe(tag);
  });

  it("shows bundled logos beside Codex, Oh My Pi and the T variants", async () => {
    const model = createModel();
    const sources = [
      ["codex-cli", "Codex"], ["omp-cli", "Oh My Pi"],
      ["tclaude-cli", "TClaude"], ["tcodex-cli", "TCodex"],
    ] as const;
    model.sessions = sources.map(([source]) => ({ ...session(source, false), source }));
    model.sessions.push({ ...session("codewiz", false), source: "codewiz-cli" });
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));

    for (const [source, name] of sources) {
      const icon = container.querySelector(`.source-badge .agent-icon[data-agent="${source}"]`);
      expect(icon?.querySelector("svg")).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon?.parentElement?.textContent?.trim()).toBe(name);
    }
    const codeWiz = container.querySelector('.source-badge .agent-icon[data-agent="codewiz-cli"]');
    expect(codeWiz?.textContent).toBe("C");
    expect(codeWiz?.parentElement?.textContent).toBe("CCodeWiz");
  });

  it("opens a search result normally unless its message hit is clicked", async () => {
    const actions = createActions();
    const model = createModel();
    const hit = { messageIndex: 4, role: "assistant" as const, timestamp: "2026-08-10T10:00:00.000Z", snippet: "migration result", matchedTerms: ["migration"] };
    const result = { ...model.sessions[0]!, matchHits: [hit] };
    model.sessions = [result];
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    await act(async () => container.querySelector<HTMLElement>(".session-row")!.click());
    expect(actions.openSession).toHaveBeenCalledExactlyOnceWith(result);
    expect(actions.openMatch).not.toHaveBeenCalled();

    await act(async () => container.querySelector<HTMLButtonElement>(".search-match-hit")!.click());
    expect(actions.openMatch).toHaveBeenCalledExactlyOnceWith(result, hit);
    expect(actions.openSession).toHaveBeenCalledTimes(1);
  });

  it("only searches for similar local sessions on demand and opens the suggested turn separately", async () => {
    const model = { ...createModel(), query: "download", projectPath: "app", tag: "important" };
    const actions = createActions();
    const hit = { messageIndex: 6, turnIndex: 3, snippet: "resume transfer", matchedTerms: [] };
    const suggestion = session("nearby", false);
    const similarSessions = vi.fn(async () => ({ matches: [{ session: suggestion, hit }], semantic: false }));
    const semanticIndex = vi.fn(async () => ({ phase: "indexing", done: 3, total: 9, installed: true }));
    Object.assign(window.sessionSearch, { similarSessions, semanticIndex, onSemanticIndexStatus: () => vi.fn() });
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    expect(similarSessions).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>(".similar-sessions > button")!.click());
    expect(similarSessions).toHaveBeenCalledWith(expect.objectContaining({
      query: "download", projectPath: "app", tag: "important", exclude: ["ordinary", "agentrecall"],
    }));
    expect(container.querySelector(".similar-controls")?.textContent).toContain("3/9");
    await act(async () => container.querySelector<HTMLButtonElement>(".similar-match")!.click());
    expect(actions.openMatch).toHaveBeenCalledWith(suggestion, hit);
    expect(container.querySelectorAll(".session-row")).toHaveLength(2);
    await act(async () => root.render(<SessionsPage model={{ ...model, environmentId: "ssh" }} actions={actions} />));
    expect(container.querySelector(".similar-sessions")).toBeNull();
  });

  it("ignores a late suggestion reply after the scope changes", async () => {
    const model = { ...createModel(), query: "first" };
    const actions = createActions();
    let finish!: () => void;
    Object.assign(window.sessionSearch, {
      semanticIndex: async () => ({ phase: "off", done: 0, total: 0, installed: false }), onSemanticIndexStatus: () => vi.fn(),
      similarSessions: () => new Promise(resolve => { finish = () => resolve({ matches: [], semantic: false }); }),
    });
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    await act(async () => container.querySelector<HTMLButtonElement>(".similar-sessions > button")!.click());
    await act(async () => root.render(<SessionsPage model={{ ...model, query: "second" }} actions={actions} />));
    await act(async () => finish());
    expect(container.querySelector(".similar-sessions button")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("wires advanced, saved, grouped, and sorted search controls", async () => {
    const savedSearch: SavedSearch = {
      id: 7,
      name: "Codex favorites",
      options: {
        query: "migration",
        source: "codex",
        origin: "agentrecall",
        tag: "important",
        visibility: "favorites",
        dateFrom: Date.parse("2026-07-01T00:00:00.000Z"),
        dateTo: Date.parse("2026-07-31T23:59:59.999Z"),
      },
      createdAt: Date.now(),
      lastUsedAt: null,
      useCount: 0,
    };
    const listSavedSearches = vi.fn(async () => [savedSearch]);
    const createSavedSearch = vi.fn(async () => savedSearch);
    const touchSavedSearch = vi.fn(async () => undefined);
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: {
        platform: "win32",
        listSavedSearches,
        createSavedSearch,
        deleteSavedSearch: vi.fn(async () => true),
        touchSavedSearch,
      },
    });

    const actions = createActions();
    const model = createModel();
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    expect(container.querySelector(".toolbar-primary .searchbox")).not.toBeNull();
    expect(container.querySelector(".toolbar-secondary .toolbar-filters")).not.toBeNull();
    const originButtons = [...container.querySelectorAll<HTMLButtonElement>(".session-origin-filter > button, .session-origin-agentrecall > button")];
    expect(originButtons.map((button) => button.textContent)).toEqual([
      "Regular (3)",
      "AgentRecall calls (2)",
      "Automated tasks (1)",
      "All (6)",
    ]);
    await act(async () => originButtons[2].click());
    expect(actions.setOrigin).toHaveBeenCalledWith("automatic");
    expect(actions.setInvocationSurface).toHaveBeenCalledWith("all");
    expect(originButtons[1]?.querySelector("svg")).not.toBeNull();
    expect(container.querySelector(".session-origin-agentrecall-menu")).toBeNull();
    await act(async () => originButtons[1]?.click());
    expect(actions.setOrigin).toHaveBeenCalledWith("agentrecall");
    expect(actions.setInvocationSurface).toHaveBeenCalledWith("all");
    await act(async () => root.render(
      <SessionsPage model={{ ...model, origin: "agentrecall" }} actions={actions} />,
    ));
    const invocationMenu = container.querySelector(".session-origin-agentrecall-menu");
    expect(invocationMenu).not.toBeNull();
    expect([...invocationMenu?.querySelectorAll("button > span") ?? []].map((label) => label.textContent)).toEqual([
      "All",
      "workflow",
      "eval",
      "chat",
      "agent",
      "skill",
      "system",
    ]);
    expect(container.querySelector(".agentrecall-session-group")).toBeNull();
    const evaluationSurface = [...container.querySelectorAll<HTMLButtonElement>(".session-origin-agentrecall-menu button")]
      .find((button) => button.textContent?.includes("eval"));
    await act(async () => evaluationSurface?.click());
    expect(actions.setInvocationSurface).toHaveBeenCalledWith("evaluation");
    expect(container.querySelector(".session-origin-agentrecall-menu")).toBeNull();
    expect(container.querySelector(".grouped-results")?.textContent).toContain("ordinary");
    expect(container.querySelector(".grouped-results")?.textContent).toContain("agentrecall");

    const advancedButton = buttonByLabel(container, "Advanced search");
    await act(async () => advancedButton.click());
    expect(container.querySelector(".query-builder")).not.toBeNull();
    expect(container.querySelectorAll<HTMLSelectElement>(".query-builder select")[1]?.textContent)
      .toContain("important");

    const sourceSelect = container.querySelector<HTMLSelectElement>(".query-builder select");
    expect(sourceSelect).not.toBeNull();
    await act(async () => {
      if (!sourceSelect) return;
      sourceSelect.value = "codex";
      sourceSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => root.render(
      <SessionsPage model={{ ...model, sessionTotalCount: 1 }} actions={actions} />,
    ));
    expect(container.querySelector<HTMLSelectElement>(".query-builder select")?.value).toBe("codex");
    const saveButton = [...container.querySelectorAll<HTMLButtonElement>(".query-builder-actions button")]
      .find((button) => button.textContent?.trim() === "Save");
    await act(async () => saveButton?.click());
    const saveName = container.querySelector<HTMLInputElement>('.query-builder-save input');
    if (!saveName) throw new Error("Expected saved-search name input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(saveName, "Runtime calls");
    await act(async () => saveName.dispatchEvent(new Event("input", { bubbles: true })));
    const saveSearchButton = [...container.querySelectorAll<HTMLButtonElement>(".query-builder-save button")]
      .find((button) => button.textContent?.includes("Save search"));
    await act(async () => saveSearchButton?.click());
    expect(createSavedSearch).toHaveBeenCalledWith("Runtime calls", expect.objectContaining({
      origin: "all",
      source: "codex",
    }));
    const applyButton = [...container.querySelectorAll<HTMLButtonElement>(".query-builder button")]
      .find((button) => button.textContent?.includes("Apply"));
    await act(async () => applyButton?.click());
    expect(actions.setSource).toHaveBeenCalledWith("codex");
    expect(actions.setOrigin).toHaveBeenCalledWith("agentrecall");

    const groupButton = buttonByLabel(container, "Group results");
    await act(async () => groupButton.click());
    const groupMenu = document.querySelector('[role="menu"][aria-label="Group results"]')!;
    const groupOption = (label: string) => [...groupMenu.querySelectorAll("button")].find((button) => button.textContent?.includes(label))!;
    expect(groupOption("By date").getAttribute("aria-checked")).toBe("true");
    await act(async () => groupOption("No groups").click());
    expect(groupButton.classList.contains("active")).toBe(false);

    const recentButton = [...container.querySelectorAll<HTMLButtonElement>(".sort-filter button")]
      .find((button) => button.textContent === "Recent");
    await act(async () => recentButton?.click());
    expect(actions.setSortBy).toHaveBeenCalledWith("activity");

    await act(async () => buttonByLabel(container, "Saved searches").click());
    await vi.waitFor(() => expect(listSavedSearches).toHaveBeenCalledTimes(2));
    const savedSearchButton = container.querySelector<HTMLButtonElement>(".saved-search-apply");
    expect(savedSearchButton?.textContent).toContain("Codex favorites");
    await act(async () => savedSearchButton?.click());
    expect(actions.search).toHaveBeenCalledWith("migration");
    expect(actions.setSource).toHaveBeenCalledWith("codex");
    expect(actions.setTag).toHaveBeenCalledWith("important");
    expect(actions.setVisibility).toHaveBeenCalledWith("favorites");
    expect(actions.setCustomDateRange).toHaveBeenCalledWith({
      dayStart: Date.parse("2026-07-01T00:00:00.000Z"),
      dayEndExclusive: Date.parse("2026-08-01T00:00:00.000Z"),
    });
    expect(touchSavedSearch).toHaveBeenCalledWith(7);
  });

  it("keeps the all option localized while showing invocation types with English labels", async () => {
    const actions = createActions();
    const model = { ...createModel(), language: "zh" as const, origin: "agentrecall" as const };
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    const trigger = container.querySelector<HTMLButtonElement>(".session-origin-agentrecall-trigger");
    expect(trigger?.textContent).toContain("AgentRecall 调用 (2)");
    expect(container.querySelector(".session-origin-agentrecall-menu")).toBeNull();
    await act(async () => trigger?.click());

    expect([...container.querySelectorAll(".session-origin-agentrecall-menu button > span")]
      .map((label) => label.textContent)).toEqual([
      "全部",
      "workflow",
      "eval",
      "chat",
      "agent",
      "skill",
      "system",
    ]);
  });

  it("applies natural date presets from the calendar popover", async () => {
    const now = new Date(2026, 9, 13, 15, 30, 12).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const actions = createActions();
    await act(async () => root.render(<SessionsPage model={createModel()} actions={actions} />));
    const trigger = buttonByLabel(container, "Custom date range");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => trigger.click());
    const menu = container.querySelector('[role="menu"][aria-label="Custom date range"]');
    if (!menu) throw new Error("Expected the custom date range menu");
    expect([...menu.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "Today",
      "Yesterday",
      "This week",
      "This month",
      "Last month",
    ]);
    await act(async () => menu.querySelector("button")!.click());
    expect(actions.setCustomDateRange).toHaveBeenCalledExactlyOnceWith(naturalDateRange("today", now));
    expect(actions.setDateRange).not.toHaveBeenCalled();
    expect(container.querySelector('[role="menu"][aria-label="Custom date range"]')).toBeNull();
    nowSpy.mockRestore();
  });

  it("preserves unapplied dates when reopening the calendar and applies them on request", async () => {
    const actions = createActions();
    await act(async () => root.render(<SessionsPage model={createModel()} actions={actions} />));
    await act(async () => buttonByLabel(container, "Custom date range").click());
    const [startInput, endInput] = [...container.querySelectorAll<HTMLInputElement>(".date-filter-menu input[type=date]")];
    if (!startInput || !endInput) throw new Error("Expected start and end date inputs");
    // Assign through the prototype setter so React's value tracker still sees a change.
    const setDateValue = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    await act(async () => setDateValue(startInput, "2026-09-30"));
    await act(async () => setDateValue(endInput, "2026-10-02"));
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(container.querySelector(".date-filter-menu")).toBeNull();
    expect(actions.setCustomDateRange).not.toHaveBeenCalled();

    await act(async () => buttonByLabel(container, "Custom date range").click());
    expect([...container.querySelectorAll<HTMLInputElement>(".date-filter-menu input[type=date]")]
      .map((input) => input.value)).toEqual(["2026-09-30", "2026-10-02"]);
    await act(async () => buttonByLabel(container, "Apply date range").click());
    expect(actions.setCustomDateRange).toHaveBeenCalledExactlyOnceWith(
      customDateRangeFromInputs("2026-09-30", "2026-10-02"),
    );
    expect(container.querySelector('[role="menu"][aria-label="Custom date range"]')).toBeNull();
  });

  it("preserves global tag actions and clears filters without changing the query or sort", async () => {
    const actions = createActions();
    const range = customDateRangeFromInputs("2026-09-30", "2026-10-02");
    const model = { ...createModel(), tag: "important", query: "keep me", customDateRange: range };
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    await act(async () => buttonByLabel(container, "Tags").click());
    const tagMenu = document.querySelector('[role="menu"][aria-label="Tags"]')!;
    const remove = [...tagMenu.querySelectorAll("button")].find((button) => button.textContent?.includes("Delete selected tag"))!;
    await act(async () => remove.click());
    expect(actions.deleteTag).toHaveBeenCalledWith("important");
    await act(async () => buttonByLabel(container, "Clear filters").click());
    expect(actions.selectAllSessions).toHaveBeenCalledOnce();
    expect(actions.setSource).toHaveBeenCalledWith("all");
    expect(actions.setLiveStatus).toHaveBeenCalledWith("all");
    expect(actions.setVisibility).toHaveBeenCalledWith("default");
    expect(actions.setInvocationSurface).toHaveBeenCalledWith("all");
    expect(actions.setOrigin).toHaveBeenCalledWith("ordinary");
    expect(actions.setDateRange).toHaveBeenCalledWith("all");
    expect(actions.clearCustomDateRange).toHaveBeenCalledOnce();
    expect(actions.search).not.toHaveBeenCalled();
    expect(actions.setSortBy).not.toHaveBeenCalled();
    await act(async () => buttonByLabel(container, "Custom date range").click());
    expect([...container.querySelectorAll<HTMLInputElement>(".date-filter-menu input[type=date]")].map((input) => input.value)).toEqual(["2026-09-30", "2026-10-02"]);
  });

  it("clears the active custom range when a rolling preset is chosen", async () => {
    const actions = createActions();
    const model = createModel();
    model.customDateRange = { dayStart: 1, dayEndExclusive: 2 };
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    await act(async () => buttonByLabel(container, "Last 7 days").click());
    expect(actions.setDateRange).toHaveBeenCalledWith("7d");
    expect(actions.clearCustomDateRange).toHaveBeenCalledExactlyOnceWith();
  });

  it("renders estimated API cost and model summary on priced sessions and leaves unpriced rows blank", async () => {
    const model = createModel();
    model.sessions = [
      {
        ...session("priced", false),
        tokenUsage: { inputTokens: 100_000, outputTokens: 20_000, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 120_000, estimatedCostUsd: 1.86 },
        models: [
          { model: "anthropic/claude-opus-5.5", calls: 7, totalTokens: 60_000, estimatedCostUsd: 1.0 },
          { model: "claude-opus-5-5", calls: 5, totalTokens: 40_000, estimatedCostUsd: 0.8 },
          { model: "deepseek-flash", calls: 3, totalTokens: 20_000, estimatedCostUsd: 0.06 },
        ],
      },
      {
        ...session("tiny", false),
        tokenUsage: { inputTokens: 200, outputTokens: 100, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 300, estimatedCostUsd: 0.0024 },
      },
      session("unpriced", false),
    ];
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));

    const costs = [...container.querySelectorAll<HTMLElement>(".session-cost")].map((node) => ({
      text: node.textContent,
      title: node.getAttribute("title"),
    }));
    expect(costs).toEqual([
      {
        text: "$1.86",
        title: "Estimated API cost: $1.86 (standard list pricing)\nclaude-opus-5-5 $1.80 · deepseek-flash $0.06",
      },
      { text: "<$0.01", title: "Estimated API cost: $0.0024 (standard list pricing)" },
      { text: "", title: null },
    ]);
    const modelBadges = [...container.querySelectorAll<HTMLElement>(".session-model")].map((node) => ({
      text: node.textContent,
      title: node.getAttribute("title"),
    }));
    expect(modelBadges).toEqual([
      {
        text: "claude-opus-5-5+1",
        title: "claude-opus-5-5 · 12 prompts · 100K tokens · ~$1.80\ndeepseek-flash · 3 prompts · 20K tokens · ~$0.06",
      },
    ]);
  });
});

function createModel(): SessionsPageModel {
  return {
    active: true,
    language: "en",
    indexStatus: null,
    sessionTotalCount: 0,
    origin: "all",
    originCounts: { ordinary: 3, agentRecall: 2, automatic: 1, all: 6 },
    invocationSurface: "all",
    invocationSurfaceCounts: {
      workflow: 1,
      evaluation: 0,
      team_chat: 1,
      agent: 0,
      skill: 0,
      system: 0,
      all: 2,
    },
    sidebarSections: { environments: false, remaining: false, sources: false, views: false },
    environmentId: "all",
    tags: ["important"],
    sidebarTree: [],
    collapsedProjectGroups: new Set(),
    expandedTreeProjects: new Set(),
    source: "all",
    sourceFilters: [
      { label: "All", value: "all" },
      { label: "Codex", value: "codex" },
    ],
    visibility: "default",
    searchRef: createRef<HTMLInputElement>(),
    searchPlaceholder: "Search sessions",
    query: "",
    activeScopeFilters: [],
    liveStatus: "all",
    customDateRange: null,
    dateRange: "all",
    sortBy: "smart",
    aiAssistantOpen: false,
    remoteSessionsOpen: false,
    selected: null,
    sessions: [session("ordinary", false), session("agentrecall", true)],
    currentPage: 1,
    totalPages: 1,
    liveSessionKeys: new Set(),
    liveDetectionFailed: false,
    bulkSelectionActive: false,
    bulkSelectedKeys: new Set(),
  };
}

function session(sessionKey: string, createdByAgentRecall: boolean): SessionsPageModel["sessions"][number] {
  return {
    sessionKey,
    rawId: sessionKey,
    source: "codex-cli",
    projectPath: "/workspace",
    filePath: `/fixtures/${sessionKey}.jsonl`,
    originalTitle: sessionKey,
    firstQuestion: sessionKey,
    timestamp: 1,
    fileMtimeMs: 1,
    fileSize: 1,
    prUrl: null,
    prNumber: null,
    environmentId: "local",
    environmentKind: "local",
    environmentLabel: "Local",
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    customTitle: null,
    displayTitle: sessionKey,
    favorited: false,
    hidden: false,
    tags: [],
    matchSnippet: null,
    lastOpenedAt: null,
    lastResumedAt: null,
    lastActivityAt: 1,
    messageCount: 0,
    aiSummary: null,
    aiSummaryStale: false,
    createdByAgentRecall,
  };
}

function createActions(): SessionsPageActions {
  return {
    refresh: vi.fn(),
    toggleSidebarSection: vi.fn(),
    selectAllSessions: vi.fn(),
    toggleEnvironment: vi.fn(),
    selectEnvironment: vi.fn(),
    toggleProject: vi.fn(),
    selectProject: vi.fn(),
    toggleProjectTag: vi.fn(),
    deleteTag: vi.fn(),
    setSource: vi.fn(),
    setOrigin: vi.fn(),
    setInvocationSurface: vi.fn(),
    setTag: vi.fn(),
    setVisibility: vi.fn(),
    search: vi.fn(),
    setLiveStatus: vi.fn(),
    clearCustomDateRange: vi.fn(),
    setCustomDateRange: vi.fn(),
    setDateRange: vi.fn(),
    setSortBy: vi.fn(),
    openAiAssistant: vi.fn(),
    openRemoteSessions: vi.fn(),
    selectSession: vi.fn(),
    openSession: vi.fn(),
    openMatch: vi.fn(),
    renameSession: vi.fn(),
    toggleFavorite: vi.fn(),
    openContextMenu: vi.fn(),
    goToPage: vi.fn(),
    toggleBulkSession: vi.fn(),
    toggleLoadedSelection: vi.fn(),
    exitBulkSelection: vi.fn(),
    selectAllMatching: vi.fn(),
    deleteSelected: vi.fn(),
    openDateCleanup: vi.fn(),
    openOrphanCleanup: vi.fn(),
  };
}

function buttonByLabel(container: HTMLElement, label: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`Missing button: ${label}`);
  return button;
}
