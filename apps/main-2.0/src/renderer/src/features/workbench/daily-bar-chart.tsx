import { useMemo, useState, type ReactElement, type ReactNode } from "react";
import type { SessionDailyTokenUsage } from "../../../../core/types";
import { formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";

const VISIBLE_DAYS = 30;

interface DailyBarChartProps {
  points: SessionDailyTokenUsage[];
  loading: boolean;
  failed: boolean;
  language: LanguageMode;
  headerAction?: ReactNode;
  onSelectDay: (day: SessionDailyTokenUsage) => void;
}

/** Last 30 days of token usage as stacked fresh/cache-read bars; a click filters sessions to that day. */
export function DailyBarChart({ points, loading, failed, language, headerAction, onSelectDay }: DailyBarChartProps): ReactElement {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const l = (en: string, zh: string) => localize(language, en, zh);
  const locale = language === "zh" ? "zh-CN" : "en-US";

  const recent = useMemo(() => points.slice(-VISIBLE_DAYS), [points]);
  const { maxTokens, peakIndex, activeDays } = useMemo(() => {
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
    return { maxTokens: Math.max(max, 1), peakIndex: peak, activeDays: active };
  }, [recent]);
  const fullDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", weekday: "short" }), [locale]);
  const shortDate = useMemo(() => new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric" }), [locale]);

  const inspected = hoveredIndex !== null ? recent[hoveredIndex] ?? null : null;
  const freshOf = (day: SessionDailyTokenUsage): number => Math.max(0, day.totalTokens - Math.max(0, day.cachedInputTokens));

  let body: ReactNode;
  if (failed) {
    body = <p className="workbench-daily-state is-error" role="alert">{l("Daily usage could not be loaded. Refresh usage to retry.", "无法读取每日用量，请刷新用量后重试。")}</p>;
  } else if (loading) {
    body = <p className="workbench-daily-state" role="status">{l("Loading daily usage…", "正在读取每日用量…")}</p>;
  } else if (activeDays === 0) {
    body = <p className="workbench-daily-state">{l("No token usage in the last 30 days.", "近 30 天暂无 Token 消耗记录。")}</p>;
  } else {
    const axisIndices = [...new Set([0, Math.floor((recent.length - 1) / 3), Math.floor(((recent.length - 1) * 2) / 3), recent.length - 1])];
    body = (
      <>
        <div className="workbench-daily-readout" aria-live="polite">
          {inspected ? (
            <>
              <strong>{fullDate.format(inspected.dayStart)}</strong>
              <span>
                {l(
                  `${formatTokenCount(inspected.totalTokens)} total · ${formatTokenCount(inspected.cachedInputTokens)} cache read · ${formatTokenCount(freshOf(inspected))} fresh`,
                  `总计 ${formatTokenCount(inspected.totalTokens)} · 缓存读取 ${formatTokenCount(inspected.cachedInputTokens)} · 新增 ${formatTokenCount(freshOf(inspected))}`,
                )}
              </span>
            </>
          ) : (
            <span>{l("Hover a day for its breakdown; click to list that day's sessions.", "悬停查看单日明细，点击查看当天会话。")}</span>
          )}
        </div>
        <div className="workbench-daily-bars" role="group" aria-label={l("Daily token usage, last 30 days", "近 30 天每日 Token 用量")} onPointerLeave={() => setHoveredIndex(null)}>
          {recent.map((day, index) => {
            const total = Math.max(0, day.totalTokens);
            const heightPct = total > 0 ? Math.max(6, Math.round((total / maxTokens) * 100)) : 2;
            const freshPct = total > 0 ? Math.round((freshOf(day) / total) * 100) : 0;
            const className = [
              "workbench-daily-bar",
              index === hoveredIndex ? "is-hovered" : "",
              index === peakIndex ? "is-peak" : "",
              total === 0 ? "is-zero" : "",
            ].filter(Boolean).join(" ");
            return (
              <button
                key={day.dayStart}
                type="button"
                className={className}
                aria-label={l(
                  `${fullDate.format(day.dayStart)}: ${formatTokenCount(total)} tokens`,
                  `${fullDate.format(day.dayStart)}：${formatTokenCount(total)} Token`,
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
    <section className="workbench-surface-card workbench-daily-card" aria-label={l("Daily token usage", "每日 Token 用量")}>
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Daily usage", "每日用量")}</strong>
          {!loading && !failed && activeDays > 0 ? (
            <span className="workbench-head-caption">{l(`${activeDays}/${recent.length} days active`, `近 ${recent.length} 天活跃 ${activeDays} 天`)}</span>
          ) : null}
        </div>
        <div className="workbench-panel-actions">
          <span className="workbench-daily-legend" aria-hidden="true">
            <span><i className="is-fresh" />{l("Fresh", "新增")}</span>
            <span><i className="is-cache" />{l("Cache read", "缓存读取")}</span>
          </span>
          {headerAction}
        </div>
      </header>
      {body}
    </section>
  );
}
