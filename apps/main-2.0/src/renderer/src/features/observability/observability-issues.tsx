import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Search } from "lucide-react";
import {
  ISSUE_TREND_DAYS,
  summarizeCacheLossCauses,
  summarizeIssue,
  type IssueKind,
  type IssueOccurrence,
  type IssueStepsTarget,
  type IssueSummary,
  type ObservabilityIssueReport,
  type ObservabilityIssueStep,
  type ObservabilityIssueSteps,
} from "../../../../core/observability-issues";
import type { SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { Collapsible } from "../../ui/collapsible";
import { MenuButton, type MenuItem } from "../../ui/menu";
import { AgentIcon } from "../sessions/agent-icon";
import { cachedTokensLost, CacheLossPlace, CacheLossSteps, cacheLossStepsTarget } from "./cache-loss-detail";
import {
  cacheLossCauseLabel,
  cacheLossColumn,
  cacheLossFact,
  cacheLossSubject,
  formatCharacters,
  formatIssueCost,
  formatWait,
  issueCostLabel,
  issueExplanation,
  issueKindLabel,
  issueSubtitle,
  issueTitle,
  type IssueSubject,
} from "./issue-copy";

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const IGNORED_KEY = "agent-recall.observability.ignored-problems.v1";
const OCCURRENCE_LIMIT = 200;

/** The part of a Turn that is enough to open its session there. */
export type TurnFocus = Pick<SessionTurnSummary, "id" | "turnIndex" | "sourceMessageIndex" | "startedAt">;
export type LoadIssueSteps = (target: IssueStepsTarget) => Promise<ObservabilityIssueSteps>;

type Agent = ObservabilityIssueReport["agents"][number];
type SortKey = "sessions" | "count" | "recent" | "spend";

function rangeStart(period: SessionStatsPeriod, now: number): number | null {
  if (period === "allTime") return null;
  if (period === "today") return new Date(now).setHours(0, 0, 0, 0);
  return now - (period === "sevenDay" ? WEEK_DAYS : ISSUE_TREND_DAYS) * DAY_MS;
}

function readIgnored(): Set<string> {
  try {
    const saved: unknown = JSON.parse(window.localStorage?.getItem?.(IGNORED_KEY) ?? "[]");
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
export function ObservabilityIssues({
  report,
  loadedAt,
  period,
  language,
  harnessId,
  onHarnessChange,
  loadSteps,
  onOpenSession,
  selectedKey: controlledSelectedKey,
  onSelectedKeyChange,
  onBackFromIssue,
}: {
  report: ObservabilityIssueReport;
  loadedAt: number;
  period: SessionStatsPeriod;
  language: LanguageMode;
  /** Null for every agent. */
  harnessId: string | null;
  onHarnessChange: (harnessId: string | null) => void;
  loadSteps: LoadIssueSteps;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
  selectedKey?: string | null;
  onSelectedKeyChange?: (key: string | null) => void;
  onBackFromIssue?: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [kind, setKind] = useState<IssueKind | "ignored" | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("sessions");
  const [internalSelectedKey, setInternalSelectedKey] = useState<string | null>(null);
  const selectedKey = controlledSelectedKey !== undefined ? controlledSelectedKey : internalSelectedKey;
  const setSelectedKey = (next: string | null) => {
    if (onSelectedKeyChange) onSelectedKeyChange(next);
    else setInternalSelectedKey(next);
  };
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

  const previousHarnessRef = useRef(harnessId);
  useEffect(() => {
    if (previousHarnessRef.current === harnessId) return;
    previousHarnessRef.current = harnessId;
    setSelectedKey(null);
    setKind(null);
    setQuery("");
  }, [harnessId]);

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
      const storage = window.localStorage;
      if (!storage?.setItem) throw new Error("storage unavailable");
      storage.setItem(IGNORED_KEY, JSON.stringify([...next]));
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
          period={period}
          language={language}
          isIgnored={ignored.has(selected.key)}
          saveFailed={saveFailed}
          loadSteps={loadSteps}
          onBack={() => {
            returnKey.current = selected.key;
            if (onBackFromIssue) onBackFromIssue();
            else setSelectedKey(null);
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
            <span title={l("Daily occurrences over the last 30 days; the highlighted right tail matches the selected period.", "近 30 天每日分布；右侧高亮段对应当前所选时间范围。")}>{l("30-day trend", "近 30 天分布")}</span>
            <span className="issue-number">{l("Times", "次数")}</span>
            <span className="issue-number">{l("Sessions", "会话")}</span>
            <span className="issue-number" title={l("Extra spend for cache issues, wait time for timeouts, or repeated read size.", "缓存类问题显示多花金额，超时类显示耗时，重复读取显示字符量。")}>{l("Cost", "代价")}</span>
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
  const trends = { new: l("New", "新"), more: "↑", less: "↓" } as const;
  const trendTitles = {
    new: l("Newly appeared recently", "近期新出现"),
    more: l("Increased recently", "近期增多"),
    less: l("Decreased recently", "近期减少"),
  } as const;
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
        {trend ? <em data-trend={trend} title={trendTitles[trend]} aria-label={trendTitles[trend]}>{trends[trend]}</em> : null}
      </span>
      <span className="issue-number"><b>{count.toLocaleString()}</b></span>
      <span className="issue-number">{sessionCount.toLocaleString()}</span>
      <span className="issue-number">{formatIssueCost(issue.kind, cost, language)}</span>
    </button>
  );
}

const occurrenceKey = ({ sessionKey, turnId, spanId, at, modelCall, subject }: IssueOccurrence): string =>
  JSON.stringify([sessionKey, turnId, spanId ?? "", at, modelCall?.isSubagent ? 1 : 0, modelCall?.model ?? "", subject ?? ""]);

function formatDayTime(at: number): string {
  const date = new Date(at);
  return `${date.getMonth() + 1}/${date.getDate()} ${date.toLocaleTimeString("en-GB").slice(0, 5)}`;
}

function IssueDetail({ summary, title, agent, sessionTitles, period, language, isIgnored, saveFailed, loadSteps, onBack, onToggleIgnored, onOpenSession }: {
  /** Null when the problem did not occur in the chosen period. */
  summary: IssueSummary | null;
  title: string;
  agent: Agent | undefined;
  sessionTitles: Record<string, string>;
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
  const explanation = summary ? issueExplanation(summary.issue.kind, language) : null;
  const costLabel = summary ? issueCostLabel(summary.issue.kind, language) : null;
  return (
    <div className="issue-detail">
      <header className="issue-detail-head">
        <div>
          <nav>
            <button ref={backRef} type="button" className="issue-back" onClick={onBack}>
              <ArrowLeft size={13} aria-hidden="true" />
              {l("Back to problems", "返回问题列表")}
            </button>
            {agent ? <span className="issue-agent"><AgentIcon source={agent.iconSource} size={14} decorative />{agent.label}</span> : null}
          </nav>
          <h2>{title}</h2>
          {explanation ? <p>{explanation}</p> : null}
        </div>
        <div className="issue-detail-head-meta">
          {summary ? (
            <dl>
              <div><dt>{l("Times", "次数")}</dt><dd>{summary.count.toLocaleString()}</dd></div>
              <div><dt>{l("Sessions", "会话")}</dt><dd>{summary.sessionCount.toLocaleString()}</dd></div>
              {costLabel ? <div><dt>{costLabel}</dt><dd>{formatIssueCost(summary.issue.kind, summary.cost, language)}</dd></div> : null}
            </dl>
          ) : null}
          <button type="button" className="obs-button" aria-pressed={isIgnored} onClick={onToggleIgnored}>
            {isIgnored ? l("Stop ignoring", "取消忽略") : l("Ignore this problem", "忽略这个问题")}
          </button>
        </div>
      </header>
      {saveFailed ? (
        <p className="issue-ignored" role="alert">{l("Not saved. Check this device's storage and try again.", "没有保存，请检查本机存储后再试。")}</p>
      ) : isIgnored ? (
        <p className="issue-ignored" role="status">{l("Ignored. The list no longer shows it; find it again under Problem type.", "已忽略，列表里不再显示。可以在“问题类型”里找回。")}</p>
      ) : null}
      {summary ? (
        <IssueOccurrences
          issue={summary.issue}
          occurrences={summary.occurrences}
          sessionTitles={sessionTitles}
          isAllTime={period === "allTime"}
          language={language}
          loadSteps={loadSteps}
          onOpenSession={onOpenSession}
        />
      ) : <div className="obs-state"><strong>{l("This did not happen in this period", "这段时间没有出现过")}</strong></div>}
    </div>
  );
}

interface OccurrenceGroup extends IssueSubject {
  key: string;
  /** Chronological. */
  occurrences: IssueOccurrence[];
  cost: number;
}

/** The start of a long path says the least. */
function describeSubject(subject: string): IssueSubject {
  const isPath = /^(?:[~/]|[A-Za-z]:[\\/])\S*$/u.test(subject);
  return { label: isPath ? subject.split(/[\\/]/u).filter(Boolean).slice(-2).join("/") : subject, full: subject, isCode: true };
}

function groupBySubject(occurrences: readonly IssueOccurrence[], language: LanguageMode): OccurrenceGroup[] {
  const groups = new Map<string, OccurrenceGroup>();
  for (const occurrence of occurrences) {
    const { modelCall, subject = "" } = occurrence;
    const described = modelCall ? cacheLossSubject(modelCall, language) : describeSubject(subject);
    const key = `${modelCall?.cause ?? ""} ${described.full}`;
    const group = groups.get(key) ?? { ...described, key, occurrences: [], cost: 0 };
    group.occurrences.push(occurrence);
    group.cost += occurrence.cost;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.occurrences.length - a.occurrences.length || b.cost - a.cost || b.occurrences.at(-1)!.at - a.occurrences.at(-1)!.at);
}

/** What the occurrences have in common on the left, unless they share nothing; the occurrences themselves on the right. */
function IssueOccurrences({ issue, occurrences, ...table }: {
  issue: IssueSummary["issue"];
  occurrences: readonly IssueOccurrence[];
  sessionTitles: Record<string, string>;
  isAllTime: boolean;
  language: LanguageMode;
  loadSteps: LoadIssueSteps;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
}): ReactElement {
  const { language } = table;
  const l = (en: string, zh: string) => localize(language, en, zh);
  const sections = useMemo(() => {
    if (issue.kind === "cacheIdle") return [];
    const groups = groupBySubject(occurrences, language);
    if (issue.kind === "cacheLost") {
      return summarizeCacheLossCauses(occurrences).map(({ cause }) => ({
        title: cacheLossCauseLabel(cause, language), groups: groups.filter((group) => group.occurrences[0]!.modelCall!.cause === cause),
      }));
    }
    return groups.length > 1 && groups.length < occurrences.length ? [{ title: null, groups }] : [];
  }, [issue.kind, language, occurrences]);
  const groups = sections.flatMap((section) => section.groups);
  // Kept by key, so a refresh that changes the order does not move the reader.
  const [groupKey, setGroupKey] = useState(groups[0]?.key);
  const group = groups.find(({ key }) => key === groupKey) ?? groups[0];
  const [isByCost, setByCost] = useState(false);
  const shown = group?.occurrences ?? occurrences;
  const call = shown[0]!.modelCall;
  const hasCost = issueCostLabel(issue.kind, language) !== null;
  return (
    <div className="issue-detail-body" data-has-groups={group ? true : undefined}>
      {group ? (
        <nav className="issue-groups" aria-label={l("Causes", "原因")}>
          {sections.map((section) => (
            <section key={section.title}>
              {section.title ? <h3>{section.title}</h3> : null}
              {section.groups.map((item) => (
                <button key={item.key} type="button" title={item.full} aria-current={item === group || undefined} onClick={() => setGroupKey(item.key)}>
                  {item.isCode ? <code>{item.label}</code> : <span>{item.label}</span>}
                  <small>{l(`${item.occurrences.length}×`, `${item.occurrences.length} 次`)}</small>
                  {hasCost ? <i>{formatIssueCost(issue.kind, item.cost, language)}</i> : null}
                </button>
              ))}
            </section>
          ))}
        </nav>
      ) : null}
      <div className="issue-main">
        {group ? <h3 className="issue-subject">{group.isCode ? <code>{group.full}</code> : group.full}</h3> : null}
        {call ? <p className="issue-fact">{cacheLossFact(shown, language)}</p> : null}
        {call ? <CacheLossPlace call={call} language={language} /> : null}
        <OccurrenceTable key={group?.key} {...table} issue={issue} occurrences={shown} isGrouped={group !== undefined} isByCost={isByCost} onSort={setByCost} />
      </div>
    </div>
  );
}

function OccurrenceTable({ issue, occurrences, isGrouped, isByCost, onSort, sessionTitles, language, ...detail }: {
  issue: IssueSummary["issue"];
  /** Chronological. */
  occurrences: readonly IssueOccurrence[];
  isGrouped: boolean;
  isByCost: boolean;
  onSort: (isByCost: boolean) => void;
  sessionTitles: Record<string, string>;
  isAllTime: boolean;
  language: LanguageMode;
  loadSteps: LoadIssueSteps;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const costLabel = issueCostLabel(issue.kind, language);
  const sorted = useMemo(() => {
    const latestFirst = [...occurrences].reverse().sort((a, b) => b.at - a.at);
    return isByCost ? latestFirst.sort((a, b) => b.cost - a.cost || b.at - a.at) : latestFirst;
  }, [isByCost, occurrences]);
  const [limit, setLimit] = useState(OCCURRENCE_LIMIT);
  // By identity, so a refresh keeps them open. An expired cache is told completely by its row.
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set(issue.kind === "cacheIdle" ? [] : [occurrenceKey(sorted[0]!)]));
  const hasToggledRef = useRef(false);
  const toggle = (key: string) => {
    hasToggledRef.current = true;
    const next = new Set(openKeys);
    if (!next.delete(key)) next.add(key);
    setOpenKeys(next);
  };
  const call = occurrences[0]!.modelCall;
  const column = call ? cacheLossColumn(call.cause, language) : null;
  const hasSubjects = !call && !isGrouped && occurrences.some((item) => item.subject && item.subject !== issue.tool);
  const order = (label: string, byCost: boolean) => (
    <button type="button" aria-pressed={isByCost === byCost} onClick={() => onSort(byCost)}>{label}{isByCost === byCost ? " ↓" : ""}</button>
  );
  return (
    <div className="issue-occurrences">
      <div className="issue-columns">
        <span className="issue-time">{costLabel ? order(l("Time", "时间"), false) : l("Time", "时间")}</span>
        <span className="issue-session">{l("Session", "会话")}</span>
        {hasSubjects ? <span className="issue-call">{l("Call", "操作")}</span> : null}
        {column ? <span className="issue-change">{column.label}</span> : null}
        {call ? <span className="issue-cached">{l("From cache", "缓存命中")}</span> : null}
        {costLabel ? <span className="issue-cost">{order(costLabel, true)}</span> : null}
      </div>
      {sorted.slice(0, limit).map((item) => {
        const key = occurrenceKey(item);
        const isOpen = openKeys.has(key);
        const title = sessionTitles[item.sessionKey] ?? item.sessionKey;
        const { label, full } = describeSubject(item.subject ?? "");
        return (
          <div key={key} className="issue-entry">
            <button type="button" className="issue-occurrence" aria-expanded={isOpen} onClick={() => toggle(key)}>
              <ChevronRight size={13} aria-hidden="true" />
              <time dateTime={new Date(item.at).toISOString()}>{formatDayTime(item.at)}</time>
              <span className="issue-session" title={title}><span>{title}</span><em>{l(`Turn ${item.turnIndex + 1}`, `第 ${item.turnIndex + 1} 轮`)}</em></span>
              {hasSubjects ? <code className="issue-call" title={full}>{label}</code> : null}
              {column ? <span className="issue-change">{column.value(item)}</span> : null}
              {item.modelCall ? <span className="issue-cached">{cachedTokensLost(item.modelCall)}</span> : null}
              {costLabel ? <b className="issue-cost">{formatIssueCost(issue.kind, item.cost, language)}</b> : null}
            </button>
            <Collapsible open={isOpen} animate={hasToggledRef.current}>
              <OccurrenceDetail {...detail} issue={issue} occurrence={item} occurrences={occurrences} language={language} />
            </Collapsible>
          </div>
        );
      })}
      {sorted.length > limit ? (
        <button type="button" className="obs-link" onClick={() => setLimit((value) => value + OCCURRENCE_LIMIT * 4)}>
          {l(`Show more (${sorted.length - limit} left)`, `显示更多（还有 ${sorted.length - limit} 次）`)}
        </button>
      ) : null}
    </div>
  );
}

/** What happened around one occurrence, read when its row is opened. */
function OccurrenceDetail({ issue, occurrence, occurrences, isAllTime, language, loadSteps, onOpenSession }: {
  issue: IssueSummary["issue"];
  occurrence: IssueOccurrence;
  occurrences: readonly IssueOccurrence[];
  isAllTime: boolean;
  language: LanguageMode;
  loadSteps: LoadIssueSteps;
  onOpenSession: (sessionKey: string, focus: readonly string[] | TurnFocus) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { sessionKey, turnId, turnIndex, spanId, modelCall } = occurrence;
  const [steps, setSteps] = useState<ObservabilityIssueSteps | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let isCurrent = true;
    const settle = (result: ObservabilityIssueSteps | "failed") => {
      if (isCurrent) setSteps(result);
    };
    setSteps((previous) => (previous === "failed" ? null : previous));
    loadSteps(modelCall ? cacheLossStepsTarget(occurrence, modelCall) : { turnId, spanId }).then(settle, () => settle("failed"));
    return () => {
      isCurrent = false;
    };
    // A refresh replaces the occurrence with an equal one; its key says whether it is another.
  }, [attempt, loadSteps, occurrenceKey(occurrence)]);

  const openInTrajectory = () => {
    // The step that changed the request says more than the one nearest to the model call.
    const startId = (steps !== "failed" && steps?.causeSpanIds[0]) || spanId;
    if (startId === null) {
      onOpenSession(sessionKey, { id: turnId, turnIndex, sourceMessageIndex: null, startedAt: null });
      return;
    }
    // The trajectory opens at the first call and steps through the rest, so start with this one.
    const index = occurrences.indexOf(occurrence);
    const inSession = (items: readonly IssueOccurrence[]) => items.flatMap((item) => (item.sessionKey === sessionKey && item.spanId !== null ? [item.spanId] : []));
    onOpenSession(sessionKey, [...new Set([startId, ...inSession(occurrences.slice(index + 1)), ...inSession(occurrences.slice(0, index))])]);
  };

  return (
    <div className="issue-opened">
      {steps === "failed" ? (
        <div className="obs-state" role="alert">
          <strong>{l("Couldn't read the steps", "读取步骤失败")}</strong>
          <button type="button" className="obs-button" onClick={() => setAttempt((value) => value + 1)}>{l("Retry", "重试")}</button>
        </div>
      ) : steps === null ? (
        <div className="issue-steps-loading" aria-busy="true" aria-label={l("Loading steps", "正在读取步骤")}><span /><span /><span /></div>
      ) : modelCall ? (
        <CacheLossSteps occurrence={occurrence} call={modelCall} steps={steps} isAllTime={isAllTime} language={language} />
      ) : <IssueSteps steps={steps} issue={issue} occurrence={occurrence} language={language} />}
      <button type="button" className="obs-button" onClick={openInTrajectory}>{l("Open in trajectory", "在轨迹中打开")}</button>
    </div>
  );
}

function IssueSteps({ steps: { question, steps }, issue, occurrence: { cost, spanId }, language }: {
  steps: ObservabilityIssueSteps;
  issue: IssueSummary["issue"];
  occurrence: IssueOccurrence;
  language: LanguageMode;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const time = (at: number | null) => at === null ? "" : new Date(at).toLocaleTimeString(language === "zh" ? "zh-CN" : "en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const stepRow = (step: ObservabilityIssueStep) => {
    const isHit = step.spanId === spanId;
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
    <div className="issue-box">
      {question ? <div className="issue-step issue-question"><span /><b>{l("Your message", "你的提问")}</b><span>{question}</span><span /></div> : null}
      {steps.map(stepRow)}
      {steps.length === 0 ? <p className="obs-empty-line">{l("The agent called no tools in this turn.", "这一轮里 Agent 没有调用工具。")}</p> : null}
    </div>
  );
}
