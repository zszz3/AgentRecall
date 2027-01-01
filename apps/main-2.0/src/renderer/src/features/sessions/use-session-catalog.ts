import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  LiveSessionSnapshot,
  ProjectLocation,
  ProjectSummary,
  SearchOptions,
  SessionDailyTokenUsage,
  SessionEnvironment,
  SessionModelFilter,
  SessionSearchPage,
  SessionSearchResult,
  SessionSortBy,
} from "../../../../core/types";
import { resolveDateRange, type DateRangeFilter } from "../../date-range";
import {
  filterSessionsByLiveStatus,
  type LiveStatusFilter,
} from "../../live-filter";
import { createLatestTaskQueue } from "../../latest-task-queue";
import { resolveSearchScope } from "../search/search-scope";

export type SessionVisibility = "default" | "favorites" | "hidden";

const SESSION_PAGE_SIZE = 30;
const EMPTY_ORIGIN_COUNTS = { ordinary: 0, agentRecall: 0, automatic: 0, all: 0 };
const EMPTY_INVOCATION_SURFACE_COUNTS = {
  workflow: 0,
  evaluation: 0,
  team_chat: 0,
  agent: 0,
  skill: 0,
  system: 0,
  all: 0,
};

export function useSessionCatalog({
  active,
  liveSessions,
  projects,
  environments,
  tags,
}: {
  active: boolean;
  liveSessions: LiveSessionSnapshot;
  projects: ProjectSummary[];
  environments: SessionEnvironment[];
  tags: string[];
}) {
  const [search, setSearch] = useState<string | SessionModelFilter>("");
  const query = typeof search === "string" ? search : "";
  const modelUsage = typeof search === "string" ? undefined : search;
  const [source, setSource] = useState<SearchOptions["source"]>("all");
  const [origin, setOrigin] = useState<NonNullable<SearchOptions["origin"]>>("ordinary");
  const [invocationSurface, setInvocationSurface] = useState<NonNullable<SearchOptions["invocationSurface"]>>("all");
  const [environmentId, setEnvironmentId] = useState<string | "all">("all");
  const [tag, setTag] = useState<string | undefined>();
  const [projectPath, setProjectPath] = useState<string | undefined>();
  const [projectEnvironmentId, setProjectEnvironmentId] = useState<string | undefined>();
  const [visibility, setVisibility] = useState<SessionVisibility>("default");
  const [dateRange, setDateRange] = useState<DateRangeFilter>("all");
  const [customDateRange, setCustomDateRange] = useState<
    Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> | null
  >(null);
  const [sortBy, setSortBy] = useState<SessionSortBy>("smart");
  const [liveStatus, setLiveStatus] = useState<LiveStatusFilter>("all");
  const [pagination, setPagination] = useState({
    scopeKey: "",
    page: 1,
  });
  const [sessionTotalCount, setSessionTotalCount] = useState(0);
  const [originCounts, setOriginCounts] = useState(EMPTY_ORIGIN_COUNTS);
  const [invocationSurfaceCounts, setInvocationSurfaceCounts] = useState(EMPTY_INVOCATION_SURFACE_COUNTS);
  const [results, setResults] = useState<SessionSearchResult[]>([]);
  const [partialMatches, setPartialMatches] = useState<SessionSearchResult[]>([]);
  const [resultsScopeKey, setResultsScopeKey] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const loadedCountRef = useRef(0);
  const loadedScopeRef = useRef<string | null>(null);
  const [searchQueue] = useState(() => createLatestTaskQueue<void>());
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => () => { loadSeqRef.current++; }, []);
  const searchRef = useRef<HTMLInputElement>(null);

  const liveSessionKeys = useMemo(
    () => new Set(liveSessions.sessions.map((session) => `${session.family}:${session.rawId}`)),
    [liveSessions],
  );
  const liveDetectionFailed = Boolean(liveSessions.error);
  const liveSearchKeys = useMemo(() => [...liveSessionKeys], [liveSessionKeys]);
  const searchScopeKey = useMemo(
    () =>
      JSON.stringify([
        search,
        source,
        origin,
        invocationSurface,
        environmentId,
        tag ?? "",
        projectPath ?? "",
        projectEnvironmentId ?? "",
        visibility,
        dateRange,
        customDateRange?.dayStart ?? null,
        customDateRange?.dayEndExclusive ?? null,
        sortBy,
        liveStatus,
      ]),
    [
      search,
      source,
      origin,
      invocationSurface,
      environmentId,
      tag,
      projectPath,
      projectEnvironmentId,
      visibility,
      dateRange,
      customDateRange,
      sortBy,
      liveStatus,
    ],
  );
  const sessionPage = pagination.scopeKey === searchScopeKey
    ? pagination.page
    : 1;
  const sessionOffset = (sessionPage - 1) * SESSION_PAGE_SIZE;

  const load = useCallback(async () => {
    const requestId = ++loadSeqRef.current;
    const requestScopeKey = searchScopeKey;
    const searchScope = resolveSearchScope(
      environmentId,
      projectPath,
      projectEnvironmentId,
    );
    const { dateFrom, dateTo } = customDateRange
      ? {
          dateFrom: customDateRange.dayStart,
          dateTo: customDateRange.dayEndExclusive - 1,
        }
      : resolveDateRange(dateRange);
    const pageLimit = sessionPage === 1 && loadedScopeRef.current === requestScopeKey
      ? Math.max(SESSION_PAGE_SIZE, loadedCountRef.current)
      : SESSION_PAGE_SIZE;
    const options: SearchOptions = {
      query,
      modelUsage,
      source,
      origin,
      invocationSurface,
      tag,
      projectPath: searchScope.projectPath,
      environmentId: searchScope.environmentId,
      visibility,
      sortBy,
      dateFrom,
      dateTo,
      limit: pageLimit,
      offset: sessionOffset,
      liveStatus: liveStatus === "all" ? undefined : liveStatus,
      liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
    };
    return searchQueue.request(async () => {
      // Only one database search runs at a time. Superseded queued work and
      // requests whose page has closed must not start or publish a result.
      if (!activeRef.current || requestId !== loadSeqRef.current) return;
      const page: SessionSearchPage = searchScope.projectEnvironmentConflict
        ? {
            sessions: [],
            totalCount: 0,
            hasMore: false,
            originCounts: EMPTY_ORIGIN_COUNTS,
            invocationSurfaceCounts: EMPTY_INVOCATION_SURFACE_COUNTS,
          }
        : await window.sessionSearch.searchSessionPage(options);
      if (!activeRef.current || requestId !== loadSeqRef.current) return;
      const lastPage = Math.max(1, Math.ceil(page.totalCount / SESSION_PAGE_SIZE));
      if (sessionPage > lastPage) {
        setPagination({ scopeKey: requestScopeKey, page: lastPage });
        return;
      }

      startTransition(() => {
        loadedScopeRef.current = requestScopeKey;
        loadedCountRef.current = page.sessions.length;
        setLoadingMore(false);
        setResults(page.sessions);
        setPartialMatches(page.partialMatches ?? []);
        setResultsScopeKey(requestScopeKey);
        setSessionTotalCount(page.totalCount);
        setOriginCounts(page.originCounts ?? { ...EMPTY_ORIGIN_COUNTS, ordinary: page.totalCount, all: page.totalCount });
        setInvocationSurfaceCounts(page.invocationSurfaceCounts ?? EMPTY_INVOCATION_SURFACE_COUNTS);
        setSelectedKey((current) =>
          current &&
          !page.sessions.some((session) => session.sessionKey === current)
            ? null
            : current,
        );
      });
    });
  }, [
    searchQueue,
    query,
    modelUsage,
    source,
    origin,
    invocationSurface,
    environmentId,
    tag,
    projectPath,
    projectEnvironmentId,
    visibility,
    dateRange,
    customDateRange,
    sortBy,
    sessionOffset,
    liveStatus,
    liveDetectionFailed,
    liveSearchKeys,
    searchScopeKey,
  ]);

  const searchAllMatching = useCallback(async (ignoreDate: boolean): Promise<SessionSearchResult[]> => {
    const searchScope = resolveSearchScope(environmentId, projectPath, projectEnvironmentId);
    if (searchScope.projectEnvironmentConflict) return [];
    const { dateFrom, dateTo } = ignoreDate
      ? { dateFrom: undefined, dateTo: undefined }
      : customDateRange
        ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
        : resolveDateRange(dateRange);
    const page = await window.sessionSearch.searchSessionPage({
      query,
      modelUsage,
      source,
      origin,
      invocationSurface,
      tag,
      projectPath: searchScope.projectPath,
      environmentId: searchScope.environmentId,
      visibility,
      sortBy,
      dateFrom,
      dateTo,
      limit: 100_000,
      liveStatus: liveStatus === "all" ? undefined : liveStatus,
      liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
    });
    if (page.hasMore) throw new Error("More than 100,000 sessions match. Narrow the filters first.");
    return page.sessions;
  }, [environmentId, projectPath, projectEnvironmentId, customDateRange, dateRange, query, modelUsage, source, origin, invocationSurface, tag, visibility, sortBy, liveStatus, liveDetectionFailed, liveSearchKeys]);

  const clearProjectFilter = useCallback((): void => {
    setProjectPath(undefined);
    setProjectEnvironmentId(undefined);
  }, []);

  const selectEnvironment = useCallback(
    (nextEnvironmentId: string | "all"): void => {
      setEnvironmentId(nextEnvironmentId);
    },
    [],
  );

  const clearProjectScopeFilter = useCallback((): void => {
    clearProjectFilter();
    setTag(undefined);
  }, [clearProjectFilter]);

  const clearEnvironmentScopeFilter = useCallback((): void => {
    selectEnvironment("all");
    clearProjectFilter();
    setTag(undefined);
  }, [clearProjectFilter, selectEnvironment]);

  const showModelSessions = useCallback((filter: SessionModelFilter): void => {
    // The workbench period applies to calls, not last session activity.
    setDateRange("all");
    setCustomDateRange(null);
    setLiveStatus("all");
    setSearch(filter);
  }, []);

  const selectProject = useCallback((project: ProjectLocation): void => {
    setEnvironmentId((current) => current === "all" ? current : project.environmentId);
    setProjectPath(project.path);
    setProjectEnvironmentId(project.environmentId);
  }, []);

  /** Clicking a project's tag scopes the list to that project and tag; clicking the active tag again clears only the tag. */
  const toggleProjectTag = useCallback((project: ProjectSummary, tagName: string): void => {
    selectProject(project);
    if (tag === tagName && projectPath === project.path && projectEnvironmentId === project.environmentId) {
      setTag(undefined);
      return;
    }
    setTag(tagName);
  }, [projectEnvironmentId, projectPath, selectProject, tag]);

  useEffect(() => {
    setPagination((current) => current.scopeKey === searchScopeKey
      ? current
      : { scopeKey: searchScopeKey, page: 1 });
  }, [searchScopeKey]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  useEffect(() => {
    if (
      environmentId !== "all" &&
      environments.length > 0 &&
      !environments.some((environment) => environment.id === environmentId)
    ) {
      setEnvironmentId("all");
    }
    if (
      projectEnvironmentId &&
      environments.length > 0 &&
      !environments.some(
        (environment) => environment.id === projectEnvironmentId,
      )
    ) {
      clearProjectFilter();
    }
  }, [
    clearProjectFilter,
    environmentId,
    environments,
    projectEnvironmentId,
  ]);

  useEffect(() => {
    if (tag && tags.length > 0 && !tags.includes(tag)) setTag(undefined);
  }, [tag, tags]);

  useEffect(() => {
    if (
      projectPath &&
      projects.length > 0 &&
      !projects.some((project) =>
        projectEnvironmentId
          ? project.path === projectPath &&
            project.environmentId === projectEnvironmentId
          : project.path === projectPath,
      )
    ) {
      clearProjectFilter();
    }
  }, [
    clearProjectFilter,
    projectPath,
    projectEnvironmentId,
    projects,
  ]);

  const resultsMatchSearchScope = resultsScopeKey === searchScopeKey;
  const displayedResults = useMemo(
    () =>
      filterSessionsByLiveStatus(
        resultsMatchSearchScope ? results : [],
        liveSessionKeys,
        liveStatus,
        liveDetectionFailed,
      ),
    [resultsMatchSearchScope, results, liveSessionKeys, liveStatus, liveDetectionFailed],
  );
  const selected = useMemo(
    () =>
      displayedResults.find(
        (session) => session.sessionKey === selectedKey,
      ) ?? null,
    [displayedResults, selectedKey],
  );

  useEffect(() => {
    setSelectedKey((current) =>
      current &&
      !displayedResults.some((session) => session.sessionKey === current)
        ? null
        : current,
    );
  }, [displayedResults]);

  const goToPage = useCallback((page: number): void => {
    loadedCountRef.current = SESSION_PAGE_SIZE;
    setPagination({
      scopeKey: searchScopeKey,
      page: Math.max(1, Math.floor(page)),
    });
  }, [searchScopeKey]);

  const hasMore = resultsMatchSearchScope && sessionOffset + results.length < sessionTotalCount;

  const loadMore = useCallback(async (): Promise<void> => {
    if (!hasMore || loadingMore) return;
    const requestId = loadSeqRef.current;
    const requestScopeKey = searchScopeKey;
    const nextOffset = sessionOffset + results.length;
    const searchScope = resolveSearchScope(environmentId, projectPath, projectEnvironmentId);
    if (searchScope.projectEnvironmentConflict) return;
    const { dateFrom, dateTo } = customDateRange
      ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
      : resolveDateRange(dateRange);
    setLoadingMore(true);
    try {
      await searchQueue.request(async () => {
        if (!activeRef.current || requestId !== loadSeqRef.current) return;
        const nextPage = await window.sessionSearch.searchSessionPage({
          query,
          modelUsage,
          source,
          origin,
          invocationSurface,
          tag,
          projectPath: searchScope.projectPath,
          environmentId: searchScope.environmentId,
          visibility,
          sortBy,
          dateFrom,
          dateTo,
          limit: SESSION_PAGE_SIZE,
          offset: nextOffset,
          liveStatus: liveStatus === "all" ? undefined : liveStatus,
          liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
        });
        if (!activeRef.current || requestId !== loadSeqRef.current) return;
        startTransition(() => {
          setResults((current) => {
            const seen = new Set(current.map((item) => item.sessionKey));
            const merged = [...current];
            for (const item of nextPage.sessions) {
              if (!seen.has(item.sessionKey)) {
                seen.add(item.sessionKey);
                merged.push(item);
              }
            }
            loadedScopeRef.current = requestScopeKey;
            loadedCountRef.current = merged.length;
            return merged;
          });
          setSessionTotalCount(nextPage.totalCount);
        });
      });
    } finally {
      setLoadingMore(false);
    }
  }, [
    hasMore,
    loadingMore,
    searchScopeKey,
    sessionOffset,
    results.length,
    environmentId,
    projectPath,
    projectEnvironmentId,
    customDateRange,
    dateRange,
    searchQueue,
    query,
    modelUsage,
    source,
    origin,
    invocationSurface,
    tag,
    visibility,
    sortBy,
    liveStatus,
    liveDetectionFailed,
    liveSearchKeys,
  ]);

  return {
    query,
    setQuery: setSearch,
    modelUsage,
    showModelSessions,
    clearModelUsage: () => { if (modelUsage) setSearch(""); },
    source,
    setSource,
    origin,
    setOrigin,
    originCounts,
    invocationSurface,
    setInvocationSurface,
    invocationSurfaceCounts,
    environmentId,
    setEnvironmentId,
    tag,
    setTag,
    projectPath,
    projectEnvironmentId,
    visibility,
    setVisibility,
    dateRange,
    setDateRange,
    customDateRange,
    setCustomDateRange,
    sortBy,
    setSortBy,
    liveStatus,
    setLiveStatus,
    sessionTotalCount: resultsMatchSearchScope ? sessionTotalCount : 0,
    displayedResults,
    partialMatches: resultsMatchSearchScope ? partialMatches : [],
    selectedKey,
    setSelectedKey,
    selected,
    searchRef,
    liveSessionKeys,
    liveDetectionFailed,
    liveSearchKeys,
    load,
    hasMore,
    loadingMore,
    loadMore,
    currentPage: sessionPage,
    totalPages: Math.max(1, Math.ceil((resultsMatchSearchScope ? sessionTotalCount : 0) / SESSION_PAGE_SIZE)),
    goToPage,
    searchAllMatching,
    clearProjectFilter,
    clearProjectScopeFilter,
    clearEnvironmentScopeFilter,
    selectEnvironment,
    selectProject,
    toggleProjectTag,
  };
}
