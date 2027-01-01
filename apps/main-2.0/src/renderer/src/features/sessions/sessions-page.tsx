import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
  UIEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  FolderSearch,
  MessageSquareText,
  PanelLeftClose,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { IndexStatus } from "../../../../core/indexer";
import { formatRelativeTime } from "../../../../core/format-session";
import type { SavedSearch } from "../../../../core/storage/types";
import type {
  ProjectSummary,
  SearchOptions,
  SessionDailyTokenUsage,
  SessionEnvironment,
  SessionMatchHit,
  SessionSearchPage,
  SessionSearchResult,
  SessionSortBy,
} from "../../../../core/types";
import {
  dateRangeShortLabel,
  type DateRangeFilter,
} from "../../date-range";
import {
  getLiveSessionState,
  type LiveStatusFilter,
} from "../../live-filter";
import { ResizableSplit } from "../../components/resizable-split";
import type { SidebarSectionId, SidebarSectionsState } from "../../sidebar-sections";
import type { LanguageMode } from "../../language";
import { SearchBox } from "../search/search-box";
import { SimilarSessions } from "../search/similar-sessions";
import { GroupedResults } from "../search/grouped-results";
import type { GroupMode } from "../search/group-logic";
import {
  liveStatusFilterLabel,
  sourceFilterLabel,
} from "../../session-ui";
import { ProjectFolderTree } from "./project-folder-sessions";
import { SessionsViewPopover } from "./sessions-view-popover";
import type { SessionVisibility } from "./use-session-catalog";

const GROUP_MODE_STORAGE_KEY = "agent-recall-sessions-group-mode";

export interface SessionSidebarGroup {
  environment: SessionEnvironment | null;
  projects: Array<ProjectSummary & { tags: string[] }>;
}

export interface SessionScopeFilter {
  key: string;
  label: string;
  title: string;
  prefix?: ReactNode;
  onClear(): void;
}

export interface SessionsPageModel {
  active: boolean;
  language: LanguageMode;
  indexStatus: IndexStatus | null;
  sessionTotalCount: number;
  sidebarSections: SidebarSectionsState;
  environments?: SessionEnvironment[];
  environmentId: string | "all";
  projectPath?: string;
  projectEnvironmentId?: string;
  tag?: string;
  tags: string[];
  sidebarTree: SessionSidebarGroup[];
  collapsedProjectGroups: ReadonlySet<string>;
  expandedTreeProjects: ReadonlySet<string>;
  source: SearchOptions["source"];
  visibility?: SessionVisibility;
  origin: NonNullable<SearchOptions["origin"]>;
  originCounts: SessionSearchPage["originCounts"];
  invocationSurface: NonNullable<SearchOptions["invocationSurface"]>;
  invocationSurfaceCounts: Record<NonNullable<SearchOptions["invocationSurface"]>, number>;
  sourceFilters: Array<{ label: string; value: SearchOptions["source"] }>;
  searchRef: RefObject<HTMLInputElement | null>;
  searchPlaceholder: string;
  query: string;
  modelUsage: SearchOptions["modelUsage"];
  activeScopeFilters: SessionScopeFilter[];
  liveStatus: LiveStatusFilter;
  customDateRange: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> | null;
  dateRange: DateRangeFilter;
  sortBy: SessionSortBy;
  aiAssistantOpen: boolean;
  remoteSessionsOpen: boolean;
  selected: SessionSearchResult | null;
  /** Highlighted row; the project tree can highlight Sessions that `sessions` has not loaded. */
  selectedKey: string | null;
  /** Session whose context menu is open. */
  contextMenuKey: string | null;
  sessions: SessionSearchResult[];
  hasMore?: boolean;
  loadingMore?: boolean;
  currentPage: number;
  totalPages: number;
  liveSessionKeys: Set<string>;
  liveDetectionFailed: boolean;
  bulkSelectionActive: boolean;
  bulkSelectedKeys: ReadonlySet<string>;
}

export interface SessionsPageActions {
  refresh(): void;
  toggleSidebarSection(section: SidebarSectionId): void;
  selectAllSessions(): void;
  toggleEnvironment(environmentId: string): void;
  selectEnvironment(environmentId: string): void;
  toggleProject(projectKey: string): void;
  selectProject(project: ProjectSummary): void;
  toggleProjectTag(project: ProjectSummary, tagName: string): void;
  deleteTag(tagName: string): void;
  setSource(source: SearchOptions["source"]): void;
  setVisibility?(visibility: SessionVisibility): void;
  setOrigin(origin: NonNullable<SearchOptions["origin"]>): void;
  setInvocationSurface(surface: NonNullable<SearchOptions["invocationSurface"]>): void;
  setTag(tag: string | undefined): void;
  search(query: string): void;
  setLiveStatus(status: LiveStatusFilter): void;
  clearCustomDateRange(): void;
  setCustomDateRange(range: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive">): void;
  setDateRange(range: DateRangeFilter): void;
  setSortBy(sortBy: SessionSortBy): void;
  openAiAssistant(): void;
  openRemoteSessions(): void;
  selectSession(sessionKey: string): void;
  openSession(session: SessionSearchResult): void;
  openMatch(session: SessionSearchResult, hit: SessionMatchHit): void;
  renameSession(session: SessionSearchResult): void;
  openContextMenu(event: ReactMouseEvent, session: SessionSearchResult): void;
  goToPage(page: number): void;
  loadMore?(): void;
  startBulkSelection?(): void;
  toggleBulkSession(sessionKey: string): void;
  selectBulkSessions(sessionKeys: string[]): void;
  toggleLoadedSelection(): void;
  exitBulkSelection(): void;
  selectAllMatching(): void;
  deleteSelected(): void;
  openDateCleanup(): void;
  openOrphanCleanup(): void;
}

function readStoredGroupMode(): GroupMode {
  try {
    const raw = window.localStorage.getItem(GROUP_MODE_STORAGE_KEY);
    if (raw === "project" || raw === "time" || raw === "source" || raw === "flat") return raw;
  } catch {
    // Default to project grouping when storage is unavailable.
  }
  return "project";
}

function dateInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function SessionsPage({
  model,
  actions,
  detailPane = null,
  sidebarCollapsed = false,
  onToggleSidebar,
}: {
  model: SessionsPageModel;
  actions: SessionsPageActions;
  detailPane?: ReactNode;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
}): ReactElement {
  const [groupMode, setGroupModeState] = useState<GroupMode>(readStoredGroupMode);
  const [projectSearchOpen, setProjectSearchOpen] = useState(false);
  const [projectFilterText, setProjectFilterText] = useState("");
  const [customStartDate, setCustomStartDate] = useState("");
  const [customEndDate, setCustomEndDate] = useState("");
  const { dayStart, dayEndExclusive } = model.customDateRange ?? {};
  const l = (en: string, zh: string): string => model.language === "zh" ? zh : en;

  const setGroupMode = useCallback((next: GroupMode) => {
    setGroupModeState(next);
    try {
      window.localStorage.setItem(GROUP_MODE_STORAGE_KEY, next);
    } catch {
      // Optional UI preference persistence.
    }
  }, []);

  useEffect(() => {
    setCustomStartDate(dayStart === undefined ? "" : dateInputValue(dayStart));
    setCustomEndDate(dayEndExclusive === undefined || dayStart === undefined
      ? ""
      : dateInputValue(Math.max(dayStart, dayEndExclusive - 1)));
  }, [dayStart, dayEndExclusive]);

  const environments = useMemo<SessionEnvironment[]>(() => {
    if (model.environments?.length) return model.environments;
    return model.sidebarTree
      .map((group) => group.environment)
      .filter((env): env is SessionEnvironment => env !== null);
  }, [model.environments, model.sidebarTree]);

  const hasSidebarProjects = useMemo(
    () => model.sidebarTree.some((group) => group.projects.length > 0),
    [model.sidebarTree],
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (model.modelUsage) count++;
    if (model.environmentId !== "all") count++;
    if (model.projectPath) count++;
    if (model.tag) count++;
    if (model.source !== "all") count++;
    if (model.visibility && model.visibility !== "default") count++;
    if (model.liveStatus !== "all") count++;
    if (model.customDateRange || model.dateRange !== "all") count++;
    if (model.origin !== "ordinary" && model.origin !== "all") count++;
    return count;
  }, [
    model.customDateRange,
    model.dateRange,
    model.environmentId,
    model.liveStatus,
    model.modelUsage,
    model.origin,
    model.projectPath,
    model.source,
    model.tag,
    model.visibility,
  ]);

  const hasFilters = activeFilterCount > 0;

  const clearFilters = useCallback((): void => {
    actions.selectAllSessions();
    actions.setSource("all");
    actions.setVisibility?.("default");
    actions.setLiveStatus("all");
    actions.setInvocationSurface("all");
    actions.setOrigin("ordinary");
    actions.setDateRange("all");
    if (model.customDateRange) actions.clearCustomDateRange();
  }, [actions, model.customDateRange]);

  const applySavedSearch = useCallback((saved: SavedSearch): void => {
    if (saved.options.query !== undefined) actions.search(saved.options.query);
    actions.setSource(saved.options.source ?? "all");
    actions.setVisibility?.(saved.options.visibility ?? "default");
    actions.setOrigin(saved.options.origin ?? "ordinary");
    actions.setInvocationSurface(saved.options.invocationSurface ?? "all");
    actions.setTag(saved.options.tag);
    if (Number.isFinite(saved.options.dateFrom) && Number.isFinite(saved.options.dateTo)) {
      actions.setCustomDateRange({
        dayStart: saved.options.dateFrom as number,
        dayEndExclusive: (saved.options.dateTo as number) + 1,
      });
    } else {
      actions.setDateRange("all");
      if (model.customDateRange) actions.clearCustomDateRange();
    }
    if (typeof window.sessionSearch?.touchSavedSearch === "function") {
      void window.sessionSearch.touchSavedSearch(saved.id).catch(() => undefined);
    }
  }, [actions, model.customDateRange]);

  const liveStateFor = useCallback(
    (session: SessionSearchResult) => getLiveSessionState(
      session,
      model.liveSessionKeys,
      model.liveDetectionFailed,
    ),
    [model.liveSessionKeys, model.liveDetectionFailed],
  );

  const listRef = useRef<HTMLDivElement>(null);
  const { toggleBulkSession, selectBulkSessions } = actions;
  const toggleBulkRow = useCallback((sessionKey: string, range: boolean): void => {
    // A Set keeps insertion order, so its last entry is the Session ticked most recently.
    const anchor = range ? [...model.bulkSelectedKeys].at(-1) : undefined;
    // Grouping, folding and per-folder loading decide what is shown, so the range follows the rendered rows.
    const shown = [...(listRef.current?.querySelectorAll<HTMLElement>(".session-row") ?? [])]
      .map((row) => row.dataset.sessionKey ?? "");
    const from = anchor === undefined ? -1 : shown.indexOf(anchor);
    if (from < 0) {
      toggleBulkSession(sessionKey);
      return;
    }
    const to = shown.indexOf(sessionKey);
    selectBulkSessions(shown.slice(Math.min(from, to), Math.max(from, to) + 1));
  }, [model.bulkSelectedKeys, selectBulkSessions, toggleBulkSession]);

  const showProjectFolderTree = groupMode === "project"
    && hasSidebarProjects
    && !model.query.trim()
    && !model.projectPath
    && (!model.visibility || model.visibility === "default");

  const canLoadMore = Boolean(
    !showProjectFolderTree
    && (model.hasMore ?? model.currentPage < model.totalPages),
  );

  const triggerLoadMore = useCallback(() => {
    if (actions.loadMore) {
      actions.loadMore();
    } else if (model.currentPage < model.totalPages) {
      actions.goToPage(model.currentPage + 1);
    }
  }, [actions, model.currentPage, model.totalPages]);

  const handleListScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    if (!canLoadMore || model.loadingMore) return;
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 140) {
      triggerLoadMore();
    }
  }, [canLoadMore, model.loadingMore, triggerLoadMore]);

  const sectionExpanded = model.sidebarSections.projects ?? true;
  const sectionTitle = groupMode === "project"
    ? l("Projects", "项目")
    : groupMode === "time"
      ? l("Timeline", "时间线")
      : groupMode === "source"
        ? l("Agents", "Agent")
        : l("Sessions", "会话");

  const activeSourceOption = model.source !== "all"
    ? model.sourceFilters.find((item) => item.value === model.source)
    : undefined;

  const catalogSignature = useMemo(
    () => `${model.indexStatus?.lastIndexedAt ?? 0}:${model.sessionTotalCount}:${model.sessions.map((s) => `${s.sessionKey}:${s.displayTitle}:${s.tags.join(",")}`).join("|")}`,
    [model.indexStatus?.lastIndexedAt, model.sessionTotalCount, model.sessions],
  );

  return (
    <div className="sessions-page" data-page="sessions">
      <ResizableSplit
        className="sessions-layout"
        storageKey="agent-recall-sessions-pane"
        initialWidth={304}
        minWidth={248}
        maxWidth={520}
        minContentWidth={420}
        collapsed={sidebarCollapsed}
        onToggleCollapse={onToggleSidebar}
        expandLabel={l("Show session list (⌘B)", "展开会话列表 (⌘B)")}
        label={l("Resize session sidebar", "调整会话侧栏宽度")}
      >
        <aside className="sessions-sidebar">
          <div className="sessions-sidebar-top">
            <SearchBox
              platform={window.sessionSearch.platform}
              ref={model.searchRef}
              placeholder={model.searchPlaceholder}
              recentLabel={l("Recent searches", "最近搜索")}
              clearRecentLabel={l("Clear", "清空")}
              deleteRecentLabel={l("Delete recent search", "删除最近搜索")}
              submittedValue={model.query}
              onSearch={actions.search}
            />
            <div className="sessions-top-tools">
              <button
                type="button"
                className={`sessions-tool-btn ${model.aiAssistantOpen ? "is-active" : ""}`}
                onClick={actions.openAiAssistant}
                title={l("AI session finder", "AI 找会话")}
                aria-label={l("AI session finder", "AI 找会话")}
              >
                <Sparkles size={14} />
              </button>
              <button
                type="button"
                className={`sessions-tool-btn ${model.indexStatus?.running ? "is-running" : ""}`}
                onClick={actions.refresh}
                disabled={model.indexStatus?.running}
                title={model.indexStatus?.lastIndexedAt
                  ? `${l("Update index", "更新索引")} · ${formatRelativeTime(model.indexStatus.lastIndexedAt, model.language)}`
                  : l("Update index", "更新索引")}
                aria-label={model.indexStatus?.running
                  ? l("Updating index", "正在更新索引")
                  : l("Update index", "更新索引")}
              >
                <RefreshCw size={14} />
              </button>
            </div>
          </div>

          <div className="sessions-section-bar">
            <button
              type="button"
              className="sessions-section-heading"
              aria-expanded={sectionExpanded}
              onClick={() => actions.toggleSidebarSection("projects")}
            >
              <span>{sectionTitle}</span>
              {sectionExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {model.sessionTotalCount > 0 ? (
                <em className="sessions-total-count">{model.sessionTotalCount}</em>
              ) : null}
            </button>

            <div className="sessions-section-tools">
              {onToggleSidebar ? (
                <button
                  type="button"
                  className="sessions-mini-trigger"
                  aria-label={l("Hide session list (⌘B)", "收起会话列表 (⌘B)")}
                  title={l("Hide session list (⌘B)", "收起会话列表 (⌘B)")}
                  onClick={onToggleSidebar}
                >
                  <PanelLeftClose size={14} />
                </button>
              ) : null}
              {showProjectFolderTree ? (
                <button
                  type="button"
                  className={`sessions-mini-trigger ${projectSearchOpen || projectFilterText ? "is-active" : ""}`}
                  aria-label={l("Filter projects", "筛选项目")}
                  title={l("Filter projects", "筛选项目")}
                  aria-expanded={projectSearchOpen}
                  onClick={() => {
                    setProjectSearchOpen((open) => {
                      if (open) setProjectFilterText("");
                      return !open;
                    });
                  }}
                >
                  <FolderSearch size={14} />
                </button>
              ) : null}

              <SessionsViewPopover
                language={model.language}
                groupMode={groupMode}
                onGroupModeChange={setGroupMode}
                sortBy={model.sortBy}
                onSortByChange={actions.setSortBy}
                source={model.source}
                sourceFilters={model.sourceFilters}
                onSourceChange={actions.setSource}
                visibility={model.visibility}
                onVisibilityChange={actions.setVisibility}
                liveStatus={model.liveStatus}
                onLiveStatusChange={actions.setLiveStatus}
                dateRange={model.dateRange}
                onDateRangeChange={actions.setDateRange}
                customDateRange={model.customDateRange}
                onCustomDateRangeChange={actions.setCustomDateRange}
                onClearCustomDateRange={actions.clearCustomDateRange}
                customStartDate={customStartDate}
                customEndDate={customEndDate}
                onCustomStartDateChange={setCustomStartDate}
                onCustomEndDateChange={setCustomEndDate}
                environments={environments}
                environmentId={model.environmentId}
                onSelectEnvironment={actions.selectEnvironment}
                onSelectAllEnvironments={actions.selectAllSessions}
                tags={model.tags}
                tag={model.tag}
                onTagChange={actions.setTag}
                onDeleteTag={actions.deleteTag}
                origin={model.origin}
                originCounts={model.originCounts}
                invocationSurface={model.invocationSurface}
                invocationSurfaceCounts={model.invocationSurfaceCounts}
                onOriginChange={actions.setOrigin}
                onInvocationSurfaceChange={actions.setInvocationSurface}
                query={model.query}
                activeFilterCount={activeFilterCount}
                hasFilters={hasFilters}
                onClearFilters={clearFilters}
                bulkSelectionActive={model.bulkSelectionActive}
                onToggleBulkMode={() => {
                  if (model.bulkSelectionActive) actions.exitBulkSelection();
                  else if (actions.startBulkSelection) actions.startBulkSelection();
                }}
                onOpenRemoteSessions={actions.openRemoteSessions}
                onOpenDateCleanup={actions.openDateCleanup}
                onOpenOrphanCleanup={actions.openOrphanCleanup}
                onApplySavedSearch={applySavedSearch}
              />
            </div>
          </div>

          {showProjectFolderTree && projectSearchOpen ? (
            <div className="sessions-project-filter">
              <input
                type="text"
                value={projectFilterText}
                onChange={(event) => setProjectFilterText(event.currentTarget.value)}
                placeholder={l("Filter project folders…", "输入项目名称快速过滤…")}
                aria-label={l("Project name filter", "项目名称过滤")}
                autoFocus
              />
              {projectFilterText ? (
                <button
                  type="button"
                  onClick={() => setProjectFilterText("")}
                  aria-label={l("Clear project filter", "清空项目过滤")}
                >
                  <X size={12} />
                </button>
              ) : null}
            </div>
          ) : null}

          {hasFilters ? (
            <div className="sessions-active-chips" aria-label={l("Active filters", "当前生效筛选")}>
              {model.activeScopeFilters.map((filter) => (
                <button
                  key={filter.key}
                  type="button"
                  className="sessions-filter-chip"
                  onClick={filter.onClear}
                  title={filter.title}
                >
                  {filter.prefix ? <span className="scope-filter-prefix">{filter.prefix}</span> : null}
                  <span>{filter.label}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ))}
              {activeSourceOption ? (
                <button
                  type="button"
                  className="sessions-filter-chip"
                  onClick={() => actions.setSource("all")}
                >
                  <span>{sourceFilterLabel(activeSourceOption, model.language)}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : null}
              {model.visibility && model.visibility !== "default" ? (
                <button
                  type="button"
                  className="sessions-filter-chip"
                  onClick={() => actions.setVisibility?.("default")}
                >
                  <span>{model.visibility === "favorites" ? l("Favorites", "收藏") : l("Hidden", "已隐藏")}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : null}
              {model.liveStatus !== "all" ? (
                <button
                  type="button"
                  className="sessions-filter-chip"
                  onClick={() => actions.setLiveStatus("all")}
                >
                  <span>{liveStatusFilterLabel(model.liveStatus, model.language)}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : null}
              {model.customDateRange ? (
                <button
                  type="button"
                  className="sessions-filter-chip"
                  onClick={actions.clearCustomDateRange}
                  aria-label={l("Clear exact date filter", "清除精确日期筛选")}
                >
                  <span>{exactDateRangeLabel(model.customDateRange, model.language)}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : model.dateRange !== "all" ? (
                <button
                  type="button"
                  className="sessions-filter-chip"
                  onClick={() => actions.setDateRange("all")}
                >
                  <span>{dateRangeShortLabel(model.dateRange, model.language)}</span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : null}
              {model.origin === "agentrecall" || model.origin === "automatic" ? (
                <button
                  type="button"
                  className="sessions-filter-chip"
                  onClick={() => {
                    actions.setInvocationSurface("all");
                    actions.setOrigin("ordinary");
                  }}
                >
                  <span>
                    {model.origin === "agentrecall"
                      ? l("AgentRecall calls", "AgentRecall 调用")
                      : l("Automated only", "仅自动任务")}
                  </span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : null}
              <button
                type="button"
                className="sessions-chips-clear"
                aria-label={l("Clear filters", "清除筛选")}
                onClick={clearFilters}
              >
                {l("Clear", "清空")}
              </button>
            </div>
          ) : null}

          {model.bulkSelectionActive ? (
            <div className="sessions-bulk-bar">
              <label className="sessions-bulk-check">
                {!showProjectFolderTree ? (
                  <input
                    type="checkbox"
                    checked={model.sessions.length > 0 && model.sessions.every((session) => model.bulkSelectedKeys.has(session.sessionKey))}
                    onChange={actions.toggleLoadedSelection}
                    aria-label={l("Select loaded sessions", "选择已加载会话")}
                  />
                ) : null}
                <span>{l(`${model.bulkSelectedKeys.size} selected`, `已选 ${model.bulkSelectedKeys.size} 个`)}</span>
              </label>
              <div className="sessions-bulk-actions">
                {model.sessionTotalCount > 0 && model.bulkSelectedKeys.size < model.sessionTotalCount ? (
                  <button type="button" onClick={actions.selectAllMatching}>
                    {l(`All ${model.sessionTotalCount}`, `全部 ${model.sessionTotalCount}`)}
                  </button>
                ) : null}
                {model.bulkSelectedKeys.size > 0 ? (
                  <button type="button" className="bulk-delete-button" onClick={actions.deleteSelected}>
                    <Trash2 size={12} />
                    <span>{l("Delete", "删除")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={actions.exitBulkSelection}
                  title={l("Exit multi-select", "退出多选")}
                  aria-label={l("Exit multi-select", "退出多选")}
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          ) : null}

          <div
            ref={listRef}
            className="sessions-sidebar-body"
            onScroll={handleListScroll}
            hidden={!sectionExpanded}
          >
            {showProjectFolderTree ? (
              <ProjectFolderTree
                groups={model.sidebarTree}
                environmentFilter={model.environmentId}
                projectFilterText={projectFilterText}
                expandedProjects={model.expandedTreeProjects}
                onToggleProject={actions.toggleProject}
                onScopeProject={actions.selectProject}
                onToggleProjectTag={actions.toggleProjectTag}
                onDeleteTag={actions.deleteTag}
                activeTag={model.tag}
                modelUsage={model.modelUsage}
                seedSessions={model.sessions}
                selectedKey={model.selectedKey}
                selectedSession={model.selected}
                source={model.source}
                visibility={model.visibility}
                origin={model.origin}
                invocationSurface={model.invocationSurface}
                dateRange={model.dateRange}
                customDateRange={model.customDateRange}
                sortBy={model.sortBy}
                liveStatus={model.liveStatus}
                liveSessionKeys={model.liveSessionKeys}
                liveDetectionFailed={model.liveDetectionFailed}
                liveStateFor={liveStateFor}
                refreshToken={catalogSignature}
                language={model.language}
                onSelectSession={actions.selectSession}
                onOpenSession={actions.openSession}
                onOpenMatch={actions.openMatch}
                onRenameSession={actions.renameSession}
                onContextMenu={actions.openContextMenu}
                contextMenuKey={model.contextMenuKey}
                bulkSelectionActive={model.bulkSelectionActive}
                bulkSelectedKeys={model.bulkSelectedKeys}
                onToggleBulk={toggleBulkRow}
              />
            ) : (
              <>
                {model.active && model.query.trim() && !model.bulkSelectionActive ? (
                  <SimilarSessions model={model} openMatch={actions.openMatch} />
                ) : null}
                <GroupedResults
                  sessions={model.sessions}
                  groupMode={groupMode}
                  sortBy={model.sortBy}
                  selectedKey={model.selectedKey}
                  liveStateFor={liveStateFor}
                  language={model.language}
                  onOpenMatch={actions.openMatch}
                  onSelect={actions.selectSession}
                  onOpen={actions.openSession}
                  onRename={actions.renameSession}
                  onContextMenu={actions.openContextMenu}
                contextMenuKey={model.contextMenuKey}
                  bulkSelectionActive={model.bulkSelectionActive}
                  bulkSelectedKeys={model.bulkSelectedKeys}
                  onToggleBulk={toggleBulkRow}
                />
                {model.sessions.length === 0 ? (
                  <div className="empty">{l("No sessions found.", "没有找到会话。")}</div>
                ) : null}
                {canLoadMore ? (
                  <button
                    type="button"
                    className="sessions-load-more"
                    disabled={model.loadingMore}
                    onClick={triggerLoadMore}
                  >
                    {model.loadingMore
                      ? l("Loading more…", "正在加载更多…")
                      : l(
                          `Load more sessions (${model.sessions.length} / ${model.sessionTotalCount})`,
                          `加载更多会话 (${model.sessions.length} / ${model.sessionTotalCount})`,
                        )}
                  </button>
                ) : null}
              </>
            )}
          </div>
        </aside>

        <section className="sessions-stage">
          {detailPane ?? (
            <div className="sessions-stage-empty">
              <div className="sessions-stage-card">
                <div className="sessions-stage-icon">
                  <MessageSquareText size={22} />
                </div>
                <h3>{l("Select a session to inspect", "选择一个会话查看完整轮次")}</h3>
                <p>
                  {l(
                    "Browse turn-by-turn prompts, tool trajectories, and model context usage, or resume any session directly in your terminal.",
                    "按轮次浏览提示词、工具调用轨迹与模型上下文账单，或一键在终端与 IDE 中继续任意会话。",
                  )}
                </p>
                <div className="sessions-stage-actions">
                  {model.sessions[0] ? (
                    <button
                      type="button"
                      className="sessions-stage-btn is-primary"
                      onClick={() => {
                        const first = model.sessions[0];
                        if (!first) return;
                        actions.selectSession(first.sessionKey);
                        actions.openSession(first);
                      }}
                    >
                      <span>{l("Open latest session", "打开最近会话")}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="sessions-stage-btn"
                    onClick={actions.openAiAssistant}
                  >
                    <Sparkles size={14} />
                    <span>{l("AI session finder", "AI 找会话")}</span>
                  </button>
                  <button
                    type="button"
                    className="sessions-stage-btn"
                    onClick={actions.openRemoteSessions}
                  >
                    <Cloud size={14} />
                    <span>{l("Remote sessions", "远程会话")}</span>
                  </button>
                </div>
                <div className="sessions-stage-shortcuts">
                  <span><kbd>⌘F</kbd> {l("Search", "全文搜索")}</span>
                  <span><kbd>⌘K</kbd> {l("Commands", "命令面板")}</span>
                  <span><kbd>↑↓</kbd> {l("Navigate", "上下切换")}</span>
                </div>
              </div>
            </div>
          )}
        </section>
      </ResizableSplit>
    </div>
  );
}

function exactDateRangeLabel(
  range: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive">,
  language: LanguageMode,
): string {
  const start = new Date(range.dayStart);
  const end = new Date(Math.max(range.dayStart, range.dayEndExclusive - 1));
  const locale = language === "zh" ? "zh-CN" : "en-US";
  const sameDay = start.getFullYear() === end.getFullYear()
    && start.getMonth() === end.getMonth()
    && start.getDate() === end.getDate();
  const formatter = new Intl.DateTimeFormat(locale, {
    ...(start.getFullYear() === end.getFullYear() ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
  });
  return sameDay ? formatter.format(start) : `${formatter.format(start)} – ${formatter.format(end)}`;
}
