// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNavigationHistory,
  createScopedHistoryBuckets,
  pushHistoryEntry,
  recordKeepAlivePage,
  resetCrossBucketReferrers,
  seedDrillDownHistory,
  stepHistory,
  usePageNavigation,
  type NavigationHistoryState,
  type PageNavigation,
} from "./use-page-navigation";
import { hasHorizontalScrollableAncestor, useHorizontalHistorySwipe } from "./use-horizontal-history-swipe";

describe("usePageNavigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let navigation: PageNavigation;
  const renders: Array<{ page: string; request: unknown }> = [];

  function Harness() {
    navigation = usePageNavigation();
    renders.push({ page: navigation.activePage, request: navigation.request });
    return null;
  }

  beforeEach(async () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    renders.length = 0;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(createElement(Harness)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("hands a request to the page it opens in the same render and drops it when the user moves on", () => {
    expect(navigation.activePage).toBe("workbench");
    act(() => navigation.open({ page: "skills", discovery: true }));
    expect(renders.find((render) => render.page === "skills")?.request).toEqual({ page: "skills", discovery: true });

    act(() => navigation.navigate("sessions"));
    expect(navigation.request).toBeNull();

    act(() => navigation.open({ page: "providers", view: "gateway-overview" }));
    expect(navigation.request).toEqual({ page: "providers", view: "gateway-overview" });
    act(() => navigation.consumeRequest());
    expect(navigation.request).toBeNull();
    expect(navigation.activePage).toBe("providers");
  });

  it("caps mounted keep-alive pages with LRU promotion and eviction", () => {
    let pages = recordKeepAlivePage(["workbench"], "sessions", 3);
    expect(pages).toEqual(["workbench", "sessions"]);

    pages = recordKeepAlivePage(pages, "observability", 3);
    expect(pages).toEqual(["workbench", "sessions", "observability"]);

    // Revisiting workbench promotes it so sessions becomes the oldest entry.
    pages = recordKeepAlivePage(pages, "workbench", 3);
    expect(pages).toEqual(["sessions", "observability", "workbench"]);

    // Visiting a 4th distinct page evicts the oldest mounted page (sessions).
    pages = recordKeepAlivePage(pages, "skills", 3);
    expect(pages).toEqual(["observability", "workbench", "skills"]);
  });

  it("tracks bounded back/forward navigation history entries and guards horizontal scrollers", () => {
    const scopePage1 = {
      currentPage: 1,
      source: "all" as const,
      environmentId: "all",
      visibility: "default" as const,
      dateRange: "all" as const,
      customDayStart: null,
      customDayEndExclusive: null,
    };
    const scopePage2 = { ...scopePage1, currentPage: 2 };

    let history: NavigationHistoryState = { entries: [{ page: "sessions", sessionKey: null, localOverlay: false, sessionScope: scopePage1 }], index: 0 };
    history = pushHistoryEntry(history, { page: "sessions", sessionKey: null, localOverlay: false, sessionScope: scopePage1 });
    expect(history.entries).toHaveLength(1);

    history = pushHistoryEntry(history, { page: "sessions", sessionKey: null, localOverlay: false, sessionScope: scopePage2 });
    expect(history.entries).toHaveLength(2);

    history = pushHistoryEntry(history, { page: "sessions", sessionKey: "s1", localOverlay: false, sessionScope: scopePage2 }, { replace: true });
    expect(history.entries).toEqual([
      { page: "sessions", sessionKey: null, localOverlay: false, sessionScope: scopePage1 },
      { page: "sessions", sessionKey: "s1", localOverlay: false, sessionScope: scopePage2 },
    ]);

    history = pushHistoryEntry(history, { page: "sessions", sessionKey: "s2", localOverlay: false, sessionScope: scopePage2 }, { maxEntries: 2 });
    expect(history.entries).toEqual([
      { page: "sessions", sessionKey: "s1", localOverlay: false, sessionScope: scopePage2 },
      { page: "sessions", sessionKey: "s2", localOverlay: false, sessionScope: scopePage2 },
    ]);

    const scroller = document.createElement("div");
    scroller.style.overflowX = "auto";
    Object.defineProperty(scroller, "clientWidth", { value: 200 });
    Object.defineProperty(scroller, "scrollWidth", { value: 500 });
    Object.defineProperty(scroller, "scrollLeft", { value: 40, writable: true });
    const child = document.createElement("span");
    scroller.append(child);
    document.body.append(scroller);
    expect(hasHorizontalScrollableAncestor(child, -20)).toBe(true);
    expect(hasHorizontalScrollableAncestor(child, 20)).toBe(true);
    scroller.scrollLeft = 0;
    expect(hasHorizontalScrollableAncestor(child, -20)).toBe(false);
    expect(hasHorizontalScrollableAncestor(child, 20)).toBe(true);
    scroller.remove();
  });

  it("tracks unified cross-page back/forward history and truncates the forward branch on new navigation", () => {
    let history = createNavigationHistory("workbench");
    expect(history.index).toBe(0);
    expect(stepHistory(history, -1)).toBeNull();
    expect(stepHistory(history, 1)).toBeNull();

    history = pushHistoryEntry(history, { page: "observability", sessionKey: null, localOverlay: false });
    history = pushHistoryEntry(history, { page: "sessions", sessionKey: "s1", localOverlay: false });
    history = pushHistoryEntry(history, { page: "skills", sessionKey: null, localOverlay: false });
    expect(history.entries.map((entry) => entry.page)).toEqual(["workbench", "observability", "sessions", "skills"]);
    expect(history.index).toBe(3);

    // Step Back all the way to workbench.
    const b1 = stepHistory(history, -1)!;
    expect(b1.entry.page).toBe("sessions");
    expect(b1.entry.sessionKey).toBe("s1");
    const b2 = stepHistory(b1.next, -1)!;
    expect(b2.entry.page).toBe("observability");
    const b3 = stepHistory(b2.next, -1)!;
    expect(b3.entry.page).toBe("workbench");
    expect(stepHistory(b3.next, -1)).toBeNull();

    // Step Forward back to skills.
    const f1 = stepHistory(b3.next, 1)!;
    expect(f1.entry.page).toBe("observability");
    const f2 = stepHistory(f1.next, 1)!;
    expect(f2.entry.page).toBe("sessions");
    const f3 = stepHistory(f2.next, 1)!;
    expect(f3.entry.page).toBe("skills");
    expect(stepHistory(f3.next, 1)).toBeNull();

    // Stepping back to observability and navigating elsewhere truncates the old forward branch.
    const branched = pushHistoryEntry(f1.next, { page: "providers", sessionKey: null, localOverlay: false });
    expect(branched.entries.map((entry) => entry.page)).toEqual(["workbench", "observability", "providers"]);
    expect(branched.index).toBe(2);
    expect(stepHistory(branched, 1)).toBeNull();
  });

  it("isolates module buckets, seeds cross-module drill-downs, and tracks subview state", () => {
    const base = createScopedHistoryBuckets();
    const fromWb = { page: "workbench" as const, sessionKey: null, localOverlay: false };
    const seeded = seedDrillDownHistory(base, fromWb, "observability", {
      page: "observability",
      sessionKey: null,
      localOverlay: false,
      obsView: "issues",
      obsIssueKey: "codex:timeout",
    });
    expect(seeded.observability.entries).toHaveLength(2);
    expect(seeded.observability.index).toBe(1);
    expect(stepHistory(seeded.observability, -1)?.entry.page).toBe("workbench");

    const cleaned = resetCrossBucketReferrers(seeded);
    expect(cleaned.observability.entries.every((e) => e.page === "observability")).toBe(true);
    expect(cleaned.observability.entries[0]?.obsIssueKey).toBe("codex:timeout");
  });

  it("tracks teamTab transitions inside the team-space bucket", () => {
    const base = createScopedHistoryBuckets();
    expect(base["team-space"].entries[0]?.teamTab).toBe("sessions");
    const toSkills = pushHistoryEntry(base["team-space"], {
      page: "team-space",
      sessionKey: null,
      localOverlay: false,
      teamTab: "skills",
    });
    const toMcp = pushHistoryEntry(toSkills, {
      page: "team-space",
      sessionKey: null,
      localOverlay: false,
      teamTab: "mcp",
    });
    expect(toMcp.entries.map((e) => e.teamTab)).toEqual(["sessions", "skills", "mcp"]);
    expect(stepHistory(toMcp, -1)?.entry.teamTab).toBe("skills");
  });

  it("drives swipe indicator tracking, boundary resistance, cancel, trigger, and cooldown without double firing", async () => {
    vi.useFakeTimers();
    try {
      const indicatorRef = createRef<HTMLDivElement>();
      const workspaceRef = createRef<HTMLElement>();
      const onGoBack = vi.fn();
      const onGoForward = vi.fn();

      function SwipeHarness({ canGoBack, canGoForward }: { canGoBack: boolean; canGoForward: boolean }) {
        useHorizontalHistorySwipe({
          canGoBack,
          canGoForward,
          onGoBack,
          onGoForward,
          indicatorRef,
          workspaceRef,
        });
        return createElement(
          "section",
          { ref: workspaceRef },
          createElement("div", { ref: indicatorRef, "data-state": "idle", "data-direction": "back", "data-available": "true" }),
        );
      }

      const dispatchWheel = (deltaX: number, deltaY = 0) => {
        window.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, bubbles: true }));
      };

      await act(async () => root.render(createElement(SwipeHarness, { canGoBack: false, canGoForward: false })));
      const indicator = indicatorRef.current!;
      const ws = workspaceRef.current!;

      // Boundary resistance when cannot go back.
      dispatchWheel(-60);
      expect(indicator.dataset.state).toBe("tracking");
      expect(indicator.dataset.direction).toBe("back");
      expect(indicator.dataset.available).toBe("false");
      expect(indicator.dataset.armed).toBeUndefined();
      expect(indicator.style.getPropertyValue("--swipe-progress")).toBe("0.000");
      expect(onGoBack).not.toHaveBeenCalled();

      // Releasing cancels back to idle.
      vi.advanceTimersByTime(160);
      expect(indicator.dataset.state).toBe("cancelling");
      vi.advanceTimersByTime(220);
      expect(indicator.dataset.state).toBe("idle");

      // Available back swipe arms at threshold WITHOUT navigating mid-drag;
      // pulling back cancels cleanly with 0 navigation calls.
      await act(async () => root.render(createElement(SwipeHarness, { canGoBack: true, canGoForward: false })));
      dispatchWheel(-60);
      expect(indicator.dataset.state).toBe("tracking");
      expect(indicator.dataset.available).toBe("true");
      expect(indicator.dataset.armed).toBeUndefined();
      expect(Number(indicator.style.getPropertyValue("--swipe-progress"))).toBeGreaterThan(0);

      dispatchWheel(-70);
      expect(indicator.dataset.state).toBe("tracking");
      expect(indicator.dataset.armed).toBe("true");
      expect(onGoBack).not.toHaveBeenCalled();

      // Pull back in the opposite direction disarms and cancels on release.
      dispatchWheel(32);
      expect(indicator.dataset.armed).toBeUndefined();
      vi.advanceTimersByTime(160);
      expect(onGoBack).not.toHaveBeenCalled();
      expect(indicator.dataset.state).toBe("cancelling");
      vi.advanceTimersByTime(220);
      expect(indicator.dataset.state).toBe("idle");

      // Releasing while armed commits navigation once and locks momentum tail.
      dispatchWheel(-130);
      expect(indicator.dataset.armed).toBe("true");
      expect(onGoBack).not.toHaveBeenCalled();
      vi.advanceTimersByTime(160);
      expect(onGoBack).toHaveBeenCalledTimes(1);
      expect(indicator.dataset.state).toBe("triggered");
      // Momentum tail must not double trigger.
      dispatchWheel(-140);
      vi.advanceTimersByTime(200);
      expect(onGoBack).toHaveBeenCalledTimes(1);

      vi.runAllTimers();
      expect(indicator.dataset.state).toBe("idle");
      expect(ws.dataset.swipeArrival).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never auto-commits while holding with native scroll gesture bridge and commits only on release", async () => {
    vi.useFakeTimers();
    const prevSessionSearch = (window as { sessionSearch?: unknown }).sessionSearch;
    const gesture: { emit: ((phase: "begin" | "end" | "cancel") => void) | null } = { emit: null };
    (window as { sessionSearch?: unknown }).sessionSearch = {
      onScrollGesture: (cb: (phase: "begin" | "end" | "cancel") => void) => {
        gesture.emit = cb;
        return () => {
          if (gesture.emit === cb) gesture.emit = null;
        };
      },
    };
    try {
      const indicatorRef = createRef<HTMLDivElement>();
      const workspaceRef = createRef<HTMLElement>();
      const onGoBack = vi.fn();
      const onGoForward = vi.fn();

      function SwipeHarness() {
        useHorizontalHistorySwipe({
          canGoBack: true,
          canGoForward: false,
          onGoBack,
          onGoForward,
          indicatorRef,
          workspaceRef,
        });
        return createElement(
          "section",
          { ref: workspaceRef },
          createElement("div", { ref: indicatorRef, "data-state": "idle", "data-direction": "back", "data-available": "true" }),
        );
      }

      const dispatchWheel = (deltaX: number, deltaY = 0) => {
        window.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaY, bubbles: true }));
      };

      await act(async () => root.render(createElement(SwipeHarness)));
      const indicator = indicatorRef.current!;

      // First wheel arrives just before gestureScrollBegin; sumX must be preserved across "begin".
      dispatchWheel(-50);
      gesture.emit?.("begin");
      dispatchWheel(-80);
      expect(indicator.dataset.state).toBe("tracking");
      expect(indicator.dataset.armed).toBe("true");
      expect(onGoBack).not.toHaveBeenCalled();

      // Holding fingers still for 10 seconds must NEVER auto-navigate.
      vi.advanceTimersByTime(10_000);
      expect(onGoBack).not.toHaveBeenCalled();
      expect(indicator.dataset.state).toBe("tracking");
      expect(indicator.dataset.armed).toBe("true");

      // Releasing commits navigation immediately; momentum tail does not double-fire.
      gesture.emit?.("end");
      expect(onGoBack).toHaveBeenCalledTimes(1);
      expect(indicator.dataset.state).toBe("triggered");
      dispatchWheel(-140);
      vi.advanceTimersByTime(100);
      expect(onGoBack).toHaveBeenCalledTimes(1);

      // Fresh gesture unlocks immediately; pull back + release cancels cleanly.
      gesture.emit?.("begin");
      dispatchWheel(-130);
      expect(indicator.dataset.armed).toBe("true");
      vi.advanceTimersByTime(3_000);
      expect(onGoBack).toHaveBeenCalledTimes(1);
      dispatchWheel(30);
      expect(indicator.dataset.armed).toBeUndefined();
      gesture.emit?.("end");
      expect(onGoBack).toHaveBeenCalledTimes(1);
      expect(indicator.dataset.state).toBe("cancelling");

      // Cancel signal and window blur abort without navigating.
      gesture.emit?.("begin");
      dispatchWheel(-130);
      expect(indicator.dataset.armed).toBe("true");
      gesture.emit?.("cancel");
      expect(onGoBack).toHaveBeenCalledTimes(1);

      gesture.emit?.("begin");
      dispatchWheel(-130);
      expect(indicator.dataset.armed).toBe("true");
      window.dispatchEvent(new Event("blur"));
      expect(onGoBack).toHaveBeenCalledTimes(1);
      expect(indicator.dataset.state).toBe("cancelling");

      vi.runAllTimers();
      expect(indicator.dataset.state).toBe("idle");
    } finally {
      (window as { sessionSearch?: unknown }).sessionSearch = prevSessionSearch;
      vi.useRealTimers();
    }
  });
});
