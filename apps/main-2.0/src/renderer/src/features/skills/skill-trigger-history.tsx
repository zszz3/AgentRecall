import { useMemo, useState, type ReactElement } from "react";
import type { SkillTrigger } from "../../../../core/session-store";
import { localize, type LanguageMode } from "../../language";
import { Button } from "../../ui/primitives";
import { AgentIcon } from "../sessions/agent-icon";

export const SKILL_USE_DAYS = 90;
const PAGE = 100;

function dayStart(time: number): number {
  return new Date(time).setHours(0, 0, 0, 0);
}

function groupByDay(triggers: readonly SkillTrigger[]): Map<number, SkillTrigger[]> {
  const days = new Map<number, SkillTrigger[]>();
  for (const trigger of triggers) {
    const day = dayStart(trigger.occurredAt);
    const list = days.get(day);
    if (list) list.push(trigger);
    else days.set(day, [trigger]);
  }
  return days;
}

/** One bar per day, so that when a Skill is used shows at a glance. */
export function SkillTriggerChart({ triggers, language }: { triggers: readonly SkillTrigger[]; language: LanguageMode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const bars = useMemo(() => {
    const byDay = groupByDay(triggers);
    const today = new Date();
    return Array.from({ length: SKILL_USE_DAYS }, (_, index) => {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (SKILL_USE_DAYS - 1 - index)).getTime();
      return { day, count: byDay.get(day)?.length ?? 0 };
    });
  }, [triggers]);
  const highest = Math.max(1, ...bars.map(({ count }) => count));
  const usedDays = bars.filter(({ count }) => count > 0).length;
  const label = (day: number) => new Date(day).toLocaleDateString(language === "zh" ? "zh-CN" : "en-US", { month: "numeric", day: "numeric" });

  return (
    <section className="skill-card skill-chart" aria-label={l("Uses per day", "每天触发次数")}>
      <p>
        <strong>{triggers.length}</strong>
        {l(`uses on ${usedDays} of the last ${SKILL_USE_DAYS} days`, `次触发，分布在近 ${SKILL_USE_DAYS} 天的 ${usedDays} 天里`)}
      </p>
      <div className="skill-chart-bars" aria-hidden="true">
        {bars.map(({ day, count }) => (
          <span key={day} title={count ? l(`${label(day)}: ${count}`, `${label(day)}：${count} 次`) : undefined}>
            <i className={count ? "is-used" : undefined} style={count ? { height: `${Math.max(14, (count / highest) * 100)}%` } : undefined} />
          </span>
        ))}
      </div>
      <div className="skill-chart-axis" aria-hidden="true">
        <span>{label(bars[0]!.day)}</span>
        <span>{label(bars[30]!.day)}</span>
        <span>{label(bars[60]!.day)}</span>
        <span>{l("Today", "今天")}</span>
      </div>
    </section>
  );
}

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function SkillTriggerList({ triggers, language, onOpen }: {
  triggers: readonly SkillTrigger[];
  language: LanguageMode;
  onOpen(trigger: SkillTrigger): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [shown, setShown] = useState(PAGE);
  const locale = language === "zh" ? "zh-CN" : "en-US";
  if (triggers.length === 0) {
    return <p className="skill-empty-note">{l(`Not used in the last ${SKILL_USE_DAYS} days.`, `近 ${SKILL_USE_DAYS} 天没有触发过。`)}</p>;
  }
  return (
    <div className="skill-history">
      {[...groupByDay(triggers.slice(0, shown))].map(([day, items]) => (
        <section key={day}>
          <h4>
            <strong>{new Date(day).toLocaleDateString(locale, { month: "long", day: "numeric" })}</strong>
            {new Date(day).toLocaleDateString(locale, { weekday: "short" })}
          </h4>
          <ul>
            {items.map((trigger) => (
              <li key={trigger.spanId ?? trigger.turnId}>
                <button type="button" onClick={() => onOpen(trigger)}>
                  <time dateTime={new Date(trigger.occurredAt).toISOString()}>
                    {new Date(trigger.occurredAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })}
                  </time>
                  <AgentIcon source={trigger.source} size={16} />
                  <span className="skill-history-title">{trigger.sessionTitle}</span>
                  <span className="skill-history-prompt">
                    {trigger.prompt ? l(`“${trigger.prompt}”`, `「${trigger.prompt}」`) : l("In a subagent", "子代理里触发")}
                  </span>
                  <span className="skill-history-project">{folderName(trigger.projectPath)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {triggers.length > shown ? (
        <Button size="sm" onClick={() => setShown(shown + PAGE)}>{l("Show earlier", "显示更早的")}</Button>
      ) : null}
    </div>
  );
}
