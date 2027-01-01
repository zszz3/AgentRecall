import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactElement } from "react";
import {
  ChevronDown,
  ChevronRight,
  Filter,
  Folder,
  FolderOpen,
  Laptop,
  Server,
  Tag,
  Trash2,
  Zap,
} from "lucide-react";
import type {
  ProjectSummary,
  SearchOptions,
  SessionDailyTokenUsage,
  SessionEnvironment,
  SessionMatchHit,
  SessionSearchResult,
  SessionSortBy,
} from "../../../../core/types";
import { resolveDateRange, type DateRangeFilter } from "../../date-range";
import { localize, type LanguageMode } from "../../language";
import { Collapsible } from "../../ui/collapsible";
import {
  filterSessionsByLiveStatus,
  type LiveStatusFilter,
  type LiveSessionState,
} from "../../live-filter";
import {
  displayTagName,
  isBranchTag,
  projectDisplayLabel,
  projectSortTimestamp,
} from "../../session-ui";
import { SessionRow } from "../search/session-row";
import type { SessionSidebarGroup } from "./sessions-page";

const INITIAL_FOLDER_SESSION_LIMIT = 5;
const FOLDER_SESSION_EXPAND_STEP = 15;
const FOLDER_SESSION_PAGE_SIZE = 20;
const INITIAL_VISIBLE_PROJECTS = 40;
const OPAQUE_UUID_LABEL = /^(?:\d{8,}-)?[a-f\d]{8}(?:-[a-f\d]{4,})+$/iu;

export type SidebarProjectItem = ProjectSummary & {
  tags: string[];
  environment: SessionEnvironment | null;
};

export function projectTreeKey(project: Pick<ProjectSummary, "environmentId" | "path">): string {
  return `${project.environmentId}:${project.path}`;
}

/**
 * Identifies scratch/temp folders (`/tmp`, `/var/folders`, `AppData/Local/Temp`, or
 * opaque UUID scratch directories) so they fold cleanly into a bottom section without
 * crowding active repositories.
 */
export function isEphemeralProject(project: Pick<ProjectSummary, "path" | "label">): boolean {
  const normalized = project.path.replace(/\\/g, "/");
  const lowerLabel = project.label.trim().toLowerCase();
  if (lowerLabel === "tmp" || lowerLabel === "temp") return true;
  if (OPAQUE_UUID_LABEL.test(project.label.trim())) return true;
  if (normalized === "/tmp" || normalized.startsWith("/tmp/")) return true;
  if (normalized === "/private/tmp" || normalized.startsWith("/private/tmp/")) return true;
  if (
    normalized.startsWith("/var/folders/")
    || normalized.startsWith("/private/var/folders/")
    || normalized.startsWith("/var/tmp/")
    || normalized.startsWith("/private/var/tmp/")
  ) {
    return true;
  }
  return /\/AppData\/Local\/Temp(?:\/|$)/i.test(normalized);
}

interface FolderLoadState {
  scopeKey: string;
  refreshToken: string | number;
  /** Offset of the latest request, reused when it fails and the user retries. */
  offset: number;
  sessions: SessionSearchResult[];
  totalCount: number | null;
  hasMore: boolean;
  status: "loading" | "ready" | "failed";
}

interface FilteredAggregateState {
  scopeKey: string;
  requestKey: string;
  byProjectKey: Map<string, { count: number; sessions: SessionSearchResult[]; lastActivityAt: number; createdAt: number }>;
  autoByProjectKey: Map<string, { count: number; sessions: SessionSearchResult[]; lastActivityAt: number; createdAt: number }>;
  unassignedProjects: SidebarProjectItem[];
  truncated: boolean;
}

const UNASSIGNED_FETCH_LIMIT = 5_000;

export function ProjectFolderTree({
  groups,
  environmentFilter,
  projectFilterText,
  expandedProjects,
  onToggleProject,
  onScopeProject,
  onToggleProjectTag,
  onDeleteTag,
  activeTag,
  modelUsage,
  seedSessions,
  selectedKey,
  selectedSession,
  source,
  visibility = "default",
  origin,
  invocationSurface,
  dateRange,
  customDateRange,
  sortBy,
  liveStatus,
  liveSessionKeys,
  liveDetectionFailed,
  liveStateFor,
  refreshToken,
  language,
  onSelectSession,
  onOpenSession,
  onOpenMatch,
  onRenameSession,
  onContextMenu,
  contextMenuKey,
  bulkSelectionActive,
  bulkSelectedKeys,
  onToggleBulk,
}: {
  groups: SessionSidebarGroup[];
  environmentFilter: string | "all";
  projectFilterText: string;
  expandedProjects: ReadonlySet<string>;
  onToggleProject: (projectKey: string) => void;
  onScopeProject: (project: ProjectSummary) => void;
  onToggleProjectTag: (project: ProjectSummary, tagName: string) => void;
  onDeleteTag: (tagName: string) => void;
  activeTag?: string;
  modelUsage: SearchOptions["modelUsage"];
  seedSessions: SessionSearchResult[];
  selectedKey: string | null;
  selectedSession: SessionSearchResult | null;
  source: SearchOptions["source"];
  visibility?: "default" | "favorites" | "hidden";
  origin: NonNullable<SearchOptions["origin"]>;
  invocationSurface: NonNullable<SearchOptions["invocationSurface"]>;
  dateRange: DateRangeFilter;
  customDateRange: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> | null;
  sortBy: SessionSortBy;
  liveStatus: LiveStatusFilter;
  liveSessionKeys: Set<string>;
  liveDetectionFailed: boolean;
  liveStateFor: (session: SessionSearchResult) => LiveSessionState;
  refreshToken: string | number;
  language: LanguageMode;
  onSelectSession: (sessionKey: string) => void;
  onOpenSession: (session: SessionSearchResult) => void;
  onOpenMatch: (session: SessionSearchResult, hit: SessionMatchHit) => void;
  onRenameSession: (session: SessionSearchResult) => void;
  onContextMenu: (event: ReactMouseEvent, session: SessionSearchResult) => void;
  contextMenuKey: string | null;
  bulkSelectionActive: boolean;
  bulkSelectedKeys: ReadonlySet<string>;
  onToggleBulk: (sessionKey: string, range: boolean) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [visibleRegularCount, setVisibleRegularCount] = useState(INITIAL_VISIBLE_PROJECTS);
  const [ephemeralOpen, setEphemeralOpen] = useState(false);
  const [folderStates, setFolderStates] = useState<Record<string, FolderLoadState>>({});
  const [folderLimits, setFolderLimits] = useState<Record<string, number>>({});
  const [expandedAutoBuckets, setExpandedAutoBuckets] = useState<Set<string>>(() => new Set());
  const [autoBucketStates, setAutoBucketStates] = useState<Record<string, FolderLoadState>>({});
  const [filteredAggregate, setFilteredAggregate] = useState<FilteredAggregateState | null>(null);
  const manualFolderKeysRef = useRef(new Set<string>());
  const ephemeralManualRef = useRef(false);
  const [unassignedAggregate, setUnassignedAggregate] = useState<{ requestKey: string; projects: SidebarProjectItem[]; byKey: Map<string, { count: number; sessions: SessionSearchResult[] }> } | null>(null);
  const autoExpandedRef = useRef(false);
  const autoExpandedFilterScopesRef = useRef<Set<string>>(new Set());
  const fetchSeqRef = useRef<Record<string, number>>({});
  const autoFetchSeqRef = useRef<Record<string, number>>({});
  const aggregateSeqRef = useRef(0);
  const unassignedSeqRef = useRef(0);

  const hasMultipleEnvironments = groups.length > 1;
  const bucketAutoSeparately = origin === "ordinary" || origin === "all";
  const hasActiveFilter = Boolean(
    customDateRange
    || dateRange !== "all"
    || source !== "all"
    || activeTag
    || liveStatus !== "all"
    || invocationSurface !== "all"
    || modelUsage,
  );

  const filterScopeKey = useMemo(
    () => JSON.stringify([
      source,
      visibility,
      origin,
      invocationSurface,
      activeTag ?? "",
      modelUsage,
      dateRange,
      customDateRange?.dayStart ?? null,
      customDateRange?.dayEndExclusive ?? null,
      sortBy,
      liveStatus,
    ]),
    [activeTag, customDateRange, dateRange, invocationSurface, liveStatus, modelUsage, origin, sortBy, source, visibility],
  );

  const liveSearchKeys = useMemo(() => [...liveSessionKeys], [liveSessionKeys]);
  const aggregateScopeKey = `${filterScopeKey}|${environmentFilter}`;
  const aggregateRequestKey = `${aggregateScopeKey}|${refreshToken}`;
  const unassignedRequestKey = `${origin}|${invocationSurface}|${environmentFilter}|${sortBy}|${liveStatus}|${refreshToken}`;

  const environmentById = useMemo(() => {
    const map = new Map<string, SessionEnvironment>();
    for (const group of groups) {
      if (group.environment) map.set(group.environment.id, group.environment);
    }
    return map;
  }, [groups]);

  // When a date/source/tag/model/live filter is active, fetch matching sessions once so folder
  // visibility and badge counts reflect the active filter immediately without opening each folder.
  useEffect(() => {
    if (!hasActiveFilter || typeof window.sessionSearch?.searchSessionPage !== "function") {
      setFilteredAggregate(null);
      return;
    }
    const seq = ++aggregateSeqRef.current;
    const { dateFrom, dateTo } = customDateRange
      ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
      : resolveDateRange(dateRange);
    void window.sessionSearch.searchSessionPage({
      query: "",
      modelUsage,
      source,
      visibility,
      origin: origin === "ordinary" ? "all" : origin,
      invocationSurface,
      tag: activeTag,
      environmentId: environmentFilter === "all" ? undefined : environmentFilter,
      sortBy,
      dateFrom,
      dateTo,
      limit: UNASSIGNED_FETCH_LIMIT,
      liveStatus: liveStatus === "all" ? undefined : liveStatus,
      liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
    }).then((page) => {
      if (aggregateSeqRef.current !== seq) return;
      const filtered = filterSessionsByLiveStatus(page.sessions, liveSessionKeys, liveStatus, liveDetectionFailed);
      const byProjectKey = new Map<string, { count: number; sessions: SessionSearchResult[]; lastActivityAt: number; createdAt: number }>();
      const autoByProjectKey = new Map<string, { count: number; sessions: SessionSearchResult[]; lastActivityAt: number; createdAt: number }>();
      const addToMap = (
        map: Map<string, { count: number; sessions: SessionSearchResult[]; lastActivityAt: number; createdAt: number }>,
        session: SessionSearchResult,
      ) => {
        const key = `${session.environmentId}:${session.projectPath}`;
        const existing = map.get(key);
        if (existing) {
          existing.count += 1;
          if (existing.sessions.length < FOLDER_SESSION_PAGE_SIZE) existing.sessions.push(session);
          existing.lastActivityAt = Math.max(existing.lastActivityAt, session.lastActivityAt);
          existing.createdAt = Math.max(existing.createdAt, session.timestamp);
        } else {
          map.set(key, {
            count: 1,
            sessions: [session],
            lastActivityAt: session.lastActivityAt,
            createdAt: session.timestamp,
          });
        }
      };
      for (const session of filtered) {
        if (bucketAutoSeparately && session.isAutomatic && !session.createdByAgentRecall) {
          addToMap(autoByProjectKey, session);
        } else {
          addToMap(byProjectKey, session);
        }
      }
      const unassignedProjects: SidebarProjectItem[] = [];
      for (const [key, bucket] of byProjectKey.entries()) {
        if (!key.endsWith(":")) continue;
        const envId = key.slice(0, -1);
        const env = environmentById.get(envId) ?? null;
        unassignedProjects.push({
          path: "",
          label: localize(language, "Unassigned sessions", "未归属目录会话"),
          labelKind: "path",
          labelSuffix: null,
          sessionCount: bucket.count,
          environmentId: envId,
          environmentLabel: env?.label ?? (envId === "local" ? localize(language, "Local", "本地") : envId),
          createdAt: bucket.createdAt,
          lastActivityAt: bucket.lastActivityAt,
          tags: [],
          environment: env,
        });
      }
      setFilteredAggregate({
        scopeKey: aggregateScopeKey,
        requestKey: aggregateRequestKey,
        byProjectKey,
        autoByProjectKey,
        unassignedProjects,
        truncated: Boolean(page.hasMore),
      });
    }).catch(() => {
      if (aggregateSeqRef.current !== seq) return;
      setFilteredAggregate({
        scopeKey: aggregateScopeKey,
        requestKey: aggregateRequestKey,
        byProjectKey: new Map(),
        autoByProjectKey: new Map(),
        unassignedProjects: [],
        truncated: true,
      });
    });
  }, [
    activeTag,
    aggregateRequestKey,
    aggregateScopeKey,
    customDateRange,
    dateRange,
    environmentById,
    environmentFilter,
    hasActiveFilter,
    invocationSurface,
    language,
    liveDetectionFailed,
    liveSearchKeys,
    liveSessionKeys,
    liveStatus,
    modelUsage,
    origin,
    sortBy,
    source,
  ]);

  // Load sessions with an empty projectPath so they appear in a bottom virtual group.
  useEffect(() => {
    if (hasActiveFilter || modelUsage || typeof window.sessionSearch?.searchSessionPage !== "function") {
      setUnassignedAggregate(null);
      return;
    }
    const seq = ++unassignedSeqRef.current;
    void window.sessionSearch.searchSessionPage({
      query: "",
      projectPath: "",
      origin,
      invocationSurface,
      environmentId: environmentFilter === "all" ? undefined : environmentFilter,
      visibility,
      sortBy,
      limit: FOLDER_SESSION_PAGE_SIZE,
      liveStatus: liveStatus === "all" ? undefined : liveStatus,
      liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
    }).then((page) => {
      if (unassignedSeqRef.current !== seq) return;
      const filtered = filterSessionsByLiveStatus(page.sessions, liveSessionKeys, liveStatus, liveDetectionFailed);
      const byKey = new Map<string, { count: number; sessions: SessionSearchResult[] }>();
      const metaByKey = new Map<string, { lastActivityAt: number; createdAt: number }>();
      for (const session of filtered) {
        const key = `${session.environmentId}:`;
        const bucket = byKey.get(key);
        if (bucket) {
          bucket.count += 1;
          bucket.sessions.push(session);
        } else {
          byKey.set(key, { count: 1, sessions: [session] });
        }
        const meta = metaByKey.get(key);
        if (meta) {
          meta.lastActivityAt = Math.max(meta.lastActivityAt, session.lastActivityAt);
          meta.createdAt = Math.max(meta.createdAt, session.timestamp);
        } else {
          metaByKey.set(key, { lastActivityAt: session.lastActivityAt, createdAt: session.timestamp });
        }
      }
      const projects: SidebarProjectItem[] = [];
      for (const [key, bucket] of byKey.entries()) {
        const envId = key.slice(0, -1);
        const env = environmentById.get(envId) ?? null;
        const meta = metaByKey.get(key)!;
        const count = byKey.size === 1 ? Math.max(bucket.count, page.totalCount) : bucket.count;
        projects.push({
          path: "",
          label: localize(language, "Unassigned sessions", "未归属目录会话"),
          labelKind: "path",
          labelSuffix: null,
          sessionCount: count,
          environmentId: envId,
          environmentLabel: env?.label ?? (envId === "local" ? localize(language, "Local", "本地") : envId),
          createdAt: meta.createdAt,
          lastActivityAt: meta.lastActivityAt,
          tags: [],
          environment: env,
        });
        bucket.count = count;
      }
      setUnassignedAggregate({ requestKey: unassignedRequestKey, projects, byKey });
    }).catch(() => {
      if (unassignedSeqRef.current !== seq) return;
      setUnassignedAggregate(null);
    });
  }, [
    environmentById,
    environmentFilter,
    hasActiveFilter,
    invocationSurface,
    language,
    liveDetectionFailed,
    liveSearchKeys,
    liveSessionKeys,
    liveStatus,
    modelUsage,
    origin,
    sortBy,
    unassignedRequestKey,
  ]);

  const canQueryAggregate = typeof window.sessionSearch?.searchSessionPage === "function";
  const activeFiltered = hasActiveFilter && filteredAggregate?.scopeKey === aggregateScopeKey
    ? filteredAggregate
    : null;
  const isFilterPending = hasActiveFilter && canQueryAggregate && !activeFiltered;
  const activeUnassigned = !hasActiveFilter && unassignedAggregate?.requestKey === unassignedRequestKey
    ? unassignedAggregate
    : null;

  const allProjects = useMemo<SidebarProjectItem[]>(() => {
    // Avoid flashing the unfiltered project tree while a date/source/search aggregate query is still in flight.
    if (isFilterPending) return [];
    const needle = projectFilterText.trim().toLowerCase();
    const flattened: SidebarProjectItem[] = [];
    for (const group of groups) {
      const envId = group.environment?.id ?? group.projects[0]?.environmentId ?? "local";
      if (environmentFilter !== "all" && envId !== environmentFilter) continue;
      for (const project of group.projects) {
        if (activeFiltered && !activeFiltered.truncated) {
          const pKey = projectTreeKey(project);
          const matched = activeFiltered.byProjectKey.get(pKey);
          const matchedAuto = bucketAutoSeparately ? activeFiltered.autoByProjectKey.get(pKey) : undefined;
          if ((!matched || matched.count === 0) && (!matchedAuto || matchedAuto.count === 0)) continue;
        }
        if (needle) {
          const display = projectDisplayLabel(project, language).toLowerCase();
          if (!display.includes(needle) && !project.path.toLowerCase().includes(needle)) continue;
        }
        flattened.push({ ...project, environment: group.environment });
      }
    }
    return flattened.sort((a, b) => projectSortTimestamp(b) - projectSortTimestamp(a));
  }, [activeFiltered, environmentFilter, groups, isFilterPending, language, projectFilterText]);

  const unassignedProjects = useMemo<SidebarProjectItem[]>(() => {
    const needle = projectFilterText.trim().toLowerCase();
    const raw = hasActiveFilter
      ? (activeFiltered?.unassignedProjects ?? [])
      : (activeUnassigned?.projects ?? []);
    if (!needle) return raw;
    return raw.filter((item) => item.label.toLowerCase().includes(needle));
  }, [activeFiltered, activeUnassigned, hasActiveFilter, projectFilterText]);

  const { regularProjects, ephemeralProjects } = useMemo(() => {
    const regular: SidebarProjectItem[] = [];
    const ephemeral: SidebarProjectItem[] = [];
    for (const project of allProjects) {
      if (hasActiveFilter || projectFilterText.trim() || !isEphemeralProject(project)) {
        regular.push(project);
      } else {
        ephemeral.push(project);
      }
    }
    return { regularProjects: regular, ephemeralProjects: ephemeral };
  }, [allProjects, hasActiveFilter, projectFilterText]);

  // Auto-expand the active session's project or the most recently active project once on initial load.
  useEffect(() => {
    if (hasActiveFilter) return;
    if (autoExpandedRef.current || expandedProjects.size > 0) {
      if (expandedProjects.size > 0) autoExpandedRef.current = true;
      return;
    }
    const preferred = selectedSession
      ? allProjects.find((p) => p.path === selectedSession.projectPath && p.environmentId === selectedSession.environmentId)
      : (regularProjects[0] ?? ephemeralProjects[0]);
    if (!preferred) return;
    autoExpandedRef.current = true;
    if (isEphemeralProject(preferred)) setEphemeralOpen(true);
    onToggleProject(projectTreeKey(preferred));
  }, [allProjects, ephemeralProjects, expandedProjects.size, hasActiveFilter, onToggleProject, regularProjects, selectedSession]);

  // When a filter narrows the result to 1-3 directories, auto-expand them once for that filter scope.
  useEffect(() => {
    if (!activeFiltered || autoExpandedFilterScopesRef.current.has(filterScopeKey)) return;
    const matchedFolders = [...allProjects, ...unassignedProjects];
    if (matchedFolders.length === 0) return;
    autoExpandedFilterScopesRef.current.add(filterScopeKey);
    if (matchedFolders.length > 3) return;
    for (const project of matchedFolders) {
      const key = projectTreeKey(project);
      if (!expandedProjects.has(key)) onToggleProject(key);
    }
  }, [activeFiltered, allProjects, expandedProjects, filterScopeKey, onToggleProject, unassignedProjects]);

  const loadFolderPage = useCallback(async (project: SidebarProjectItem, offset: number): Promise<void> => {
    if (typeof window.sessionSearch?.searchSessionPage !== "function") return;
    const key = projectTreeKey(project);
    const seq = (fetchSeqRef.current[key] ?? 0) + 1;
    fetchSeqRef.current[key] = seq;
    setFolderStates((current) => {
      const prev = current[key]?.scopeKey === filterScopeKey ? current[key] : undefined;
      return {
        ...current,
        [key]: {
          scopeKey: filterScopeKey,
          refreshToken,
          offset,
          sessions: prev?.sessions ?? [],
          totalCount: prev?.totalCount ?? null,
          hasMore: prev?.hasMore ?? false,
          status: "loading",
        },
      };
    });

    try {
      const { dateFrom, dateTo } = customDateRange
        ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
        : resolveDateRange(dateRange);
      const page = await window.sessionSearch.searchSessionPage({
        query: "",
        modelUsage,
        source,
        origin,
        ...(origin === "all" ? { excludeAutomatic: true } : {}),
        invocationSurface,
        tag: activeTag,
        projectPath: project.path,
        environmentId: project.environmentId,
        visibility,
        sortBy,
        dateFrom,
        dateTo,
        limit: FOLDER_SESSION_PAGE_SIZE,
        offset,
        liveStatus: liveStatus === "all" ? undefined : liveStatus,
        liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
      });
      if (fetchSeqRef.current[key] !== seq) return;
      setFolderStates((current) => {
        const prev = current[key];
        const base = offset > 0 && prev?.scopeKey === filterScopeKey ? prev.sessions : [];
        const seen = new Set(base.map((item) => item.sessionKey));
        const merged = [...base];
        for (const item of page.sessions) {
          if (!seen.has(item.sessionKey)) {
            seen.add(item.sessionKey);
            merged.push(item);
          }
        }
        return {
          ...current,
          [key]: {
            scopeKey: filterScopeKey,
            refreshToken,
            offset,
            sessions: merged,
            totalCount: page.totalCount,
            hasMore: merged.length < page.totalCount,
            status: "ready",
          },
        };
      });
    } catch {
      if (fetchSeqRef.current[key] !== seq) return;
      setFolderStates((current) => ({
        ...current,
        [key]: { ...current[key], status: "failed" },
      }));
    }
  }, [
    activeTag,
    customDateRange,
    dateRange,
    filterScopeKey,
    invocationSurface,
    liveDetectionFailed,
    liveSearchKeys,
    liveStatus,
    modelUsage,
    origin,
    refreshToken,
    sortBy,
    source,
  ]);

  useEffect(() => {
    if (typeof window.sessionSearch?.searchSessionPage !== "function") return;
    for (const project of [...allProjects, ...unassignedProjects]) {
      const key = projectTreeKey(project);
      if (!expandedProjects.has(key)) continue;
      const existing = folderStates[key];
      if (existing?.scopeKey !== filterScopeKey || existing.refreshToken !== refreshToken) {
        void loadFolderPage(project, 0);
      }
    }
  }, [allProjects, expandedProjects, filterScopeKey, folderStates, loadFolderPage, refreshToken, unassignedProjects]);

  const loadAutoBucketPage = useCallback(async (project: SidebarProjectItem, offset: number): Promise<void> => {
    if (typeof window.sessionSearch?.searchSessionPage !== "function") return;
    const key = projectTreeKey(project);
    const seq = (autoFetchSeqRef.current[key] ?? 0) + 1;
    autoFetchSeqRef.current[key] = seq;
    setAutoBucketStates((current) => {
      const prev = current[key]?.scopeKey === filterScopeKey ? current[key] : undefined;
      return {
        ...current,
        [key]: {
          scopeKey: filterScopeKey,
          refreshToken,
          offset,
          sessions: prev?.sessions ?? [],
          totalCount: prev?.totalCount ?? null,
          hasMore: prev?.hasMore ?? false,
          status: "loading",
        },
      };
    });
    try {
      const { dateFrom, dateTo } = customDateRange
        ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
        : resolveDateRange(dateRange);
      const page = await window.sessionSearch.searchSessionPage({
        query: "",
        modelUsage,
        source,
        origin: "automatic",
        invocationSurface,
        tag: activeTag,
        projectPath: project.path,
        environmentId: project.environmentId,
        visibility,
        sortBy,
        dateFrom,
        dateTo,
        limit: FOLDER_SESSION_PAGE_SIZE,
        offset,
        liveStatus: liveStatus === "all" ? undefined : liveStatus,
        liveSessionKeys: liveDetectionFailed ? [] : liveSearchKeys,
      });
      if (autoFetchSeqRef.current[key] !== seq) return;
      setAutoBucketStates((current) => {
        const prev = current[key];
        const base = offset > 0 && prev?.scopeKey === filterScopeKey ? prev.sessions : [];
        const seen = new Set(base.map((item) => item.sessionKey));
        const merged = [...base];
        for (const item of page.sessions) {
          if (!seen.has(item.sessionKey)) {
            seen.add(item.sessionKey);
            merged.push(item);
          }
        }
        return {
          ...current,
          [key]: {
            scopeKey: filterScopeKey,
            refreshToken,
            offset,
            sessions: merged,
            totalCount: page.totalCount,
            hasMore: merged.length < page.totalCount,
            status: "ready",
          },
        };
      });
    } catch {
      if (autoFetchSeqRef.current[key] !== seq) return;
      setAutoBucketStates((current) => ({
        ...current,
        [key]: { ...current[key], status: "failed" },
      }));
    }
  }, [
    activeTag,
    customDateRange,
    dateRange,
    filterScopeKey,
    invocationSurface,
    liveDetectionFailed,
    liveSearchKeys,
    liveStatus,
    modelUsage,
    refreshToken,
    sortBy,
    source,
    visibility,
  ]);

  const toggleAutoBucket = useCallback((project: SidebarProjectItem): void => {
    const key = projectTreeKey(project);
    setExpandedAutoBuckets((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
        const existing = autoBucketStates[key];
        if (existing?.scopeKey !== filterScopeKey || existing.refreshToken !== refreshToken) {
          void loadAutoBucketPage(project, 0);
        }
      }
      return next;
    });
  }, [autoBucketStates, filterScopeKey, loadAutoBucketPage, refreshToken]);

  const seedByProjectKey = useMemo(() => {
    const map = new Map<string, SessionSearchResult[]>();
    for (const session of seedSessions) {
      if (bucketAutoSeparately && session.isAutomatic && !session.createdByAgentRecall) continue;
      const key = `${session.environmentId}:${session.projectPath}`;
      const bucket = map.get(key);
      if (bucket) bucket.push(session);
      else map.set(key, [session]);
    }
    return map;
  }, [bucketAutoSeparately, seedSessions]);

  function renderProjectFolder(project: SidebarProjectItem): ReactElement {
    const key = projectTreeKey(project);
    const expanded = expandedProjects.has(key);
    const state = folderStates[key]?.scopeKey === filterScopeKey ? folderStates[key] : undefined;
    const filteredBucket = activeFiltered?.byProjectKey.get(key);
    const unassignedBucket = activeUnassigned?.byKey.get(key);
    const rawSessions = state?.sessions
      ?? filteredBucket?.sessions
      ?? unassignedBucket?.sessions
      ?? seedByProjectKey.get(key)
      ?? [];
    const visibleSessions = filterSessionsByLiveStatus(
      rawSessions,
      liveSessionKeys,
      liveStatus,
      liveDetectionFailed,
    );
    const humanSessions = bucketAutoSeparately
      ? visibleSessions.filter((item) => !item.isAutomatic || item.createdByAgentRecall)
      : visibleSessions;
    const configuredLimit = folderLimits[key] ?? INITIAL_FOLDER_SESSION_LIMIT;
    const selectedIndex = selectedKey ? humanSessions.findIndex((item) => item.sessionKey === selectedKey) : -1;
    const effectiveLimit = selectedIndex >= configuredLimit ? selectedIndex + 1 : configuredLimit;
    const displayedSessions = humanSessions.slice(0, effectiveLimit);
    const baseSessions = displayedSessions.slice(0, INITIAL_FOLDER_SESSION_LIMIT);
    const extraSessions = displayedSessions.slice(INITIAL_FOLDER_SESSION_LIMIT);
    const totalCount = state
      ? state.totalCount
      : filteredBucket
        ? filteredBucket.count
        : activeFiltered && !activeFiltered.truncated
          ? 0
          : unassignedBucket
            ? unassignedBucket.count
            : Math.max(project.sessionCount, visibleSessions.length);
    const filteredAutoBucket = activeFiltered?.autoByProjectKey.get(key);
    const autoBucketState = autoBucketStates[key]?.scopeKey === filterScopeKey ? autoBucketStates[key] : undefined;
    const autoBucketCount = bucketAutoSeparately
      ? (autoBucketState?.status === "ready" && autoBucketState.totalCount !== null
          ? autoBucketState.totalCount
          : activeFiltered && !activeFiltered.truncated
            ? (filteredAutoBucket?.count ?? 0)
            : (project.automaticSessionCount ?? 0))
      : 0;
    const showAutoBucket = bucketAutoSeparately && autoBucketCount > 0;
    const autoBucketExpanded = expandedAutoBuckets.has(key);
    const useLazyAutoBucket = showAutoBucket;
    const autoBucketSessions = autoBucketState?.sessions ?? filteredAutoBucket?.sessions ?? [];
    const remainingCount = Math.max(0, (totalCount ?? 0) - displayedSessions.length);
    const canShowMore = remainingCount > 0 || state?.hasMore;
    const canShowLess = configuredLimit > INITIAL_FOLDER_SESSION_LIMIT && displayedSessions.length > INITIAL_FOLDER_SESSION_LIMIT;
    const environmentSuffix = project.environment?.kind === "local"
      ? (hasMultipleEnvironments ? l("Local", "本地") : null)
      : (project.environment?.label ?? project.environmentLabel);
    const isUnassigned = project.path === "";
    const label = isUnassigned ? project.label : projectDisplayLabel(project, language);
    const manualTags = project.tags.filter((tagName) => !isBranchTag(tagName));
    const containsSelection = Boolean(
      selectedSession
      && selectedSession.projectPath === project.path
      && selectedSession.environmentId === project.environmentId,
    );

    return (
      <div
        key={key}
        className={`project-folder ${expanded ? "is-expanded" : ""} ${containsSelection ? "has-selection" : ""}`}
      >
        <div className="project-folder-head">
          <button
            type="button"
            className="project-folder-toggle"
            aria-expanded={expanded}
            onClick={() => {
              manualFolderKeysRef.current.add(key);
              onToggleProject(key);
            }}
            title={isUnassigned ? label : project.path}
          >
            <span className="project-folder-icon">
              {expanded ? <FolderOpen size={14} /> : <Folder size={14} />}
            </span>
            <span className="project-folder-name">{label}</span>
            {environmentSuffix ? (
              <span className="project-folder-env">
                {project.environment?.kind === "local" ? <Laptop size={11} /> : <Server size={11} />}
                {environmentSuffix}
              </span>
            ) : null}
            <span className="project-folder-count">{totalCount}</span>
          </button>
          {!isUnassigned ? (
            <button
              type="button"
              className="project-folder-scope"
              onClick={(event) => {
                event.stopPropagation();
                onScopeProject(project);
              }}
              title={l(`Filter to ${label}`, `仅看 ${label}`)}
              aria-label={l(`Filter to ${label}`, `仅看 ${label}`)}
            >
              <Filter size={12} />
            </button>
          ) : null}
        </div>

        <Collapsible open={expanded} animate={manualFolderKeysRef.current.has(key)}>
          <div className="project-folder-body">
            {manualTags.length > 0 ? (
              <div className="project-folder-tags">
                {manualTags.slice(0, 6).map((tagName) => {
                  const tagActive = activeTag === tagName;
                  return (
                    <span key={tagName} className={`project-tag-pill ${tagActive ? "active" : ""}`}>
                      <button
                        type="button"
                        className="project-tag-select"
                        onClick={() => onToggleProjectTag(project, tagName)}
                        title={l(`Filter by ${displayTagName(tagName)}`, `按 ${displayTagName(tagName)} 过滤`)}
                      >
                        <Tag size={11} />
                        <span>{displayTagName(tagName)}</span>
                      </button>
                      <button
                        type="button"
                        className="project-tag-delete"
                        onClick={(event) => {
                          event.stopPropagation();
                          onDeleteTag(tagName);
                        }}
                        aria-label={l(`Delete tag ${displayTagName(tagName)}`, `删除标签 ${displayTagName(tagName)}`)}
                        title={l(`Delete tag ${displayTagName(tagName)}`, `删除标签 ${displayTagName(tagName)}`)}
                      >
                        <Trash2 size={10} />
                      </button>
                    </span>
                  );
                })}
              </div>
            ) : null}

            {displayedSessions.length > 0 ? (
              <div className="project-folder-threads">
                {baseSessions.map((session) => (
                  <SessionRow
                    key={session.sessionKey}
                    session={session}
                    sortBy={sortBy}
                    selected={session.sessionKey === selectedKey}
                    liveState={liveStateFor(session)}
                    language={language}
                    hideProjectName
                    onSelect={onSelectSession}
                    onOpen={onOpenSession}
                    onOpenMatch={onOpenMatch}
                    onRename={onRenameSession}
                    onContextMenu={onContextMenu}
                    menuOpen={session.sessionKey === contextMenuKey}
                    bulkSelectionActive={bulkSelectionActive}
                    bulkSelected={bulkSelectedKeys.has(session.sessionKey)}
                    onToggleBulk={onToggleBulk}
                  />
                ))}
                <Collapsible open={extraSessions.length > 0} animate>
                  <div className="project-folder-threads-extra">
                    {extraSessions.map((session) => (
                      <SessionRow
                        key={session.sessionKey}
                        session={session}
                        sortBy={sortBy}
                        selected={session.sessionKey === selectedKey}
                        liveState={liveStateFor(session)}
                        language={language}
                        hideProjectName
                        onSelect={onSelectSession}
                        onOpen={onOpenSession}
                        onOpenMatch={onOpenMatch}
                        onRename={onRenameSession}
                        onContextMenu={onContextMenu}
                        menuOpen={session.sessionKey === contextMenuKey}
                        bulkSelectionActive={bulkSelectionActive}
                        bulkSelected={bulkSelectedKeys.has(session.sessionKey)}
                        onToggleBulk={onToggleBulk}
                      />
                    ))}
                  </div>
                </Collapsible>
              </div>
            ) : state?.status === "loading" ? (
              <div className="project-folder-status">{l("Loading sessions…", "正在加载会话…")}</div>
            ) : state?.status !== "failed" && !showAutoBucket ? (
              <div className="project-folder-status">{l("No matching sessions in this project.", "该项目下暂无匹配会话。")}</div>
            ) : null}

            {state?.status === "failed" || canShowMore || canShowLess ? (
              <div className="project-folder-more-row">
                {state?.status === "failed" ? (
                  <button
                    type="button"
                    className="project-folder-more"
                    aria-label={l("Retry loading sessions", "重试加载会话")}
                    onClick={() => void loadFolderPage(project, state.offset)}
                  >
                    {l("Could not load sessions. Retry", "会话加载失败，点击重试")}
                  </button>
                ) : canShowMore ? (
                  <button
                    type="button"
                    className="project-folder-more"
                    disabled={state?.status === "loading"}
                    onClick={() => {
                      const nextLimit = effectiveLimit + FOLDER_SESSION_EXPAND_STEP;
                      setFolderLimits((current) => ({ ...current, [key]: nextLimit }));
                      if (state?.hasMore && state.sessions.length < nextLimit && state.status === "ready") {
                        void loadFolderPage(project, state.sessions.length);
                      }
                    }}
                  >
                    {state?.status === "loading"
                      ? l("Loading…", "加载中…")
                      : l(`Show more (${remainingCount})`, `显示更多 (${remainingCount})`)}
                  </button>
                ) : null}
                {canShowLess ? (
                  <button
                    type="button"
                    className="project-folder-less"
                    onClick={() => {
                      setFolderLimits((current) => ({ ...current, [key]: INITIAL_FOLDER_SESSION_LIMIT }));
                    }}
                  >
                    {l("Show less", "收起")}
                  </button>
                ) : null}
              </div>
            ) : null}

            {showAutoBucket ? (
              <div className="project-auto-bucket">
                <button
                  type="button"
                  className="project-auto-bucket-toggle"
                  aria-expanded={autoBucketExpanded}
                  onClick={() => {
                    if (!useLazyAutoBucket) {
                      setExpandedAutoBuckets((current) => {
                        const next = new Set(current);
                        if (next.has(key)) next.delete(key);
                        else next.add(key);
                        return next;
                      });
                    } else {
                      toggleAutoBucket(project);
                    }
                  }}
                >
                  <ChevronRight size={12} className={`motion-chevron${autoBucketExpanded ? " is-open" : ""}`} />
                  <Zap size={12} aria-hidden="true" />
                  <span>{l("Automated tasks", "自动化任务")}</span>
                  <span className="project-auto-bucket-count">{autoBucketCount}</span>
                </button>
                <Collapsible open={autoBucketExpanded} animate>
                  <div className="project-auto-bucket-list">
                    {autoBucketSessions.length > 0 ? (
                      autoBucketSessions.map((session) => (
                        <SessionRow
                          key={session.sessionKey}
                          session={session}
                          sortBy={sortBy}
                          selected={session.sessionKey === selectedKey}
                          liveState={liveStateFor(session)}
                          language={language}
                          hideProjectName
                          onSelect={onSelectSession}
                          onOpen={onOpenSession}
                          onOpenMatch={onOpenMatch}
                          onRename={onRenameSession}
                          onContextMenu={onContextMenu}
                          menuOpen={session.sessionKey === contextMenuKey}
                          bulkSelectionActive={bulkSelectionActive}
                          bulkSelected={bulkSelectedKeys.has(session.sessionKey)}
                          onToggleBulk={onToggleBulk}
                        />
                      ))
                    ) : useLazyAutoBucket && autoBucketState?.status === "loading" ? (
                      <div className="project-auto-bucket-status">{l("Loading automated tasks…", "正在加载自动化任务…")}</div>
                    ) : useLazyAutoBucket && autoBucketState?.status === "failed" ? (
                      <button
                        type="button"
                        className="project-folder-more"
                        onClick={() => void loadAutoBucketPage(project, autoBucketState.offset)}
                      >
                        {l("Failed to load. Retry", "加载失败，点击重试")}
                      </button>
                    ) : useLazyAutoBucket && autoBucketState?.status === "ready" ? (
                      <div className="project-auto-bucket-status">{l("No matching automated tasks.", "暂无匹配的自动化任务。")}</div>
                    ) : null}
                    {useLazyAutoBucket && autoBucketState?.hasMore ? (
                      <button
                        type="button"
                        className="project-folder-more"
                        disabled={autoBucketState.status === "loading"}
                        onClick={() => void loadAutoBucketPage(project, autoBucketState.sessions.length)}
                      >
                        {autoBucketState.status === "loading"
                          ? l("Loading…", "加载中…")
                          : l(`Show more (${Math.max(0, (autoBucketState.totalCount ?? autoBucketCount) - autoBucketState.sessions.length)})`, `显示更多 (${Math.max(0, (autoBucketState.totalCount ?? autoBucketCount) - autoBucketState.sessions.length)})`)}
                      </button>
                    ) : null}
                  </div>
                </Collapsible>
              </div>
            ) : null}
          </div>
        </Collapsible>
      </div>
    );
  }

  if (isFilterPending) {
    return <div className="project-folder-tree" aria-busy="true" />;
  }

  if (allProjects.length === 0 && unassignedProjects.length === 0) {
    return (
      <div className="empty">
        {hasActiveFilter
          ? l("No projects have sessions matching the current filters.", "当前筛选条件下没有匹配的项目会话。")
          : projectFilterText.trim()
            ? l("No matching projects.", "没有匹配的项目。")
            : l("No projects indexed yet.", "暂无已索引的项目。")}
      </div>
    );
  }

  const visibleRegular = regularProjects.slice(0, visibleRegularCount);
  const remainingRegular = Math.max(0, regularProjects.length - visibleRegular.length);
  const showEphemeralExpanded = ephemeralOpen
    || ephemeralProjects.some((project) =>
      expandedProjects.has(projectTreeKey(project))
      || (selectedSession?.projectPath === project.path && selectedSession.environmentId === project.environmentId));

  return (
    <div className="project-folder-tree">
      {visibleRegular.map(renderProjectFolder)}

      {remainingRegular > 0 ? (
        <button
          type="button"
          className="project-tree-more"
          onClick={() => setVisibleRegularCount((count) => count + INITIAL_VISIBLE_PROJECTS)}
        >
          <ChevronDown size={13} />
          <span>
            {l(
              `Show ${Math.min(INITIAL_VISIBLE_PROJECTS, remainingRegular)} more projects`,
              `再显示 ${Math.min(INITIAL_VISIBLE_PROJECTS, remainingRegular)} 个项目`,
            )}
          </span>
        </button>
      ) : null}

      {ephemeralProjects.length > 0 ? (
        <div className="project-ephemeral-group">
          <button
            type="button"
            className="project-ephemeral-toggle"
            aria-expanded={showEphemeralExpanded}
            onClick={() => {
              ephemeralManualRef.current = true;
              setEphemeralOpen((open) => !open);
            }}
          >
            <ChevronRight size={13} className={`motion-chevron${showEphemeralExpanded ? " is-open" : ""}`} />
            <span>{l("Temporary & scratch folders", "临时与单次目录")}</span>
            <span className="project-folder-count">{ephemeralProjects.length}</span>
          </button>
          <Collapsible open={showEphemeralExpanded} animate={ephemeralManualRef.current}>
            <div className="project-ephemeral-list">
              {ephemeralProjects.map(renderProjectFolder)}
            </div>
          </Collapsible>
        </div>
      ) : null}

      {unassignedProjects.length > 0 ? (
        <div className="project-unassigned-group">
          {unassignedProjects.map(renderProjectFolder)}
        </div>
      ) : null}
    </div>
  );
}
