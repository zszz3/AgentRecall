import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import {
  Bookmark,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  ListChecks,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { AGENT_RECALL_INVOCATION_SURFACES } from "../../../../shared/runtime-invocation";
import type { SavedSearch } from "../../../../core/storage/types";
import type {
  SearchOptions,
  SessionDailyTokenUsage,
  SessionEnvironment,
  SessionSortBy,
} from "../../../../core/types";
import {
  DATE_RANGE_OPTIONS,
  dateRangeLabel,
  dateRangeShortLabel,
  resolveDateRange,
  type DateRangeFilter,
} from "../../date-range";
import { localize, type LanguageMode } from "../../language";
import type { LiveStatusFilter } from "../../live-filter";
import {
  displayTagName,
  isBranchTag,
  liveStatusFilterLabel,
  sourceFilterLabel,
} from "../../session-ui";
import type { SessionVisibility } from "./use-session-catalog";
import type { GroupMode } from "../search/group-logic";
import {
  customDateRangeFromInputs,
  NATURAL_DATE_PRESETS,
  naturalDateRange,
} from "./date-presets";

type FlyoutPanel = "group" | "sort" | "filters" | "saved" | "origin";

const FLYOUT_CLOSE_DELAY_MS = 140;
const LIVE_STATUS_FILTERS: LiveStatusFilter[] = ["all", "open", "closed"];

export interface SessionsViewPopoverProps {
  language: LanguageMode;
  groupMode: GroupMode;
  onGroupModeChange: (mode: GroupMode) => void;
  sortBy: SessionSortBy;
  onSortByChange: (sortBy: SessionSortBy) => void;
  source: SearchOptions["source"];
  sourceFilters: Array<{ label: string; value: SearchOptions["source"] }>;
  onSourceChange: (source: SearchOptions["source"]) => void;
  visibility?: SessionVisibility;
  onVisibilityChange?: (visibility: SessionVisibility) => void;
  liveStatus: LiveStatusFilter;
  onLiveStatusChange: (status: LiveStatusFilter) => void;
  dateRange: DateRangeFilter;
  onDateRangeChange: (range: DateRangeFilter) => void;
  customDateRange: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> | null;
  onCustomDateRangeChange: (range: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive">) => void;
  onClearCustomDateRange: () => void;
  customStartDate: string;
  customEndDate: string;
  onCustomStartDateChange: (value: string) => void;
  onCustomEndDateChange: (value: string) => void;
  environments: SessionEnvironment[];
  environmentId: string | "all";
  onSelectEnvironment: (environmentId: string) => void;
  onSelectAllEnvironments: () => void;
  tags: string[];
  tag?: string;
  onTagChange: (tag: string | undefined) => void;
  onDeleteTag: (tagName: string) => void;
  origin: NonNullable<SearchOptions["origin"]>;
  originCounts: { ordinary: number; agentRecall: number; automatic: number; all: number };
  invocationSurface: NonNullable<SearchOptions["invocationSurface"]>;
  invocationSurfaceCounts: Record<NonNullable<SearchOptions["invocationSurface"]>, number>;
  onOriginChange: (origin: NonNullable<SearchOptions["origin"]>) => void;
  onInvocationSurfaceChange: (surface: NonNullable<SearchOptions["invocationSurface"]>) => void;
  query: string;
  activeFilterCount: number;
  hasFilters: boolean;
  onClearFilters: () => void;
  bulkSelectionActive: boolean;
  onToggleBulkMode: () => void;
  onOpenRemoteSessions: () => void;
  onOpenDateCleanup: () => void;
  onOpenOrphanCleanup: () => void;
  onApplySavedSearch: (saved: SavedSearch) => void;
}

export function groupModeDisplayLabel(mode: GroupMode, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (mode === "project") return l("Project", "项目");
  if (mode === "time") return l("Date", "日期");
  if (mode === "source") return "Agent";
  return l("None", "不分组");
}

export function sortByDisplayLabel(sortBy: SessionSortBy, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (sortBy === "activity") return l("Last Updated", "最近活跃");
  if (sortBy === "created") return l("Oldest", "最早创建");
  return l("Smart", "智能相关");
}

export function SessionsViewPopover(props: SessionsViewPopoverProps): ReactElement {
  const {
    language,
    groupMode,
    onGroupModeChange,
    sortBy,
    onSortByChange,
    source,
    sourceFilters,
    onSourceChange,
    visibility = "default",
    onVisibilityChange,
    liveStatus,
    onLiveStatusChange,
    dateRange,
    onDateRangeChange,
    customDateRange,
    onCustomDateRangeChange,
    onClearCustomDateRange,
    customStartDate,
    customEndDate,
    onCustomStartDateChange,
    onCustomEndDateChange,
    environments,
    environmentId,
    onSelectEnvironment,
    onSelectAllEnvironments,
    tags,
    tag,
    onTagChange,
    onDeleteTag,
    origin,
    originCounts,
    invocationSurface,
    invocationSurfaceCounts,
    onOriginChange,
    onInvocationSurfaceChange,
    query,
    activeFilterCount,
    hasFilters,
    onClearFilters,
    bulkSelectionActive,
    onToggleBulkMode,
    onOpenRemoteSessions,
    onOpenDateCleanup,
    onOpenOrphanCleanup,
    onApplySavedSearch,
  } = props;

  const l = (en: string, zh: string) => localize(language, en, zh);
  const [open, setOpen] = useState(false);
  const [activeFlyout, setActiveFlyout] = useState<FlyoutPanel | null>(null);
  const [flyoutSide, setFlyoutSide] = useState<"right" | "left">("right");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>([]);
  const [saveName, setSaveName] = useState("");
  const [offsetStyle, setOffsetStyle] = useState<CSSProperties>({});
  const [flyoutTop, setFlyoutTop] = useState(0);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const flyoutTriggersRef = useRef<Partial<Record<FlyoutPanel, HTMLButtonElement | null>>>({});
  const flyoutTimerRef = useRef<number | null>(null);

  const showOriginOption = originCounts.agentRecall > 0 || originCounts.automatic > 0 || origin !== "ordinary";
  const visibleTags = tags.filter((tagName) => !isBranchTag(tagName) || tagName === tag);

  const cancelFlyoutClose = useCallback((): void => {
    if (flyoutTimerRef.current !== null) {
      window.clearTimeout(flyoutTimerRef.current);
      flyoutTimerRef.current = null;
    }
  }, []);

  const openFlyout = useCallback((panel: FlyoutPanel): void => {
    cancelFlyoutClose();
    setActiveFlyout(panel);
  }, [cancelFlyoutClose]);

  const scheduleFlyoutClose = useCallback((): void => {
    cancelFlyoutClose();
    flyoutTimerRef.current = window.setTimeout(() => {
      flyoutTimerRef.current = null;
      setActiveFlyout(null);
    }, FLYOUT_CLOSE_DELAY_MS);
  }, [cancelFlyoutClose]);

  useEffect(() => cancelFlyoutClose, [cancelFlyoutClose]);

  const loadSavedSearches = useCallback(async (): Promise<void> => {
    if (typeof window.sessionSearch?.listSavedSearches !== "function") {
      setSavedSearches([]);
      return;
    }
    try {
      setSavedSearches(await window.sessionSearch.listSavedSearches());
    } catch {
      setSavedSearches([]);
    }
  }, []);

  useEffect(() => {
    if (open && activeFlyout === "saved") {
      void loadSavedSearches();
    }
  }, [activeFlyout, loadSavedSearches, open]);

  const closePopover = useCallback(() => {
    cancelFlyoutClose();
    setOpen(false);
    setActiveFlyout(null);
  }, [cancelFlyoutClose]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) {
        closePopover();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePopover();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [closePopover, open]);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !popoverRef.current) return;
    const updatePosition = () => {
      if (!anchorRef.current || !popoverRef.current) return;
      const anchorRect = anchorRef.current.getBoundingClientRect();
      const popWidth = popoverRef.current.offsetWidth || 264;
      const popHeight = popoverRef.current.offsetHeight || 240;
      const viewportWidth = window.innerWidth || 1200;
      const viewportHeight = window.innerHeight || 800;
      // Render fixed to viewport so the popover and its hover flyout float freely
      // above the sibling ResizableSplit pane instead of getting clipped by overflow/contain.
      let desiredLeft = anchorRect.right - popWidth + 96;
      if (desiredLeft + popWidth > viewportWidth - 12) {
        desiredLeft = viewportWidth - popWidth - 12;
      }
      if (desiredLeft < 60) {
        desiredLeft = Math.max(8, anchorRect.left);
      }
      let desiredTop = anchorRect.bottom + 6;
      if (desiredTop + popHeight > viewportHeight - 12) {
        desiredTop = Math.max(12, viewportHeight - popHeight - 12);
      }
      setOffsetStyle({
        top: `${Math.round(desiredTop)}px`,
        left: `${Math.round(desiredLeft)}px`,
      });
      setFlyoutSide(desiredLeft + popWidth + 298 > viewportWidth - 12 ? "left" : "right");
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [open, activeFlyout, advancedOpen]);

  useLayoutEffect(() => {
    if (!open || !activeFlyout || !popoverRef.current || !flyoutRef.current) {
      setFlyoutTop(0);
      return;
    }
    const updateFlyoutTop = () => {
      if (!activeFlyout || !popoverRef.current || !flyoutRef.current) return;
      const triggerEl = flyoutTriggersRef.current[activeFlyout];
      if (!triggerEl) {
        setFlyoutTop(0);
        return;
      }
      const popRect = popoverRef.current.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      if (popRect.height === 0 && triggerRect.top === 0) {
        setFlyoutTop(0);
        return;
      }
      const flyHeight = flyoutRef.current.offsetHeight || 160;
      const viewportHeight = window.innerHeight || 800;
      const desiredRelTop = Math.round(triggerRect.top - popRect.top - 6);
      const maxRelTop = Math.round(viewportHeight - 12 - popRect.top - flyHeight);
      const minRelTop = Math.round(12 - popRect.top);
      setFlyoutTop(Math.max(minRelTop, Math.min(desiredRelTop, maxRelTop)));
    };
    updateFlyoutTop();
    window.addEventListener("resize", updateFlyoutTop);
    return () => window.removeEventListener("resize", updateFlyoutTop);
  }, [open, activeFlyout, advancedOpen, offsetStyle]);

  function handleSaveCurrentSearch(): void {
    const trimmed = saveName.trim();
    if (!trimmed || typeof window.sessionSearch?.createSavedSearch !== "function") return;
    const { dateFrom, dateTo } = customDateRange
      ? { dateFrom: customDateRange.dayStart, dateTo: customDateRange.dayEndExclusive - 1 }
      : resolveDateRange(dateRange);
    void window.sessionSearch
      .createSavedSearch(trimmed, {
        query,
        source: source === "all" ? undefined : source,
        origin,
        invocationSurface,
        tag,
        visibility,
        dateFrom,
        dateTo,
      })
      .then(() => {
        setSaveName("");
        return loadSavedSearches();
      })
      .catch(() => undefined);
  }

  function handleDeleteSavedSearch(id: number): void {
    if (typeof window.sessionSearch?.deleteSavedSearch !== "function") return;
    void window.sessionSearch.deleteSavedSearch(id).then(loadSavedSearches).catch(() => undefined);
  }

  const groupOptions: Array<{ value: GroupMode; label: string }> = [
    { value: "project", label: l("Project", "按项目") },
    { value: "time", label: l("Date", "按日期") },
    { value: "source", label: l("Agent", "按 Agent") },
    { value: "flat", label: l("None", "不分组") },
  ];

  const sortOptions: Array<{ value: SessionSortBy; label: string }> = [
    { value: "activity", label: l("Last Updated", "最近活跃") },
    { value: "smart", label: l("Smart", "智能相关") },
    { value: "created", label: l("Oldest", "最早创建") },
  ];

  return (
    <div className="sessions-popover-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`sessions-view-trigger ${open ? "is-open" : ""} ${activeFilterCount > 0 ? "has-filters" : ""}`}
        aria-label={l("View and filter options", "视图与筛选选项")}
        title={l("View and filter options", "视图与筛选选项")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          if (open) closePopover();
          else {
            setActiveFlyout(null);
            setOpen(true);
          }
        }}
      >
        <SlidersHorizontal size={14} />
        {activeFilterCount > 0 ? (
          <span className="sessions-view-badge">{activeFilterCount}</span>
        ) : null}
      </button>

      {open ? (
        <div
          ref={popoverRef}
          className="sessions-view-popover"
          style={offsetStyle}
          role="dialog"
          aria-label={l("View and filter options", "视图与筛选选项")}
        >
          <div className="sessions-popover-body">
              <button
                ref={(el) => { flyoutTriggersRef.current.group = el; }}
                type="button"
                className={`sessions-popover-row${activeFlyout === "group" ? " is-active" : ""}`}
                aria-expanded={activeFlyout === "group"}
                onMouseEnter={() => openFlyout("group")}
                onFocus={() => openFlyout("group")}
                onClick={() => openFlyout("group")}
              >
                <span className="sessions-popover-row-label">{l("Group By", "分组方式")}</span>
                <span className="sessions-popover-row-value">
                  <span>{groupModeDisplayLabel(groupMode, language)}</span>
                  <ChevronRight size={14} />
                </span>
              </button>

              <button
                ref={(el) => { flyoutTriggersRef.current.sort = el; }}
                type="button"
                className={`sessions-popover-row${activeFlyout === "sort" ? " is-active" : ""}`}
                aria-expanded={activeFlyout === "sort"}
                onMouseEnter={() => openFlyout("sort")}
                onFocus={() => openFlyout("sort")}
                onClick={() => openFlyout("sort")}
              >
                <span className="sessions-popover-row-label">{l("Sort By", "排序方式")}</span>
                <span className="sessions-popover-row-value">
                  <span>{sortByDisplayLabel(sortBy, language)}</span>
                  <ChevronRight size={14} />
                </span>
              </button>

              <button
                ref={(el) => { flyoutTriggersRef.current.filters = el; }}
                type="button"
                className={`sessions-popover-row${activeFlyout === "filters" ? " is-active" : ""}`}
                aria-expanded={activeFlyout === "filters"}
                onMouseEnter={() => openFlyout("filters")}
                onFocus={() => openFlyout("filters")}
                onClick={() => openFlyout("filters")}
              >
                <span className="sessions-popover-row-label">{l("Filters", "筛选条件")}</span>
                <span className="sessions-popover-row-value">
                  {activeFilterCount > 0 ? (
                    <span className="sessions-popover-pill">{activeFilterCount}</span>
                  ) : null}
                  <ChevronRight size={14} />
                </span>
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={liveStatus === "open"}
                className="sessions-popover-row"
                onMouseEnter={scheduleFlyoutClose}
                onClick={() => onLiveStatusChange(liveStatus === "open" ? "all" : "open")}
              >
                <span className="sessions-popover-row-label">{l("Active Only", "仅运行中")}</span>
                <span className={`sessions-popover-switch ${liveStatus === "open" ? "is-on" : ""}`} aria-hidden="true">
                  <i />
                </span>
              </button>

              <div className="sessions-popover-divider" />

              <button
                type="button"
                className="sessions-popover-row sessions-popover-accordion"
                aria-expanded={advancedOpen}
                onMouseEnter={scheduleFlyoutClose}
                onClick={() => setAdvancedOpen((value) => !value)}
              >
                <span className="sessions-popover-row-label">{l("Advanced", "高级与维护")}</span>
                <ChevronDown size={14} className={advancedOpen ? "is-rotated" : ""} />
              </button>

              {advancedOpen ? (
                <div className="sessions-popover-advanced">
                  <button
                    ref={(el) => { flyoutTriggersRef.current.saved = el; }}
                    type="button"
                    className={`sessions-popover-subrow${activeFlyout === "saved" ? " is-active" : ""}`}
                    aria-expanded={activeFlyout === "saved"}
                    onMouseEnter={() => openFlyout("saved")}
                    onFocus={() => openFlyout("saved")}
                    onClick={() => openFlyout("saved")}
                  >
                    <Bookmark size={13} />
                    <span>{l("Saved searches", "保存的搜索")}</span>
                    <ChevronRight size={13} className="sessions-popover-subrow-end" />
                  </button>

                  <button
                    type="button"
                    className="sessions-popover-subrow"
                    onMouseEnter={scheduleFlyoutClose}
                    onClick={() => {
                      closePopover();
                      onOpenRemoteSessions();
                    }}
                  >
                    <Cloud size={13} />
                    <span>{l("Remote sessions", "远程会话")}</span>
                  </button>

                  <button
                    type="button"
                    className={`sessions-popover-subrow ${bulkSelectionActive ? "is-active" : ""}`}
                    onMouseEnter={scheduleFlyoutClose}
                    onClick={() => {
                      closePopover();
                      onToggleBulkMode();
                    }}
                  >
                    <ListChecks size={13} />
                    <span>
                      {bulkSelectionActive
                        ? l("Exit multi-select", "退出批量多选")
                        : l("Multi-select", "批量多选")}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="sessions-popover-subrow"
                    onMouseEnter={scheduleFlyoutClose}
                    onClick={() => {
                      closePopover();
                      onOpenDateCleanup();
                    }}
                  >
                    <CalendarDays size={13} />
                    <span>{l("Clean up by date", "按日期清理")}</span>
                  </button>

                  <button
                    type="button"
                    className="sessions-popover-subrow"
                    onMouseEnter={scheduleFlyoutClose}
                    onClick={() => {
                      closePopover();
                      onOpenOrphanCleanup();
                    }}
                  >
                    <Trash2 size={13} />
                    <span>{l("Leftover subagent chats", "清理残留子对话")}</span>
                  </button>

                  {showOriginOption ? (
                    <button
                      ref={(el) => { flyoutTriggersRef.current.origin = el; }}
                      type="button"
                      className={`sessions-popover-subrow${activeFlyout === "origin" ? " is-active" : ""}`}
                      aria-expanded={activeFlyout === "origin"}
                      onMouseEnter={() => openFlyout("origin")}
                      onFocus={() => openFlyout("origin")}
                      onClick={() => openFlyout("origin")}
                    >
                      <span>{l("Session type", "会话类型")}</span>
                      <span className="sessions-popover-subrow-end">
                        {origin === "agentrecall"
                          ? l(`AgentRecall (${originCounts.agentRecall})`, `调用 (${originCounts.agentRecall})`)
                          : origin === "automatic"
                            ? l(`Automated (${originCounts.automatic})`, `自动 (${originCounts.automatic})`)
                            : origin === "all"
                              ? l("All", "全部")
                              : l("Regular", "普通")}
                      </span>
                      <ChevronRight size={13} />
                    </button>
                  ) : null}
                </div>
              ) : null}

              {hasFilters ? (
                <>
                  <div className="sessions-popover-divider" />
                  <button
                    type="button"
                    className="sessions-popover-reset"
                    aria-label={l("Clear filters", "清除筛选")}
                    onMouseEnter={scheduleFlyoutClose}
                    onClick={() => {
                      onClearFilters();
                      closePopover();
                    }}
                  >
                    <RotateCcw size={13} />
                    <span>{l("Reset filters", "重置全部筛选")}</span>
                  </button>
                </>
              ) : null}
            </div>

          {activeFlyout ? (
            <div
              ref={flyoutRef}
              style={{ top: `${flyoutTop}px` }}
              className={`sessions-popover-flyout is-${flyoutSide}${activeFlyout === "filters" || activeFlyout === "saved" ? " is-wide" : ""}`}
              onMouseEnter={cancelFlyoutClose}
            >
              {activeFlyout === "group" ? (
                <div className="sessions-popover-body">
                  <div className="sessions-popover-subhead">
                    <span className="sessions-popover-subhead-title">{l("Group By", "分组方式")}</span>
                  </div>
                  <div role="menu" aria-label={l("Group By", "分组方式")} className="sessions-popover-options">
                    {groupOptions.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={groupMode === item.value}
                        className={`sessions-popover-option ${groupMode === item.value ? "is-selected" : ""}`}
                        onClick={() => {
                          onGroupModeChange(item.value);
                          closePopover();
                        }}
                      >
                        <span>{item.label}</span>
                        {groupMode === item.value ? <Check size={14} /> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {activeFlyout === "sort" ? (
                <div className="sessions-popover-body">
                  <div className="sessions-popover-subhead">
                    <span className="sessions-popover-subhead-title">{l("Sort By", "排序方式")}</span>
                  </div>
                  <div role="menu" aria-label={l("Sort By", "排序方式")} className="sessions-popover-options">
                    {sortOptions.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={sortBy === item.value}
                        className={`sessions-popover-option ${sortBy === item.value ? "is-selected" : ""}`}
                        onClick={() => {
                          onSortByChange(item.value);
                          closePopover();
                        }}
                      >
                        <span>{item.label}</span>
                        {sortBy === item.value ? <Check size={14} /> : null}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {activeFlyout === "filters" ? (
                <div className="sessions-popover-body sessions-popover-filters">
                  <div className="sessions-popover-subhead">
                    <span className="sessions-popover-subhead-title">{l("Filters", "筛选条件")}</span>
                    {hasFilters ? (
                      <button
                        type="button"
                        className="sessions-popover-inline-action"
                        onClick={onClearFilters}
                      >
                        {l("Reset", "重置")}
                      </button>
                    ) : null}
                  </div>

                  <div className="sessions-filter-group">
                    <label className="sessions-filter-label" htmlFor="sessions-filter-source">
                      {l("Agent source", "Agent 来源")}
                    </label>
                    <select
                      id="sessions-filter-source"
                      className="sessions-filter-select"
                      aria-label={l("Agent source", "Agent 来源")}
                      value={source ?? "all"}
                      onChange={(event) => onSourceChange(event.currentTarget.value as SearchOptions["source"])}
                    >
                      {sourceFilters.map((item) => (
                        <option key={String(item.value)} value={String(item.value)}>
                          {sourceFilterLabel(item, language)}
                        </option>
                      ))}
                    </select>
                  </div>

                  {onVisibilityChange ? (
                    <div className="sessions-filter-group">
                      <span className="sessions-filter-label">{l("Visibility", "显示范围")}</span>
                      <div className="sessions-filter-segmented" role="group" aria-label={l("Session visibility", "会话显示范围")}>
                        {([
                          ["default", l("Regular", "常规")],
                          ["favorites", l("Favorites", "收藏")],
                          ["hidden", l("Hidden", "已隐藏")],
                        ] as const).map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            className={visibility === value ? "active" : ""}
                            onClick={() => onVisibilityChange(value)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="sessions-filter-group">
                    <span className="sessions-filter-label">{l("Live status", "运行状态")}</span>
                    <div className="sessions-filter-segmented" role="group" aria-label={l("Live session status", "会话运行状态")}>
                      {LIVE_STATUS_FILTERS.map((status) => (
                        <button
                          key={status}
                          type="button"
                          className={liveStatus === status ? "active" : ""}
                          onClick={() => onLiveStatusChange(status)}
                        >
                          {liveStatusFilterLabel(status, language)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="sessions-filter-group">
                    <span className="sessions-filter-label">{l("Time range", "时间范围")}</span>
                    <div className="sessions-filter-segmented" role="group" aria-label={l("Session time range", "会话时间范围")}>
                      {DATE_RANGE_OPTIONS.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          className={!customDateRange && dateRange === option.value ? "active" : ""}
                          aria-label={dateRangeLabel(option.value, language)}
                          title={dateRangeLabel(option.value, language)}
                          onClick={() => {
                            onDateRangeChange(option.value);
                            if (customDateRange) onClearCustomDateRange();
                          }}
                        >
                          {dateRangeShortLabel(option.value, language)}
                        </button>
                      ))}
                    </div>
                    <div className="sessions-filter-presets" role="group" aria-label={l("Date presets", "日期快捷选项")}>
                      {NATURAL_DATE_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          className="sessions-preset-chip"
                          onClick={() => onCustomDateRangeChange(naturalDateRange(preset.value))}
                        >
                          {language === "zh" ? preset.label.zh : preset.label.en}
                        </button>
                      ))}
                    </div>
                    <div className="sessions-filter-dates">
                      <input
                        type="date"
                        aria-label={l("Start date", "开始日期")}
                        value={customStartDate}
                        onChange={(event) => onCustomStartDateChange(event.currentTarget.value)}
                      />
                      <span aria-hidden="true">–</span>
                      <input
                        type="date"
                        aria-label={l("End date", "结束日期")}
                        value={customEndDate}
                        onChange={(event) => onCustomEndDateChange(event.currentTarget.value)}
                      />
                      <button
                        type="button"
                        className="sessions-date-apply"
                        aria-label={l("Apply date range", "应用日期范围")}
                        disabled={!customStartDate}
                        onClick={() => {
                          const range = customDateRangeFromInputs(customStartDate, customEndDate);
                          if (!range) return;
                          onCustomDateRangeChange(range);
                        }}
                      >
                        {l("Apply", "应用")}
                      </button>
                    </div>
                  </div>

                  {environments.length > 1 || environmentId !== "all" ? (
                    <div className="sessions-filter-group">
                      <label className="sessions-filter-label" htmlFor="sessions-filter-env">
                        {l("Environment", "环境")}
                      </label>
                      <select
                        id="sessions-filter-env"
                        className="sessions-filter-select"
                        aria-label={l("Environment", "环境")}
                        value={environmentId}
                        onChange={(event) => {
                          const next = event.currentTarget.value;
                          if (next === "all") onSelectAllEnvironments();
                          else onSelectEnvironment(next);
                        }}
                      >
                        <option value="all">{l("All environments", "全部环境")}</option>
                        {environments.map((env) => (
                          <option key={env.id} value={env.id}>{env.label}</option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {visibleTags.length > 0 || tag ? (
                    <div className="sessions-filter-group">
                      <div className="sessions-filter-label-row">
                        <label className="sessions-filter-label" htmlFor="sessions-filter-tag">
                          {l("Tag", "标签")}
                        </label>
                        {tag ? (
                          <button
                            type="button"
                            className="sessions-tag-danger"
                            onClick={() => {
                              onDeleteTag(tag);
                              closePopover();
                            }}
                          >
                            {l("Delete selected tag", "删除当前标签")}
                          </button>
                        ) : null}
                      </div>
                      <select
                        id="sessions-filter-tag"
                        className="sessions-filter-select"
                        aria-label={l("Tag", "标签")}
                        value={tag ?? ""}
                        onChange={(event) => onTagChange(event.currentTarget.value || undefined)}
                      >
                        <option value="">{l("All tags", "全部标签")}</option>
                        {visibleTags.map((tagName) => (
                          <option key={tagName} value={tagName}>{displayTagName(tagName)}</option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  <div className="sessions-filter-footer">
                    <button
                      type="button"
                      className="sessions-popover-inline-action"
                      onClick={() => openFlyout("saved")}
                    >
                      <Bookmark size={12} />
                      <span>{l("Saved searches…", "保存的搜索…")}</span>
                    </button>
                  </div>
                </div>
              ) : null}

              {activeFlyout === "saved" ? (
                <div className="sessions-popover-body sessions-popover-saved">
                  <div className="sessions-popover-subhead">
                    <span className="sessions-popover-subhead-title">{l("Saved searches", "保存的搜索")}</span>
                  </div>
                  <div className="sessions-saved-create">
                    <input
                      type="text"
                      value={saveName}
                      onChange={(event) => setSaveName(event.currentTarget.value)}
                      placeholder={l("Save current search as…", "保存当前搜索为…")}
                      aria-label={l("Search name", "搜索名称")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") handleSaveCurrentSearch();
                      }}
                    />
                    <button
                      type="button"
                      disabled={!saveName.trim()}
                      onClick={handleSaveCurrentSearch}
                    >
                      {l("Save", "保存")}
                    </button>
                  </div>
                  {savedSearches.length === 0 ? (
                    <p className="sessions-saved-empty">
                      {l("No saved searches yet.", "暂无保存的搜索。")}
                    </p>
                  ) : (
                    <ul className="sessions-saved-list">
                      {savedSearches.map((saved) => (
                        <li key={saved.id} className="sessions-saved-item">
                          <button
                            type="button"
                            className="saved-search-apply"
                            onClick={() => {
                              onApplySavedSearch(saved);
                              closePopover();
                            }}
                          >
                            <Bookmark size={12} />
                            <span className="saved-search-name">{saved.name}</span>
                          </button>
                          <button
                            type="button"
                            className="saved-search-delete"
                            aria-label={`${l("Delete", "删除")}: ${saved.name}`}
                            onClick={() => handleDeleteSavedSearch(saved.id)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}

              {activeFlyout === "origin" ? (
                <div className="sessions-popover-body">
                  <div className="sessions-popover-subhead">
                    <span className="sessions-popover-subhead-title">{l("Session type", "会话类型")}</span>
                  </div>
                  <div role="menu" aria-label={l("Session type", "会话类型")} className="sessions-popover-options">
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={origin === "ordinary"}
                      className={`sessions-popover-option ${origin === "ordinary" ? "is-selected" : ""}`}
                      onClick={() => {
                        onInvocationSurfaceChange("all");
                        onOriginChange("ordinary");
                      }}
                    >
                      <span>{l(`Regular (${originCounts.ordinary})`, `普通会话 (${originCounts.ordinary})`)}</span>
                      {origin === "ordinary" ? <Check size={14} /> : null}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={origin === "agentrecall"}
                      className={`sessions-popover-option ${origin === "agentrecall" ? "is-selected" : ""}`}
                      onClick={() => {
                        onInvocationSurfaceChange("all");
                        onOriginChange("agentrecall");
                      }}
                    >
                      <span>{l(`AgentRecall calls (${originCounts.agentRecall})`, `AgentRecall 调用 (${originCounts.agentRecall})`)}</span>
                      {origin === "agentrecall" ? <Check size={14} /> : null}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={origin === "automatic"}
                      className={`sessions-popover-option ${origin === "automatic" ? "is-selected" : ""}`}
                      onClick={() => {
                        onInvocationSurfaceChange("all");
                        onOriginChange("automatic");
                      }}
                    >
                      <span>{l(`Automated tasks (${originCounts.automatic})`, `自动任务 (${originCounts.automatic})`)}</span>
                      {origin === "automatic" ? <Check size={14} /> : null}
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={origin === "all"}
                      className={`sessions-popover-option ${origin === "all" ? "is-selected" : ""}`}
                      onClick={() => {
                        onInvocationSurfaceChange("all");
                        onOriginChange("all");
                      }}
                    >
                      <span>{l(`All (${originCounts.all})`, `全部 (${originCounts.all})`)}</span>
                      {origin === "all" ? <Check size={14} /> : null}
                    </button>
                  </div>

                  {origin === "agentrecall" ? (
                    <>
                      <div className="sessions-popover-divider" />
                      <div role="menu" aria-label={l("AgentRecall call type", "AgentRecall 调用类型")} className="sessions-popover-options">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={invocationSurface === "all"}
                          className={`sessions-popover-option ${invocationSurface === "all" ? "is-selected" : ""}`}
                          onClick={() => onInvocationSurfaceChange("all")}
                        >
                          <span>{l("All", "全部")}</span>
                          <strong>({invocationSurfaceCounts.all})</strong>
                        </button>
                        {AGENT_RECALL_INVOCATION_SURFACES.map((surface) => (
                          <button
                            key={surface}
                            type="button"
                            role="menuitemradio"
                            aria-checked={invocationSurface === surface}
                            className={`sessions-popover-option ${invocationSurface === surface ? "is-selected" : ""}`}
                            onClick={() => onInvocationSurfaceChange(surface)}
                          >
                            <span>{surface === "evaluation" ? "eval" : surface === "team_chat" ? "chat" : surface}</span>
                            <strong>({invocationSurfaceCounts[surface]})</strong>
                          </button>
                        ))}
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
