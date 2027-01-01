import { useCallback, useState } from "react";
import type { SearchOptions } from "../../../../core/types";
import type { AppPage } from "../../components/app-navigation";
import type { LiveStatusFilter } from "../../live-filter";
import type { DateRangeFilter } from "../../date-range";
import type { ProviderView } from "../providers/provider-page";
import type { TeamTab } from "../team-workspace/team-workspace-page";

/** What another part of the app asks a page to show once it opens. */
export type PageRequest =
  | { page: "skills"; discovery: true }
  | { page: "providers"; view: ProviderView };

export interface PageNavigation {
  activePage: AppPage;
  /** The request for the active page until the page consumes it. */
  request: PageRequest | null;
  navigate(page: AppPage): void;
  open(request: PageRequest): void;
  consumeRequest(): void;
}

export const MAX_KEEP_ALIVE_PAGES = 3;
export const MAX_HISTORY_ENTRIES = 50;

export type NavHistoryBucketId =
  | "workbench"
  | "sessions"
  | "observability"
  | "library"
  | "providers"
  | "team-space";

export type ObservabilitySubview = "issues" | "models";

export function historyBucketOfPage(page: AppPage): NavHistoryBucketId {
  if (page === "skills" || page === "mcp" || page === "memories") return "library";
  return page;
}

export interface SessionHistoryScope {
  currentPage: number;
  query?: string;
  source: SearchOptions["source"];
  origin?: SearchOptions["origin"];
  sortBy?: SearchOptions["sortBy"];
  liveStatus?: LiveStatusFilter;
  environmentId: string | "all";
  projectPath?: string;
  projectEnvironmentId?: string;
  tag?: string;
  visibility: "default" | "favorites" | "hidden";
  dateRange: DateRangeFilter;
  customDayStart: number | null;
  customDayEndExclusive: number | null;
  modelUsageKey?: string | null;
}

export interface NavigationHistoryEntry {
  page: AppPage;
  sessionKey: string | null;
  localOverlay: boolean;
  sessionScope?: SessionHistoryScope;
  obsView?: ObservabilitySubview;
  obsIssueKey?: string | null;
  providerView?: ProviderView;
  skillDiscoveryOpen?: boolean;
  teamTab?: TeamTab;
}

export interface NavigationHistoryState {
  entries: NavigationHistoryEntry[];
  index: number;
}

export type ScopedHistoryBuckets = Record<NavHistoryBucketId, NavigationHistoryState>;

export function createNavigationHistory(initialPage: AppPage = "workbench"): NavigationHistoryState {
  return {
    entries: [{ page: initialPage, sessionKey: null, localOverlay: false }],
    index: 0,
  };
}

export function createScopedHistoryBuckets(): ScopedHistoryBuckets {
  return {
    workbench: { entries: [{ page: "workbench", sessionKey: null, localOverlay: false }], index: 0 },
    sessions: { entries: [{ page: "sessions", sessionKey: null, localOverlay: false }], index: 0 },
    observability: {
      entries: [{ page: "observability", sessionKey: null, localOverlay: false, obsView: "issues", obsIssueKey: null }],
      index: 0,
    },
    library: {
      entries: [{ page: "skills", sessionKey: null, localOverlay: false, skillDiscoveryOpen: false }],
      index: 0,
    },
    providers: {
      entries: [{ page: "providers", sessionKey: null, localOverlay: false, providerView: "gateway-overview" }],
      index: 0,
    },
    "team-space": {
      entries: [{ page: "team-space", sessionKey: null, localOverlay: false, teamTab: "sessions" }],
      index: 0,
    },
  };
}

export function stepHistory(
  history: NavigationHistoryState,
  delta: -1 | 1,
): { next: NavigationHistoryState; entry: NavigationHistoryEntry } | null {
  const targetIndex = history.index + delta;
  if (targetIndex < 0 || targetIndex >= history.entries.length) return null;
  const entry = history.entries[targetIndex];
  if (!entry) return null;
  return {
    next: { ...history, index: targetIndex },
    entry,
  };
}

export function isSameSessionScope(
  left: SessionHistoryScope | undefined,
  right: SessionHistoryScope | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.currentPage === right.currentPage
    && (left.query ?? "") === (right.query ?? "")
    && left.source === right.source
    && (left.origin ?? undefined) === (right.origin ?? undefined)
    && (left.sortBy ?? undefined) === (right.sortBy ?? undefined)
    && (left.liveStatus ?? undefined) === (right.liveStatus ?? undefined)
    && left.environmentId === right.environmentId
    && (left.projectPath ?? undefined) === (right.projectPath ?? undefined)
    && (left.projectEnvironmentId ?? undefined) === (right.projectEnvironmentId ?? undefined)
    && (left.tag ?? undefined) === (right.tag ?? undefined)
    && left.visibility === right.visibility
    && left.dateRange === right.dateRange
    && left.customDayStart === right.customDayStart
    && left.customDayEndExclusive === right.customDayEndExclusive
    && (left.modelUsageKey ?? null) === (right.modelUsageKey ?? null);
}

export function isSameHistoryEntry(left: NavigationHistoryEntry, right: NavigationHistoryEntry): boolean {
  return left.page === right.page
    && left.sessionKey === right.sessionKey
    && left.localOverlay === right.localOverlay
    && (left.obsView ?? undefined) === (right.obsView ?? undefined)
    && (left.obsIssueKey ?? null) === (right.obsIssueKey ?? null)
    && (left.providerView ?? undefined) === (right.providerView ?? undefined)
    && Boolean(left.skillDiscoveryOpen) === Boolean(right.skillDiscoveryOpen)
    && (left.teamTab ?? undefined) === (right.teamTab ?? undefined)
    && isSameSessionScope(left.sessionScope, right.sessionScope);
}

export function pushHistoryEntry(
  history: NavigationHistoryState,
  next: NavigationHistoryEntry,
  options?: { replace?: boolean; maxEntries?: number },
): NavigationHistoryState {
  const limit = Math.max(2, Math.floor(options?.maxEntries ?? MAX_HISTORY_ENTRIES));
  const current = history.entries[history.index];
  if (current && isSameHistoryEntry(current, next)) return history;

  const base = options?.replace
    ? history.entries.slice(0, Math.max(0, history.index))
    : history.entries.slice(0, history.index + 1);
  const appended = [...base, next];
  const trimmed = appended.length > limit ? appended.slice(appended.length - limit) : appended;
  return {
    entries: trimmed,
    index: trimmed.length - 1,
  };
}

/**
 * Drops cross-bucket drill-down referrers so top-level navigation switches
 * never cause Back/Forward or horizontal swipe gestures to cycle across nav tabs.
 */
export function resetCrossBucketReferrers(buckets: ScopedHistoryBuckets): ScopedHistoryBuckets {
  let changed = false;
  const next = { ...buckets };
  (Object.keys(buckets) as NavHistoryBucketId[]).forEach((bucketId) => {
    const state = buckets[bucketId];
    const hasForeign = state.entries.some((entry) => historyBucketOfPage(entry.page) !== bucketId);
    if (!hasForeign) return;
    changed = true;
    const filtered = state.entries.filter((entry) => historyBucketOfPage(entry.page) === bucketId);
    if (filtered.length === 0) {
      const current = state.entries[state.index];
      const fallbackPage: AppPage = bucketId === "library" ? "skills" : bucketId;
      next[bucketId] = {
        entries: [{ page: fallbackPage, sessionKey: current?.sessionKey ?? null, localOverlay: false }],
        index: 0,
      };
      return;
    }
    const removedBefore = state.entries
      .slice(0, state.index + 1)
      .filter((entry) => historyBucketOfPage(entry.page) !== bucketId)
      .length;
    next[bucketId] = {
      entries: filtered,
      index: Math.max(0, Math.min(filtered.length - 1, state.index - removedBefore)),
    };
  });
  return changed ? next : buckets;
}

/**
 * Seeds the caller entry into the target module's history bucket for an explicit
 * in-page drill-down (e.g. Workbench day -> Sessions, or Triage -> Observability),
 * allowing Back to return straight to the caller without merging unrelated tab switches.
 */
export function seedDrillDownHistory(
  buckets: ScopedHistoryBuckets,
  fromEntry: NavigationHistoryEntry,
  targetPage: AppPage,
  targetSeedEntry?: NavigationHistoryEntry,
): ScopedHistoryBuckets {
  const fromBucket = historyBucketOfPage(fromEntry.page);
  const targetBucket = historyBucketOfPage(targetPage);
  if (fromBucket === targetBucket) return buckets;
  const entries: NavigationHistoryEntry[] = targetSeedEntry
    ? [fromEntry, targetSeedEntry]
    : [fromEntry];
  return {
    ...buckets,
    [targetBucket]: {
      entries,
      index: entries.length - 1,
    },
  };
}

/**
 * Maintains a bounded LRU of mounted top-level pages so hot tabs switch instantaneously
 * without pinning every visited module's DOM and subscriptions in renderer memory forever.
 */
export function recordKeepAlivePage(
  order: readonly AppPage[],
  activePage: AppPage,
  maxPages = MAX_KEEP_ALIVE_PAGES,
): AppPage[] {
  const limit = Math.max(1, Math.floor(maxPages));
  if (order.at(-1) === activePage && order.length <= limit) return [...order];
  const filtered = order.filter((page) => page !== activePage);
  filtered.push(activePage);
  return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
}

export function usePageNavigation(): PageNavigation {
  const [location, setLocation] = useState<{ page: AppPage; request: PageRequest | null }>({ page: "workbench", request: null });

  // Page and request change in one render, so the page mounts with its request.
  const navigate = useCallback((page: AppPage) => setLocation({ page, request: null }), []);
  const open = useCallback((request: PageRequest) => setLocation({ page: request.page, request }), []);
  const consumeRequest = useCallback(() => setLocation((current) => (current.request ? { ...current, request: null } : current)), []);

  return { activePage: location.page, request: location.request, navigate, open, consumeRequest };
}
