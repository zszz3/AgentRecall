import { useMemo, useState, type ReactElement } from "react";
import type { SkillTrigger } from "../../../../core/session-store";
import { DayChart, LIBRARY_DAYS } from "../../components/day-chart";
import { localize, type LanguageMode } from "../../language";
import { Button } from "../../ui/primitives";
import { AgentIcon } from "../sessions/agent-icon";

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

export function SkillTriggerChart({ triggers, language }: { triggers: readonly SkillTrigger[]; language: LanguageMode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const days = useMemo(() => new Map([...groupByDay(triggers)].map(([day, { length }]) => [day, length])), [triggers]);
  return (
    <DayChart days={days} label={l("Uses per day", "每天触发次数")} language={language}>
      <div className="skill-chart-kpi">
        <strong>{triggers.length}</strong>
        <span>{l("uses", "次触发")}</span>
      </div>
      <small>{l(`Active on ${days.size} of the last ${LIBRARY_DAYS} days`, `近 ${LIBRARY_DAYS} 天活跃 ${days.size} 天`)}</small>
    </DayChart>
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
    return <p className="skill-empty-note">{l(`Not used in the last ${LIBRARY_DAYS} days.`, `近 ${LIBRARY_DAYS} 天没有触发过。`)}</p>;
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
