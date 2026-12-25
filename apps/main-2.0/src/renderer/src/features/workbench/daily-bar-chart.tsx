import { memo, useMemo, useState, type ReactElement, type ReactNode } from "react";
import type { SessionDailyTokenUsage } from "../../../../core/types";
import { formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";
import { estimateCalibratedUsageCostUsd, formatUsd, sumDailyTokenUsage } from "./workbench-economics";

const VISIBLE_DAYS = 30;

interface DailyBarChartProps {
  points: SessionDailyTokenUsage[];
  loading: boolean;
  failed: boolean;
  language: LanguageMode;
  /** Calibrated multiplier for daily USD spend estimates; when omitted, only token counts are shown. */
  costMultiplier?: number;
  headerAction?: ReactNode;
  /** Optional summary block shown above the chart. */
  summary?: ReactNode;
  onSelectDay: (day: SessionDailyTokenUsage) => void;
}

/** Last 30 days of usage as stacked fresh/cache-read bars with daily spend readout; a click filters sessions to that day. */
export const DailyBarChart = memo(function DailyBarChart({
  points,
  loading,
  failed,
  language,
  costMultiplier,
  headerAction,
  summary,
  onSelectDay,
}: DailyBarChartProps): ReactElement {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const l = (en: string, zh: string) => localize(language, en, zh);
  const locale = language === "zh" ? "zh-CN" : "en-US";
  const showCost = typeof costMultiplier === "number" && Number.isFinite(costMultiplier) && costMultiplier > 0;

  const recent = useMemo(() => points.slice(-VISIBLE_DAYS), [points]);
  const { maxTokens, peakIndex, activeDays, sevenDayAvgCostUsd } = useMemo(() => {
    let max = 0;
    let peak = -1;
    let active = 0;
    recent.forEach((day, index) => {
      const total = Math.max(0, day.totalTokens);
      if (total > 0) active += 1;
      if (total > max) {
        max = total;
        peak = index;
      }
    });
    const lastSeven = recent.slice(-7);
    const sevenTotalCost = showCost
      ? estimateCalibratedUsageCostUsd(sumDailyTokenUsage(lastSeven), costMultiplier)
      : 0;
    const avgCost = lastSeven.length > 0 ? sevenTotalCost / lastSeven.length : 0;
    return { maxTokens: Math.max(max, 1), peakIndex: peak, activeDays: active, sevenDayAvgCostUsd: avgCost };
  }, [costMultiplier, recent, showCost]);
  const fullDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", weekday: "short" }), [locale]);
  const shortDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }), [locale]);

  const inspected = hoveredIndex !== null ? recent[hoveredIndex] ?? null : null;
  const todayPoint = recent.length > 0 ? recent[recent.length - 1] ?? null : null;
  const freshOf = (day: SessionDailyTokenUsage): number => Math.max(0, day.totalTokens - Math.max(0, day.cachedInputTokens));
  const costOf = (day: SessionDailyTokenUsage): number =>
    showCost && day.totalTokens > 0 ? estimateCalibratedUsageCostUsd(day, costMultiplier) : 0;

  let body: ReactNode;
  if (failed) {
    body = <p className="workbench-daily-state is-error" role="alert">{l("Daily usage could not be loaded. Refresh usage to retry.", "无法读取每日用量，请刷新用量后重试。")}</p>;
  } else if (loading) {
    body = <p className="workbench-daily-state" role="status">{l("Loading daily usage…", "正在读取每日用量…")}</p>;
  } else if (activeDays === 0) {
    body = <p className="workbench-daily-state">{l("No token usage in the last 30 days.", "近 30 天暂无 Token 消耗记录。")}</p>;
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
              <span>
                {showCost && inspected.totalTokens > 0 ? `≈ ${formatUsd(inspectedCost)} · ` : ""}
                {l(
                  `${formatTokenCount(inspected.totalTokens)} total · ${formatTokenCount(inspected.cachedInputTokens)} cache read · ${formatTokenCount(freshOf(inspected))} fresh`,
                  `总计 ${formatTokenCount(inspected.totalTokens)} · 缓存读取 ${formatTokenCount(inspected.cachedInputTokens)} · 新增 ${formatTokenCount(freshOf(inspected))}`,
                )}
              </span>
            </>
          ) : (
            <>
              <span>
                {showCost && todayPoint && todayPoint.totalTokens > 0
                  ? l(
                      `Today ≈ ${formatUsd(todayCost)} (${formatTokenCount(todayPoint.totalTokens)}) · ${activeDays} days active`,
                      `今天 ≈ ${formatUsd(todayCost)} (${formatTokenCount(todayPoint.totalTokens)}) · 活跃 ${activeDays} 天`,
                    )
                  : l(`${activeDays} days active`, `活跃 ${activeDays} 天`)}
              </span>
              <span className="workbench-daily-legend" aria-hidden="true">
                <span><i className="is-fresh" />{l("Fresh", "新增")}</span>
                <span><i className="is-cache" />{l("Cache read", "缓存读取")}</span>
              </span>
            </>
          )}
        </div>
        <div className="workbench-daily-bars" role="group" aria-label={l("Daily token usage, last 30 days", "近 30 天每日用量")} onPointerLeave={() => setHoveredIndex(null)}>
          {recent.map((day, index) => {
            const total = Math.max(0, day.totalTokens);
            const heightPct = total > 0 ? Math.max(6, Math.round((total / maxTokens) * 100)) : 2;
            const freshPct = total > 0 ? Math.round((freshOf(day) / total) * 100) : 0;
            const isToday = index === recent.length - 1;
            const dayCost = costOf(day);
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
                <span className="workbench-daily-stack" style={{ height: `${heightPct}%` }}>
                  <span className="workbench-daily-fresh" style={{ height: `${freshPct}%` }} />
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
    <section className="workbench-surface-card workbench-daily-card" aria-label={l("Daily usage", "每日用量")}>
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Daily usage", "每日消耗")}</strong>
          <span className="workbench-head-caption">{l(`${VISIBLE_DAYS} days`, `近 ${VISIBLE_DAYS} 天`)}</span>
        </div>
        {(showCost && sevenDayAvgCostUsd > 0) || headerAction ? (
          <div className="workbench-panel-actions">
            {showCost && sevenDayAvgCostUsd > 0 ? (
              <span className="workbench-head-caption">
                {l(`7d avg ≈ ${formatUsd(sevenDayAvgCostUsd)}/d`, `7 日均 ≈ ${formatUsd(sevenDayAvgCostUsd)}/天`)}
              </span>
            ) : null}
            {headerAction}
          </div>
        ) : null}
      </header>
      {summary}
      {body}
    </section>
  );
});
