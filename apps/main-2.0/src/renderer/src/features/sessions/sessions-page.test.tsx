// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedSearch } from "../../../../core/storage/types";
import type { ProjectSummary, SearchOptions, SessionEnvironment, SessionModelFilter } from "../../../../core/types";
import { customDateRangeFromInputs, naturalDateRange } from "./date-presets";
import { SessionContextMenu } from "./session-context-menu";
import { buildSessionScopeFilters } from "./session-scope-filters";
import { SessionsPage, type SessionsPageActions, type SessionsPageModel } from "./sessions-page";

const modelUsage: SessionModelFilter = { model: "gpt-5", range: { period: "sevenDay", since: 0, until: 604800000 } };

describe("SessionsPage Codex 2-pane workspace & popover", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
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

  it("shows a removable workbench model and period even with no other filters", async () => {
    const model = createModel();
    model.origin = "ordinary";
    model.modelUsage = modelUsage;
    const clearModelUsage = vi.fn();
    model.activeScopeFilters = buildSessionScopeFilters({
      language: "en", environment: null, project: null, tag: undefined,
      modelUsage,
      clearModelUsage, clearEnvironment: vi.fn(), clearProject: vi.fn(), clearTag: vi.fn(),
    });
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));
    const chip = container.querySelector<HTMLButtonElement>(".sessions-filter-chip")!;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toContain("gpt-5 · 7D");
    expect(container.querySelector(".sessions-view-badge")?.textContent).toBe("1");
    expect(container.querySelector<HTMLInputElement>(".searchbox input")?.value).toBe("");
    await act(async () => chip.click());
    expect(clearModelUsage).toHaveBeenCalledOnce();
  });

  it("resizes the session sidebar and persists its independent width", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    await act(async () => root.render(<SessionsPage model={createModel()} actions={createActions()} />));
    const handle = container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize session sidebar"]')!;
    expect(handle).not.toBeNull();
    const before = Number(handle.getAttribute("aria-valuenow"));
    await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(Number(handle.getAttribute("aria-valuenow"))).toBe(before + 16);
    expect(localStorage.getItem("agent-recall-sessions-pane")).toBe(String(before + 16));
  });

  it("wires top search, AI session finder, index refresh, section collapse, and empty-stage actions", async () => {
    const actions = createActions();
    const model = createModel();
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    // Top search box submission
    const searchInput = container.querySelector<HTMLInputElement>(".searchbox input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(searchInput, "rust sqlite");
    await act(async () => {
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(actions.search).toHaveBeenCalledWith("rust sqlite");

    // Top tool buttons
    await act(async () => buttonByLabel(container, "AI session finder").click());
    expect(actions.openAiAssistant).toHaveBeenCalledTimes(1);

    await act(async () => buttonByLabel(container, "Update index").click());
    expect(actions.refresh).toHaveBeenCalledTimes(1);

    // Collapsing the Projects section hides the list body
    const heading = container.querySelector<HTMLButtonElement>(".sessions-section-heading")!;
    expect(heading.getAttribute("aria-expanded")).toBe("true");
    await act(async () => heading.click());
    expect(actions.toggleSidebarSection).toHaveBeenCalledWith("projects");

    await act(async () => root.render(
      <SessionsPage
        model={{ ...model, sidebarSections: { ...model.sidebarSections, projects: false } }}
        actions={actions}
      />,
    ));
    expect(container.querySelector<HTMLElement>(".sessions-sidebar-body")?.hidden).toBe(true);

    // Empty reading stage quick-open and remote buttons
    const openLatestBtn = [...container.querySelectorAll<HTMLButtonElement>(".sessions-stage-btn")]
      .find((btn) => btn.textContent?.includes("Open latest session"))!;
    await act(async () => openLatestBtn.click());
    expect(actions.selectSession).toHaveBeenCalledWith("ordinary");
    expect(actions.openSession).toHaveBeenCalledWith(model.sessions[0]);

    const remoteBtn = [...container.querySelectorAll<HTMLButtonElement>(".sessions-stage-btn")]
      .find((btn) => btn.textContent?.includes("Remote sessions"))!;
    await act(async () => remoteBtn.click());
    expect(actions.openRemoteSessions).toHaveBeenCalledTimes(1);

    // Inline detail stage replaces empty state when a session is open
    await act(async () => root.render(
      <SessionsPage
        model={model}
        actions={actions}
        detailPane={<div className="inline-turn-stage">Turn 1 · SQLite Migration</div>}
      />,
    ));
    expect(container.querySelector(".sessions-stage-empty")).toBeNull();
    expect(container.querySelector(".inline-turn-stage")?.textContent).toBe("Turn 1 · SQLite Migration");
  });

  it("shows frameless bundled logos on rows without any favorite or hidden controls", async () => {
    const model = createModel();
    const sources = [
      ["codex-cli", "Codex"], ["omp-cli", "Oh My Pi"],
      ["tclaude-cli", "TClaude"], ["tcodex-cli", "TCodex"],
    ] as const;
    model.sessions = sources.map(([source]) => ({ ...session(source, false), source }));
    model.sessions.push({ ...session("codewiz", false), source: "codewiz-cli" });
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));

    // Views / Favorites / Hidden controls are completely removed
    expect(container.querySelector(".favorite-button")).toBeNull();
    expect(container.querySelector('[aria-label="Add to favorites"]')).toBeNull();
    expect(container.querySelector('[aria-label="Hidden"]')).toBeNull();

    for (const [source, name] of sources) {
      const icon = container.querySelector(`.session-agent-lead .agent-icon[data-agent="${source}"]`);
      expect(icon?.querySelector("svg")).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon?.parentElement?.getAttribute("title")).toBe(name);
    }
    const codeWiz = container.querySelector('.session-agent-lead .agent-icon[data-agent="codewiz-cli"]');
    expect(codeWiz?.textContent).toBe("C");
  });

  it("hides automatic branch tags on rows while keeping manual tags and routing row, rename, and match-hit clicks independently", async () => {
    const actions = createActions();
    const model = createModel();
    const manualTag = "priority-fix";
    const hit = {
      messageIndex: 4,
      role: "assistant" as const,
      timestamp: "2026-08-10T10:00:00.000Z",
      snippet: "migration result",
      matchedTerms: ["migration"],
    };
    const result = { ...model.sessions[0]!, tags: ["branch:feat/workbench-redesign", manualTag], matchHits: [hit] };
    model.sessions = [result];
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    const labels = [...container.querySelectorAll(".row-tags span")];
    expect(labels).toHaveLength(1);
    expect(labels[0]?.getAttribute("title")).toBe(manualTag);
    expect(labels[0]?.textContent).toBe(`#${manualTag}`);

    await act(async () => container.querySelector<HTMLButtonElement>(".title-edit-button")!.click());
    expect(actions.renameSession).toHaveBeenCalledExactlyOnceWith(result);
    expect(actions.openSession).not.toHaveBeenCalled();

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

  it("drives Group By, Sort By, Active Only switch, Filters, Saved Searches, Multi-select, and Cleanups from the popover", async () => {
    const savedSearch: SavedSearch = {
      id: 7,
      name: "Codex recent",
      options: {
        query: "migration",
        source: "codex",
        origin: "agentrecall",
        tag: "important",
        dateFrom: Date.parse("2026-07-01T00:00:00.000Z"),
        dateTo: Date.parse("2026-07-31T23:59:59.999Z"),
      },
      createdAt: Date.now(),
      lastUsedAt: null,
      useCount: 0,
    };
    const listSavedSearches = vi.fn(async () => [savedSearch]);
    const createSavedSearch = vi.fn(async () => savedSearch);
    const deleteSavedSearch = vi.fn(async () => true);
    const touchSavedSearch = vi.fn(async () => undefined);
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: {
        platform: "darwin",
        listSavedSearches,
        createSavedSearch,
        deleteSavedSearch,
        touchSavedSearch,
      },
    });

    const actions = createActions();
    const model = createModel();
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    // 1. Open popover -> Active Only switch
    const openPopover = async () => {
      const btn = buttonByLabel(container, "View and filter options");
      if (btn.getAttribute("aria-expanded") !== "true") {
        await act(async () => btn.click());
      }
    };
    await openPopover();
    const activeSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(activeSwitch.getAttribute("aria-checked")).toBe("false");
    await act(async () => activeSwitch.click());
    expect(actions.setLiveStatus).toHaveBeenCalledWith("open");

    // 2. Group By -> switch to Date, then Flat
    await act(async () => popoverRow(container, "Group By").click());
    const dateGroup = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((b) => b.textContent?.includes("Date"))!;
    await act(async () => dateGroup.click());
    expect(localStorage.getItem("agent-recall-sessions-group-mode")).toBe("time");
    expect(container.querySelector(".sessions-section-heading")?.textContent).toContain("Timeline");

    // 3. Sort By -> switch to Last Updated
    await openPopover();
    await act(async () => popoverRow(container, "Sort By").click());
    const lastUpdated = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      .find((b) => b.textContent?.includes("Last Updated"))!;
    await act(async () => lastUpdated.click());
    expect(actions.setSortBy).toHaveBeenCalledWith("activity");

    // 4. Filters -> Source, Live status, Rolling range, Natural preset, Custom dates + Escape persistence
    const now = new Date(2026, 9, 13, 15, 30, 12).getTime();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    await openPopover();
    await act(async () => popoverRow(container, "Filters").click());

    const sourceSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Agent source"]')!;
    await act(async () => {
      sourceSelect.value = "codex";
      sourceSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(actions.setSource).toHaveBeenCalledWith("codex");

    await act(async () => buttonByLabel(container, "Last 7 days").click());
    expect(actions.setDateRange).toHaveBeenCalledWith("7d");

    const todayPreset = [...container.querySelectorAll<HTMLButtonElement>(".sessions-preset-chip")]
      .find((b) => b.textContent === "Today")!;
    await act(async () => todayPreset.click());
    expect(actions.setCustomDateRange).toHaveBeenCalledWith(naturalDateRange("today", now));
    nowSpy.mockRestore();

    const startInput = container.querySelector<HTMLInputElement>('input[aria-label="Start date"]')!;
    const endInput = container.querySelector<HTMLInputElement>('input[aria-label="End date"]')!;
    const setDateValue = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };
    await act(async () => setDateValue(startInput, "2026-09-30"));
    await act(async () => setDateValue(endInput, "2026-10-02"));

    // Escape closes popover without losing draft custom dates
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".sessions-view-popover")).toBeNull();

    await openPopover();
    await act(async () => popoverRow(container, "Filters").click());
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Start date"]')?.value).toBe("2026-09-30");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="End date"]')?.value).toBe("2026-10-02");
    await act(async () => buttonByLabel(container, "Apply date range").click());
    expect(actions.setCustomDateRange).toHaveBeenLastCalledWith(
      customDateRangeFromInputs("2026-09-30", "2026-10-02"),
    );

    // Tag selection & global tag deletion
    const tagSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Tag"]')!;
    await act(async () => {
      tagSelect.value = "important";
      tagSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(actions.setTag).toHaveBeenCalledWith("important");

    await act(async () => root.render(<SessionsPage model={{ ...model, tag: "important" }} actions={actions} />));
    await act(async () => container.querySelector<HTMLButtonElement>(".sessions-tag-danger")!.click());
    expect(actions.deleteTag).toHaveBeenCalledWith("important");

    // 5. Advanced -> Saved searches (save, apply, delete), Multi-select, Cleanups, and Origin
    await openPopover();
    await act(async () => popoverRow(container, "Advanced").click());

    await act(async () => popoverSubrow(container, "Saved searches").click());
    await vi.waitFor(() => expect(listSavedSearches).toHaveBeenCalled());
    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Search name"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(nameInput, "My preset");
    await act(async () => nameInput.dispatchEvent(new Event("input", { bubbles: true })));
    await act(async () => container.querySelector<HTMLButtonElement>(".sessions-saved-create button")!.click());
    expect(createSavedSearch).toHaveBeenCalledWith("My preset", expect.objectContaining({ origin: "all" }));

    await act(async () => container.querySelector<HTMLButtonElement>(".saved-search-delete")!.click());
    expect(deleteSavedSearch).toHaveBeenCalledWith(7);

    await act(async () => container.querySelector<HTMLButtonElement>(".saved-search-apply")!.click());
    expect(actions.search).toHaveBeenCalledWith("migration");
    expect(actions.setSource).toHaveBeenCalledWith("codex");
    expect(actions.setTag).toHaveBeenCalledWith("important");
    expect(touchSavedSearch).toHaveBeenCalledWith(7);

    // Multi-select, Date cleanup, Orphan cleanup
    await openPopover();
    await act(async () => popoverSubrow(container, "Multi-select").click());
    expect(actions.startBulkSelection).toHaveBeenCalledTimes(1);

    await openPopover();
    await act(async () => popoverSubrow(container, "Clean up by date").click());
    expect(actions.openDateCleanup).toHaveBeenCalledTimes(1);

    await openPopover();
    await act(async () => popoverSubrow(container, "Leftover subagent chats").click());
    expect(actions.openOrphanCleanup).toHaveBeenCalledTimes(1);

    // Session type & localized invocation surfaces
    await act(async () => root.render(
      <SessionsPage model={{ ...model, language: "zh", origin: "agentrecall" }} actions={actions} />,
    ));
    await act(async () => buttonByLabel(container, "视图与筛选选项").click());
    await act(async () => popoverSubrow(container, "会话类型").click());
    const originMenu = container.querySelector('[role="menu"][aria-label="会话类型"]')!;
    expect([...originMenu.querySelectorAll("button > span")].map((s) => s.textContent)).toEqual([
      "普通会话 (3)",
      "AgentRecall 调用 (2)",
      "自动任务 (1)",
      "全部 (6)",
    ]);
    const autoOriginBtn = [...originMenu.querySelectorAll("button")].find((b) => b.textContent?.includes("自动任务"))!;
    await act(async () => autoOriginBtn.click());
    expect(actions.setOrigin).toHaveBeenCalledWith("automatic");
    const surfaceMenu = container.querySelector('[role="menu"][aria-label="AgentRecall 调用类型"]')!;
    expect([...surfaceMenu.querySelectorAll("button > span")].map((s) => s.textContent)).toEqual([
      "全部",
      "workflow",
      "eval",
      "chat",
      "agent",
      "skill",
      "system",
    ]);
    const evalBtn = [...surfaceMenu.querySelectorAll("button")].find((b) => b.textContent?.includes("eval"))!;
    await act(async () => evalBtn.click());
    expect(actions.setInvocationSurface).toHaveBeenCalledWith("evaluation");
  });

  it("renders the Codex project folder tree, auto-expands top project, loads per-folder sessions, and folds scratch directories", async () => {
    const localEnv: SessionEnvironment = {
      id: "local",
      kind: "local",
      label: "Local",
      hostAlias: null,
      host: null,
      user: null,
      port: null,
      authMode: "none",
      identityFile: null,
      enabled: true,
      syncState: "idle",
      lastSyncedAt: null,
      lastError: null,
      createdAt: 0,
      updatedAt: 0,
    };
    const mainProject: ProjectSummary = {
      path: "/Users/dev/agentrecall",
      label: "agentrecall",
      labelKind: "path",
      labelSuffix: null,
      sessionCount: 2,
      environmentId: "local",
      environmentLabel: "Local",
      createdAt: 100,
      lastActivityAt: 500,
    };
    const olderProject: ProjectSummary = {
      path: "/Users/dev/paper",
      label: "paper",
      labelKind: "path",
      labelSuffix: null,
      sessionCount: 25,
      environmentId: "local",
      environmentLabel: "Local",
      createdAt: 50,
      lastActivityAt: 300,
    };
    const scratchProject: ProjectSummary = {
      path: "/tmp/scratch-run",
      label: "tmp",
      labelKind: "path",
      labelSuffix: null,
      sessionCount: 1,
      environmentId: "local",
      environmentLabel: "Local",
      createdAt: 10,
      lastActivityAt: 100,
    };

    const searchSessionPage = vi.fn(async (options: SearchOptions) => {
      if (options.projectPath === "/Users/dev/paper") {
        const offset = options.offset ?? 0;
        const count = offset === 0 ? 8 : 2;
        return {
          sessions: Array.from({ length: count }, (_, idx) => ({
            ...session(`paper-${offset + idx}`, false),
            projectPath: "/Users/dev/paper",
            displayTitle: `Paper Thread ${offset + idx}`,
          })),
          totalCount: 25,
          hasMore: offset === 0,
        };
      }
      if (options.projectPath === undefined) {
        return {
          sessions: [
            { ...session("ar-1", false), projectPath: "/Users/dev/agentrecall", displayTitle: "SQLite Speedup" },
            { ...session("paper-0", false), projectPath: "/Users/dev/paper", displayTitle: "Paper Thread 0" },
            { ...session("tmp-0", false), projectPath: "/tmp/scratch", displayTitle: "Scratch" },
          ],
          totalCount: 3,
          hasMore: false,
        };
      }
      return {
        sessions: [{ ...session("ar-1", false), projectPath: "/Users/dev/agentrecall", displayTitle: "SQLite Speedup" }],
        totalCount: 1,
        hasMore: false,
      };
    });
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: { platform: "darwin", searchSessionPage },
    });

    const expanded = new Set<string>();
    const actions = createActions();
    let model: SessionsPageModel = {
      ...createModel(),
      origin: "ordinary",
      originCounts: { ordinary: 28, agentRecall: 0, automatic: 0, all: 28 },
      sessionTotalCount: 28,
      expandedTreeProjects: expanded,
      sidebarTree: [{
        environment: localEnv,
        projects: [
          { ...mainProject, tags: ["branch:feat/workbench-redesign", "release"] },
          { ...olderProject, tags: [] },
          { ...scratchProject, tags: [] },
        ],
      }],
    };
    actions.toggleProject = vi.fn((key: string) => {
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
    });

    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    // Auto-expands top regular project
    expect(actions.toggleProject).toHaveBeenCalledWith("local:/Users/dev/agentrecall");

    model = { ...model, modelUsage, expandedTreeProjects: new Set(expanded) };
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: mainProject.path, modelUsage, offset: 0 }),
    ));
    expect(container.textContent).toContain("SQLite Speedup");

    // Scratch /tmp folder is folded inside "Temporary & scratch folders" when no active filter is set
    model = { ...model, modelUsage: undefined };
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    expect(container.querySelector(".project-ephemeral-list")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".project-ephemeral-toggle")!.click());
    expect(container.querySelector(".project-ephemeral-list")?.textContent).toContain("tmp");
    model = { ...model, modelUsage, expandedTreeProjects: new Set(expanded) };
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    // Clicking an older project folder (if not already auto-expanded by the active filter) caps initial display at 5 sessions
    const paperBtn = [...container.querySelectorAll<HTMLButtonElement>(".project-folder-toggle")]
      .find((b) => b.textContent?.includes("paper"))!;
    if (paperBtn.getAttribute("aria-expanded") !== "true") {
      await act(async () => paperBtn.click());
      model = { ...model, expandedTreeProjects: new Set(expanded) };
      await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    }
    await vi.waitFor(() => expect(container.textContent).toContain("Paper Thread 4"));
    expect(container.textContent).not.toContain("Paper Thread 5");

    const folderMoreBtn = container.querySelector<HTMLButtonElement>(".project-folder-more")!;
    expect(folderMoreBtn.textContent).toContain("Show more (20)");
    searchSessionPage.mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => folderMoreBtn.click());
    expect(container.textContent).toContain("Paper Thread 4");
    await act(async () => buttonByLabel(container, "Retry loading sessions").click());
    expect(searchSessionPage).toHaveBeenLastCalledWith(expect.objectContaining({
      projectPath: olderProject.path, modelUsage, offset: 8,
    }));
    await vi.waitFor(() => expect(container.textContent).toContain("Paper Thread 8"));

    const folderLessBtn = container.querySelector<HTMLButtonElement>(".project-folder-less")!;
    await act(async () => folderLessBtn.click());
    expect(container.textContent).toContain("Paper Thread 4");
    expect(container.textContent).not.toContain("Paper Thread 5");

    // Hides automatic branch tags inside project folder headers while keeping manual tags clickable
    const folderTags = [...container.querySelectorAll(".project-tag-pill")];
    expect(folderTags).toHaveLength(1);
    expect(folderTags[0]?.textContent).toContain("release");
    const releaseBtn = folderTags[0]?.querySelector<HTMLButtonElement>(".project-tag-select")!;
    await act(async () => releaseBtn.click());
    expect(actions.toggleProjectTag).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/Users/dev/agentrecall" }),
      "release",
    );

    await act(async () => buttonByLabel(container, "Filter projects").click());
    const filterInput = container.querySelector<HTMLInputElement>('input[aria-label="Project name filter"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(filterInput, "paper");
    await act(async () => filterInput.dispatchEvent(new Event("input", { bubbles: true })));
    expect([...container.querySelectorAll(".project-folder-name")].map((n) => n.textContent)).toEqual(["paper"]);
  });

  it("never presents old project rows as results for a new model or time window", async () => {
    const model: SessionsPageModel = {
      ...createModel(),
      sessions: [],
      expandedTreeProjects: new Set(["local:/workspace"]),
      sidebarTree: [{ environment: null, projects: [{
        path: "/workspace", label: "Workspace", labelKind: "path", labelSuffix: null, tags: [],
        sessionCount: 3, environmentId: "local", environmentLabel: "Local", createdAt: 0, lastActivityAt: 1,
      }] }],
    };
    const page = (key: string) => ({ sessions: [session(key, false)], totalCount: 1, hasMore: false });
    let fail!: (error: Error) => void;
    let folderCalls = 0;
    const searchSessionPage = vi.fn(async (options: SearchOptions) => {
      if (options.projectPath === undefined) return page("aggregate");
      folderCalls += 1;
      if (folderCalls === 1) return page("first-model");
      if (folderCalls === 2) return new Promise<ReturnType<typeof page>>((_, reject) => { fail = reject; });
      if (folderCalls === 3) return page("second-model");
      return page("new-window");
    });
    Object.assign(window.sessionSearch, { searchSessionPage });
    const actions = createActions();
    const render = (filter: SessionModelFilter) => act(async () => {
      root.render(<SessionsPage model={{ ...model, modelUsage: filter }} actions={actions} />);
    });
    const rows = () => [...container.querySelectorAll(".session-row")].map((row) => row.getAttribute("data-session-key"));

    await render(modelUsage);
    await vi.waitFor(() => expect(rows()).toEqual(["first-model"]));
    const next = { ...modelUsage, model: "gpt-5-mini" };
    await render(next);
    expect(rows()).toEqual([]);
    expect(container.textContent).toContain("Loading sessions");
    await act(async () => fail(new Error("unavailable")));
    expect(rows()).toEqual([]);
    expect(container.textContent).not.toContain("No matching sessions");
    await act(async () => buttonByLabel(container, "Retry loading sessions").click());
    expect(searchSessionPage).toHaveBeenLastCalledWith(expect.objectContaining({ projectPath: "/workspace", modelUsage: next, offset: 0 }));
    expect(rows()).toEqual(["second-model"]);

    await render({ ...next, range: { ...next.range, since: 1, until: 604800001 } });
    await vi.waitFor(() => expect(rows()).toEqual(["new-window"]));
  });

  it("keeps project rows while an index refresh loads or fails, and retries from the first page", async () => {
    const model: SessionsPageModel = {
      ...createModel(),
      sessions: [],
      modelUsage,
      expandedTreeProjects: new Set(["local:/workspace"]),
      sidebarTree: [{ environment: null, projects: [{
        path: "/workspace", label: "Workspace", labelKind: "path", labelSuffix: null, tags: [],
        sessionCount: 1, environmentId: "local", environmentLabel: "Local", createdAt: 0, lastActivityAt: 1,
      }] }],
    };
    const page = (key: string) => ({ sessions: [session(key, false)], totalCount: 1, hasMore: false });
    let fail!: (error: Error) => void;
    let folderCalls = 0;
    const searchSessionPage = vi.fn(async (options: SearchOptions) => {
      if (options.projectPath === undefined) return page("aggregate");
      folderCalls += 1;
      if (folderCalls === 1) return page("before-refresh");
      if (folderCalls === 2) return new Promise<ReturnType<typeof page>>((_, reject) => { fail = reject; });
      return page("after-refresh");
    });
    Object.assign(window.sessionSearch, { searchSessionPage });
    const actions = createActions();
    const render = (lastIndexedAt: number) => act(async () => {
      const indexStatus = { running: false, indexed: 1, skipped: 0, total: 1, lastIndexedAt, error: null };
      root.render(<SessionsPage model={{ ...model, indexStatus }} actions={actions} />);
    });
    const rows = () => [...container.querySelectorAll(".session-row")].map((row) => row.getAttribute("data-session-key"));

    await render(1);
    await vi.waitFor(() => expect(rows()).toEqual(["before-refresh"]));
    await render(2);
    expect(folderCalls).toBe(2);
    expect(rows()).toEqual(["before-refresh"]);
    await act(async () => fail(new Error("unavailable")));
    expect(rows()).toEqual(["before-refresh"]);
    await act(async () => buttonByLabel(container, "Retry loading sessions").click());
    expect(searchSessionPage).toHaveBeenLastCalledWith(expect.objectContaining({ projectPath: "/workspace", modelUsage, offset: 0 }));
    expect(rows()).toEqual(["after-refresh"]);
  });

  it("renders active filter chips, bulk selection bar, infinite load-more button, and estimated API costs", async () => {
    const actions = createActions();
    const range = customDateRangeFromInputs("2026-09-30", "2026-10-02");
    const model: SessionsPageModel = {
      ...createModel(),
      source: "codex",
      liveStatus: "open",
      customDateRange: range,
      sessionTotalCount: 65,
      hasMore: true,
      bulkSelectionActive: true,
      bulkSelectedKeys: new Set(["priced"]),
      sessions: [
        {
          ...session("priced", false),
          tokenUsage: {
            inputTokens: 2_000_000,
            outputTokens: 400_000,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 2_400_000,
            estimatedCostUsd: 1.86,
          },
          models: [
            { model: "anthropic/claude-opus-5.5", calls: 7, totalTokens: 1_200_000, estimatedCostUsd: 1.0 },
            { model: "claude-opus-5-5", calls: 5, totalTokens: 800_000, estimatedCostUsd: 0.8 },
            { model: "deepseek-flash", calls: 3, totalTokens: 400_000, estimatedCostUsd: 0.06 },
          ],
        },
        {
          ...session("tiny", false),
          tokenUsage: {
            inputTokens: 200,
            outputTokens: 100,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 300,
            estimatedCostUsd: 0.0024,
          },
        },
        session("unpriced", false),
      ],
    };

    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));

    // Compact token count (M / K) on the row with full breakdown tooltip, plus merged model summary
    const tokens = [...container.querySelectorAll<HTMLElement>(".session-tokens")].map((node) => ({
      text: node.textContent,
      title: node.getAttribute("title"),
    }));
    expect(tokens).toEqual([
      {
        text: "2.4M",
        title: "Tokens: 2.4M\nEstimated API cost: $1.86 (standard list pricing)\nclaude-opus-5-5 $1.80 · deepseek-flash $0.06",
      },
      { text: "300", title: "Tokens: 300\nEstimated API cost: $0.0024 (standard list pricing)" },
    ]);
    expect(container.querySelector(".session-model")?.textContent).toBe("claude-opus-5-5+1");

    // Active filter chips + Clear all
    await act(async () => buttonByLabel(container, "Clear exact date filter").click());
    expect(actions.clearCustomDateRange).toHaveBeenCalledTimes(1);
    await act(async () => buttonByLabel(container, "Clear filters").click());
    expect(actions.selectAllSessions).toHaveBeenCalledOnce();
    expect(actions.setSource).toHaveBeenCalledWith("all");
    expect(actions.setLiveStatus).toHaveBeenCalledWith("all");
    expect(actions.setOrigin).toHaveBeenCalledWith("ordinary");

    // Bulk selection bar actions
    await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Select loaded sessions"]')!.click());
    expect(actions.toggleLoadedSelection).toHaveBeenCalledTimes(1);
    await act(async () => container.querySelector<HTMLButtonElement>(".bulk-delete-button")!.click());
    expect(actions.deleteSelected).toHaveBeenCalledTimes(1);
    await act(async () => buttonByLabel(container, "Exit multi-select").click());
    expect(actions.exitBulkSelection).toHaveBeenCalledTimes(1);

    // Infinite scroll Load More button (replaces 1..99 pagination bar)
    expect(container.querySelector(".session-pagination")).toBeNull();
    const loadMoreBtn = container.querySelector<HTMLButtonElement>(".sessions-load-more")!;
    expect(loadMoreBtn.textContent).toContain("Load more sessions (3 / 65)");
    await act(async () => loadMoreBtn.click());
    expect(actions.loadMore).toHaveBeenCalledTimes(1);
  });

  describe("SessionContextMenu", () => {
    const item = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((element) => element.textContent?.startsWith(label));
    const topLabels = () => [...document.querySelectorAll('[role="menu"]')[0].querySelectorAll('[role="menuitem"]')].map((element) => element.textContent);
    const press = (target: Element, key: string) => act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });

    async function open(overrides: Partial<Parameters<typeof SessionContextMenu>[0]> = {}) {
      const actions = {
        onShareTeam: vi.fn(), onRename: vi.fn(), onAddTag: vi.fn(), onSelectMultiple: vi.fn(), onResume: vi.fn(), onResumeIterm: vi.fn(),
        onOpenApp: vi.fn(), onMigrate: vi.fn(), onCopyResume: vi.fn(), onCopyMarkdown: vi.fn(), onCopyPlain: vi.fn(), onExportMarkdown: vi.fn(),
        onExportJson: vi.fn(), onDelete: vi.fn(), onReveal: vi.fn(), onClose: vi.fn(),
      };
      await act(async () => {
        root.render(
          <SessionContextMenu key={Math.random()} state={{ x: 100, y: 100, session: session("ctx", false) }} language="en" revealLabel="Finder"
            showMacActions canResume canOpenApp canMigrate {...actions} {...overrides} />,
        );
      });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      return actions;
    }

    it("keeps everyday actions at the top level and groups the rest", async () => {
      const actions = await open();
      expect(topLabels()).toEqual(["Resume in terminal", "Rename…", "Add tag…", "Copy", "Export", "More", "Delete session…"]);
      await act(async () => item("Rename")!.click());
      expect(actions.onRename).toHaveBeenCalledTimes(1);
      expect(actions.onClose).toHaveBeenCalledTimes(1);

      for (const [group, entries] of [
        ["Copy", ["Terminal command", "Markdown", "Plain text"]],
        ["Export", ["Markdown (conversation only)", "Markdown (with tool calls)", "JSON"]],
        ["More", ["Resume in iTerm", "Open native app", "Migrate to…", "Upload to team…", "Show in Finder", "Select multiple"]],
      ] as const) {
        await open();
        await act(async () => item(group)!.click());
        await vi.waitFor(() => expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2));
        expect([...document.querySelectorAll('[role="menu"]')[1].querySelectorAll('[role="menuitem"]')].map((element) => element.textContent)).toEqual(entries);
      }

      const exporting = await open();
      await act(async () => item("Export")!.click());
      await vi.waitFor(() => expect(item("Markdown (with")).toBeDefined());
      await act(async () => item("Markdown (with")!.click());
      expect(exporting.onExportMarkdown).toHaveBeenCalledExactlyOnceWith(true);
      expect(exporting.onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps unavailable actions visible with the reason", async () => {
      const target = { ...session("ctx", false), source: "pi-desktop" as const };
      const actions = await open({ state: { x: 1, y: 1, session: target }, canResume: false, canOpenApp: false, canMigrate: false });
      for (const [label, reason] of [["Resume", "PI-Desktop sessions cannot be resumed"], ["Delete", "PI-Desktop sessions cannot be deleted"]]) {
        expect(item(label)!.getAttribute("aria-disabled")).toBe("true");
        expect(item(label)!.textContent).toContain(reason);
        await act(async () => item(label)!.click());
      }
      expect(actions.onResume).not.toHaveBeenCalled();
      expect(actions.onDelete).not.toHaveBeenCalled();
      // Without a way to resume there is no command to copy, so the reason is given only once.
      await act(async () => item("Copy")!.click());
      await vi.waitFor(() => expect(item("Plain text")).toBeDefined());
      expect(item("Terminal command")).toBeUndefined();
      await act(async () => item("More")!.click());
      await vi.waitFor(() => expect(item("Migrate")).toBeDefined());
      expect(item("Migrate")!.textContent).toContain("cannot be migrated");
      expect(item("Resume in iTerm")).toBeUndefined();
    });

    it("moves through items with the keyboard and closes on Escape, an outside press, or scrolling", async () => {
      const actions = await open();
      const menu = document.querySelector('[role="menu"]')!;
      await press(menu, "ArrowDown");
      await vi.waitFor(() => expect(document.activeElement).toBe(item("Resume in terminal")));
      await press(document.activeElement!, "ArrowDown");
      await vi.waitFor(() => expect(document.activeElement).toBe(item("Rename")));

      await act(async () => { menu.dispatchEvent(new Event("scroll")); });
      expect(actions.onClose).not.toHaveBeenCalled();
      const scrollAt = (left: number) => act(async () => {
        container.getBoundingClientRect = () => new DOMRect(left, 0, 200, 200);
        container.dispatchEvent(new Event("scroll"));
      });
      // The reading pane scrolls by itself while it loads; only the list under the pointer counts.
      await scrollAt(300);
      expect(actions.onClose).not.toHaveBeenCalled();
      await scrollAt(0);
      expect(actions.onClose).toHaveBeenCalledTimes(1);

      const escaping = await open();
      await press(document.querySelector('[role="menu"]')!, "Escape");
      expect(escaping.onClose).toHaveBeenCalledTimes(1);

      const pressing = await open();
      await act(async () => { document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" })); });
      expect(pressing.onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("marks the row its menu belongs to separately from the open session", async () => {
    const model = createModel();
    model.selected = model.sessions[0];
    model.selectedKey = "ordinary";
    model.contextMenuKey = "agentrecall";
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));
    const row = (key: string) => container.querySelector(`[data-session-key="${key}"]`)!.classList;
    expect([row("ordinary").contains("selected"), row("ordinary").contains("menu-open")]).toEqual([true, false]);
    expect([row("agentrecall").contains("selected"), row("agentrecall").contains("menu-open")]).toEqual([false, true]);
  });

  it("ticks sessions by clicking anywhere on the row while multi-selecting and extends with Shift", async () => {
    window.localStorage.setItem("agent-recall-sessions-group-mode", "flat");
    const actions = createActions();
    const model = createModel();
    model.sessions = ["a", "b", "c", "d"].map((key) => session(key, false));
    model.sessions[1].matchHits = [{ messageIndex: 0, role: "user", timestamp: "", snippet: "hit", matchedTerms: [] }];
    model.bulkSelectionActive = true;
    model.bulkSelectedKeys = new Set(["d", "a"]);
    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    const click = (selector: string, init: MouseEventInit = {}) => act(async () => {
      container.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    });
    await click('[data-session-key="b"]');
    await click('[data-session-key="c"] .session-bulk-checkbox');
    await click('[data-session-key="b"] .search-match-hit');
    expect(vi.mocked(actions.toggleBulkSession).mock.calls).toEqual([["b"], ["c"], ["b"]]);
    expect(actions.openSession).not.toHaveBeenCalled();
    expect(actions.openMatch).not.toHaveBeenCalled();

    // The range starts at the session ticked last and follows the order shown.
    await click('[data-session-key="c"]', { shiftKey: true });
    expect(actions.selectBulkSessions).toHaveBeenCalledExactlyOnceWith(["a", "b", "c"]);
    expect(actions.toggleBulkSession).toHaveBeenCalledTimes(3);
  });

  it("hides zero-count folders under active filters, updates counts immediately, auto-expands 1-3 matches, and shows unassigned sessions", async () => {
    const model = createModel();
    const baseSession = model.sessions[0]!;
    const dayStart = Date.UTC(2026, 10, 1);
    const dayEndExclusive = dayStart + 86_400_000;
    const matchedSession = {
      ...baseSession,
      sessionKey: "matched-1",
      rawId: "matched-1",
      projectPath: "/repo/active",
      environmentId: "local",
      lastActivityAt: dayStart + 1000,
    };
    const unassignedSession = {
      ...baseSession,
      sessionKey: "unassigned-1",
      rawId: "unassigned-1",
      projectPath: "",
      environmentId: "local",
      lastActivityAt: dayStart + 2000,
    };
    const firstPage = {
      sessions: [matchedSession, unassignedSession],
      totalCount: 2,
      hasMore: false,
      originCounts: { ordinary: 2, agentRecall: 0, automatic: 0, all: 2 },
      invocationSurfaceCounts: { workflow: 0, evaluation: 0, team_chat: 0, agent: 0, skill: 0, system: 0, all: 0 },
    };
    let resolveAggregate!: (value: typeof firstPage) => void;
    const searchSessionPage = vi.fn(() => new Promise<typeof firstPage>((resolve) => {
      resolveAggregate = resolve;
    }));
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { platform: "darwin", searchSessionPage } });
    const actions = createActions();
    model.customDateRange = { dayStart, dayEndExclusive };
    model.sidebarTree = [{
      environment: null,
      projects: [
        { path: "/repo/active", label: "active", labelKind: "path", labelSuffix: null, sessionCount: 42, environmentId: "local", environmentLabel: "Local", createdAt: 0, lastActivityAt: dayStart, tags: [] },
        { path: "/repo/empty-on-day", label: "empty-on-day", labelKind: "path", labelSuffix: null, sessionCount: 99, environmentId: "local", environmentLabel: "Local", createdAt: 0, lastActivityAt: dayStart - 10_000, tags: [] },
      ],
    }];

    await act(async () => root.render(<SessionsPage model={model} actions={actions} />));
    // While the date aggregate query is in flight, avoid flashing unfiltered folders.
    expect(container.querySelector('.project-folder-tree[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelectorAll(".project-folder-name")).toHaveLength(0);

    await act(async () => {
      resolveAggregate(firstPage);
      await Promise.resolve();
    });

    const folderNames = [...container.querySelectorAll(".project-folder-name")].map((node) => node.textContent);
    expect(folderNames).toEqual(["active", "Unassigned sessions"]);
    const counts = [...container.querySelectorAll(".project-folder-count")].map((node) => node.textContent);
    expect(counts).toEqual(["1", "1"]);
    // 2 matching folders (1..3) auto-expand once for this filter scope.
    expect(actions.toggleProject).toHaveBeenCalledWith("local:/repo/active");
    expect(actions.toggleProject).toHaveBeenCalledWith("local:");
    // Unassigned virtual folder omits the per-project filter icon.
    expect(container.querySelectorAll(".project-folder-scope")).toHaveLength(1);
  });

  it("tucks automated tasks behind a collapsed in-folder bucket and lazy-loads them on expand", async () => {
    const model = createModel();
    model.origin = "ordinary";
    model.expandedTreeProjects = new Set(["local:/repo/CalibraPM"]);
    model.sidebarTree = [{
      environment: null,
      projects: [{
        path: "/repo/CalibraPM",
        label: "CalibraPM",
        labelKind: "path",
        labelSuffix: null,
        sessionCount: 1,
        automaticSessionCount: 680,
        environmentId: "local",
        environmentLabel: "Local",
        createdAt: 0,
        lastActivityAt: 1000,
        tags: [],
      }],
    }];
    const searchSessionPage = vi.fn(async (opts: SearchOptions) => {
      if (opts.origin === "automatic") {
        return {
          sessions: [{ ...session("auto-cron-1", false), projectPath: "/repo/CalibraPM", isAutomatic: true, displayTitle: "Daily metrics check" }],
          totalCount: 680,
          hasMore: true,
        };
      }
      return {
        sessions: [{ ...session("human-1", false), projectPath: "/repo/CalibraPM", displayTitle: "Refactor payment ledger" }],
        totalCount: 1,
        hasMore: false,
      };
    });
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { platform: "darwin", searchSessionPage } });

    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));
    await vi.waitFor(() => expect(container.textContent).toContain("Refactor payment ledger"));
    const bucketToggle = container.querySelector<HTMLButtonElement>(".project-auto-bucket-toggle")!;
    expect(bucketToggle).not.toBeNull();
    expect(bucketToggle.getAttribute("aria-expanded")).toBe("false");
    expect(bucketToggle.textContent).toContain("680");
    expect(container.textContent).not.toContain("Daily metrics check");

    await act(async () => bucketToggle.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Daily metrics check"));
    expect(searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: "/repo/CalibraPM",
      origin: "automatic",
    }));
  });

  it("opens popover flyouts on hover/focus beside the root menu, hides origin=all chip, and places folder show-more above automated tasks", async () => {
    const model = createModel();
    model.language = "zh";
    model.origin = "all";
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));

    // origin === "all" with no other filters must NOT render a "全部来源" chip or filter badge
    expect(container.querySelector(".sessions-active-chips")).toBeNull();
    expect(container.querySelector(".sessions-view-badge")).toBeNull();

    // Hovering a flyout row opens the side flyout while keeping the root menu mounted
    await act(async () => buttonByLabel(container, "视图与筛选选项").click());
    await act(async () => {
      popoverRow(container, "分组方式").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.querySelector(".sessions-popover-flyout")).not.toBeNull();
    expect(container.querySelector('[role="menu"][aria-label="分组方式"]')).not.toBeNull();
    expect(popoverRow(container, "排序方式")).toBeTruthy();

    await act(async () => {
      popoverRow(container, "筛选条件").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container.querySelector(".sessions-popover-flyout.is-wide")).not.toBeNull();

    // Folder "Show more" control must render BEFORE the collapsed "Automated tasks" bucket
    const folderModel = createModel();
    folderModel.language = "zh";
    folderModel.origin = "ordinary";
    folderModel.expandedTreeProjects = new Set(["local:/repo/CalibraPM"]);
    folderModel.sidebarTree = [{
      environment: null,
      projects: [{
        path: "/repo/CalibraPM",
        label: "CalibraPM",
        labelKind: "path",
        labelSuffix: null,
        sessionCount: 8,
        automaticSessionCount: 12,
        environmentId: "local",
        environmentLabel: "Local",
        createdAt: 0,
        lastActivityAt: 1000,
        tags: [],
      }],
    }];
    const searchSessionPage = vi.fn(async () => ({
      sessions: Array.from({ length: 8 }, (_, idx) => ({
        ...session(`human-${idx}`, false),
        projectPath: "/repo/CalibraPM",
        displayTitle: `Human Session ${idx}`,
      })),
      totalCount: 8,
      hasMore: false,
    }));
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { platform: "darwin", searchSessionPage } });
    await act(async () => root.render(<SessionsPage model={folderModel} actions={createActions()} />));
    await vi.waitFor(() => expect(container.querySelector(".project-folder-more-row")).not.toBeNull());
    const moreRow = container.querySelector(".project-folder-more-row")!;
    const autoBucket = container.querySelector(".project-auto-bucket")!;
    expect(moreRow.compareDocumentPosition(autoBucket) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps automated tasks separated and never inflates their count when expanding origin=all folders", async () => {
    const model = createModel();
    model.language = "zh";
    model.origin = "all";
    model.expandedTreeProjects = new Set(["local:/repo/CalibraPM"]);
    model.sidebarTree = [{
      environment: null,
      projects: [{
        path: "/repo/CalibraPM",
        label: "CalibraPM",
        labelKind: "path",
        labelSuffix: null,
        sessionCount: 9,
        automaticSessionCount: 806,
        environmentId: "local",
        environmentLabel: "Local",
        createdAt: 0,
        lastActivityAt: 1000,
        tags: [],
      }],
    }];
    const searchSessionPage = vi.fn(async (opts: SearchOptions) => {
      if (opts.origin === "all" && opts.excludeAutomatic) {
        return {
          sessions: [
            ...Array.from({ length: 8 }, (_, idx) => ({
              ...session(`human-${idx}`, false),
              projectPath: "/repo/CalibraPM",
              displayTitle: `Regular Session ${idx}`,
            })),
            {
              ...session("ar-1", true),
              projectPath: "/repo/CalibraPM",
              displayTitle: "AgentRecall Call 1",
            },
          ],
          totalCount: 9,
          hasMore: false,
        };
      }
      if (opts.origin === "automatic") {
        return {
          sessions: [{
            ...session("auto-1", false),
            projectPath: "/repo/CalibraPM",
            isAutomatic: true,
            displayTitle: "Cron Check 1",
          }],
          totalCount: 806,
          hasMore: true,
        };
      }
      throw new Error(`Unexpected mixed origin query: ${opts.origin}`);
    });
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { platform: "darwin", searchSessionPage } });
    await act(async () => root.render(<SessionsPage model={model} actions={createActions()} />));
    await vi.waitFor(() => expect(container.querySelector(".project-folder-more")?.textContent).toContain("显示更多 (4)"));
    expect(container.querySelector(".project-auto-bucket-count")?.textContent).toBe("806");

    await act(async () => container.querySelector<HTMLButtonElement>(".project-folder-more")!.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Regular Session 7"));
    expect(container.textContent).toContain("AgentRecall Call 1");
    expect(container.querySelector(".project-auto-bucket-count")?.textContent).toBe("806");
    expect(searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({
      projectPath: "/repo/CalibraPM",
      origin: "all",
      excludeAutomatic: true,
    }));

    await act(async () => container.querySelector<HTMLButtonElement>(".project-auto-bucket-toggle")!.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Cron Check 1"));
    expect(searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({ projectPath: "/repo/CalibraPM", origin: "automatic" }));
  });
});

function createModel(): SessionsPageModel {
  return {
    active: true,
    language: "en",
    indexStatus: null,
    sessionTotalCount: 2,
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
    sidebarSections: { projects: true, environments: false, remaining: false, sources: false },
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
    searchRef: createRef<HTMLInputElement>(),
    searchPlaceholder: "Search sessions",
    query: "",
    modelUsage: undefined,
    activeScopeFilters: [],
    liveStatus: "all",
    customDateRange: null,
    dateRange: "all",
    sortBy: "smart",
    aiAssistantOpen: false,
    remoteSessionsOpen: false,
    selected: null,
    selectedKey: null,
    contextMenuKey: null,
    sessions: [session("ordinary", false), session("agentrecall", true)],
    hasMore: false,
    loadingMore: false,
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
    openContextMenu: vi.fn(),
    goToPage: vi.fn(),
    loadMore: vi.fn(),
    startBulkSelection: vi.fn(),
    toggleBulkSession: vi.fn(),
    selectBulkSessions: vi.fn(),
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

function popoverRow(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".sessions-popover-row")]
    .find((item) => item.textContent?.includes(label));
  if (!button) throw new Error(`Missing popover row: ${label}`);
  return button;
}

function popoverSubrow(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".sessions-popover-subrow")]
    .find((item) => item.textContent?.includes(label));
  if (!button) throw new Error(`Missing popover subrow: ${label}`);
  return button;
}
