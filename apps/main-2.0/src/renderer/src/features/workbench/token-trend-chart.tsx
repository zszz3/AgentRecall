import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SessionDailyTokenUsage } from "../../../../core/types";
import { formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";

/** Available heatmap lookback spans; backend fetches 365 days so 52 weeks renders without refetching. */
type HeatmapWeeks = 13 | 26 | 52;
const HEATMAP_SPAN_OPTIONS: readonly HeatmapWeeks[] = [13, 26, 52];
const HEATMAP_WEEKS_STORAGE_KEY = "agent-recall-heatmap-weeks";
const DEFAULT_HEATMAP_WEEKS: HeatmapWeeks = 26;
const MAX_CELL_SIZE = 26;
const GUTTER_WIDTH = 18;
const GUTTER_GAP = 6;
const GUTTER_TOTAL = GUTTER_WIDTH + GUTTER_GAP;
const TOOLTIP_WIDTH = 216;
const TOOLTIP_VIEWPORT_MARGIN = 12;

function cellGapForWeeks(weeks: HeatmapWeeks): number {
  return weeks === 52 ? 2 : 3;
}

function minCellSizeForWeeks(weeks: HeatmapWeeks): number {
  return weeks === 52 ? 6 : 9;
}

function readStoredHeatmapWeeks(): HeatmapWeeks {
  try {
    const raw = Number(window.localStorage?.getItem?.(HEATMAP_WEEKS_STORAGE_KEY));
    if (raw === 13 || raw === 26 || raw === 52) return raw;
  } catch {
    // Ignore storage unavailability and fall back to default.
  }
  return DEFAULT_HEATMAP_WEEKS;
}

interface TokenTrendChartProps {
  points: SessionDailyTokenUsage[];
  language: LanguageMode;
  onSelectDay: (day: SessionDailyTokenUsage) => void;
  headerAction?: ReactElement;
  /** Period totals shown above the heatmap. */
  summary?: ReactNode;
}

interface HeatmapCell {
  day: SessionDailyTokenUsage;
  index: number;
  weekIndex: number;
  weekday: number;
  level: 0 | 1 | 2 | 3 | 4;
  ariaLabel: string;
}

interface MonthLabel {
  weekIndex: number;
  label: string;
}

function computeIntensityLevels(points: readonly SessionDailyTokenUsage[]): Array<0 | 1 | 2 | 3 | 4> {
  const positive = points
    .map((point) => Math.max(0, point.totalTokens))
    .filter((value) => value > 0)
    .sort((a, b) => a - b);

  if (positive.length === 0) return points.map(() => 0);

  const minPositive = positive[0]!;
  const maxPositive = positive[positive.length - 1]!;
  if (minPositive === maxPositive) {
    return points.map((point) => (point.totalTokens > 0 ? 3 : 0));
  }

  // Use quartiles when enough active days exist so one spike day never flattens the rest of the graph.
  const q1 = positive[Math.floor((positive.length - 1) * 0.25)]!;
  const q2 = positive[Math.floor((positive.length - 1) * 0.5)]!;
  const q3 = positive[Math.floor((positive.length - 1) * 0.75)]!;
  const useQuartiles = positive.length >= 4 && q1 < q3;

  return points.map((point) => {
    const value = Math.max(0, point.totalTokens);
    if (value <= 0) return 0;
    if (useQuartiles) {
      if (value <= q1) return 1;
      if (value <= q2) return 2;
      if (value <= q3) return 3;
      return 4;
    }
    const ratio = Math.sqrt(value / maxPositive);
    if (ratio <= 0.35) return 1;
    if (ratio <= 0.6) return 2;
    if (ratio <= 0.82) return 3;
    return 4;
  });
}

function computeCurrentStreak(history: readonly SessionDailyTokenUsage[]): number {
  if (history.length === 0) return 0;
  let index = history.length - 1;
  // If today has no usage yet, still count an unbroken streak through yesterday.
  if ((history[index]?.totalTokens ?? 0) <= 0) index--;
  let streak = 0;
  while (index >= 0 && (history[index]?.totalTokens ?? 0) > 0) {
    streak++;
    index--;
  }
  return streak;
}

function computeCellSize(containerWidth: number, weeks: HeatmapWeeks, columns: number = weeks): number {
  const gap = cellGapForWeeks(weeks);
  const minSize = minCellSizeForWeeks(weeks);
  const usable = containerWidth - GUTTER_TOTAL - 2 + gap;
  if (usable <= 0 || columns <= 0) return minSize;
  const raw = Math.floor(((usable / columns) - gap) * 100) / 100;
  return Math.max(minSize, Math.min(MAX_CELL_SIZE, raw));
}

function estimateInitialCellSize(weeks: HeatmapWeeks): number {
  if (typeof window === "undefined" || !Number.isFinite(window.innerWidth) || window.innerWidth <= 0) {
    return minCellSizeForWeeks(weeks);
  }
  const approxCardWidth = Math.max(240, Math.floor((window.innerWidth - 110) * 0.5) - 44);
  return computeCellSize(approxCardWidth, weeks);
}

export const TokenTrendChart = memo(function TokenTrendChart({ points: history = [], language, onSelectDay, headerAction, summary }: TokenTrendChartProps): ReactElement {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [selectedWeeks, setSelectedWeeks] = useState<HeatmapWeeks>(readStoredHeatmapWeeks);
  const [containerWidth, setContainerWidth] = useState(0);
  const [selectedDayStart, setSelectedDayStart] = useState<number | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [hasFocus, setHasFocus] = useState(false);
  const [tooltipAnchor, setTooltipAnchor] = useState<{ centerX: number; top: number; bottom: number } | null>(null);
  const dayButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const tooltipBaseId = `token-heatmap-${useId().replace(/:/g, "")}`;
  const locale = language === "zh" ? "zh-CN" : "en-US";
  const l = (en: string, zh: string) => localize(language, en, zh);

  const visibleWeeks = selectedWeeks;

  const chooseWeeks = (weeks: HeatmapWeeks) => {
    setSelectedWeeks(weeks);
    try {
      window.localStorage?.setItem?.(HEATMAP_WEEKS_STORAGE_KEY, String(weeks));
    } catch {
      // Optional UI preference persistence.
    }
  };

  // Measure container width so cells expand edge-to-edge cleanly on every span change and resize.
  useEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    const measure = () => {
      const style = window.getComputedStyle(element);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const width = Math.max(0, Math.floor(element.clientWidth - padX));
      if (width > 0) setContainerWidth((previous) => (previous === width ? previous : width));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    let timer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        measure();
      }, 120);
    });
    observer.observe(element);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [selectedWeeks]);

  const cellGap = cellGapForWeeks(selectedWeeks);

  const fullDate = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", weekday: "short" }),
    [locale],
  );
  const monthFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: "short" }),
    [locale],
  );
  const numberFormatter = useMemo(
    () => new Intl.NumberFormat(locale),
    [locale],
  );

  // Slice history to align cleanly on Sunday for the leftmost column whenever enough days exist.
  const points = useMemo(() => {
    if (history.length === 0) return [];
    const lastDay = history[history.length - 1]!;
    const lastWeekday = new Date(lastDay.dayStart).getDay();
    const targetDays = (visibleWeeks - 1) * 7 + (lastWeekday + 1);
    return history.slice(-targetDays);
  }, [history, visibleWeeks]);

  const firstWeekday = points.length > 0 ? new Date(points[0]!.dayStart).getDay() : 0;
  const weekCount = points.length > 0 ? Math.ceil((firstWeekday + points.length) / 7) : 0;
  const cellSize = useMemo(
    () => (containerWidth > 0
      ? computeCellSize(containerWidth, selectedWeeks, weekCount || selectedWeeks)
      : estimateInitialCellSize(selectedWeeks)),
    [containerWidth, selectedWeeks, weekCount],
  );
  const cellStep = cellSize + cellGap;

  const {
    cells,
    gridSlots,
    monthLabels,
    total,
    activeDays,
    streak,
  } = useMemo(() => {
    const levels = computeIntensityLevels(points);
    const totalTokens = points.reduce((sum, point) => sum + Math.max(0, point.totalTokens), 0);
    const active = points.reduce((count, point) => count + (point.totalTokens > 0 ? 1 : 0), 0);
    const currentStreak = computeCurrentStreak(history);

    if (points.length === 0) {
      return {
        cells: [] as HeatmapCell[],
        gridSlots: [] as Array<HeatmapCell | null>,
        monthLabels: [] as MonthLabel[],
        total: 0,
        activeDays: 0,
        streak: 0,
      };
    }

    const totalSlots = weekCount * 7;
    const weeks = weekCount;
    const slots: Array<HeatmapCell | null> = Array.from({ length: totalSlots }, () => null);
    const builtCells: HeatmapCell[] = [];

    for (let index = 0; index < points.length; index++) {
      const day = points[index]!;
      const slotIndex = firstWeekday + index;
      const weekIndex = Math.floor(slotIndex / 7);
      const weekday = slotIndex % 7;
      const formattedDate = fullDate.format(day.dayStart);
      const formattedTokens = numberFormatter.format(day.totalTokens);
      const cell: HeatmapCell = {
        day,
        index,
        weekIndex,
        weekday,
        level: levels[index] ?? 0,
        ariaLabel: language === "zh"
          ? `${formattedDate}，${formattedTokens} Token。查看当天会话`
          : `${formattedDate}, ${formattedTokens} Token. View sessions`,
      };
      builtCells.push(cell);
      slots[slotIndex] = cell;
    }

    // Position month labels at exact pixel offsets while enforcing minimum separation so labels
    // never collide or clip into ellipses at the right edge.
    const rawMonths: MonthLabel[] = [];
    let lastMonthKey = "";
    for (const cell of builtCells) {
      const date = new Date(cell.day.dayStart);
      const key = `${date.getFullYear()}-${date.getMonth()}`;
      if (key !== lastMonthKey) {
        lastMonthKey = key;
        rawMonths.push({ weekIndex: cell.weekIndex, label: monthFormatter.format(date) });
      }
    }
    const spacedMonths: MonthLabel[] = [];
    for (let idx = 0; idx < rawMonths.length; idx++) {
      const entry = rawMonths[idx]!;
      const next = rawMonths[idx + 1];
      if (idx === 0 && next && (next.weekIndex - entry.weekIndex) * cellStep < 34) continue;
      if ((weeks - entry.weekIndex) * cellStep < 24) continue;
      const prev = spacedMonths[spacedMonths.length - 1];
      if (prev && (entry.weekIndex - prev.weekIndex) * cellStep < 34) continue;
      spacedMonths.push(entry);
    }

    return {
      cells: builtCells,
      gridSlots: slots,
      monthLabels: spacedMonths,
      total: totalTokens,
      activeDays: active,
      streak: currentStreak,
    };
  }, [cellStep, firstWeekday, fullDate, history, language, monthFormatter, numberFormatter, points, weekCount]);

  const savedIndex = points.findIndex((point) => point.dayStart === selectedDayStart);
  const selectedIndex = savedIndex < 0 ? points.length - 1 : savedIndex;
  const activeIndex = hoveredIndex ?? (hasFocus ? selectedIndex : null);
  const activeCell = activeIndex !== null ? cells[activeIndex] ?? null : null;

  const matrixWidth = weekCount > 0 ? weekCount * cellSize + (weekCount - 1) * cellGap : 0;
  const stageWidth = GUTTER_TOTAL + matrixWidth;
  const isOverflowing = containerWidth > 0 && stageWidth > containerWidth;

  // Keep the most recent weeks in view when the matrix scrolls horizontally (e.g. 52 weeks).
  useEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    if (element.scrollWidth > element.clientWidth) {
      element.scrollLeft = element.scrollWidth;
    }
  }, [selectedWeeks, stageWidth, points.length]);

  useLayoutEffect(() => {
    if (activeIndex === null) {
      setTooltipAnchor(null);
      return;
    }
    const updateAnchor = () => {
      const target = dayButtons.current[activeIndex];
      if (!target) {
        setTooltipAnchor(null);
        return;
      }
      const rect = target.getBoundingClientRect();
      setTooltipAnchor({
        centerX: rect.left + rect.width / 2,
        top: rect.top,
        bottom: rect.bottom,
      });
    };
    updateAnchor();
    const body = bodyRef.current;
    window.addEventListener("scroll", updateAnchor, true);
    window.addEventListener("resize", updateAnchor);
    body?.addEventListener("scroll", updateAnchor, { passive: true });
    return () => {
      window.removeEventListener("scroll", updateAnchor, true);
      window.removeEventListener("resize", updateAnchor);
      body?.removeEventListener("scroll", updateAnchor);
    };
  }, [activeIndex, selectedWeeks, cellSize, cellGap]);

  const fixedTooltipStyle: CSSProperties | undefined = (() => {
    if (!activeCell) return undefined;
    if (!tooltipAnchor || (tooltipAnchor.centerX === 0 && tooltipAnchor.top === 0 && tooltipAnchor.bottom === 0)) {
      return { left: TOOLTIP_VIEWPORT_MARGIN + TOOLTIP_WIDTH / 2, top: TOOLTIP_VIEWPORT_MARGIN, transform: "translateX(-50%)" };
    }
    const viewportW = typeof window === "undefined" ? 1280 : window.innerWidth;
    const viewportH = typeof window === "undefined" ? 800 : window.innerHeight;
    const half = TOOLTIP_WIDTH / 2;
    const left = Math.max(TOOLTIP_VIEWPORT_MARGIN + half, Math.min(viewportW - TOOLTIP_VIEWPORT_MARGIN - half, tooltipAnchor.centerX));
    const placeAbove = tooltipAnchor.bottom + 128 > viewportH && tooltipAnchor.top > 136;
    return placeAbove
      ? { left, top: tooltipAnchor.top - 8, transform: "translate(-50%, -100%)" }
      : { left, top: tooltipAnchor.bottom + 8, transform: "translateX(-50%)" };
  })();

  const weekdayLabels = language === "zh"
    ? ["", "一", "", "三", "", "五", ""]
    : ["", "M", "", "W", "", "F", ""];


  return (
    <section
      className="workbench-token-trend"
      aria-label={l(`Token activity over the last ${visibleWeeks} weeks`, `近 ${visibleWeeks} 周 Token 活跃度`)}
    >
      <header className="workbench-token-trend-head">
        <div className="workbench-heatmap-title">
          <strong>{l("Activity", "活跃趋势")}</strong>
          <span className="workbench-heatmap-period">{l(`Token · ${visibleWeeks} weeks`, `Token 口径 · 近 ${visibleWeeks} 周`)}</span>
        </div>
        <div className="workbench-heatmap-controls">
          <div className="workbench-pool-tabs workbench-heatmap-spans" role="group" aria-label={l("Heatmap span", "热力图跨度")}>
            {HEATMAP_SPAN_OPTIONS.map((weeks) => (
              <button
                key={weeks}
                type="button"
                className={selectedWeeks === weeks ? "is-active" : ""}
                aria-pressed={selectedWeeks === weeks}
                onClick={() => chooseWeeks(weeks)}
              >
                {l(`${weeks}W`, `${weeks}周`)}
              </button>
            ))}
          </div>
          {headerAction ? (
            <>
              <span className="workbench-controls-divider" aria-hidden="true" />
              {headerAction}
            </>
          ) : null}
        </div>
      </header>
      {summary}

      <div ref={bodyRef} className={`workbench-heatmap-body${isOverflowing ? " is-scrollable" : ""}`}>
        {points.length > 0 ? (
          <div
            className="workbench-heatmap-stage"
            style={{ width: `${stageWidth}px`, "--heatmap-cell": `${cellSize}px`, "--heatmap-gap": `${cellGap}px` } as CSSProperties}
          >
            <div className="workbench-heatmap-months" style={{ width: `${matrixWidth}px`, marginLeft: `${GUTTER_TOTAL}px` }} aria-hidden="true">
              {monthLabels.map((entry) => (
                <span
                  key={`${entry.weekIndex}-${entry.label}`}
                  style={{ left: `${entry.weekIndex * cellStep}px` }}
                >
                  {entry.label}
                </span>
              ))}
            </div>

            <div className="workbench-heatmap-matrix-row">
              <div className="workbench-heatmap-weekdays" aria-hidden="true">
                {weekdayLabels.map((label, weekday) => (
                  <span key={weekday}>{label}</span>
                ))}
              </div>

              <div
                className="workbench-heatmap-grid"
                role="toolbar"
                aria-label={l("Daily Token activity heatmap", "每日 Token 活跃度热力图")}
                aria-description={l(
                  "Use arrow keys to choose a day, Home or End for the first or last day, and Enter or Space to view its sessions.",
                  "使用方向键选择日期，Home 或 End 跳至首日或末日，Enter 或空格查看当天会话。",
                )}
                style={{ gridTemplateColumns: `repeat(${weekCount}, ${cellSize}px)` }}
                onPointerLeave={() => setHoveredIndex(null)}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setHasFocus(false);
                }}
              >
                {gridSlots.map((slot, slotIndex) => {
                  if (!slot) {
                    return <span key={`pad-${slotIndex}`} className="workbench-heatmap-pad" aria-hidden="true" />;
                  }
                  const isToday = slot.index === points.length - 1;
                  const isActive = slot.index === activeIndex;
                  return (
                    <button
                      key={slot.day.dayStart}
                      ref={(element) => { dayButtons.current[slot.index] = element; }}
                      type="button"
                      tabIndex={slot.index === selectedIndex ? 0 : -1}
                      data-day-start={slot.day.dayStart}
                      data-level={slot.level}
                      className={`workbench-heatmap-cell${isToday ? " is-today" : ""}${isActive ? " is-active" : ""}`}
                      onPointerEnter={() => setHoveredIndex(slot.index)}
                      onFocus={() => {
                        setSelectedDayStart(slot.day.dayStart);
                        setHoveredIndex(null);
                        setHasFocus(true);
                      }}
                      onKeyDown={(event) => {
                        const next = event.key === "ArrowUp" ? Math.max(0, slot.index - 1)
                          : event.key === "ArrowDown" ? Math.min(points.length - 1, slot.index + 1)
                          : event.key === "ArrowLeft" ? Math.max(0, slot.index - 7)
                          : event.key === "ArrowRight" ? Math.min(points.length - 1, slot.index + 7)
                          : event.key === "Home" ? 0
                          : event.key === "End" ? points.length - 1
                          : null;
                        if (next === null) return;
                        event.preventDefault();
                        setHoveredIndex(null);
                        dayButtons.current[next]?.focus({ preventScroll: true });
                      }}
                      onClick={() => {
                        setSelectedDayStart(slot.day.dayStart);
                        onSelectDay(slot.day);
                      }}
                      aria-label={slot.ariaLabel}
                      aria-describedby={isActive ? `${tooltipBaseId}-tooltip` : undefined}
                    />
                  );
                })}
              </div>
            </div>

            {activeCell && typeof document !== "undefined"
              ? createPortal(
                  <div
                    id={`${tooltipBaseId}-tooltip`}
                    className="workbench-token-trend-tooltip"
                    style={fixedTooltipStyle}
                    role="tooltip"
                  >
                    <div>
                      <strong>{fullDate.format(activeCell.day.dayStart)}</strong>
                      <b>{activeCell.day.totalTokens > 0 ? `${formatTokenCount(activeCell.day.totalTokens)} Token` : l("0 Token", "无用量")}</b>
                    </div>
                    {activeCell.day.totalTokens > 0 ? (
                      <dl>
                        <div><dt>{l("Input", "输入")}</dt><dd>{formatTokenCount(activeCell.day.inputTokens)}</dd></div>
                        <div><dt>{l("Cache read", "缓存读取")}</dt><dd>{formatTokenCount(activeCell.day.cachedInputTokens)}</dd></div>
                        <div><dt>{l("Cache write", "缓存写入")}</dt><dd>{formatTokenCount(activeCell.day.cacheCreationInputTokens ?? 0)}</dd></div>
                        <div><dt>{l("Output", "输出")}</dt><dd>{formatTokenCount(activeCell.day.outputTokens)}</dd></div>
                        <div><dt>{l("Reasoning", "推理")}</dt><dd>{formatTokenCount(activeCell.day.reasoningOutputTokens)}</dd></div>
                      </dl>
                    ) : null}
                  </div>,
                  document.body,
                )
              : null}
          </div>
        ) : (
          <div className="workbench-heatmap-empty-state">
            <span className="workbench-token-trend-empty">
              {l("No Token activity yet", "暂无 Token 活跃记录")}
            </span>
          </div>
        )}
      </div>

      <footer className="workbench-token-trend-foot">
        <span>
          {streak > 1 ? (
            language === "zh" ? (
              <>活跃 <b>{activeDays}</b> 天 · 连续 <b>{streak}</b> 天</>
            ) : (
              <><b>{`${activeDays}d`}</b> active · <b>{`${streak}d`}</b> streak</>
            )
          ) : (
            language === "zh" ? (
              <>活跃 <b>{activeDays}</b> 天</>
            ) : (
              <><b>{`${activeDays}d`}</b> active</>
            )
          )}
          {" · "}<b>{`${formatTokenCount(total)} Token`}</b>
        </span>
        <span className="workbench-heatmap-legend" aria-label={l("Activity intensity legend", "活跃度图例")}>
          <span>{l("Less", "少")}</span>
          {([0, 1, 2, 3, 4] as const).map((level) => (
            <i key={level} className="workbench-heatmap-swatch" data-level={level} aria-hidden="true" />
          ))}
          <span>{l("More", "多")}</span>
        </span>
      </footer>
    </section>
  );
});
