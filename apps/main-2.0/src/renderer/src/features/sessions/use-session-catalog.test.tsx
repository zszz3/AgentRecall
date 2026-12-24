// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectSummary, SearchOptions, SessionSearchResult } from "../../../../core/types";
import { useSessionCatalog } from "./use-session-catalog";

const emptyLiveSessions = { generatedAt: "2026-08-05T00:00:00.000Z", sessions: [] };

describe("useSessionCatalog pagination", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("coalesces submitted searches and discards queued work after leaving", async () => {
    const pending: Array<() => void> = [];
    const searchSessionPage = vi.fn((options: SearchOptions) => new Promise<{
      sessions: SessionSearchResult[]; totalCount: number; hasMore: boolean;
    }>((resolve) => pending.push(() => resolve({
      sessions: [session(options.query || "initial")], totalCount: 1, hasMore: false,
    }))));
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { searchSessionPage } });
    let catalog!: ReturnType<typeof useSessionCatalog>;
    function Harness({ active }: { active: boolean }) {
      catalog = useSessionCatalog({ active, liveSessions: emptyLiveSessions, projects: [], environments: [], tags: [] });
      return null;
    }
    await act(async () => root.render(createElement(Harness, { active: true })));
    for (const query of ["c", "co", "codex"]) await act(async () => catalog.setQuery(query));
    expect(catalog.query).toBe("codex");
    expect(searchSessionPage).toHaveBeenCalledTimes(1);
    await act(async () => pending.shift()!());
    expect(searchSessionPage).toHaveBeenCalledTimes(2);
    expect(searchSessionPage).toHaveBeenLastCalledWith(expect.objectContaining({ query: "codex" }));
    expect(catalog.displayedResults).toEqual([]);
    await act(async () => pending.shift()!());
    expect(catalog.displayedResults[0].sessionKey).toBe("codex");

    await act(async () => catalog.setQuery("first"));
    await act(async () => catalog.setQuery("queued"));
    await act(async () => root.render(createElement(Harness, { active: false })));
    await act(async () => pending.shift()!());
    expect(searchSessionPage).toHaveBeenCalledTimes(3);
    await act(async () => root.render(createElement(Harness, { active: true })));
    expect(searchSessionPage).toHaveBeenLastCalledWith(expect.objectContaining({ query: "queued" }));
    await act(async () => pending.shift()!());
    expect(catalog.displayedResults[0].sessionKey).toBe("queued");
  });

  it("returns to the last valid page when the result set shrinks", async () => {
    let shrinking = false;
    const searchSessionPage = vi.fn(async (options: SearchOptions) => {
      const offset = options.offset ?? 0;
      if (offset === 60) {
        return shrinking
          ? { sessions: [], totalCount: 60, hasMore: false }
          : { sessions: [session("codex:last")], totalCount: 61, hasMore: false };
      }
      if (offset === 30) return { sessions: [session("codex:page-two")], totalCount: 60, hasMore: false };
      return { sessions: [session("codex:first")], totalCount: 61, hasMore: true };
    });
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: { searchSessionPage },
    });

    let catalog!: ReturnType<typeof useSessionCatalog>;
    function Harness() {
      catalog = useSessionCatalog({
        active: true,
        liveSessions: emptyLiveSessions,
        projects: [],
        environments: [],
        tags: [],
      });
      return null;
    }

    await act(async () => root.render(createElement(Harness)));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, origin: "ordinary" })));

    await act(async () => catalog.goToPage(3));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 60 })));
    expect(catalog.currentPage).toBe(3);

    shrinking = true;
    await act(async () => { await catalog.load(); });
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenCalledWith(expect.objectContaining({ offset: 30 })));
    expect(catalog.currentPage).toBe(2);
  });

  it("reloads the catalog with the selected sort order", async () => {
    const searchSessionPage = vi.fn(async () => ({
      sessions: [session("codex:sorted")],
      totalCount: 100,
      hasMore: true,
    }));
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: { searchSessionPage },
    });

    let catalog!: ReturnType<typeof useSessionCatalog>;
    function Harness() {
      catalog = useSessionCatalog({
        active: true,
        liveSessions: emptyLiveSessions,
        projects: [],
        environments: [],
        tags: [],
      });
      return null;
    }

    await act(async () => root.render(createElement(Harness)));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenCalledWith(
      expect.objectContaining({ sortBy: "smart" }),
    ));

    await act(async () => catalog.goToPage(3));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ sortBy: "smart", offset: 60 }),
    ));
    expect(catalog.currentPage).toBe(3);

    await act(async () => catalog.setSortBy("activity"));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ sortBy: "activity", offset: 0 }),
    ));
    expect(catalog.sortBy).toBe("activity");
    expect(catalog.currentPage).toBe(1);

    await act(async () => catalog.setSortBy("smart"));
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ sortBy: "smart", offset: 0 }),
    ));
    expect(catalog.currentPage).toBe(1);

    await act(async () => {
      catalog.setOrigin("agentrecall");
      catalog.setInvocationSurface("workflow");
    });
    await vi.waitFor(() => expect(searchSessionPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ origin: "agentrecall", invocationSurface: "workflow", offset: 0 }),
    ));
  });

  it("shows the tagged project's sessions when switching across environments", async () => {
    const remoteProject: ProjectSummary = {
      path: "/project", label: "Project", labelKind: "path", labelSuffix: null,
      sessionCount: 1, environmentId: "remote", environmentLabel: "Remote",
      createdAt: 0, lastActivityAt: 0,
    };
    const taggedSession = session("remote:tagged");
    const searchSessionPage = vi.fn(async (options: SearchOptions) => {
      const matches = options.environmentId === "remote" && options.projectPath === remoteProject.path
        && options.tag === "important";
      return { sessions: matches ? [taggedSession] : [], totalCount: Number(matches), hasMore: false };
    });
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { searchSessionPage } });
    function Harness() {
      const catalog = useSessionCatalog({
        active: true, liveSessions: emptyLiveSessions, projects: [remoteProject], environments: [], tags: ["important"],
      });
      return <>
        <button onClick={() => catalog.selectEnvironment("local")}>Local</button>
        <button onClick={() => catalog.toggleProjectTag(remoteProject, "important")}>Remote project tag</button>
        <output>{catalog.displayedResults.map((result) => result.sessionKey).join(", ")}</output>
      </>;
    }

    await act(async () => root.render(createElement(Harness)));
    const [localButton, projectTagButton] = container.querySelectorAll("button");
    await act(async () => localButton.click());
    await act(async () => projectTagButton.click());
    expect(container.querySelector("output")?.textContent).toBe(taggedSession.sessionKey);
  });

  it("appends subsequent pages via loadMore for infinite scrolling", async () => {
    const page1 = Array.from({ length: 30 }, (_, i) => session(`codex:p1-${i}`));
    const page2 = [session("codex:p2-0"), session("codex:p2-1")];
    const searchSessionPage = vi.fn(async (options: SearchOptions) => {
      if ((options.offset ?? 0) === 30) {
        return { sessions: page2, totalCount: 32, hasMore: false };
      }
      return { sessions: page1, totalCount: 32, hasMore: true };
    });
    Object.defineProperty(window, "sessionSearch", { configurable: true, value: { searchSessionPage } });

    let catalog!: ReturnType<typeof useSessionCatalog>;
    function Harness() {
      catalog = useSessionCatalog({
        active: true,
        liveSessions: emptyLiveSessions,
        projects: [],
        environments: [],
        tags: [],
      });
      return null;
    }

    await act(async () => root.render(createElement(Harness)));
    await vi.waitFor(() => expect(catalog.displayedResults).toHaveLength(30));
    expect(catalog.hasMore).toBe(true);

    await act(async () => { await catalog.loadMore(); });
    expect(searchSessionPage).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 30, limit: 30 }));
    expect(catalog.displayedResults).toHaveLength(32);
    expect(catalog.displayedResults.at(-1)?.sessionKey).toBe("codex:p2-1");
    expect(catalog.hasMore).toBe(false);
  });
});

function session(sessionKey: string): SessionSearchResult {
  return { sessionKey, rawId: sessionKey, source: "codex-cli" } as SessionSearchResult;
}
