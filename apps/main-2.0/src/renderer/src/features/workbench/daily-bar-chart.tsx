import { memo, useMemo, useState, type ReactElement, type ReactNode } from "react";
import type { SessionDailyTokenUsage } from "../../../../core/types";
import { formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";
import {
  estimateCalibratedUsageCostUsd,
  formatUsd,
  sumDailyTokenUsage,
  type WorkbenchPrimaryMetric,
} from "./workbench-economics";

type DailyBarDays = 14 | 30 | 90;
const DAILY_SPAN_OPTIONS: readonly DailyBarDays[] = [14, 30, 90];
const DAILY_DAYS_STORAGE_KEY = "agent-recall-daily-bar-days";
const DEFAULT_DAILY_DAYS: DailyBarDays = 30;

function readStoredDailyDays(): DailyBarDays {
  try {
    const raw = Number(window.localStorage?.getItem?.(DAILY_DAYS_STORAGE_KEY));
    if (raw === 14 || raw === 30 || raw === 90) return raw;
  } catch {
    // Ignore storage unavailability and fall back to default.
  }
  return DEFAULT_DAILY_DAYS;
}

interface DailyBarChartProps {
  points: SessionDailyTokenUsage[];
  loading: boolean;
  failed: boolean;
  language: LanguageMode;
  primaryMetric?: WorkbenchPrimaryMetric;
  /** Calibrated multiplier for daily USD spend estimates; when omitted, only token counts are shown. */
  costMultiplier?: number;
  headerAction?: ReactNode;
  /** Optional summary block shown above the chart. */
  summary?: ReactNode;
  onSelectDay: (day: SessionDailyTokenUsage) => void;
}

/** Daily usage bar chart (14/30/90d): single-color calibrated USD bars (spend mode) or stacked fresh/cache-read token bars (token mode). */
export const DailyBarChart = memo(function DailyBarChart({
  points,
  loading,
  failed,
  language,
  primaryMetric = "cost",
  costMultiplier,
  headerAction,
  summary,
  onSelectDay,
}: DailyBarChartProps): ReactElement {
  const [selectedDays, setSelectedDays] = useState<DailyBarDays>(readStoredDailyDays);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const l = (en: string, zh: string) => localize(language, en, zh);
  const locale = language === "zh" ? "zh-CN" : "en-US";
  const showCost = typeof costMultiplier === "number" && Number.isFinite(costMultiplier) && costMultiplier > 0;
  const isTokensMode = primaryMetric === "tokens";
  const isCostBars = !isTokensMode && showCost;

  const chooseDays = (days: DailyBarDays) => {
    setSelectedDays(days);
    setHoveredIndex(null);
    try {
      window.localStorage?.setItem?.(DAILY_DAYS_STORAGE_KEY, String(days));
    } catch {
      // Optional UI preference persistence.
    }
  };

  const recent = useMemo(() => points.slice(-selectedDays), [points, selectedDays]);
  const costOf = (day: SessionDailyTokenUsage): number =>
    showCost && day.totalTokens > 0 ? estimateCalibratedUsageCostUsd(day, costMultiplier) : 0;

  const { maxBarValue, peakIndex, activeDays, sevenDayAvgCostUsd, sevenDayAvgTokens } = useMemo(() => {
    let max = 0;
    let peak = -1;
    let active = 0;
    recent.forEach((day, index) => {
      const total = Math.max(0, day.totalTokens);
      if (total > 0) active += 1;
      const metricValue = isCostBars ? costOf(day) : total;
      if (metricValue > max) {
        max = metricValue;
        peak = index;
      }
    });
    const lastSeven = recent.slice(-7);
    const lastSevenSum = sumDailyTokenUsage(lastSeven);
    const sevenTotalCost = showCost
      ? estimateCalibratedUsageCostUsd(lastSevenSum, costMultiplier)
      : 0;
    const avgCost = lastSeven.length > 0 ? sevenTotalCost / lastSeven.length : 0;
    const avgTokens = lastSeven.length > 0 ? Math.round(lastSevenSum.totalTokens / lastSeven.length) : 0;
    return {
      maxBarValue: max > 0 ? max : 1,
      peakIndex: peak,
      activeDays: active,
      sevenDayAvgCostUsd: avgCost,
      sevenDayAvgTokens: avgTokens,
    };
  }, [costMultiplier, isCostBars, recent, showCost]);
  const fullDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", weekday: "short" }), [locale]);
  const shortDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }), [locale]);

  const inspected = hoveredIndex !== null ? recent[hoveredIndex] ?? null : null;
  const todayPoint = recent.length > 0 ? recent[recent.length - 1] ?? null : null;
  const freshOf = (day: SessionDailyTokenUsage): number => Math.max(0, day.totalTokens - Math.max(0, day.cachedInputTokens));

  let body: ReactNode;
  if (failed) {
    body = <p className="workbench-daily-state is-error" role="alert">{l("Daily usage could not be loaded. Refresh usage to retry.", "无法读取每日用量，请刷新用量后重试。")}</p>;
  } else if (loading) {
    body = <p className="workbench-daily-state" role="status">{l("Loading daily usage…", "正在读取每日用量…")}</p>;
  } else if (activeDays === 0) {
    body = <p className="workbench-daily-state">{l(`No token usage in the last ${selectedDays} days.`, `近 ${selectedDays} 天暂无 Token 消耗记录。`)}</p>;
  } else {
    const axisIndices = [...new Set([0, Math.floor((recent.length - 1) / 3), Math.floor(((recent.length - 1) * 2) / 3), recent.length - 1])];
    const inspectedCost = inspected ? costOf(inspected) : 0;
    const todayCost = todayPoint ? costOf(todayPoint) : 0;
    body = (
      <>
        <div className="workbench-daily-readout" aria-live="polite">
          {inspected ? (
            <>
              <strong>
                {hoveredIndex === recent.length - 1
                  ? `${fullDate.format(inspected.dayStart)} (${l("Today", "今天")})`
                  : fullDate.format(inspected.dayStart)}
              </strong>
              <span className="workbench-daily-readout-detail">
                {isTokensMode ? (
                  <>
                    {l(
                      `${formatTokenCount(inspected.totalTokens)} total`,
                      `总计 ${formatTokenCount(inspected.totalTokens)} Token`,
                    )}
                    {showCost && inspected.totalTokens > 0 ? ` (≈ ${formatUsd(inspectedCost)})` : ""}
                    {" · "}
                    {l(
                      `${formatTokenCount(inspected.cachedInputTokens)} cache read · ${formatTokenCount(freshOf(inspected))} fresh`,
                      `缓存读取 ${formatTokenCount(inspected.cachedInputTokens)} · 新增 ${formatTokenCount(freshOf(inspected))}`,
                    )}
                  </>
                ) : (
                  <>
                    {showCost && inspected.totalTokens > 0 ? `≈ ${formatUsd(inspectedCost)} · ` : ""}
                    {l(
                      `${formatTokenCount(inspected.totalTokens)} total · ${formatTokenCount(inspected.cachedInputTokens)} cache read · ${formatTokenCount(freshOf(inspected))} fresh`,
                      `总计 ${formatTokenCount(inspected.totalTokens)} · 缓存读取 ${formatTokenCount(inspected.cachedInputTokens)} · 新增 ${formatTokenCount(freshOf(inspected))}`,
                    )}
                  </>
                )}
              </span>
            </>
          ) : (
            <>
              <span className="workbench-daily-readout-detail">
                {isTokensMode && todayPoint && todayPoint.totalTokens > 0
                  ? l(
                      `Today ${formatTokenCount(todayPoint.totalTokens)} Token${showCost ? ` (≈ ${formatUsd(todayCost)})` : ""} · ${activeDays} days active${sevenDayAvgTokens > 0 ? ` · 7d avg ${formatTokenCount(sevenDayAvgTokens)}/d` : ""}`,
                      `今天 ${formatTokenCount(todayPoint.totalTokens)} Token${showCost ? ` (≈ ${formatUsd(todayCost)})` : ""} · 活跃 ${activeDays} 天${sevenDayAvgTokens > 0 ? ` · 7 日均 ${formatTokenCount(sevenDayAvgTokens)}/天` : ""}`,
                    )
                  : showCost && todayPoint && todayPoint.totalTokens > 0
                    ? l(
                        `Today ≈ ${formatUsd(todayCost)} (${formatTokenCount(todayPoint.totalTokens)}) · ${activeDays} days active${sevenDayAvgCostUsd > 0 ? ` · 7d avg ≈ ${formatUsd(sevenDayAvgCostUsd)}/d` : ""}`,
                        `今天 ≈ ${formatUsd(todayCost)} (${formatTokenCount(todayPoint.totalTokens)}) · 活跃 ${activeDays} 天${sevenDayAvgCostUsd > 0 ? ` · 7 日均 ≈ ${formatUsd(sevenDayAvgCostUsd)}/天` : ""}`,
                      )
                    : l(
                        `${activeDays} days active${isTokensMode && sevenDayAvgTokens > 0 ? ` · 7d avg ${formatTokenCount(sevenDayAvgTokens)}/d` : !isTokensMode && showCost && sevenDayAvgCostUsd > 0 ? ` · 7d avg ≈ ${formatUsd(sevenDayAvgCostUsd)}/d` : ""}`,
                        `活跃 ${activeDays} 天${isTokensMode && sevenDayAvgTokens > 0 ? ` · 7 日均 ${formatTokenCount(sevenDayAvgTokens)}/天` : !isTokensMode && showCost && sevenDayAvgCostUsd > 0 ? ` · 7 日均 ≈ ${formatUsd(sevenDayAvgCostUsd)}/天` : ""}`,
                      )}
              </span>
              {isCostBars ? (
                <span className="workbench-daily-legend" aria-hidden="true">
                  <span><i className="is-cost" />{l("Est. USD", "估算花费")}</span>
                </span>
              ) : (
                <span className="workbench-daily-legend" aria-hidden="true">
                  <span><i className="is-fresh" />{l("Fresh", "新增")}</span>
                  <span><i className="is-cache" />{l("Cache read", "缓存读取")}</span>
                </span>
              )}
            </>
          )}
        </div>
        <div
          className="workbench-daily-bars"
          data-dense={recent.length > 45 ? "true" : undefined}
          role="group"
          aria-label={isCostBars ? l(`Daily estimated spend, last ${selectedDays} days`, `近 ${selectedDays} 天每日估算花费`) : l(`Daily token usage, last ${selectedDays} days`, `近 ${selectedDays} 天每日用量`)}
          onPointerLeave={() => setHoveredIndex(null)}
        >
          {recent.map((day, index) => {
            const total = Math.max(0, day.totalTokens);
            const dayCost = costOf(day);
            const metricValue = isCostBars ? dayCost : total;
            const heightPct = total > 0 ? Math.max(6, Math.round((metricValue / maxBarValue) * 100)) : 2;
            const freshPct = total > 0 ? Math.round((freshOf(day) / total) * 100) : 0;
            const isToday = index === recent.length - 1;
            const className = [
              "workbench-daily-bar",
              index === hoveredIndex ? "is-hovered" : "",
              index === peakIndex ? "is-peak" : "",
              isToday ? "is-today" : "",
              total === 0 ? "is-zero" : "",
            ].filter(Boolean).join(" ");
            const labelCost = showCost && total > 0 ? ` (≈ ${formatUsd(dayCost)})` : "";
            return (
              <button
                key={day.dayStart}
                type="button"
                className={className}
                aria-label={l(
                  `${fullDate.format(day.dayStart)}: ${formatTokenCount(total)} tokens${labelCost}`,
                  `${fullDate.format(day.dayStart)}：${formatTokenCount(total)} Token${labelCost}`,
                )}
                onPointerEnter={() => setHoveredIndex(index)}
                onFocus={() => setHoveredIndex(index)}
                onBlur={() => setHoveredIndex(null)}
                onClick={() => onSelectDay(day)}
              >
                <span
                  className={isCostBars ? "workbench-daily-cost-bar" : "workbench-daily-stack"}
                  style={{ height: `${heightPct}%` }}
                >
                  {isCostBars ? null : <span className="workbench-daily-fresh" style={{ height: `${freshPct}%` }} />}
                </span>
              </button>
            );
          })}
        </div>
        <div className="workbench-daily-axis" aria-hidden="true">
          {axisIndices.map((index) => (
            <span key={index}>
              {index === recent.length - 1 ? l("Today", "今天") : shortDate.format(recent[index]!.dayStart)}
            </span>
          ))}
        </div>
      </>
    );
  }

  return (
    <section className="workbench-surface-card workbench-daily-card" aria-label={l("Activity bar chart", "活跃柱状图")}>
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Activity", "活跃趋势")}</strong>
          <span className="workbench-head-caption">{l(`${selectedDays} days`, `近 ${selectedDays} 天`)}</span>
        </div>
        <div className="workbench-heatmap-controls">
          <div className="workbench-pool-tabs" role="group" aria-label={l("Bar chart span", "柱状图跨度")}>
            {DAILY_SPAN_OPTIONS.map((days) => (
              <button
                key={days}
                type="button"
                className={selectedDays === days ? "is-active" : ""}
                aria-pressed={selectedDays === days}
                onClick={() => chooseDays(days)}
              >
                {l(`${days}D`, `${days}天`)}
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
      {body}
    </section>
  );
});
