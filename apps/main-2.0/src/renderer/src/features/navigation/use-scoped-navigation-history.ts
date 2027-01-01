import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppPage } from "../../components/app-navigation";
import type { ProviderView } from "../providers/provider-page";
import type { TeamTab } from "../team-workspace/team-workspace-page";
import type { useSessionCatalog } from "../sessions/use-session-catalog";
import type { useSessionDetail } from "../sessions/use-session-detail";
import {
  createScopedHistoryBuckets,
  historyBucketOfPage,
  pushHistoryEntry,
  resetCrossBucketReferrers,
  seedDrillDownHistory,
  stepHistory,
  type NavHistoryBucketId,
  type NavigationHistoryEntry,
  type ObservabilitySubview,
  type PageRequest,
  type ScopedHistoryBuckets,
  type SessionHistoryScope,
} from "./use-page-navigation";

export interface ScopedNavigationHistoryOptions {
  activePage: AppPage;
  navigateToPage: (page: AppPage) => void;
  openPage: (request: PageRequest) => void;
  catalog: ReturnType<typeof useSessionCatalog>;
  sessionDetail: ReturnType<typeof useSessionDetail>;
}

/**
 * Owns per-module Back/Forward history stacks plus all module subviews
 * (Observability issues/detail/models, Providers view, Skills discovery, Sessions scope).
 *
 * Uses a synchronous transaction tick instead of exact 10-field effect equality so
 * clamped pagination or auto-cleared filters can never deadlock history recording.
 */
export function useScopedNavigationHistory({
  activePage,
  navigateToPage,
  openPage,
  catalog,
  sessionDetail,
}: ScopedNavigationHistoryOptions) {
  const [buckets, setBuckets] = useState<ScopedHistoryBuckets>(() => createScopedHistoryBuckets());
  const bucketsRef = useRef(buckets);
  bucketsRef.current = buckets;

  const [activeBucketId, setActiveBucketId] = useState<NavHistoryBucketId>(() => historyBucketOfPage(activePage));
  const activeBucketIdRef = useRef<NavHistoryBucketId>(activeBucketId);
  activeBucketIdRef.current = activeBucketId;

  const [localDetailOverlayOpen, setLocalDetailOverlayOpen] = useState(false);
  const [obsView, setObsView] = useState<ObservabilitySubview>("issues");
  const [obsIssueKey, setObsIssueKey] = useState<string | null>(null);
  const [providerView, setProviderView] = useState<ProviderView>("gateway-overview");
  const [skillDiscoveryOpen, setSkillDiscoveryOpen] = useState(false);
  const [teamTab, setTeamTab] = useState<TeamTab>("sessions");

  const restoringTxRef = useRef(false);
  const [restoreTick, setRestoreTick] = useState(0);
  const restoreSessionSeqRef = useRef(0);
  const pendingSessionPageRef = useRef<number | null>(null);
  const drillSeedPendingRef = useRef(false);

  // Release the synchronous restore guard after the committed render settles,
  // avoiding any deadlock when catalog clamps page numbers or clears stale filters.
  useEffect(() => {
    if (restoreTick === 0) return;
    const id = window.setTimeout(() => {
      restoringTxRef.current = false;
    }, 0);
    return () => window.clearTimeout(id);
  }, [restoreTick]);

  const currentSessionKey = sessionDetail.detail?.sessionKey ?? null;
  const visibleSessionKey = activePage === "sessions" || localDetailOverlayOpen ? currentSessionKey : null;
  const modelUsageKey = catalog.modelUsage
    ? `${catalog.modelUsage.model}:${catalog.modelUsage.range.period}:${catalog.modelUsage.range.since ?? ""}:${catalog.modelUsage.range.until}`
    : null;

  const currentSessionScope = useMemo<SessionHistoryScope>(() => ({
    currentPage: catalog.currentPage,
    query: catalog.query,
    source: catalog.source,
    origin: catalog.origin,
    sortBy: catalog.sortBy,
    liveStatus: catalog.liveStatus,
    environmentId: catalog.environmentId,
    projectPath: catalog.projectPath,
    projectEnvironmentId: catalog.projectEnvironmentId,
    tag: catalog.tag,
    visibility: catalog.visibility,
    dateRange: catalog.dateRange,
    customDayStart: catalog.customDateRange?.dayStart ?? null,
    customDayEndExclusive: catalog.customDateRange?.dayEndExclusive ?? null,
    modelUsageKey,
  }), [
    catalog.currentPage,
    catalog.query,
    catalog.source,
    catalog.origin,
    catalog.sortBy,
    catalog.liveStatus,
    catalog.environmentId,
    catalog.projectPath,
    catalog.projectEnvironmentId,
    catalog.tag,
    catalog.visibility,
    catalog.dateRange,
    catalog.customDateRange?.dayStart,
    catalog.customDateRange?.dayEndExclusive,
    modelUsageKey,
  ]);

  const buildCurrentEntry = useCallback((page: AppPage): NavigationHistoryEntry => {
    if (page === "sessions") {
      return {
        page,
        sessionKey: visibleSessionKey,
        localOverlay: false,
        sessionScope: currentSessionScope,
      };
    }
    if (page === "observability") {
      return {
        page,
        sessionKey: visibleSessionKey,
        localOverlay: localDetailOverlayOpen,
        obsView,
        obsIssueKey,
      };
    }
    if (page === "providers") {
      return {
        page,
        sessionKey: visibleSessionKey,
        localOverlay: localDetailOverlayOpen,
        providerView,
      };
    }
    if (page === "skills") {
      return {
        page,
        sessionKey: visibleSessionKey,
        localOverlay: localDetailOverlayOpen,
        skillDiscoveryOpen,
      };
    }
    if (page === "team-space") {
      return {
        page,
        sessionKey: visibleSessionKey,
        localOverlay: localDetailOverlayOpen,
        teamTab,
      };
    }
    return {
      page,
      sessionKey: visibleSessionKey,
      localOverlay: localDetailOverlayOpen,
    };
  }, [
    currentSessionScope,
    localDetailOverlayOpen,
    obsIssueKey,
    obsView,
    providerView,
    skillDiscoveryOpen,
    teamTab,
    visibleSessionKey,
  ]);

  const currentEntryRef = useRef<NavigationHistoryEntry>(buildCurrentEntry(activePage));
  currentEntryRef.current = buildCurrentEntry(activePage);

  // Apply deferred page restoration after scope filter changes settle in useSessionCatalog.
  useEffect(() => {
    const pendingPage = pendingSessionPageRef.current;
    if (pendingPage === null) return;
    pendingSessionPageRef.current = null;
    if (catalog.currentPage !== pendingPage) {
      catalog.goToPage(pendingPage);
    }
  }, [
    catalog.source,
    catalog.environmentId,
    catalog.projectPath,
    catalog.projectEnvironmentId,
    catalog.tag,
    catalog.visibility,
    catalog.dateRange,
    catalog.customDateRange?.dayStart,
    catalog.customDateRange?.dayEndExclusive,
    catalog.goToPage,
  ]);

  // Record meaningful transitions inside the active module bucket.
  useEffect(() => {
    if (restoringTxRef.current) return;
    const entry = buildCurrentEntry(activePage);
    const bucketId = activeBucketIdRef.current;
    setBuckets((prev) => {
      const currentBucket = prev[bucketId];
      const cur = currentBucket.entries[currentBucket.index];
      const replaceInitialSessions = Boolean(
        activePage === "sessions"
        && cur
        && cur.page === "sessions"
        && cur.sessionKey === null
        && !cur.sessionScope
        && entry.sessionScope,
      );
      if (drillSeedPendingRef.current && cur && historyBucketOfPage(cur.page) !== bucketId) {
        drillSeedPendingRef.current = false;
        const nextBucket = pushHistoryEntry(currentBucket, entry, { replace: false });
        if (nextBucket === currentBucket) return prev;
        const next = { ...prev, [bucketId]: nextBucket };
        bucketsRef.current = next;
        return next;
      }
      const nextBucket = pushHistoryEntry(currentBucket, entry, {
        replace: replaceInitialSessions,
      });
      if (nextBucket === currentBucket) return prev;
      const next = { ...prev, [bucketId]: nextBucket };
      bucketsRef.current = next;
      return next;
    });
  }, [activePage, buildCurrentEntry]);

  const cancelPendingRestore = useCallback(() => {
    restoreSessionSeqRef.current += 1;
    restoringTxRef.current = false;
    pendingSessionPageRef.current = null;
  }, []);

  /** Top-level nav rail click: isolates bucket history and drops foreign drill-down referrers. */
  const navigateUserToPage = useCallback((page: AppPage) => {
    cancelPendingRestore();
    drillSeedPendingRef.current = false;
    setLocalDetailOverlayOpen(false);
    const nextBucketId = historyBucketOfPage(page);
    activeBucketIdRef.current = nextBucketId;
    setActiveBucketId(nextBucketId);
    setBuckets((prev) => {
      const cleaned = resetCrossBucketReferrers(prev);
      bucketsRef.current = cleaned;
      return cleaned;
    });
    if (page === "providers") setProviderView("gateway-overview");
    if (page === "skills") setSkillDiscoveryOpen(false);
    navigateToPage(page);
  }, [cancelPendingRestore, navigateToPage]);

  /** Explicit in-page cross-module drill-down: seeds caller entry so Back returns in 1 step. */
  const drillDownToPage = useCallback((page: AppPage, targetSeed?: Partial<NavigationHistoryEntry>) => {
    cancelPendingRestore();
    const fromEntry = currentEntryRef.current;
    const fromBucket = activeBucketIdRef.current;
    const targetBucket = historyBucketOfPage(page);
    activeBucketIdRef.current = targetBucket;
    setActiveBucketId(targetBucket);
    setLocalDetailOverlayOpen(false);
    if (fromBucket !== targetBucket) {
      drillSeedPendingRef.current = !targetSeed;
      const seedEntry: NavigationHistoryEntry | undefined = targetSeed
        ? {
            page,
            sessionKey: null,
            localOverlay: false,
            ...targetSeed,
          }
        : undefined;
      setBuckets((prev) => {
        const next = seedDrillDownHistory(prev, fromEntry, page, seedEntry);
        bucketsRef.current = next;
        return next;
      });
    }
    if (targetSeed?.obsView !== undefined) setObsView(targetSeed.obsView);
    if (targetSeed && "obsIssueKey" in targetSeed) setObsIssueKey(targetSeed.obsIssueKey ?? null);
    if (targetSeed?.providerView !== undefined) setProviderView(targetSeed.providerView);
    if (targetSeed?.skillDiscoveryOpen !== undefined) setSkillDiscoveryOpen(targetSeed.skillDiscoveryOpen);
    if (targetSeed?.teamTab !== undefined) setTeamTab(targetSeed.teamTab);
    navigateToPage(page);
  }, [cancelPendingRestore, navigateToPage]);

  const openUserPage = useCallback((request: PageRequest) => {
    cancelPendingRestore();
    setLocalDetailOverlayOpen(false);
    if (request.page === "providers") {
      drillDownToPage("providers", { providerView: request.view });
      openPage(request);
      return;
    }
    drillDownToPage("skills", { skillDiscoveryOpen: true });
    openPage(request);
  }, [cancelPendingRestore, drillDownToPage, openPage]);

  const applyHistoryStep = useCallback((delta: -1 | 1) => {
    const bucketId = activeBucketIdRef.current;
    const stepped = stepHistory(bucketsRef.current[bucketId], delta);
    if (!stepped) return;
    const { next, entry } = stepped;
    const nextBuckets = { ...bucketsRef.current, [bucketId]: next };
    bucketsRef.current = nextBuckets;
    restoringTxRef.current = true;
    const seq = ++restoreSessionSeqRef.current;
    drillSeedPendingRef.current = false;
    setBuckets(nextBuckets);
    setRestoreTick((tick) => tick + 1);

    if (entry.page !== activePage) {
      navigateToPage(entry.page);
    }
    if (entry.page === "observability") {
      setObsView(entry.obsView ?? "issues");
      setObsIssueKey(entry.obsIssueKey ?? null);
    } else if (entry.page === "providers") {
      setProviderView(entry.providerView ?? "gateway-overview");
    } else if (entry.page === "skills") {
      setSkillDiscoveryOpen(Boolean(entry.skillDiscoveryOpen));
    } else if (entry.page === "team-space") {
      setTeamTab(entry.teamTab ?? "sessions");
    }

    setLocalDetailOverlayOpen(entry.localOverlay);

    if (entry.sessionScope && entry.page === "sessions") {
      const scope = entry.sessionScope;
      const filtersChanged = scope.source !== catalog.source
        || (scope.query ?? "") !== catalog.query
        || (scope.origin !== undefined && scope.origin !== catalog.origin)
        || (scope.sortBy !== undefined && scope.sortBy !== catalog.sortBy)
        || (scope.liveStatus !== undefined && scope.liveStatus !== catalog.liveStatus)
        || scope.environmentId !== catalog.environmentId
        || (scope.projectPath ?? undefined) !== (catalog.projectPath ?? undefined)
        || (scope.projectEnvironmentId ?? undefined) !== (catalog.projectEnvironmentId ?? undefined)
        || (scope.tag ?? undefined) !== (catalog.tag ?? undefined)
        || scope.visibility !== catalog.visibility
        || scope.dateRange !== catalog.dateRange
        || scope.customDayStart !== (catalog.customDateRange?.dayStart ?? null)
        || scope.customDayEndExclusive !== (catalog.customDateRange?.dayEndExclusive ?? null);
      if (scope.query !== undefined && scope.query !== catalog.query) catalog.setQuery(scope.query);
      if (scope.source !== catalog.source) catalog.setSource(scope.source);
      if (scope.origin !== undefined && scope.origin !== catalog.origin) catalog.setOrigin(scope.origin);
      if (scope.sortBy !== undefined && scope.sortBy !== catalog.sortBy) catalog.setSortBy(scope.sortBy);
      if (scope.liveStatus !== undefined && scope.liveStatus !== catalog.liveStatus) catalog.setLiveStatus(scope.liveStatus);
      if (scope.environmentId !== catalog.environmentId) catalog.selectEnvironment(scope.environmentId);
      if (scope.projectPath) {
        catalog.selectProject({
          path: scope.projectPath,
          environmentId: scope.projectEnvironmentId ?? (scope.environmentId === "all" ? "local" : scope.environmentId),
        });
      } else if (catalog.projectPath || catalog.projectEnvironmentId) {
        catalog.clearProjectFilter();
      }
      if ((scope.tag ?? undefined) !== (catalog.tag ?? undefined)) catalog.setTag(scope.tag);
      if (scope.visibility !== catalog.visibility) catalog.setVisibility(scope.visibility);
      if (scope.dateRange !== catalog.dateRange) catalog.setDateRange(scope.dateRange);
      const nextCustom = scope.customDayStart !== null && scope.customDayEndExclusive !== null
        ? { dayStart: scope.customDayStart, dayEndExclusive: scope.customDayEndExclusive }
        : null;
      if (
        scope.customDayStart !== (catalog.customDateRange?.dayStart ?? null)
        || scope.customDayEndExclusive !== (catalog.customDateRange?.dayEndExclusive ?? null)
      ) {
        catalog.setCustomDateRange(nextCustom);
      }
      if (filtersChanged && scope.currentPage > 1) {
        pendingSessionPageRef.current = scope.currentPage;
      } else if (scope.currentPage !== catalog.currentPage) {
        catalog.goToPage(scope.currentPage);
      }
    }

    if (entry.page !== "sessions" && !entry.localOverlay) {
      if (localDetailOverlayOpen) sessionDetail.closeLocal();
      return;
    }
    if (!entry.sessionKey) {
      sessionDetail.closeLocal();
      if (entry.page === "sessions") catalog.setSelectedKey(null);
      return;
    }
    if (entry.sessionKey === sessionDetail.detail?.sessionKey) return;

    void window.sessionSearch.getSession(entry.sessionKey).then((session) => {
      if (seq !== restoreSessionSeqRef.current) return;
      if (!session) {
        setLocalDetailOverlayOpen(false);
        sessionDetail.closeLocal();
        if (entry.page === "sessions") catalog.setSelectedKey(null);
        return;
      }
      if (entry.page === "sessions") catalog.setSelectedKey(session.sessionKey);
      void sessionDetail.openLocal(session);
    }).catch(() => {
      if (seq !== restoreSessionSeqRef.current) return;
      setLocalDetailOverlayOpen(false);
      sessionDetail.closeLocal();
    });
  }, [
    activePage,
    catalog,
    localDetailOverlayOpen,
    navigateToPage,
    sessionDetail,
  ]);

  const activeBucket = buckets[activeBucketId];
  const canGoBack = activeBucket.index > 0;
  const canGoForward = activeBucket.index < activeBucket.entries.length - 1;
  const goBack = useCallback(() => { applyHistoryStep(-1); }, [applyHistoryStep]);
  const goForward = useCallback(() => { applyHistoryStep(1); }, [applyHistoryStep]);

  /** Handles Observability "← Back to problem list" in lockstep with the bucket stack. */
  const backFromObsIssue = useCallback(() => {
    const bucket = bucketsRef.current[activeBucketIdRef.current];
    const prev = bucket.index > 0 ? bucket.entries[bucket.index - 1] : null;
    if (prev && prev.page === "observability" && (prev.obsView ?? "issues") === "issues" && !prev.obsIssueKey) {
      applyHistoryStep(-1);
      return;
    }
    setObsIssueKey(null);
  }, [applyHistoryStep]);

  const openSessionOverlay = useCallback((openFn: () => void) => {
    cancelPendingRestore();
    if (activePage !== "sessions") {
      setLocalDetailOverlayOpen(true);
    }
    openFn();
  }, [activePage, cancelPendingRestore]);

  return {
    localDetailOverlayOpen,
    setLocalDetailOverlayOpen,
    obsView,
    setObsView,
    obsIssueKey,
    setObsIssueKey,
    backFromObsIssue,
    providerView,
    setProviderView,
    skillDiscoveryOpen,
    setSkillDiscoveryOpen,
    teamTab,
    setTeamTab,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    navigateUserToPage,
    drillDownToPage,
    openUserPage,
    openSessionOverlay,
  };
}
