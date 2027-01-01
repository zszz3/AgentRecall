import type { ReactElement, ReactNode } from "react";
import { localize, type LanguageMode } from "../language";

/** The days the library pages look back. */
export const LIBRARY_DAYS = 90;
const SPARK_BUCKETS = 30;
const BUCKET_DAYS = LIBRARY_DAYS / SPARK_BUCKETS;

/** Compact inline 90-day activity sparkline aggregated into 3-day buckets. `days` is keyed by local midnight. */
export function DayChart({ days, label, language, children }: { days: ReadonlyMap<number, number>; label: string; language: LanguageMode; children: ReactNode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const today = new Date();
  const buckets = Array.from({ length: SPARK_BUCKETS }, (_, bucketIndex) => {
    const startOffset = LIBRARY_DAYS - 1 - bucketIndex * BUCKET_DAYS;
    const endOffset = startOffset - (BUCKET_DAYS - 1);
    const startDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - startOffset).getTime();
    const endDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - endOffset).getTime();
    let count = 0;
    for (let offset = startOffset; offset >= endOffset; offset -= 1) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset).getTime();
      count += days.get(day) ?? 0;
    }
    return { startDay, endDay, count };
  });
  const highest = Math.max(1, ...buckets.map(({ count }) => count));
  const date = (day: number) => new Date(day).toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", { month: "numeric", day: "numeric" });
  const title = ({ startDay, endDay, count }: typeof buckets[number]) =>
    l(`${date(startDay)}–${date(endDay)}: ${count}`, `${date(startDay)}–${date(endDay)}：${count} 次`);
  return (
    <div className="skill-chart" aria-label={label}>
      <div className="skill-chart-summary">{children}</div>
      <div className="skill-chart-bars" aria-hidden="true">
        {buckets.map((bucket) => (
          <span key={bucket.startDay} title={bucket.count ? title(bucket) : undefined}>
            {bucket.count ? <i className="is-used" style={{ height: `${Math.max(22, (bucket.count / highest) * 100)}%` }} /> : <i />}
          </span>
        ))}
      </div>
    </div>
  );
}
