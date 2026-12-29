import type { ReactElement, ReactNode } from "react";
import { localize, type LanguageMode } from "../language";

/** The days the library pages look back. */
export const LIBRARY_DAYS = 90;
export interface DayCount { calls: number; failures: number }

/** One bar per day, failures at the foot of it, so that when something is used shows at a glance. `days` is keyed by local midnight. */
export function DayChart({ days, label, language, children }: { days: ReadonlyMap<number, DayCount>; label: string; language: LanguageMode; children: ReactNode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const today = new Date();
  const bars = Array.from({ length: LIBRARY_DAYS }, (_, index) => {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (LIBRARY_DAYS - 1 - index)).getTime();
    return { day, ...(days.get(day) ?? { calls: 0, failures: 0 }) };
  });
  const highest = Math.max(1, ...bars.map(({ calls }) => calls));
  const date = (day: number) => new Date(day).toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", { month: "numeric", day: "numeric" });
  const title = ({ day, calls, failures }: typeof bars[number]) =>
    l(`${date(day)}: ${calls}${failures ? `, ${failures} failed` : ""}`, `${date(day)}：${calls} 次${failures ? `，失败 ${failures} 次` : ""}`);
  return (
    <section className="skill-card skill-chart" aria-label={label}>
      <p>{children}</p>
      <div className="skill-chart-bars" aria-hidden="true">
        {bars.map((bar) => (
          <span key={bar.day} title={bar.calls ? title(bar) : undefined}>
            {bar.calls ? (
              <i className="is-used" style={{ height: `${Math.max(14, (bar.calls / highest) * 100)}%` }}>
                {bar.failures ? <b style={{ height: `${Math.max(20, (bar.failures / bar.calls) * 100)}%` }} /> : null}
              </i>
            ) : <i />}
          </span>
        ))}
      </div>
      <div className="skill-chart-axis" aria-hidden="true">
        <span>{date(bars[0]!.day)}</span>
        <span>{date(bars[30]!.day)}</span>
        <span>{date(bars[60]!.day)}</span>
        <span>{l("Today", "今天")}</span>
      </div>
    </section>
  );
}
