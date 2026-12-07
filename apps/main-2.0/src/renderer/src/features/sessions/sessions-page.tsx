import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from "react";
import {
  ArrowRightLeft,
  Bookmark,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Cloud,
  EyeOff,
  Folder,
  GitBranch,
  Laptop,
  Layers,
  PanelLeft,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Sparkles,
  Star,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import type { IndexStatus } from "../../../../core/indexer";
import { formatRelativeTime } from "../../../../core/format-session";
import type {
  ProjectSummary,
  SearchOptions,
  SessionDailyTokenUsage,
  SessionEnvironment,
  SessionMatchHit,
  SessionSearchResult,
  SessionSortBy,
} from "../../../../core/types";
import type { SavedSearch } from "../../../../core/storage/types";
import { AGENT_RECALL_INVOCATION_SURFACES } from "../../../../shared/runtime-invocation";
import { customDateRangeFromInputs, NATURAL_DATE_PRESETS, naturalDateRange } from "./date-presets";
import {
  DATE_RANGE_OPTIONS,
  dateRangeLabel,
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
import { environmentTarget } from "../environments/environment-display";
import { SearchBox } from "../search/search-box";
import { GroupedResults } from "../search/grouped-results";
import type { GroupMode } from "../search/group-logic";
import { MenuButton } from "../../ui/menu";
import { QueryBuilder } from "../search/query-builder";
import {
  countActiveFilters,
  toSearchOptionsPatch,
  type QueryBuilderState,
} from "../search/query-builder-types";
import { SavedSearchesPanel } from "../search/saved-searches-panel";
import {
  displayTagName,
  isBranchTag,
  liveStatusFilterLabel,
  projectSortTimestamp,
  sourceFilterLabel,
} from "../../session-ui";

const LIVE_STATUS_FILTERS: LiveStatusFilter[] = ["all", "open", "closed"];
const SIDEBAR_PROJECT_PAGE_SIZE = 30;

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
  language: LanguageMode;
  indexStatus: IndexStatus | null;
  sessionTotalCount: number;
  sidebarSections: SidebarSectionsState;
  environmentId: string | "all";
  projectPath?: string;
  projectEnvironmentId?: string;
  tag?: string;
  tags: string[];
  sidebarTree: SessionSidebarGroup[];
  collapsedProjectGroups: ReadonlySet<string>;
  expandedTreeProjects: ReadonlySet<string>;
  source: SearchOptions["source"];
  origin: NonNullable<SearchOptions["origin"]>;
  originCounts: { ordinary: number; agentRecall: number; all: number };
  invocationSurface: NonNullable<SearchOptions["invocationSurface"]>;
  invocationSurfaceCounts: Record<NonNullable<SearchOptions["invocationSurface"]>, number>;
  sourceFilters: Array<{ label: string; value: SearchOptions["source"] }>;
  visibility: "default" | "favorites" | "hidden";
  searchRef: RefObject<HTMLInputElement | null>;
  searchPlaceholder: string;
  query: string;
  activeScopeFilters: SessionScopeFilter[];
  liveStatus: LiveStatusFilter;
  customDateRange: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> | null;
  dateRange: DateRangeFilter;
  sortBy: SessionSortBy;
  aiAssistantOpen: boolean;
  remoteSessionsOpen: boolean;
  selected: SessionSearchResult | null;
  sessions: SessionSearchResult[];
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
  setOrigin(origin: NonNullable<SearchOptions["origin"]>): void;
  setInvocationSurface(surface: NonNullable<SearchOptions["invocationSurface"]>): void;
  setTag(tag: string | undefined): void;
  setVisibility(visibility: SessionsPageModel["visibility"]): void;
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
  toggleFavorite(session: SessionSearchResult): void;
  openContextMenu(event: ReactMouseEvent, session: SessionSearchResult): void;
  goToPage(page: number): void;
  toggleBulkSession(sessionKey: string): void;
  toggleLoadedSelection(): void;
  exitBulkSelection(): void;
  selectAllMatching(): void;
  deleteSelected(): void;
  openDateCleanup(): void;
  openOrphanCleanup(): void;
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
}: {
  model: SessionsPageModel;
  actions: SessionsPageActions;
  detailPane?: ReactNode;
}): ReactElement {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [splitSidebarOpen, setSplitSidebarOpen] = useState(false);
  const [hoveredScopeFilter, setHoveredScopeFilter] = useState<string | null>(null);
  const [queryBuilderOpen, setQueryBuilderOpen] = useState(false);
  const [savedSearchesOpen, setSavedSearchesOpen] = useState(false);
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>([]);
  const [groupMode, setGroupMode] = useState<GroupMode>("time");
  const [invocationMenuOpen, setInvocationMenuOpen] = useState(false);
  const invocationMenuRef = useRef<HTMLDivElement>(null);
  const [dateMenuOpen, setDateMenuOpen] = useState(false);
  const dateMenuRef = useRef<HTMLDivElement>(null);
  const [customStartDate, setCustomStartDate] = useState("");
  const [customEndDate, setCustomEndDate] = useState("");
  const { dayStart, dayEndExclusive } = model.customDateRange ?? {};
  const l = (en: string, zh: string): string => model.language === "zh" ? zh : en;
  const queryBuilderState = useMemo<QueryBuilderState>(() => ({
    source: model.source === "all" ? undefined : model.source,
    tag: model.tag,
    visibility: model.visibility,
    dateRange: model.customDateRange ? "all" : model.dateRange,
  }), [model.customDateRange, model.dateRange, model.source, model.tag, model.visibility]);
  const activeFilterCount = countActiveFilters(queryBuilderState);

  const loadSavedSearches = useCallback(async (): Promise<void> => {
    try {
      setSavedSearches(await window.sessionSearch.listSavedSearches());
    } catch {
      setSavedSearches([]);
    }
  }, []);

  useEffect(() => {
    if (savedSearchesOpen) void loadSavedSearches();
  }, [loadSavedSearches, savedSearchesOpen]);

  useEffect(() => {
    if (!invocationMenuOpen) return;
    const closeOnPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !invocationMenuRef.current?.contains(event.target)) {
        setInvocationMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setInvocationMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOnPointerDown);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [invocationMenuOpen]);

  useEffect(() => {
    if (!dateMenuOpen) return;
    const closeOnPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !dateMenuRef.current?.contains(event.target)) {
        setDateMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDateMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOnPointerDown);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [dateMenuOpen]);

  useEffect(() => {
    setCustomStartDate(dayStart === undefined ? "" : dateInputValue(dayStart));
    setCustomEndDate(dayEndExclusive === undefined || dayStart === undefined
      ? ""
      : dateInputValue(Math.max(dayStart, dayEndExclusive - 1)));
  }, [dayStart, dayEndExclusive]);

  useEffect(() => {
    if (model.origin !== "agentrecall") setInvocationMenuOpen(false);
  }, [model.origin]);

  function applyQueryBuilder(state: QueryBuilderState): void {
    actions.setSource(state.source ?? "all");
    actions.setTag(state.tag);
    actions.setVisibility(state.visibility);
    actions.setDateRange(state.dateRange);
    setQueryBuilderOpen(false);
  }

  function saveCurrentSearch(name: string, state: QueryBuilderState): void {
    void window.sessionSearch
      .createSavedSearch(name, {
        query: model.query,
        origin: model.origin,
        invocationSurface: model.invocationSurface,
        ...toSearchOptionsPatch(state),
      })
      .then(loadSavedSearches)
      .catch(() => undefined);
  }

  function applySavedSearch(saved: SavedSearch): void {
    if (saved.options.query !== undefined) actions.search(saved.options.query);
    actions.setSource(saved.options.source ?? "all");
    actions.setOrigin(saved.options.origin ?? "ordinary");
    actions.setInvocationSurface(saved.options.invocationSurface ?? "all");
    actions.setTag(saved.options.tag);
    actions.setVisibility(saved.options.visibility ?? "default");
    if (Number.isFinite(saved.options.dateFrom) && Number.isFinite(saved.options.dateTo)) {
      actions.setCustomDateRange({
        dayStart: saved.options.dateFrom as number,
        dayEndExclusive: (saved.options.dateTo as number) + 1,
      });
    } else {
      actions.setDateRange("all");
    }
    void window.sessionSearch.touchSavedSearch(saved.id).catch(() => undefined);
    setSavedSearchesOpen(false);
  }

  function deleteSavedSearch(id: number): void {
    void window.sessionSearch.deleteSavedSearch(id).then(loadSavedSearches).catch(() => undefined);
  }

  const groupItems: Array<[GroupMode, string]> = [
    ["time", l("By date", "按日期")],
    ["project", l("By project", "按项目")],
    ["source", l("By agent", "按 Agent")],
    ["flat", l("No groups", "不分组")],
  ];
  const hasFilters = model.environmentId !== "all" || Boolean(model.projectPath || model.tag || model.customDateRange)
    || model.source !== "all" || model.liveStatus !== "all" || model.visibility !== "default"
    || model.origin !== "ordinary" || model.dateRange !== "all";

  function clearFilters(): void {
    actions.selectAllSessions();
    actions.setSource("all");
    actions.setLiveStatus("all");
    actions.setVisibility("default");
    actions.setInvocationSurface("all");
    actions.setOrigin("ordinary");
    actions.setDateRange("all");
    if (model.customDateRange) actions.clearCustomDateRange();
  }

  const liveStateFor = useCallback(
    (session: SessionSearchResult) => getLiveSessionState(
      session,
      model.liveSessionKeys,
      model.liveDetectionFailed,
    ),
    [model.liveSessionKeys, model.liveDetectionFailed],
  );

  function renderSessionResults(sessions: SessionSearchResult[]): ReactElement {
    return <GroupedResults
      sessions={sessions}
      groupMode={groupMode}
      sortBy={model.sortBy}
      selectedKey={model.selected?.sessionKey ?? null}
      liveStateFor={liveStateFor}
      language={model.language}
      onOpenMatch={actions.openMatch}
      onSelect={actions.selectSession}
      onOpen={actions.openSession}
      onRename={actions.renameSession}
      onFavorite={actions.toggleFavorite}
      onContextMenu={actions.openContextMenu}
      bulkSelectionActive={model.bulkSelectionActive}
      bulkSelectedKeys={model.bulkSelectedKeys}
      onToggleBulk={actions.toggleBulkSession}
    />;
  }

  const isSplitView = Boolean(detailPane);
  const effectiveSidebarOpen = isSplitView ? splitSidebarOpen : sidebarOpen;
  const toggleScopeSidebar = () => {
    if (isSplitView) setSplitSidebarOpen((open) => !open);
    else setSidebarOpen((open) => !open);
  };

  const listColumn = (
      <section className={`content ${isSplitView ? "is-split-list" : ""}`.trim()}>
        <header className="toolbar">
          <div className="toolbar-primary">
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
            <div className="toolbar-discovery" role="group" aria-label={l("Search tools", "搜索工具")}>
              <button
                className={`icon-button toolbar-icon-button ${queryBuilderOpen ? "active" : ""}`}
                onClick={() => {
                  setSavedSearchesOpen(false);
                  setQueryBuilderOpen((value) => !value);
                }}
                title={l("Advanced search", "高级搜索")}
                aria-label={l("Advanced search", "高级搜索")}
              >
                <SlidersHorizontal size={15} />
                {activeFilterCount > 0
                  ? <span className="toolbar-badge">{activeFilterCount}</span>
                  : null}
              </button>
              <button
                className={`icon-button toolbar-icon-button ${savedSearchesOpen ? "active" : ""}`}
                onClick={() => {
                  setQueryBuilderOpen(false);
                  setSavedSearchesOpen((value) => !value);
                }}
                title={l("Saved searches", "保存的搜索")}
                aria-label={l("Saved searches", "保存的搜索")}
              >
                <Bookmark size={15} />
              </button>
              <MenuButton
                className={`icon-button toolbar-icon-button ${groupMode !== "flat" ? "active" : ""}`}
                label={l("Group results", "分组展示")}
                icon={<Layers size={15} />}
                items={groupItems.map(([mode, label]) => ({ key: mode, label, checked: groupMode === mode, onSelect: () => setGroupMode(mode) }))}
              />
              {model.tags.length > 0 ? (
                <MenuButton
                  label={l("Tags", "标签")}
                  icon={<Tag size={15} />}
                  className="icon-button toolbar-icon-button"
                  items={[
                    { key: "all", label: l("All tags", "全部标签"), checked: !model.tag, onSelect: () => actions.setTag(undefined) },
                    ...model.tags.map((tag) => ({ key: `tag:${tag}`, label: displayTagName(tag), checked: model.tag === tag, onSelect: () => actions.setTag(tag) })),
                    ...(model.tag ? [{ key: "delete", label: l("Delete selected tag", "删除当前标签"), danger: true, onSelect: () => { if (model.tag) actions.deleteTag(model.tag); } }] : []),
                  ]}
                />
              ) : null}
              {hasFilters ? (
                <button type="button" className="icon-button toolbar-icon-button" title={l("Clear filters", "清除筛选")} aria-label={l("Clear filters", "清除筛选")} onClick={clearFilters}><X size={15} /></button>
              ) : null}
            </div>
          </div>
          <div className="toolbar-secondary">
            <div className="toolbar-filters">
            {model.activeScopeFilters.length ? (
              <div
                className="scope-filter"
                data-count={model.activeScopeFilters.length}
                aria-label={l("Active search scope", "当前搜索范围")}
              >
                {model.activeScopeFilters.map((filter) => (
                  <button
                    key={filter.key}
                    className="scope-filter-chip"
                    onClick={filter.onClear}
                    title={filter.title}
                    onMouseEnter={() => setHoveredScopeFilter(filter.key)}
                    onMouseLeave={() => setHoveredScopeFilter((current) =>
                      current === filter.key ? null : current)}
                    aria-describedby={hoveredScopeFilter === filter.key
                      ? "scope-filter-tooltip"
                      : undefined}
                  >
                    <span className="scope-filter-label">
                      {filter.prefix
                        ? <span className="scope-filter-prefix">{filter.prefix}</span>
                        : null}
                      <span>{filter.label}</span>
                    </span>
                    <span className="scope-filter-clear" aria-hidden="true">×</span>
                    {hoveredScopeFilter === filter.key ? (
                      <span
                        id="scope-filter-tooltip"
                        className="scope-filter-tooltip"
                        role="tooltip"
                      >
                        {filter.title}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="live-filter" role="group" aria-label="Live session status">
              {LIVE_STATUS_FILTERS.map((status) => (
                <button
                  key={status}
                  className={model.liveStatus === status ? "active" : ""}
                  onClick={() => actions.setLiveStatus(status)}
                >
                  {liveStatusFilterLabel(status, model.language)}
                </button>
              ))}
            </div>
            <div
              className="date-filter"
              role="group"
              aria-label={l("Session time range", "会话时间范围")}
            >
              <span className="date-filter-menu-anchor" ref={dateMenuRef}>
                <button
                  type="button"
                  className={`date-filter-menu-trigger ${model.customDateRange ? "active" : ""} ${dateMenuOpen ? "is-open" : ""}`}
                  aria-label={l("Custom date range", "自定义日期")}
                  aria-expanded={dateMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setDateMenuOpen((open) => !open)}
                >
                  <CalendarDays size={14} aria-hidden="true" />
                </button>
                {dateMenuOpen ? (
                  <div className="date-filter-menu">
                    <div role="menu" aria-label={l("Custom date range", "自定义日期")}>
                      {NATURAL_DATE_PRESETS.map((preset) => (
                        <button
                          type="button"
                          role="menuitem"
                          key={preset.value}
                          onClick={() => {
                            actions.setCustomDateRange(naturalDateRange(preset.value));
                            setDateMenuOpen(false);
                          }}
                        >
                          {model.language === "zh" ? preset.label.zh : preset.label.en}
                        </button>
                      ))}
                    </div>
                    <div className="date-filter-menu-custom">
                      <input
                        type="date"
                        aria-label={l("Start date", "开始日期")}
                        value={customStartDate}
                        onChange={(event) => setCustomStartDate(event.target.value)}
                      />
                      <span aria-hidden="true">–</span>
                      <input
                        type="date"
                        aria-label={l("End date", "结束日期")}
                        value={customEndDate}
                        onChange={(event) => setCustomEndDate(event.target.value)}
                      />
                      <button
                        type="button"
                        aria-label={l("Apply date range", "应用日期范围")}
                        disabled={!customStartDate}
                        onClick={() => {
                          const range = customDateRangeFromInputs(customStartDate, customEndDate);
                          if (!range) return;
                          actions.setCustomDateRange(range);
                          setDateMenuOpen(false);
                        }}
                      >
                        {l("Apply", "应用")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </span>
              {model.customDateRange ? (
                <button
                  className="date-filter-custom active"
                  onClick={actions.clearCustomDateRange}
                  title={l("Clear exact date filter", "清除精确日期筛选")}
                  aria-label={l("Clear exact date filter", "清除精确日期筛选")}
                >
                  <span>{exactDateRangeLabel(model.customDateRange, model.language)}</span>
                  <b aria-hidden="true">×</b>
                </button>
              ) : null}
              {DATE_RANGE_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  className={!model.customDateRange && model.dateRange === option.value
                    ? "active"
                    : ""}
                  onClick={() => {
                    actions.setDateRange(option.value);
                    // An exact range would keep overriding the rolling preset.
                    if (model.customDateRange) actions.clearCustomDateRange();
                  }}
                  title={dateRangeLabel(option.value, model.language)}
                  aria-label={dateRangeLabel(option.value, model.language)}
                >
                  {dateRangeShortLabel(option.value, model.language)}
                </button>
              ))}
            </div>
            <div className="sort-filter" role="group" aria-label={l("Sort order", "排序方式")}>
              <ArrowRightLeft size={14} aria-hidden="true" />
              <button
                className={model.sortBy === "smart" ? "active" : ""}
                onClick={() => actions.setSortBy("smart")}
                title={l("Smart: relevance + recency", "智能：相关性 + 时间")}
              >
                {l("Smart", "智能")}
              </button>
              <button
                className={model.sortBy === "activity" ? "active" : ""}
                onClick={() => actions.setSortBy("activity")}
                title={l("Most recent first", "最近活跃优先")}
              >
                {l("Recent", "最新")}
              </button>
              <button
                className={model.sortBy === "created" ? "active" : ""}
                onClick={() => actions.setSortBy("created")}
                title={l("Oldest first", "最早创建优先")}
              >
                {l("Oldest", "最早")}
              </button>
            </div>
            </div>
            <div className="top-actions">
              <button
                className={`icon-button toolbar-icon-button ${model.aiAssistantOpen ? "active" : ""}`}
                onClick={actions.openAiAssistant}
                title={l("AI session finder", "AI 找会话")}
                aria-label={l("AI session finder", "AI 找会话")}
              >
                <Sparkles size={15} />
              </button>
              <button
                className={`icon-button toolbar-icon-button ${model.remoteSessionsOpen ? "active" : ""}`}
                onClick={actions.openRemoteSessions}
                title={l("Remote sessions", "远程会话")}
                aria-label={l("Remote sessions", "远程会话")}
              >
                <Cloud size={15} />
              </button>
            </div>
          </div>
        </header>

        {queryBuilderOpen ? (
          <QueryBuilder
            initial={queryBuilderState}
            sourceOptions={model.sourceFilters.filter((option) => option.value !== "all")}
            tagOptions={model.tags}
            language={model.language}
            onApply={applyQueryBuilder}
            onClose={() => setQueryBuilderOpen(false)}
            onSaveSearch={saveCurrentSearch}
          />
        ) : null}

        {savedSearchesOpen ? (
          <SavedSearchesPanel
            savedSearches={savedSearches}
            language={model.language}
            onApply={applySavedSearch}
            onDelete={deleteSavedSearch}
            onClose={() => setSavedSearchesOpen(false)}
          />
        ) : null}

        <div className="result-count">
          <div className="bulk-result-actions">
            <div className="live-filter session-origin-filter" role="group" aria-label={l("Session origin", "会话来源") }>
              <button
                type="button"
                className={model.origin === "ordinary" ? "active" : ""}
                onClick={() => {
                  setInvocationMenuOpen(false);
                  actions.setInvocationSurface("all");
                  actions.setOrigin("ordinary");
                }}
              >
                {l(`Regular (${model.originCounts.ordinary})`, `普通会话 (${model.originCounts.ordinary})`)}
              </button>
              <div className="session-origin-agentrecall" ref={invocationMenuRef}>
                <button
                  type="button"
                  className={`session-origin-agentrecall-trigger ${model.origin === "agentrecall" ? "active" : ""} ${invocationMenuOpen ? "is-open" : ""}`}
                  aria-haspopup="menu"
                  aria-expanded={invocationMenuOpen}
                  onClick={() => {
                    if (model.origin !== "agentrecall") {
                      actions.setInvocationSurface("all");
                      actions.setOrigin("agentrecall");
                    }
                    setInvocationMenuOpen((current) => !current);
                  }}
                >
                  <span>{l(`AgentRecall calls (${model.originCounts.agentRecall})`, `AgentRecall 调用 (${model.originCounts.agentRecall})`)}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
                {invocationMenuOpen ? (
                  <div className="session-origin-agentrecall-menu" role="menu" aria-label={l("AgentRecall call type", "AgentRecall 调用类型")}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={model.invocationSurface === "all"}
                      className={model.invocationSurface === "all" ? "active" : ""}
                      onClick={() => {
                        actions.setInvocationSurface("all");
                        setInvocationMenuOpen(false);
                      }}
                    >
                      <span>{l("All", "全部")}</span>
                      <strong>({model.invocationSurfaceCounts.all})</strong>
                    </button>
                    {AGENT_RECALL_INVOCATION_SURFACES.map((surface) => (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={model.invocationSurface === surface}
                        key={surface}
                        className={model.invocationSurface === surface ? "active" : ""}
                        onClick={() => {
                          actions.setInvocationSurface(surface);
                          setInvocationMenuOpen(false);
                        }}
                      >
                        <span>{surface === "evaluation" ? "eval" : surface === "team_chat" ? "chat" : surface}</span>
                        <strong>({model.invocationSurfaceCounts[surface]})</strong>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                className={model.origin === "all" ? "active" : ""}
                onClick={() => {
                  setInvocationMenuOpen(false);
                  actions.setInvocationSurface("all");
                  actions.setOrigin("all");
                }}
              >
                {l(`All (${model.originCounts.all})`, `全部 (${model.originCounts.all})`)}
              </button>
            </div>
            {model.bulkSelectionActive ? <input
              type="checkbox"
              checked={model.sessions.length > 0 && model.sessions.every((session) => model.bulkSelectedKeys.has(session.sessionKey))}
              onChange={actions.toggleLoadedSelection}
              aria-label={l("Select loaded sessions", "选择已加载会话")}
            /> : null}
            <span>{l(
            `${model.sessionTotalCount} sessions`,
            `${model.sessionTotalCount} 个会话`,
            )}</span>
            {model.bulkSelectionActive ? <strong>{l(`${model.bulkSelectedKeys.size} selected`, `已选 ${model.bulkSelectedKeys.size} 个`)}</strong> : null}
            {model.bulkSelectionActive && model.bulkSelectedKeys.size > 0 && model.bulkSelectedKeys.size < model.sessionTotalCount ? (
              <button type="button" onClick={actions.selectAllMatching}>{l(`Select all ${model.sessionTotalCount}`, `选择全部 ${model.sessionTotalCount} 个`)}</button>
            ) : null}
            {model.bulkSelectionActive && model.bulkSelectedKeys.size > 0 ? (
              <button type="button" className="bulk-delete-button" onClick={actions.deleteSelected}><Trash2 size={13} />{l("Delete", "删除")}</button>
            ) : null}
            {model.bulkSelectionActive ? (
              <button type="button" onClick={actions.exitBulkSelection} title={l("Exit multi-select", "退出多选")} aria-label={l("Exit multi-select", "退出多选")}><X size={13} /></button>
            ) : null}
            <button type="button" className="session-cleanup-button" onClick={actions.openDateCleanup}><CalendarDays size={13} />{l("Clean up", "按日期清理")}</button>
            <button type="button" className="session-cleanup-button" onClick={actions.openOrphanCleanup}><Trash2 size={13} />{l("Leftover Subagent Chats", "清理残留子对话")}</button>
          </div>
          {model.selected
            ? <span className="selected-path">
                {model.selected.projectPath || model.selected.rawId}
              </span>
            : null}
        </div>

        <div key={model.currentPage} className="results">
          {renderSessionResults(model.sessions)}
          {model.sessions.length === 0
            ? <div className="empty">{l("No sessions found.", "没有找到会话。")}</div>
            : null}
        </div>
        {model.totalPages > 1 ? (
          <nav className="session-pagination" aria-label={l("Session pages", "会话分页")}>
            <button type="button" className="pagination-button" onClick={() => actions.goToPage(1)} disabled={model.currentPage === 1} title={l("First page", "第一页")} aria-label={l("First page", "第一页")}><ChevronsLeft size={14} /></button>
            <button type="button" className="pagination-button" onClick={() => actions.goToPage(model.currentPage - 1)} disabled={model.currentPage === 1} title={l("Previous page", "上一页")} aria-label={l("Previous page", "上一页")}><ChevronLeft size={14} /></button>
            <div className="pagination-pages">
              {paginationItems(model.currentPage, model.totalPages).map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`pagination-button ${item === model.currentPage ? "active" : ""}`}
                  data-page={item}
                  aria-current={item === model.currentPage ? "page" : undefined}
                  aria-label={l(`Page ${item}`, `第 ${item} 页`)}
                  onClick={() => actions.goToPage(item)}
                >
                  {item}
                </button>
              ))}
            </div>
            <button type="button" className="pagination-button" onClick={() => actions.goToPage(model.currentPage + 1)} disabled={model.currentPage === model.totalPages} title={l("Next page", "下一页")} aria-label={l("Next page", "下一页")}><ChevronRight size={14} /></button>
            <button type="button" className="pagination-button" onClick={() => actions.goToPage(model.totalPages)} disabled={model.currentPage === model.totalPages} title={l("Last page", "最后一页")} aria-label={l("Last page", "最后一页")}><ChevronsRight size={14} /></button>
            <form className="pagination-jump" onSubmit={(event) => { event.preventDefault(); const value = Number(new FormData(event.currentTarget).get("page")); if (Number.isInteger(value)) actions.goToPage(Math.min(model.totalPages, Math.max(1, value))); }}>
              <input key={`${model.currentPage}-${model.totalPages}`} name="page" type="number" min={1} max={model.totalPages} defaultValue={model.currentPage} aria-label={l("Page number", "页码")} />
              <span>/ {model.totalPages}</span>
              <button type="submit">{l("Go", "跳转")}</button>
            </form>
          </nav>
        ) : null}
      </section>
  );

  const explorerWorkspace = effectiveSidebarOpen ? (
    <ResizableSplit
      className="sessions-layout"
      storageKey="agent-recall-sessions-pane"
      initialWidth={224}
      minWidth={190}
      maxWidth={400}
      label={l("Resize session sidebar", "调整会话侧栏宽度")}
    >
      <SessionSidebar model={model} actions={actions} l={l} />
      {listColumn}
    </ResizableSplit>
  ) : (
    <div className="sessions-layout is-sidebar-collapsed">
      {listColumn}
    </div>
  );

  return (
    <div className={`sessions-page ${isSplitView ? "has-docked-detail" : ""}`.trim()} data-page="sessions">
      <header className="app-page-head sessions-page-head">
        <div className="sessions-head-title">
          <h2>Session</h2>
          <p>{l(
            "Search, filter, and continue local or remote Agent sessions.",
            "搜索、筛选并继续本地或远程 Agent 会话",
          )}</p>
        </div>
        <div className="sessions-head-actions">
          <button
            type="button"
            className={`sessions-scope-toggle ${effectiveSidebarOpen ? "is-active" : ""}`}
            onClick={toggleScopeSidebar}
            aria-pressed={effectiveSidebarOpen}
            title={l("Toggle project & source scope", "切换目录与来源筛选栏")}
          >
            <PanelLeft size={14} />
            <span>{l("Scope", "目录筛选")}</span>
          </button>
          <button
            type="button"
            className={`sessions-page-refresh ${model.indexStatus?.running ? "is-running" : ""}`}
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
            <span>{model.indexStatus?.running
              ? l("Updating...", "更新中...")
              : l("Update index", "更新索引")}</span>
          </button>
        </div>
      </header>

      {isSplitView ? (
        <ResizableSplit
          className="sessions-reader-split"
          storageKey="agent-recall-sessions-reader"
          initialWidth={effectiveSidebarOpen ? 560 : 368}
          minWidth={300}
          maxWidth={720}
          label={l("Resize session list", "调整会话列表宽度")}
        >
          {explorerWorkspace}
          <div className="sessions-docked-detail-host">
            {detailPane}
          </div>
        </ResizableSplit>
      ) : (
        explorerWorkspace
      )}
    </div>
  );
}

function paginationItems(currentPage: number, totalPages: number): number[] {
  const startPage = Math.max(1, currentPage - 2);
  const endPage = Math.min(totalPages, currentPage + 2);
  return Array.from({ length: endPage - startPage + 1 }, (_, index) => startPage + index);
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

function SessionSidebar({
  model,
  actions,
  l,
}: {
  model: SessionsPageModel;
  actions: SessionsPageActions;
  l(en: string, zh: string): string;
}): ReactElement {
  const [visibleProjectCounts, setVisibleProjectCounts] = useState<Record<string, number>>({});

  return (
    <section className="sidebar">
      <div className="session-sidebar-title">
        <strong>{l("Session scope", "会话范围")}</strong>
        <span>{model.sessionTotalCount}</span>
      </div>
      <SidebarSectionHeader
        title={l("Environments", "环境")}
        expanded={model.sidebarSections.environments}
        onToggle={() => actions.toggleSidebarSection("environments")}
      />
      <SessionDisclosure expanded={model.sidebarSections.environments}>
        <nav className="sidebar-tree">
          <button
            className={`tree-row tree-root ${
              model.environmentId === "all" && !model.projectPath && !model.tag ? "active" : ""
            }`}
            onClick={actions.selectAllSessions}
          >
            <span>{l("All Sessions", "全部会话")}</span>
          </button>
          {model.sidebarTree.map((group) => {
            const groupId = group.environment?.id ?? group.projects[0]?.environmentId ?? "unknown";
            const environmentCollapsed = model.collapsedProjectGroups.has(groupId);
            const environmentActive =
              model.environmentId === groupId && !model.projectPath && !model.tag;
            const visibleProjectCount = visibleProjectCounts[groupId] ?? SIDEBAR_PROJECT_PAGE_SIZE;
            const visibleProjects = group.projects.slice(0, visibleProjectCount);
            const selectedProject = group.projects.find((project) =>
              project.path === model.projectPath
              && project.environmentId === model.projectEnvironmentId);
            if (selectedProject && !visibleProjects.includes(selectedProject)) visibleProjects.push(selectedProject);
            // Subtract the projects actually rendered (which includes a selected project pulled
            // in from beyond the page), not just the page size, so "Show more" never overcounts.
            const hiddenProjectCount = Math.max(0, group.projects.length - visibleProjects.length);
            const nextProjectCount = Math.min(SIDEBAR_PROJECT_PAGE_SIZE, hiddenProjectCount);
            return (
              <div key={groupId} className="tree-group">
                <div className="tree-row tree-env-row">
                  <button
                    className="tree-chevron"
                    onClick={() => actions.toggleEnvironment(groupId)}
                    aria-expanded={!environmentCollapsed}
                    aria-label={environmentCollapsed ? l("Expand", "展开") : l("Collapse", "折叠")}
                  >
                    <ChevronRight size={13} />
                  </button>
                  <button
                    className={`tree-label ${environmentActive ? "active" : ""}`}
                    onClick={() => actions.selectEnvironment(groupId)}
                    title={group.environment
                      ? environmentTarget(group.environment, model.language)
                      : l("Unknown", "未知")}
                  >
                    {group.environment?.kind === "local"
                      ? <Laptop size={13} />
                      : <Server size={13} />}
                    <span>{group.environment?.label ?? l("Unknown", "未知")}</span>
                    <em className="tree-count">{group.projects.length}</em>
                  </button>
                </div>
                <SessionDisclosure expanded={!environmentCollapsed}>
                  {visibleProjects.map((project) => {
                      const projectKey = `${project.environmentId}:${project.path}`;
                      const expanded = model.expandedTreeProjects.has(projectKey);
                      const active =
                        model.projectPath === project.path
                        && model.projectEnvironmentId === project.environmentId
                        && !model.tag;
                      return (
                        <div key={projectKey} className="tree-group">
                          <div className="tree-row tree-proj-row">
                            {project.tags.length > 0 ? (
                              <button
                                className="tree-chevron"
                                onClick={() => actions.toggleProject(projectKey)}
                                aria-expanded={expanded}
                                aria-label={expanded ? l("Collapse", "折叠") : l("Expand", "展开")}
                              >
                                <ChevronRight size={13} />
                              </button>
                            ) : <span className="tree-chevron-spacer" />}
                            <button
                              className={`tree-label ${active ? "active" : ""}`}
                              onClick={() => actions.selectProject(project)}
                              title={project.path}
                            >
                              <Folder size={13} />
                              <span>{project.label}</span>
                              <em>{formatRelativeTime(projectSortTimestamp(project), model.language)}</em>
                            </button>
                          </div>
                          <SessionDisclosure expanded={expanded}>
                            {project.tags.map((tagName) => (
                                <div
                                  key={tagName}
                                  className={`tree-row tree-tag-row ${
                                    model.tag === tagName
                                    && model.projectPath === project.path
                                    && model.projectEnvironmentId === project.environmentId
                                      ? "active"
                                      : ""
                                  } ${isBranchTag(tagName) ? "branch-tag" : ""}`}
                                >
                                  <button
                                    className="tree-label"
                                    onClick={() => actions.toggleProjectTag(project, tagName)}
                                    title={l(
                                      `Filter by ${displayTagName(tagName)}`,
                                      `按 ${displayTagName(tagName)} 过滤`,
                                    )}
                                  >
                                    {isBranchTag(tagName)
                                      ? <GitBranch size={13} />
                                      : <Tag size={13} />}
                                    <span>{displayTagName(tagName)}</span>
                                  </button>
                                  <button
                                    className="tag-delete"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      actions.deleteTag(tagName);
                                    }}
                                    title={l(
                                      `Delete tag ${displayTagName(tagName)}`,
                                      `删除标签 ${displayTagName(tagName)}`,
                                    )}
                                    aria-label={l(
                                      `Delete tag ${displayTagName(tagName)}`,
                                      `删除标签 ${displayTagName(tagName)}`,
                                    )}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </div>
                              ))}
                          </SessionDisclosure>
                        </div>
                      );
                    })}
                {hiddenProjectCount > 0 ? (
                  <button
                    type="button"
                    className="tree-project-more"
                    onClick={() => setVisibleProjectCounts((current) => ({
                      ...current,
                      [groupId]: visibleProjectCount + nextProjectCount,
                    }))}
                  >
                    <ChevronDown size={13} />
                    <span>{l(`Show ${nextProjectCount} more projects`, `再显示 ${nextProjectCount} 个项目`)}</span>
                  </button>
                ) : null}
                </SessionDisclosure>
              </div>
            );
          })}
        </nav>
      </SessionDisclosure>

      <SidebarSectionHeader
        title={l("Sources", "来源")}
        expanded={model.sidebarSections.sources}
        onToggle={() => actions.toggleSidebarSection("sources")}
      />
      <SessionDisclosure expanded={model.sidebarSections.sources}>
        <nav className="nav-group">
          {model.sourceFilters.map((item) => (
            <button
              key={item.label}
              className={model.source === item.value ? "active" : ""}
              aria-pressed={model.source === item.value}
              onClick={() => actions.setSource(item.value)}
            >
              {sourceFilterLabel(item, model.language)}
            </button>
          ))}
        </nav>
      </SessionDisclosure>

      <SidebarSectionHeader
        title={l("Views", "视图")}
        expanded={model.sidebarSections.views}
        onToggle={() => actions.toggleSidebarSection("views")}
      />
      <SessionDisclosure expanded={model.sidebarSections.views}>
        <nav className="nav-group">
          <button
            className={model.visibility === "default" ? "active" : ""}
            aria-pressed={model.visibility === "default"}
            onClick={() => actions.setVisibility("default")}
          >
            {l("All", "全部")}
          </button>
          <button
            className={model.visibility === "favorites" ? "active" : ""}
            aria-pressed={model.visibility === "favorites"}
            onClick={() => actions.setVisibility("favorites")}
          >
            <Star size={14} />
            {l("Favorites", "收藏")}
          </button>
          <button
            className={model.visibility === "hidden" ? "active" : ""}
            aria-pressed={model.visibility === "hidden"}
            onClick={() => actions.setVisibility("hidden")}
          >
            <EyeOff size={14} />
            {l("Hidden", "隐藏")}
          </button>
        </nav>
      </SessionDisclosure>
    </section>
  );
}

function SidebarSectionHeader({
  title,
  expanded,
  onToggle,
}: {
  title: string;
  expanded: boolean;
  onToggle(): void;
}): ReactElement {
  return (
    <button className="section-header" onClick={onToggle} aria-expanded={expanded}>
      <span>{title}</span>
      <ChevronRight size={14} />
    </button>
  );
}


// Keep children mounted for the closing transition, but remove them from keyboard
// navigation and the accessibility tree as soon as their parent closes.
function SessionDisclosure({ expanded, children }: { expanded: boolean; children: ReactNode }): ReactElement {
  return (
    <div className="session-disclosure" data-expanded={expanded} inert={!expanded} aria-hidden={!expanded}>
      <div>{children}</div>
    </div>
  );
}
