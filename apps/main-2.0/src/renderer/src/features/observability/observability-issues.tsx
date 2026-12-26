import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { formatMessageTime } from "../../../../core/format-session";
import {
  ISSUE_TREND_DAYS,
  summarizeCacheLossCauses,
  summarizeIssue,
  type CacheLossCause,
  type IssueKind,
  type IssueOccurrence,
  type IssueSummary,
  type ObservabilityIssueReport,
  type ObservabilityIssueStep,
  type ObservabilityIssueSteps,
} from "../../../../core/observability-issues";
import type { SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { MenuButton, type MenuItem } from "../../ui/menu";
import { AgentIcon } from "../sessions/agent-icon";
import {
  cacheLossCauseExplanation,
  cacheLossCauseLabel,
  describeModelCall,
  formatCharacters,
  formatIssueCost,
  formatWait,
  issueCostLabel,
  issueExplanation,
  issueKindLabel,
  issueSubtitle,
  issueTitle,
} from "./issue-copy";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const IGNORED_KEY = "agent-recall.observability.ignored-problems.v1";
const SESSION_LIMIT = 12;

/** The part of a Turn that is enough to open its session there. */
export type TurnFocus = Pick<SessionTurnSummary, "id" | "turnIndex" | "sourceMessageIndex" | "startedAt">;
export type LoadIssueSteps = (target: { turnId: string; spanId: string | null }) => Promise<ObservabilityIssueSteps>;

type Agent = ObservabilityIssueReport["agents"][number];
type SortKey = "sessions" | "count" | "recent" | "spend";

function rangeStart(period: SessionStatsPeriod, now: number): number | null {
  if (period === "allTime") return null;
  if (period === "today") return new Date(now).setHours(0, 0, 0, 0);
  return now - (period === "sevenDay" ? WEEK_DAYS : ISSUE_TREND_DAYS) * DAY_MS;
}

function readIgnored(): Set<string> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(IGNORED_KEY) ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : []);
  } catch {
    // Unreadable storage or a malformed record must not hide problems.
    return new Set();
  }
}

function formatAgo(at: number, now: number, language: LanguageMode): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return localize(language, "just now", "刚刚");
  if (minutes < 60) return localize(language, `${minutes} min ago`, `${minutes} 分钟前`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return localize(language, `${hours} h ago`, `${hours} 小时前`);
  const days = Math.floor(hours / 24);
  return localize(language, `${days} d ago`, `${days} 天前`);
}

function compareBy(sort: SortKey) {
  return (a: IssueSummary, b: IssueSummary): number => {
    const bySessions = b.sessionCount - a.sessionCount || b.count - a.count || b.lastAt - a.lastAt;
    if (sort === "count") return b.count - a.count || bySessions;
    if (sort === "recent") return b.lastAt - a.lastAt;
    if (sort === "spend") return spend(b) - spend(a) || bySessions;
    return bySessions;
  };
}

function spend({ issue, cost }: IssueSummary): number {
  return issue.kind === "cacheLost" || issue.kind === "cacheIdle" ? cost : 0;
}

/** Problems found in the sessions of every agent, and the exact calls behind each of them. */
export function ObservabilityIssues({ report, loadedAt, period, language, harnessId, onHarnessChange, loadSteps, onOpenSession }: {
  report: ObservabilityIssueReport;
  loadedAt: number;
  period: SessionStatsPeriod;
  language: LanguageMode;
  /** Null for every agent. */
  harnessId: string | null;
  onHarnessChange: (harnessId: string | null) => void;
  loadSteps: LoadIssueSteps;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [kind, setKind] = useState<IssueKind | "ignored" | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("sessions");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [ignored, setIgnored] = useState(readIgnored);
  const [saveFailed, setSaveFailed] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const returnKey = useRef<string | null>(null);

  const agents = useMemo(() => new Map(report.agents.map((agent) => [agent.harnessId, agent])), [report]);
  const summaries = useMemo(() => {
    const since = rangeStart(period, loadedAt);
    return report.issues.flatMap((issue) => summarizeIssue(issue, since, loadedAt) ?? []);
  }, [loadedAt, period, report]);
  const ofAgent = summaries.filter(({ issue }) => harnessId === null || issue.harnessId === harnessId);
  const active = ofAgent.filter(({ issue }) => !ignored.has(issue.key));
  const ignoredCount = ofAgent.length - active.length;
  const needle = query.trim().toLowerCase();
  const shown = (kind === "ignored" ? ofAgent.filter(({ issue }) => ignored.has(issue.key)) : active)
    .filter((summary) => {
      const { issue, occurrences } = summary;
      if (kind !== null && kind !== "ignored" && issue.kind !== kind) return false;
      if (!needle) return true;
      return [issueTitle(issue, language), issueSubtitle(summary, language).text].some((text) => text.toLowerCase().includes(needle))
        || occurrences.some((item) => report.sessionTitles[item.sessionKey]?.toLowerCase().includes(needle));
    })
    .sort(compareBy(sort));
  const selected = selectedKey === null ? undefined : report.issues.find((issue) => issue.key === selectedKey);

  useEffect(() => {
    setSaveFailed(false);
    if (selectedKey !== null || returnKey.current === null) return;
    // Back from a problem: continue where the reader left the list.
    const row = [...listRef.current?.querySelectorAll<HTMLButtonElement>(".issue-row") ?? []]
      .find((item) => item.dataset.issue === returnKey.current);
    returnKey.current = null;
    row?.focus({ preventScroll: true });
  }, [selectedKey]);

  const toggleIgnored = (key: string) => {
    const next = readIgnored();
    if (!next.delete(key)) next.add(key);
    try {
      window.localStorage.setItem(IGNORED_KEY, JSON.stringify([...next]));
      setIgnored(next);
      setSaveFailed(false);
    } catch {
      // Storage may be full or disabled; the choice would be lost on the next start.
      setSaveFailed(true);
    }
  };

  const kinds = new Map<IssueKind, number>();
  for (const { issue } of active) kinds.set(issue.kind, (kinds.get(issue.kind) ?? 0) + 1);
  const agentCounts = new Map<string, number>();
  for (const { issue } of summaries) if (!ignored.has(issue.key)) agentCounts.set(issue.harnessId, (agentCounts.get(issue.harnessId) ?? 0) + 1);
  const sorts: Record<SortKey, string> = {
    sessions: l("Most sessions affected", "影响的会话最多"),
    count: l("Most frequent", "次数最多"),
    recent: l("Most recent", "最近发生"),
    spend: l("Most extra spend", "多花的钱最多"),
  };
  const agentItems: MenuItem[] = [
    { key: "all", label: l("All agents", "所有 Agent"), checked: harnessId === null, onSelect: () => onHarnessChange(null) },
    ...report.agents.map((agent) => ({
      key: agent.harnessId, label: agent.label, icon: <AgentIcon source={agent.iconSource} size={14} decorative />,
      count: agentCounts.get(agent.harnessId) ?? 0, checked: harnessId === agent.harnessId, onSelect: () => onHarnessChange(agent.harnessId),
    })),
  ];
  const kindItems: MenuItem[] = [
    { key: "all", label: l("All types", "所有类型"), checked: kind === null, onSelect: () => setKind(null) },
    ...[...kinds].sort((a, b) => Number(a[0] === "other") - Number(b[0] === "other") || b[1] - a[1]).map(([value, count]) => ({
      key: value, label: issueKindLabel(value, language), count, checked: kind === value, onSelect: () => setKind(value),
    })),
    {
      key: "ignored", section: l("Hidden from the list", "不在列表里显示"), label: l("Ignored", "已忽略"), count: ignoredCount,
      checked: kind === "ignored", onSelect: () => setKind("ignored"),
    },
  ];
  const isFiltered = harnessId !== null || kind !== null || needle !== "";
  const menuText = (text: string) => <>{text}<ChevronDown size={13} aria-hidden="true" /></>;

  return (
    <div className="issue-view">
      {selected ? (
        <IssueDetail
          key={`${selected.key} ${period}`}
          summary={summaries.find(({ issue }) => issue === selected) ?? null}
          title={issueTitle(selected, language)}
          agent={agents.get(selected.harnessId)}
          sessionTitles={report.sessionTitles}
          firstAt={selected.occurrences[0]!.at}
          now={loadedAt}
          period={period}
          language={language}
          isIgnored={ignored.has(selected.key)}
          saveFailed={saveFailed}
          loadSteps={loadSteps}
          onBack={() => {
            returnKey.current = selected.key;
            setSelectedKey(null);
          }}
          onToggleIgnored={() => toggleIgnored(selected.key)}
          onOpenSession={onOpenSession}
        />
      ) : null}
      <div className="issue-list-view" hidden={Boolean(selected)}>
        <div className="issue-filters">
          <MenuButton className="obs-select" label="Agent" items={agentItems}
            text={menuText(harnessId === null ? l("All agents", "所有 Agent") : agents.get(harnessId)?.label ?? harnessId)} />
          <MenuButton className="obs-select" label={l("Problem type", "问题类型")} items={kindItems}
            text={menuText(kind === null ? l("All types", "所有类型") : kind === "ignored" ? l("Ignored", "已忽略") : issueKindLabel(kind, language))} />
          <label className="obs-search">
            <Search size={13} aria-hidden="true" />
            <input type="search" value={query} aria-label={l("Search problems", "搜索问题")}
              placeholder={l("Search error text, tools or sessions", "搜索报错内容、工具或会话")} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <MenuButton className="obs-select" label={l("Sort", "排序")} text={menuText(sorts[sort])}
            items={(Object.keys(sorts) as SortKey[]).map((key) => ({ key, label: sorts[key], checked: sort === key, onSelect: () => setSort(key) }))} />
          <span className="obs-muted">{l(`${shown.length} problems`, `${shown.length} 个问题`)}</span>
        </div>
        <div className="issue-list">
          <div className="issue-head" aria-hidden="true">
            <span>{l("Problem", "问题")}</span>
            <span className="issue-recent">{l("Last seen", "最近")}</span>
            <span>{l("30-day trend", "30 天趋势")}</span>
            <span className="issue-number">{l("Times", "次数")}</span>
            <span className="issue-number">{l("Sessions", "会话")}</span>
            <span className="issue-number">{l("Cost", "代价")}</span>
          </div>
          {shown.length > 0 ? (
            <ul ref={listRef}>
              {shown.map((summary) => (
                <li key={summary.issue.key}>
                  <IssueRow summary={summary} agent={agents.get(summary.issue.harnessId)} period={period} now={loadedAt} language={language}
                    onSelect={() => setSelectedKey(summary.issue.key)} />
                </li>
              ))}
            </ul>
          ) : (
            <div className="obs-state">
              <strong>{isFiltered && summaries.length > 0 ? l("No problems match these filters", "没有符合条件的问题") : l("No problems found in this period", "这段时间没有发现问题")}</strong>
              {isFiltered && summaries.length > 0 ? (
                <button type="button" className="obs-button" onClick={() => { onHarnessChange(null); setKind(null); setQuery(""); }}>
                  {l("Clear filters", "清除筛选")}
                </button>
              ) : (
                <span className="obs-muted">
                  {l("A problem is listed when it affects at least two sessions or happens at least three times.", "同一个问题影响 2 个以上会话，或出现 3 次以上，才会列在这里。")}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TrendBars({ daily, period, label }: { daily: readonly number[]; period: SessionStatsPeriod; label: string }): ReactElement {
  const peak = Math.max(...daily);
  const highlighted = period === "today" ? 1 : period === "sevenDay" ? WEEK_DAYS : daily.length;
  return (
    <span className="issue-bars" role="img" aria-label={label}>
      {daily.map((count, index) => (
        <i key={index} data-in-range={index >= daily.length - highlighted || undefined}
          style={{ height: count > 0 ? `${Math.max(6, (count / peak) * 100)}%` : 0 }} />
      ))}
    </span>
  );
}

function IssueRow({ summary, agent, period, now, language, onSelect }: {
  summary: IssueSummary;
  agent: Agent | undefined;
  period: SessionStatsPeriod;
  now: number;
  language: LanguageMode;
  onSelect: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { issue, count, sessionCount, cost, lastAt, daily, trend } = summary;
  const subtitle = issueSubtitle(summary, language);
  const trends = { new: l("New", "新出现"), more: l("More", "变多了"), less: l("Fewer", "变少了") } as const;
  return (
    <button type="button" className="issue-row" data-issue={issue.key} onClick={onSelect}>
      <span className="issue-copy">
        <span>
          <strong>{issueTitle(issue, language)}</strong>
          {agent ? <span className="issue-agent"><AgentIcon source={agent.iconSource} size={14} decorative />{agent.label}</span> : null}
        </span>
        <small data-recorded={subtitle.isRecorded || undefined}>{subtitle.text}</small>
      </span>
      <span className="issue-recent">{formatAgo(lastAt, now, language)}</span>
      <span className="issue-trend">
        <TrendBars daily={daily} period={period} label={l("Occurrences per day over the last 30 days", "最近 30 天每天的次数")} />
        {trend ? <em data-trend={trend}>{trends[trend]}</em> : null}
      </span>
      <span className="issue-number"><b>{count.toLocaleString()}</b></span>
      <span className="issue-number">{sessionCount.toLocaleString()}</span>
      <span className="issue-number">{formatIssueCost(issue.kind, cost, language)}</span>
    </button>
  );
}

const occurrenceKey = ({ turnId, spanId, at }: IssueOccurrence): string => `${spanId ?? turnId} ${at}`;

type StepsState = { key: string; steps: ObservabilityIssueSteps | null };

function IssueDetail({ summary, title, agent, sessionTitles, firstAt, now, period, language, isIgnored, saveFailed, loadSteps, onBack, onToggleIgnored, onOpenSession }: {
  /** Null when the problem did not occur in the chosen period. */
  summary: IssueSummary | null;
  title: string;
  agent: Agent | undefined;
  sessionTitles: Record<string, string>;
  firstAt: number;
  now: number;
  period: SessionStatsPeriod;
  language: LanguageMode;
  isIgnored: boolean;
  saveFailed: boolean;
  loadSteps: LoadIssueSteps;
  onBack: () => void;
  onToggleIgnored: () => void;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => backRef.current?.focus({ preventScroll: true }), []);
  const back = (
    <button ref={backRef} type="button" className="issue-back" onClick={onBack}>
      <ArrowLeft size={13} aria-hidden="true" />
      {l("Back to problems", "返回问题列表")}
    </button>
  );
  const agentName = agent ? <span className="issue-agent"><AgentIcon source={agent.iconSource} size={14} decorative />{agent.label}</span> : null;
  if (!summary) {
    return (
      <div className="issue-detail">
        <header className="issue-detail-head"><div><nav>{back}{agentName}</nav><h2>{title}</h2></div></header>
        <div className="obs-state"><strong>{l("This did not happen in this period", "这段时间没有出现过")}</strong></div>
      </div>
    );
  }
  const { issue, count, sessionCount, cost, daily, previousWeekCount, occurrences, lastAt } = summary;
  const subtitle = issueSubtitle(summary, language);
  const costLabel = issueCostLabel(issue.kind, language);
  return (
    <div className="issue-detail">
      <header className="issue-detail-head">
        <div>
          <nav>{back}{agentName}</nav>
          <h2>{title}</h2>
          <p data-recorded={subtitle.isRecorded || undefined} title={subtitle.text}>{subtitle.text}</p>
        </div>
        <dl>
          <div><dt>{l("Times", "次数")}</dt><dd>{count.toLocaleString()}</dd></div>
          <div><dt>{l("Sessions", "会话")}</dt><dd>{sessionCount.toLocaleString()}</dd></div>
          {costLabel ? <div><dt>{costLabel.total}</dt><dd>{formatIssueCost(issue.kind, cost, language)}</dd></div> : null}
        </dl>
      </header>
      <IssueOccurrences
        issue={issue}
        occurrences={occurrences}
        sessionTitles={sessionTitles}
        language={language}
        loadSteps={loadSteps}
        onOpenSession={onOpenSession}
        trend={(
          <div className="issue-chart">
            <TrendBars daily={daily} period={period} label={l("Occurrences per day over the last 30 days", "最近 30 天每天的次数")} />
            <span>{l("30 days ago", "30 天前")}</span><span>{l("Today", "今天")}</span>
          </div>
        )}
        facts={[
          [l("Last seen", "最近一次"), formatAgo(lastAt, now, language)],
          [period === "allTime" ? l("First seen", "首次出现") : l("First seen in 30 days", "30 天内首次"), formatAgo(firstAt, now, language)],
          [l("Last 7 days", "最近 7 天"), l(`${daily.slice(-WEEK_DAYS).reduce((sum, value) => sum + value, 0)} times`, `${daily.slice(-WEEK_DAYS).reduce((sum, value) => sum + value, 0)} 次`)],
          [l("7 days before that", "再往前 7 天"), l(`${previousWeekCount} times`, `${previousWeekCount} 次`)],
        ]}
        footer={(
          <section>
            <button type="button" className="obs-button" aria-pressed={isIgnored} onClick={onToggleIgnored}>
              {isIgnored ? l("Stop ignoring", "取消忽略") : l("Ignore this problem", "忽略这个问题")}
            </button>
            {saveFailed ? (
              <p role="alert">{l("Not saved. Check this device's storage and try again.", "没有保存，请检查本机存储后再试。")}</p>
            ) : isIgnored ? (
              <p role="status">{l("Ignored. The list no longer shows it; find it again under Problem type.", "已忽略，列表里不再显示。可以在“问题类型”里找回。")}</p>
            ) : null}
          </section>
        )}
      />
    </div>
  );
}

function IssueOccurrences({ issue, occurrences: allOccurrences, sessionTitles, language, trend, facts, footer, loadSteps, onOpenSession }: {
  issue: IssueSummary["issue"];
  occurrences: readonly IssueOccurrence[];
  sessionTitles: Record<string, string>;
  language: LanguageMode;
  trend: ReactElement;
  facts: ReadonlyArray<readonly [string, string]>;
  footer: ReactElement;
  loadSteps: LoadIssueSteps;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const causes = useMemo(() => summarizeCacheLossCauses(allOccurrences), [allOccurrences]);
  const [cause, setCause] = useState<CacheLossCause | null>(null);
  // A refresh can drop the last occurrence of the chosen cause.
  const activeCause = causes.some((entry) => entry.cause === cause) ? cause : null;
  const occurrences = useMemo(
    () => activeCause === null ? allOccurrences : allOccurrences.filter((item) => item.modelCall?.cause === activeCause),
    [activeCause, allOccurrences],
  );
  const last = occurrences.length - 1;
  // Kept by identity, so a refresh that finds newer occurrences does not move the reader.
  const [currentKey, setCurrentKey] = useState(() => occurrenceKey(occurrences[last]!));
  const found = occurrences.findIndex((item) => occurrenceKey(item) === currentKey);
  const index = found >= 0 ? found : last;
  const current = occurrences[index]!;
  const { turnId, spanId } = current;
  const [state, setState] = useState<StepsState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [sessionLimit, setSessionLimit] = useState(SESSION_LIMIT);
  const stepsKey = `${turnId} ${spanId}`;

  useEffect(() => {
    let isCurrent = true;
    const settle = (steps: ObservabilityIssueSteps | null) => {
      if (isCurrent) setState({ key: stepsKey, steps });
    };
    setState((previous) => previous?.key === stepsKey && previous.steps ? previous : null);
    loadSteps({ turnId, spanId }).then(settle, () => settle(null));
    return () => {
      isCurrent = false;
    };
  }, [attempt, loadSteps, spanId, stepsKey, turnId]);

  const go = (next: number) => setCurrentKey(occurrenceKey(occurrences[next]!));
  const sessions = useMemo(() => {
    const groups = new Map<string, { sessionKey: string; count: number; cost: number; latest: number }>();
    occurrences.forEach((item, latest) => {
      const group = groups.get(item.sessionKey) ?? { sessionKey: item.sessionKey, count: 0, cost: 0, latest };
      group.count += 1;
      group.cost += item.cost;
      group.latest = latest;
      groups.set(item.sessionKey, group);
    });
    return [...groups.values()].sort((a, b) => b.count - a.count || b.latest - a.latest);
  }, [occurrences]);
  const costLabel = issueCostLabel(issue.kind, language);
  const worst = occurrences.reduce((best, item, candidate) => (item.cost > occurrences[best]!.cost ? candidate : best), 0);
  const position = (index + 1).toLocaleString();
  const total = occurrences.length.toLocaleString();
  const sessionTitle = (sessionKey: string) => sessionTitles[sessionKey] ?? sessionKey;

  const openInTrajectory = () => {
    if (spanId === null) {
      onOpenSession(current.sessionKey, { id: turnId, turnIndex: current.turnIndex, sourceMessageIndex: null, startedAt: null });
      return;
    }
    // The trajectory opens at the first call and steps through the rest, so start with this one.
    const inSession = (items: readonly IssueOccurrence[]) =>
      items.flatMap((item) => item.sessionKey === current.sessionKey && item.spanId !== null ? [item.spanId] : []);
    onOpenSession(current.sessionKey, [...new Set([...inSession(occurrences.slice(index)), ...inSession(occurrences.slice(0, index))])]);
  };

  return (
    <div className="issue-detail-body">
      <div className="issue-main">
        {trend}
        <div className="issue-nav">
          <b>{l(`${position} of ${total}`, `第 ${position} / ${total} 次`)}</b>
          <span className="issue-nav-session" title={sessionTitle(current.sessionKey)}>{sessionTitle(current.sessionKey)}</span>
          <span>{`${l(`Turn ${current.turnIndex + 1}`, `第 ${current.turnIndex + 1} 轮`)} · ${formatMessageTime(new Date(current.at).toISOString(), language === "zh" ? "zh" : "en")}`}</span>
          <button type="button" className="obs-button" aria-label={l("Previous occurrence", "上一次")} title={l("Previous occurrence", "上一次")}
            disabled={index === 0} onClick={() => go(index - 1)}><ChevronLeft size={14} aria-hidden="true" /></button>
          <button type="button" className="obs-button" aria-label={l("Next occurrence", "下一次")} title={l("Next occurrence", "下一次")}
            disabled={index === last} onClick={() => go(index + 1)}><ChevronRight size={14} aria-hidden="true" /></button>
          <button type="button" className="obs-button" disabled={index === last} onClick={() => go(last)}>{l("Latest", "最近一次")}</button>
          <button type="button" className="obs-button issue-open" onClick={openInTrajectory}>{l("Open in trajectory", "在轨迹中打开")}</button>
        </div>
        <IssueSteps state={state?.key === stepsKey ? state : null} issue={issue} occurrence={current} language={language} onRetry={() => setAttempt((value) => value + 1)} />
      </div>
      <aside className="issue-side">
        {causes.length > 0 ? (
          <section className="issue-sessions issue-causes">
            <h3>{l("Causes", "原因")}</h3>
            {causes.map((entry) => (
              <button key={entry.cause} type="button" aria-pressed={activeCause === entry.cause}
                title={activeCause === entry.cause ? l("Show every cause", "显示所有原因") : l("Show only this cause", "只看这种原因")}
                onClick={() => setCause(activeCause === entry.cause ? null : entry.cause)}>
                <span>{cacheLossCauseLabel(entry.cause, language)}</span>
                <small>
                  {l(`${entry.count}×`, `${entry.count} 次`)}
                  {entry.cost > 0 ? ` · ${formatIssueCost(issue.kind, entry.cost, language)}` : ""}
                </small>
              </button>
            ))}
          </section>
        ) : null}
        <section>
          <h3>{current.modelCall?.cause
            ? l(`This time: ${cacheLossCauseLabel(current.modelCall.cause, language)}`, `这一次：${cacheLossCauseLabel(current.modelCall.cause, language)}`)
            : l("What happened", "怎么回事")}</h3>
          <p>{current.modelCall?.cause ? cacheLossCauseExplanation(current.modelCall.cause, language) : issueExplanation(issue.kind, language)}</p>
        </section>
        <section>
          <dl>
            {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
            {costLabel && occurrences[worst]!.cost > 0 ? (
              <div>
                <dt>{costLabel.worst}</dt>
                <dd><button type="button" className="obs-link" onClick={() => go(worst)}>{formatIssueCost(issue.kind, occurrences[worst]!.cost, language)}</button></dd>
              </div>
            ) : null}
          </dl>
        </section>
        <section className="issue-sessions">
          <h3>{l("Sessions it happened in", "出现在哪些会话")}</h3>
          {sessions.slice(0, sessionLimit).map((session) => (
            <button key={session.sessionKey} type="button" aria-current={session.sessionKey === current.sessionKey || undefined}
              title={sessionTitle(session.sessionKey)} onClick={() => go(session.latest)}>
              <span>{sessionTitle(session.sessionKey)}</span>
              <small>
                {l(`${session.count}×`, `${session.count} 次`)}
                {costLabel && session.cost > 0 ? ` · ${formatIssueCost(issue.kind, session.cost, language)}` : ""}
              </small>
            </button>
          ))}
          {sessions.length > sessionLimit ? (
            <button type="button" className="obs-link" onClick={() => setSessionLimit((limit) => limit + SESSION_LIMIT * 4)}>
              {l(`Show more (${sessions.length - sessionLimit} left)`, `显示更多（还有 ${sessions.length - sessionLimit} 个）`)}
            </button>
          ) : null}
        </section>
        {footer}
      </aside>
    </div>
  );
}

function IssueSteps({ state, issue, occurrence, language, onRetry }: {
  /** Null while the steps of this occurrence are being read. */
  state: StepsState | null;
  issue: IssueSummary["issue"];
  occurrence: IssueOccurrence;
  language: LanguageMode;
  onRetry: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (!state) return <div className="issue-steps-loading" aria-busy="true" aria-label={l("Loading steps", "正在读取步骤")}><span /><span /><span /></div>;
  if (!state.steps) {
    return (
      <div className="obs-state" role="alert">
        <strong>{l("Couldn't read the steps", "读取步骤失败")}</strong>
        <button type="button" className="obs-button" onClick={onRetry}>{l("Retry", "重试")}</button>
      </div>
    );
  }
  const { question, steps } = state.steps;
  const { modelCall, cost, spanId } = occurrence;
  const time = (at: number | null) => at === null ? "" : new Date(at).toLocaleTimeString(language === "zh" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const callRow = modelCall ? (
    <div key="model-call" className="issue-step issue-model-call">
      <span>{time(occurrence.at)}</span>
      <b>{modelCall.isSubagent ? l("Subagent", "子代理") : l("Model call", "模型调用")}</b>
      <span>{describeModelCall(modelCall, language)}</span>
      <span>{cost > 0 ? `+${formatIssueCost(issue.kind, cost, language)}` : l("No price", "没有价格")}</span>
    </div>
  ) : null;
  const callBefore = modelCall ? steps.findIndex((step) => step.startedAt !== null && step.startedAt >= occurrence.at) : -1;
  const stepRow = (step: ObservabilityIssueStep) => {
    const isHit = step.spanId === spanId && !modelCall;
    return (
      <div key={step.spanId} className={isHit ? "issue-step is-hit" : "issue-step"} data-failed={isHit && step.failed || undefined}>
        <span>{time(step.startedAt)}</span>
        <b title={step.name}>{step.name}</b>
        <code>{isHit ? step.input : step.input.replace(/\s+/gu, " ")}</code>
        <span>{step.durationMs === null ? "" : formatWait(step.durationMs, language)}</span>
        {isHit && step.result ? <code className="issue-result">{step.result}</code> : null}
        {isHit && issue.kind === "reread" ? (
          <span className="issue-result">{l(`Same content as before: ${formatCharacters(cost, language)} read again.`, `内容和之前读到的完全一样，${formatCharacters(cost, language)}又读了一遍。`)}</span>
        ) : null}
      </div>
    );
  };
  return (
    <div className="issue-steps">
      {question ? <div className="issue-step issue-question"><span /><b>{l("Your message", "你的提问")}</b><span>{question}</span><span /></div> : null}
      {callRow && callBefore < 0 && steps.length === 0 ? callRow : null}
      {steps.flatMap((step, position) => callRow && position === callBefore ? [callRow, stepRow(step)] : [stepRow(step)])}
      {callRow && callBefore < 0 && steps.length > 0 ? callRow : null}
      {steps.length === 0 ? <p className="obs-empty-line">{l("The agent called no tools in this turn.", "这一轮里 Agent 没有调用工具。")}</p> : null}
    </div>
  );
}
