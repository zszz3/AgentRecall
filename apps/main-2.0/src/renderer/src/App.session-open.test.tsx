// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  SESSION_DELETE_CONFIRMATION_REQUIRED_MESSAGE,
  type SessionBulkDeletePreview,
} from "../../core/session-bulk-delete";
import type { IndexStatus } from "../../core/indexer";
import { defaultSettings } from "../../core/platform/app-settings";
import { OPTIONAL_SESSION_SOURCE_DESCRIPTORS } from "../../core/session-sources";
import type {
  SessionMigrationProgress,
  SessionMigrationResult,
  SessionSearchResult,
} from "../../core/types";

const harness = vi.hoisted(() => ({
  refreshLocal: vi.fn(),
  detail: null as SessionSearchResult | null,
  listener: null as ((sessionKey: string) => void) | null,
  migrationListener: null as ((progress: SessionMigrationProgress) => void) | null,
  indexListener: null as ((status: IndexStatus) => void) | null,
  listDetectedSources: vi.fn(async (): Promise<string[]> => []),
  getSession: vi.fn(),
  getLiveSessions: vi.fn(),
  previewBulkDelete: vi.fn(),
  bulkDeleteSessions: vi.fn(),
  setOpenSession: vi.fn(),
  searchAllMatching: vi.fn(async () => [] as SessionSearchResult[]),
  openLocal: vi.fn(),
  closeLocal: vi.fn(),
  selectedKey: null as string | null,
  setSelectedKey: vi.fn(),
  workbenchPage: vi.fn((_props: unknown) => null),
  appNavigation: vi.fn((_props: unknown) => null),
  sessionsPage: vi.fn((_props: unknown) => null),
  sessionDetails: vi.fn((_props: unknown) => null),
  skillsPage: vi.fn((_props: unknown) => null),
  remoteSessionsDialog: vi.fn((_props: unknown) => null),
  loadCatalog: vi.fn(async () => undefined),
  loadWorkbenchSessions: vi.fn(async () => undefined),
  loadStats: vi.fn(async () => undefined),
  automationApi: { listMcpServers: vi.fn(async () => []) },
  skillsSnapshot: { skills: [] },
}));

vi.mock("./components/app-navigation", () => ({ AppNavigation: harness.appNavigation }));
vi.mock("./features/workbench/workbench-page", () => ({ WorkbenchPage: harness.workbenchPage }));
vi.mock("./features/sessions/sessions-page", () => ({ SessionsPage: harness.sessionsPage }));
vi.mock("./features/sessions/session-details", () => ({ SessionDetails: harness.sessionDetails }));
vi.mock("./features/skills/skills-page", () => ({ SkillsPage: harness.skillsPage }));
vi.mock("./features/remote-sessions/remote-sessions-dialog", () => ({
  RemoteSessionsDialog: harness.remoteSessionsDialog,
}));
vi.mock("./features/search/use-main-search-shortcut", () => ({ useMainSearchShortcut: () => undefined }));

vi.mock("./features/sessions/use-session-detail", () => ({
  useSessionDetail: () => ({
    detail: harness.detail,
    remoteDetail: null,
    turns: [],
    turnsLoading: false,
    matchedTurnId: null,
    matchedMessageIndex: null,
    openLocal: harness.openLocal,
    closeLocal: harness.closeLocal,
    openRemote: vi.fn(),
    closeRemote: vi.fn(),
    refreshLocal: harness.refreshLocal,
  }),
}));

vi.mock("./features/sessions/use-session-catalog", () => ({
  useSessionCatalog: () => ({
    query: "",
    setQuery: vi.fn(),
    source: "all",
    setSource: vi.fn(),
    environmentId: "all",
    setEnvironmentId: vi.fn(),
    tag: undefined,
    setTag: vi.fn(),
    projectPath: "",
    projectEnvironmentId: null,
    visibility: "visible",
    setVisibility: vi.fn(),
    dateRange: "30d",
    setDateRange: vi.fn(),
    customDateRange: null,
    setCustomDateRange: vi.fn(),
    liveStatus: "all",
    setLiveStatus: vi.fn(),
    sessionTotalCount: 0,
    displayedResults: [],
    selectedKey: harness.selectedKey,
    setSelectedKey: harness.setSelectedKey,
    selected: null,
    searchRef: { current: null },
    liveSessionKeys: new Set<string>(),
    liveDetectionFailed: false,
    load: harness.loadCatalog,
    currentPage: 1,
    totalPages: 1,
    goToPage: vi.fn(),
    searchAllMatching: harness.searchAllMatching,
    clearProjectFilter: vi.fn(),
    selectEnvironment: vi.fn(),
    selectProject: vi.fn(),
  }),
}));

vi.mock("./features/workbench/use-workbench-overview", () => ({
  useWorkbenchOverview: () => ({
    query: "",
    setQuery: vi.fn(),
    sessions: [],
    stats: null,
    statsPeriod: "30d",
    setStatsPeriod: vi.fn(),
    statsRefreshing: false,
    statsFeedback: null,
    quotas: [],
    quotaLoading: false,
    quotaFeedback: null,
    liveSessions: null,
    loadSessions: harness.loadWorkbenchSessions,
    loadStats: harness.loadStats,
    refreshStats: vi.fn(),
    loadQuotas: vi.fn(),
    refreshLiveSessions: vi.fn(async () => undefined),
  }),
}));

vi.mock("./features/remote-sessions/use-remote-sessions-cache", () => ({
  useRemoteSessionsCache: () => ({
    cache: {
      status: null,
      items: [],
      initialized: true,
      loading: false,
      refreshing: false,
      error: null,
      uploadTasks: {},
      uploadBatch: null,
      deleteTasks: {},
      deleteBatch: null,
    },
    ensureLoaded: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    invalidate: vi.fn(),
    queueUploads: vi.fn(),
    queueDeletions: vi.fn(),
  }),
}));

vi.mock("./features/skills/use-skills-controller", () => ({
  useSkillsController: () => ({
    snapshot: harness.skillsSnapshot,
    loading: false,
    feedback: null,
    load: vi.fn(),
    ensureLoaded: vi.fn(),
    copySetupSql: vi.fn(),
    fetchVersion: vi.fn(),
    installRemote: vi.fn(),
    deleteSkill: vi.fn(),
    upload: vi.fn(),
    syncSnapshot: vi.fn(),
  }),
}));

describe("external session opening", () => {
  let root: Root;
  let container: HTMLDivElement;

  /** Dialogs load on demand, so under load they can appear after the click that opened them has settled. */
  const findButton = (selector: string) => vi.waitFor(async () => {
    await act(async () => undefined);
    const button = container.querySelector<HTMLButtonElement>(selector);
    if (!button) throw new Error(`Missing ${selector}`);
    return button;
  });

  async function finishRemoteRestore(result: SessionMigrationResult): Promise<void> {
    const sessionsProps = harness.sessionsPage.mock.calls.at(-1)?.[0] as {
      actions: { openRemoteSessions: () => void };
    };
    await act(async () => sessionsProps.actions.openRemoteSessions());
    const remoteProps = harness.remoteSessionsDialog.mock.calls.at(-1)?.[0] as {
      onRestored: (result: SessionMigrationResult) => void;
    };
    await act(async () => {
      remoteProps.onRestored(result);
      harness.migrationListener?.({
        sessionKey: "codex:restored-session",
        target: "codex",
        stage: "launching",
      });
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  beforeAll(async () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    // Node 26 exposes an undefined `localStorage` global that shadows happy-dom's storage.
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, String(value)),
      removeItem: (key: string) => values.delete(key),
    });
    const sessionSearch = {
      platform: "win32",
      onOpenSession: (listener: (sessionKey: string) => void) => {
        harness.listener = listener;
        return () => {
          if (harness.listener === listener) harness.listener = null;
        };
      },
      onIndexStatus: (listener: (status: IndexStatus) => void) => {
        harness.indexListener = listener;
        return () => {
          if (harness.indexListener === listener) harness.indexListener = null;
        };
      },
      onFocusSearch: () => vi.fn(),
      onScrollGesture: () => vi.fn(),
      onOpenSettings: () => vi.fn(),
      onAppUpdateStatus: () => vi.fn(),
      onAppUpdateProgress: () => vi.fn(),
      onEnvironmentsUpdated: () => vi.fn(),
      onMigrationProgress: (listener: (progress: SessionMigrationProgress) => void) => {
        harness.migrationListener = listener;
        return () => {
          if (harness.migrationListener === listener) harness.migrationListener = null;
        };
      },
      getIndexStatus: vi.fn(async () => ({ running: false, indexed: 0, skipped: 0, total: 0, lastIndexedAt: null, error: null })),
      getAppUpdateStatus: vi.fn(async () => null),
      getSettings: vi.fn(async () => defaultSettings),
      setInterfaceZoomFactor: vi.fn(async () => undefined),
      setThemeSource: vi.fn(async () => undefined),
      getSessionSyncHookStatus: vi.fn(async () => null),
      automation: harness.automationApi,
      listTags: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      listEnvironments: vi.fn(async () => []),
      listTagsByProject: vi.fn(async () => []),
      listDetectedSources: harness.listDetectedSources,
      listSkills: vi.fn(async () => ({ skills: [] })),
      getSession: harness.getSession,
      getLiveSessions: harness.getLiveSessions,
      previewBulkDelete: harness.previewBulkDelete,
      bulkDeleteSessions: harness.bulkDeleteSessions,
      setOpenSession: harness.setOpenSession,
    };
    Reflect.set(window, "sessionSearch", sessionSearch);
    const { App } = await import("./App");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(App)));
  });

  afterAll(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("switches to Session, selects the requested key, and opens its detail", async () => {
    const session = {
      sessionKey: "codex:quick-search-result",
      source: "codex-cli",
      displayTitle: "Quick search result",
    } as SessionSearchResult;
    harness.getSession.mockResolvedValue(session);

    await act(async () => {
      harness.listener?.(session.sessionKey);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.sessionsPage).toHaveBeenCalled();
    expect(harness.setSelectedKey).toHaveBeenCalledWith(session.sessionKey);
    expect(harness.getSession).toHaveBeenCalledWith(session.sessionKey);
    expect(harness.openLocal).toHaveBeenCalledWith(session);

    // Selecting a session inline on Sessions and then switching tabs must never pop up a modal SessionDetails overlay.
    harness.detail = session;
    await act(async () => root.render(createElement((await import("./App")).App)));
    const navProps = harness.appNavigation.mock.calls.at(-1)?.[0] as {
      onNavigate: (page: "workbench" | "sessions") => void;
    };
    harness.sessionDetails.mockClear();
    await act(async () => navProps.onNavigate("workbench"));
    const nonInlineCalls = harness.sessionDetails.mock.calls
      .map(([props]) => props as { inline?: boolean; mode?: string })
      .filter((props) => !props.inline);
    expect(nonInlineCalls.length).toBeGreaterThan(0);
    expect(nonInlineCalls.every((props) => props.mode === "remote-only")).toBe(true);
    await act(async () => navProps.onNavigate("sessions"));
  });

  it("lists only detected optional sources and detects them again when indexing completes", async () => {
    const sourceValues = () => (harness.sessionsPage.mock.lastCall?.[0] as {
      model: { sourceFilters: Array<{ value: string }> };
    }).model.sourceFilters.map(({ value }) => value);
    const completeIndexing = () => act(async () => {
      harness.indexListener?.({ running: false, indexed: 2, skipped: 0, total: 2, lastIndexedAt: 1, error: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sourceValues()).toEqual(["all", "claude", "codex"]);

    harness.listDetectedSources.mockResolvedValueOnce(["gemini-cli", "kimi-cli"]);
    await completeIndexing();
    expect(sourceValues()).toEqual(["all", "claude", "codex", "kimi-cli", "gemini-cli"]);

    harness.listDetectedSources.mockRejectedValueOnce(new Error("database is locked"));
    await completeIndexing();
    expect(sourceValues()).toEqual(["all", "claude", "codex", ...OPTIONAL_SESSION_SOURCE_DESCRIPTORS.map(({ id }) => id)]);
  });

  it("moves the highlight apart from the open session while multi-selecting and leaves with Escape", async () => {
    harness.detail = { sessionKey: "codex:reading", source: "codex-cli", displayTitle: "Reading" } as SessionSearchResult;
    harness.selectedKey = "codex:b";
    await act(async () => root.render(createElement((await import("./App")).App)));
    const page = () => harness.sessionsPage.mock.calls.at(-1)?.[0] as {
      model: { selectedKey: string | null; bulkSelectionActive: boolean; bulkSelectedKeys: ReadonlySet<string> };
      actions: { startBulkSelection: () => void; selectBulkSessions: (keys: string[]) => void };
    };
    expect(page().model.selectedKey).toBe("codex:reading");
    await act(async () => page().actions.startBulkSelection());
    expect(page().model.selectedKey).toBe("codex:b");
    await act(async () => page().actions.selectBulkSessions(["codex:a", "codex:b"]));
    expect([...page().model.bulkSelectedKeys]).toEqual(["codex:a", "codex:b"]);
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
    expect(page().model.bulkSelectionActive).toBe(false);
    expect(page().model.bulkSelectedKeys.size).toBe(0);
    harness.detail = null;
    harness.selectedKey = null;
  });

  it("rechecks the currently open session before final bulk deletion", async () => {
    const session = {
      sessionKey: "codex:bulk-delete-target",
      source: "codex-cli",
      displayTitle: "Bulk delete target",
    } as SessionSearchResult;
    const preview = (includesOpenSession: boolean): SessionBulkDeletePreview => ({
      requestedCount: 1,
      matchedCount: 1,
      expandedCount: 1,
      deletableCount: 1,
      hasRelatedSessions: false,
      includesOpenSession,
      liveSessionCheckFailed: false,
      confirmationFingerprint: `preview:${includesOpenSession}`,
      sourceCounts: [{ source: "codex-cli", count: 1 }],
      skipped: [],
    });

    harness.detail = null;
    harness.getSession.mockResolvedValue(session);
    harness.getLiveSessions.mockResolvedValue({ sessions: [], error: null });
    harness.searchAllMatching.mockResolvedValue([session]);
    harness.previewBulkDelete
      .mockResolvedValueOnce(preview(false))
      .mockResolvedValueOnce(preview(true));
    harness.bulkDeleteSessions.mockRejectedValueOnce(
      new Error(
        `Error invoking remote method 'session:bulk-delete': Error: ${SESSION_DELETE_CONFIRMATION_REQUIRED_MESSAGE}`,
      ),
    );
    harness.openLocal.mockImplementation(async (nextSession: SessionSearchResult) => {
      harness.detail = nextSession;
    });

    await act(async () => root.render(createElement((await import("./App")).App)));
    let sessionsProps = harness.sessionsPage.mock.calls.at(-1)?.[0] as {
      actions: {
        toggleBulkSession: (sessionKey: string) => void;
        deleteSelected: () => void;
      };
    };
    await act(async () => sessionsProps.actions.toggleBulkSession(session.sessionKey));
    sessionsProps = harness.sessionsPage.mock.calls.at(-1)?.[0] as typeof sessionsProps;
    await act(async () => {
      sessionsProps.actions.deleteSelected();
      await vi.waitFor(() => expect(harness.previewBulkDelete).toHaveBeenCalledTimes(1));
    });

    expect(container.querySelector(".bulk-delete-dialog input")).toBeNull();

    await act(async () => {
      harness.listener?.(session.sessionKey);
      await vi.waitFor(() => expect(harness.openLocal).toHaveBeenCalledWith(session));
      root.render(createElement((await import("./App")).App));
    });

    const confirmButton = await findButton(".bulk-delete-dialog .danger-action");
    expect(confirmButton.textContent).toMatch(/Confirm|确认/);
    await act(async () => {
      confirmButton.click();
      await vi.waitFor(() => expect(harness.previewBulkDelete).toHaveBeenCalledTimes(2));
    });

    expect(harness.bulkDeleteSessions).toHaveBeenCalledWith(expect.objectContaining({
      sessionKeys: [session.sessionKey],
      confirmed: false,
      openSessionKey: session.sessionKey,
    }));
    expect(harness.previewBulkDelete).toHaveBeenLastCalledWith(expect.objectContaining({
      openSessionKey: session.sessionKey,
    }));
    expect(container.querySelector(".bulk-delete-dialog input")).not.toBeNull();
  });

  it("keeps the session being read when deleting another one is cancelled", async () => {
    const reading = { sessionKey: "codex:reading", source: "codex-cli", displayTitle: "Reading" } as SessionSearchResult;
    const other = { ...reading, sessionKey: "codex:other", displayTitle: "Other", tags: [], environmentKind: "local" } as unknown as SessionSearchResult;
    harness.detail = reading;
    harness.getLiveSessions.mockResolvedValue({ sessions: [], error: null });
    harness.previewBulkDelete.mockReturnValue(new Promise(() => undefined));
    await act(async () => root.render(createElement((await import("./App")).App)));
    harness.setSelectedKey.mockClear();
    harness.closeLocal.mockClear();
    const { actions } = harness.sessionsPage.mock.calls.at(-1)?.[0] as {
      actions: { openContextMenu: (event: unknown, session: SessionSearchResult) => void };
    };
    await act(async () => actions.openContextMenu({ preventDefault: vi.fn(), clientX: 1, clientY: 1 }, other));
    expect((harness.sessionsPage.mock.calls.at(-1)?.[0] as { model: unknown }).model)
      .toMatchObject({ contextMenuKey: other.sessionKey, selectedKey: reading.sessionKey });
    expect(harness.setSelectedKey).not.toHaveBeenCalled();

    await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!.click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const cancel = await findButton(".delete-session-dialog .dialog-actions button");
    await act(async () => cancel.click());
    expect(container.querySelector(".delete-session-dialog")).toBeNull();
    expect(harness.closeLocal).not.toHaveBeenCalled();
  });

  it("finishes a remote restore after a delayed launching progress event", async () => {
    vi.useFakeTimers();
    try {
      await finishRemoteRestore({
        target: "codex",
        targetSessionId: "restored-session",
        targetFilePath: "C:\\Codex\\restored-session.jsonl",
        strategy: "complete",
        resumeCommand: "codex resume restored-session",
        indexed: true,
        launched: true,
      });

      expect(container.querySelector(".action-toast.running")).toBeNull();
      expect(container.querySelector(".action-toast.success")?.textContent).toContain("Codex");

      await act(async () => vi.advanceTimersByTimeAsync(1800));
      expect(container.querySelector(".action-toast")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a remote restore launch failure after delayed progress", async () => {
    vi.useFakeTimers();
    try {
      const warning = "Codex could not be opened.";

      await finishRemoteRestore({
        target: "codex",
        targetSessionId: "restored-session",
        targetFilePath: "C:\\Codex\\restored-session.jsonl",
        strategy: "complete",
        resumeCommand: "codex resume restored-session",
        indexed: true,
        launched: false,
        warning,
      });

      expect(container.querySelector(".action-toast.running")).toBeNull();
      expect(container.querySelector(".action-toast.error")?.textContent).toContain(warning);

      await act(async () => vi.advanceTimersByTimeAsync(1800));
      expect(container.querySelector(".action-toast.error")?.textContent).toContain(warning);
    } finally {
      vi.useRealTimers();
    }
  });
});
