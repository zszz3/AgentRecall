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
const OPAQUE_UUID_LABEL = /^[a-f\d]{8}(?:-[a-f\d]{4,})+$/iu;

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
  const autoExpandedRef = useRef(false);
  const fetchSeqRef = useRef<Record<string, number>>({});

  const hasMultipleEnvironments = groups.length > 1;

  const allProjects = useMemo<SidebarProjectItem[]>(() => {
    const needle = projectFilterText.trim().toLowerCase();
    const flattened: SidebarProjectItem[] = [];
    for (const group of groups) {
      const envId = group.environment?.id ?? group.projects[0]?.environmentId ?? "local";
      if (environmentFilter !== "all" && envId !== environmentFilter) continue;
      for (const project of group.projects) {
        if (needle) {
          const display = projectDisplayLabel(project, language).toLowerCase();
          if (!display.includes(needle) && !project.path.toLowerCase().includes(needle)) continue;
        }
        flattened.push({ ...project, environment: group.environment });
      }
    }
    return flattened.sort((a, b) => projectSortTimestamp(b) - projectSortTimestamp(a));
  }, [environmentFilter, groups, language, projectFilterText]);

  const { regularProjects, ephemeralProjects } = useMemo(() => {
    const regular: SidebarProjectItem[] = [];
    const ephemeral: SidebarProjectItem[] = [];
    for (const project of allProjects) {
      if (projectFilterText.trim() || !isEphemeralProject(project)) {
        regular.push(project);
      } else {
        ephemeral.push(project);
      }
    }
    return { regularProjects: regular, ephemeralProjects: ephemeral };
  }, [allProjects, projectFilterText]);

  // Auto-expand the active session's project or the most recently active project once on initial load.
  useEffect(() => {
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
  }, [allProjects, ephemeralProjects, expandedProjects.size, onToggleProject, regularProjects, selectedSession]);

  const filterScopeKey = useMemo(
    () => JSON.stringify([
      source,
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
    [activeTag, customDateRange, dateRange, invocationSurface, liveStatus, modelUsage, origin, sortBy, source],
  );

  const liveSearchKeys = useMemo(() => [...liveSessionKeys], [liveSessionKeys]);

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
        invocationSurface,
        tag: activeTag,
        projectPath: project.path,
        environmentId: project.environmentId,
        visibility: "default",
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
    for (const project of allProjects) {
      const key = projectTreeKey(project);
      if (!expandedProjects.has(key)) continue;
      const existing = folderStates[key];
      if (existing?.scopeKey !== filterScopeKey || existing.refreshToken !== refreshToken) {
        void loadFolderPage(project, 0);
      }
    }
  }, [allProjects, expandedProjects, filterScopeKey, folderStates, loadFolderPage, refreshToken]);

  const seedByProjectKey = useMemo(() => {
    const map = new Map<string, SessionSearchResult[]>();
    for (const session of seedSessions) {
      if (!session.projectPath) continue;
      const key = `${session.environmentId}:${session.projectPath}`;
      const bucket = map.get(key);
      if (bucket) bucket.push(session);
      else map.set(key, [session]);
    }
    return map;
  }, [seedSessions]);

  function renderProjectFolder(project: SidebarProjectItem): ReactElement {
    const key = projectTreeKey(project);
    const expanded = expandedProjects.has(key);
    const state = folderStates[key]?.scopeKey === filterScopeKey ? folderStates[key] : undefined;
    const rawSessions = state?.sessions ?? seedByProjectKey.get(key) ?? [];
    const visibleSessions = filterSessionsByLiveStatus(
      rawSessions,
      liveSessionKeys,
      liveStatus,
      liveDetectionFailed,
    );
    const configuredLimit = folderLimits[key] ?? INITIAL_FOLDER_SESSION_LIMIT;
    const selectedIndex = selectedKey ? visibleSessions.findIndex((item) => item.sessionKey === selectedKey) : -1;
    const effectiveLimit = selectedIndex >= configuredLimit ? selectedIndex + 1 : configuredLimit;
    const displayedSessions = visibleSessions.slice(0, effectiveLimit);
    const totalCount = state ? state.totalCount : Math.max(project.sessionCount, visibleSessions.length);
    const remainingCount = Math.max(0, (totalCount ?? 0) - displayedSessions.length);
    const canShowMore = remainingCount > 0 || state?.hasMore;
    const canShowLess = configuredLimit > INITIAL_FOLDER_SESSION_LIMIT && displayedSessions.length > INITIAL_FOLDER_SESSION_LIMIT;
    const environmentSuffix = project.environment?.kind === "local"
      ? (hasMultipleEnvironments ? l("Local", "本地") : null)
      : (project.environment?.label ?? project.environmentLabel);
    const label = projectDisplayLabel(project, language);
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
            onClick={() => onToggleProject(key)}
            title={project.path}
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
        </div>

        {expanded ? (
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
                {displayedSessions.map((session) => (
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
            ) : state?.status === "loading" ? (
              <div className="project-folder-status">{l("Loading sessions…", "正在加载会话…")}</div>
            ) : state?.status !== "failed" ? (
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
          </div>
        ) : null}
      </div>
    );
  }

  if (allProjects.length === 0) {
    return (
      <div className="empty">
        {projectFilterText.trim()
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
            onClick={() => setEphemeralOpen((open) => !open)}
          >
            {showEphemeralExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{l("Temporary & scratch folders", "临时与单次目录")}</span>
            <span className="project-folder-count">{ephemeralProjects.length}</span>
          </button>
          {showEphemeralExpanded ? (
            <div className="project-ephemeral-list">
              {ephemeralProjects.map(renderProjectFolder)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
