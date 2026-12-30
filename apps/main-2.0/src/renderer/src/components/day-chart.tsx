import type { ReactElement, ReactNode } from "react";
import { localize, type LanguageMode } from "../language";

/** The days the library pages look back. */
export const LIBRARY_DAYS = 90;

/** One bar per day, so that when something is used shows at a glance. `days` is keyed by local midnight. */
export function DayChart({ days, label, language, children }: { days: ReadonlyMap<number, number>; label: string; language: LanguageMode; children: ReactNode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const today = new Date();
  const bars = Array.from({ length: LIBRARY_DAYS }, (_, index) => {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (LIBRARY_DAYS - 1 - index)).getTime();
    return { day, count: days.get(day) ?? 0 };
  });
  const highest = Math.max(1, ...bars.map(({ count }) => count));
  const date = (day: number) => new Date(day).toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", { month: "numeric", day: "numeric" });
  const title = ({ day, count }: typeof bars[number]) => l(`${date(day)}: ${count}`, `${date(day)}：${count} 次`);
  return (
    <section className="skill-card skill-chart" aria-label={label}>
      <p>{children}</p>
      <div className="skill-chart-bars" aria-hidden="true">
        {bars.map((bar) => (
          <span key={bar.day} title={bar.count ? title(bar) : undefined}>
            {bar.count ? <i className="is-used" style={{ height: `${Math.max(14, (bar.count / highest) * 100)}%` }} /> : <i />}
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
