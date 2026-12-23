import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, CircleAlert, Copy, X } from "lucide-react";
import { NEAR_WINDOW_FILL_PERCENT } from "../../../../core/agent-observability-report";
import { diagnosticImpact } from "../../../../core/session-observability";
import type { AgentDiagnostic, ObservabilitySessionRow, SessionStats } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { formatDuration } from "./observability-sections";

type Feedback = "confirmed" | "falsePositive" | "ignored";
type Rule = AgentDiagnostic["rule"];
const feedbackKey = "agent-recall.diagnostics.feedback.v1";

function readFeedback(): Map<string, Feedback> {
  const saved: unknown = JSON.parse(window.localStorage.getItem(feedbackKey) ?? "[]");
  if (!Array.isArray(saved)) throw new Error("Invalid feedback");
  const result = new Map<string, Feedback>();
  for (const row of saved) {
    if (!Array.isArray(row) || typeof row[0] !== "string" ||
        !["confirmed", "falsePositive", "ignored"].includes(row[1])) throw new Error("Invalid feedback");
    result.set(row[0], row[1]);
  }
  return result;
}

function localDay(time: number) {
  if (!time) return "";
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function tokens(value: number | null) {
  return value === null ? "—" : "≈" + value.toLocaleString();
}

/** Keep each episode addressable for feedback and trajectory jumps, including across day filters. */
export function groupDiagnostics(sessions: readonly ObservabilitySessionRow[]) {
  return sessions.flatMap((session) => {
    const groups = new Map<string, { id: string; finding: AgentDiagnostic; day: string }[]>();
    for (const finding of session.diagnostics ?? []) {
      const tools = [...new Set(finding.evidence.map((item) => item.tool))].sort();
      const key = JSON.stringify([session.sessionKey, finding.rule, tools, finding.evidence.some((item) => item.failed)]);
      const id = JSON.stringify([finding.rule, finding.evidence[0]!.spanId, finding.evidence.at(-1)!.spanId]);
      const episodes = groups.get(key) ?? [];
      episodes.push({ id, finding, day: localDay(finding.occurredAt) });
      groups.set(key, episodes);
    }
    return [...groups].map(([key, episodes]) => {
      episodes.sort((a, b) => b.finding.occurredAt - a.finding.occurredAt);
      const { rule, evidence } = episodes[0]!.finding;
      const tools = [...new Set(evidence.map((item) => item.tool))].sort().join(" + ");
      return { key, session, rule, tools, episodes };
    });
  });
}

export function AgentDiagnostics({ sessions, groups, range, language, onOpen }: {
  groups: ReturnType<typeof groupDiagnostics>;
  range: SessionStats["range"];
  sessions: ObservabilitySessionRow[];
  language: LanguageMode;
  onOpen: (key: string, spanIds?: readonly string[]) => void;
}) {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const labels = {
    repeat: l("Repeated calls", "疑似无效重复执行"),
    editRetry: l("Edit and retry loop", "编辑与测试循环"),
    errors: l("Tool failures", "工具集中失败"),
  } satisfies Record<Rule, string>;
  const feedbackLabels = {
    confirmed: l("Confirmed", "确认问题"),
    falsePositive: l("False positive", "标记误报"),
    ignored: l("Ignore", "忽略"),
  } satisfies Record<Feedback, string>;
  const [feedback, setFeedback] = useState(() => {
    try {
      return readFeedback();
    } catch {
      // Keep findings visible when local storage is unavailable or the saved feedback is malformed.
      return null;
    }
  });
  const [notice, setNotice] = useState("");
  const [copying, setCopying] = useState(false);
  const [project, setProject] = useState("");
  const [severity, setSeverity] = useState("");
  const [rule, setRule] = useState<Rule | "">("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("impact");
  const [day, setDay] = useState("");
  const [hidden, setHidden] = useState(false);
  const [resourceLimit, setResourceLimit] = useState(10);
  const [limit, setLimit] = useState(30);
  const [selected, setSelected] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);

  const projects = useMemo(() => [...new Set(sessions.map((row) => row.projectPath).filter(Boolean))].sort(), [sessions]);
  const currentGroup = selected ? groups.find((group) => group.episodes.some((episode) => episode.id === selected)) : undefined;
  const selectedEpisode = currentGroup?.episodes.find((episode) => episode.id === selected);
  const current = selectedEpisode && currentGroup
    ? { ...selectedEpisode, session: currentGroup.session, ...diagnosticImpact([selectedEpisode.finding]) }
    : null;
  const isHidden = (id: string) => feedback?.get(id) === "ignored" || feedback?.get(id) === "falsePositive";
  const search = query.trim().toLowerCase();
  const matching = groups.flatMap((group) => {
    const { session } = group;
    if (project && session.projectPath !== project) return [];
    if (search && ![session.title, session.projectPath, labels[group.rule], group.tools]
      .join(" ").toLowerCase().includes(search)) return [];
    const episodes = group.episodes.filter(({ id, finding }) =>
      hidden === isHidden(id) && (!severity || finding.severity === severity));
    return episodes.length ? [{ ...group, episodes }] : [];
  });
  const byType = new Map<Rule, number>();
  for (const group of matching) byType.set(group.rule, (byType.get(group.rule) ?? 0) + 1);
  const filtered = matching.filter((group) => !rule || group.rule === rule);
  const counts = new Map<string, number>();
  for (const group of filtered) {
    for (const episode of group.episodes) {
      if (episode.day) counts.set(episode.day, (counts.get(episode.day) ?? 0) + 1);
    }
  }
  if (counts.size && range.since !== null) {
    const cursor = new Date(range.since);
    cursor.setHours(0, 0, 0, 0);
    while (cursor.getTime() <= range.until) {
      const key = localDay(cursor.getTime());
      if (!counts.has(key)) counts.set(key, 0);
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  const days = [...counts.keys()].sort();
  const peak = days.reduce((max, key) => Math.max(max, counts.get(key)!), 1);
  const shown = filtered.flatMap((group) => {
    const episodes = group.episodes.filter((episode) => !day || episode.day === day);
    if (!episodes.length) return [];
    const findings = episodes.map((episode) => episode.finding);
    const critical = findings.some((finding) => finding.severity === "critical");
    return [{ ...group, episodes, critical, latest: findings[0]!, ...diagnosticImpact(findings) }];
  }).sort((a, b) => {
    const recent = b.latest.occurredAt - a.latest.occurredAt;
    if (sort === "recent") return recent;
    if (sort === "time") return (b.duration ?? -1) - (a.duration ?? -1) || recent;
    const byTokens = (b.tokens ?? -1) - (a.tokens ?? -1);
    if (sort === "tokens") return byTokens || recent;
    return Number(b.critical) - Number(a.critical) || byTokens || recent;
  });
  const occurrences = shown.flatMap((group) => group.episodes.map((episode) => episode.finding));
  const impact = diagnosticImpact(occurrences);
  const resources = sessions.filter((row) => (!project || project === row.projectPath) &&
    (row.peakFillPercent >= NEAR_WINDOW_FILL_PERCENT || row.largeOutputs?.length));
  const category = (finding: AgentDiagnostic) => finding.evidence.some((item) => item.failed)
    ? l("Execution issue", "执行异常") : l("Possible inefficiency", "效率异常");
  const activeSessions = sessions.filter((row) => (!project || project === row.projectPath) && row.toolCallCount > 0);
  const affected = new Set(shown.map((issue) => issue.session.sessionKey)).size;
  const critical = shown.filter((group) => group.critical).length;
  const severityText = (level: AgentDiagnostic["severity"]) => level === "critical" ? l("Critical", "严重") : l("Warning", "警告");
  const dateText = (time: number) => time ? new Date(time).toLocaleString() : l("Time unavailable", "时间未知");
  const title = l("Diagnostic details", "诊断详情");
  const excluded = groups.reduce((n, group) => n + group.episodes.filter(({ id }) => isHidden(id)).length, 0);
  const guidance = {
    repeat: [l("Consecutive calls have matching arguments and result signatures.", "相邻调用的工具、参数和结果特征一致。"),
      l("Check for progress between calls. For polling, increase the interval or limit retries.", "检查两次执行之间是否有进展。若是状态轮询，可延长间隔或限制次数。")],
    editRetry: [l("Edits to the same file repeatedly led to the same failing command and error signature.", "同一文件反复修改后，相同命令仍返回相同的错误特征。"),
      l("Compare the first failure with the latest edit. Run just the failing case before another full test.", "对照首次失败与最近一次修改，先单独运行失败用例，再跑完整测试。")],
    errors: [l("Consecutive failures or a high failure rate for one tool.", "出现连续失败，或同一工具多次报错且失败率较高。"),
      l("Inspect the first error and check arguments, permissions and service availability before retrying.", "先查看首次报错，核对参数、权限和服务可用性，再决定是否重试。")],
  } satisfies Record<Rule, [string, string]>;

  useEffect(() => {
    if (!current) return;
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, [current?.id]);

  useEffect(() => {
    setDay("");
    setLimit(30);
  }, [project, severity, rule, query]);

  function record(id: string, value: Feedback) {
    try {
      const next = readFeedback();
      if (next.get(id) === value) next.delete(id);
      else next.set(id, value);
      window.localStorage.setItem(feedbackKey, JSON.stringify([...next]));
      setFeedback(next);
      setNotice(l("Saved locally. Select again to undo.", "已在本机保存，再次点击可撤销。"));
    } catch {
      setNotice(l("Could not save feedback. Check local storage and retry.", "反馈未保存，请检查本机存储后重试。"));
    }
  }

  return <section className="diag-center">
    <div className="obs-kpis">
      {[
        [l("Problems", "问题数"), shown.length, l(occurrences.length + " occurrences · " + critical + " critical", "发生 " + occurrences.length + " 次 · " + critical + " 个严重问题")],
        [l("Affected sessions", "受影响会话"), affected + " / " + activeSessions.length, l("With tool activity", "有工具记录的主会话")],
        [l("Output tokens", "涉及输出 Token"), tokens(impact.tokens), l("Estimated from recorded size", "按记录长度估算")],
        [l("Measured time", "涉及耗时"), formatDuration(impact.duration), l("Overlaps removed", "仅已记录区间，已去重")],
      ].map(([label, value, sub]) => <div key={label} className="obs-kpi">
        <span className="obs-kpi-label">{label}</span><strong>{value}</strong><span className="obs-kpi-sub">{sub}</span>
      </div>)}
    </div>
    {resources.length > 0 && <details className="diag-resources">
      <summary>
        {l("Resource insights", "资源洞察")} · {resources.length} {l("sessions", "个会话")}
        <small>{l("For reference only. No health penalty.", "仅供参考，不计入异常或健康扣分")}</small>
      </summary>
      <p>{l("Context peaks of 80% or higher and outputs of at least 18,000 characters. Large reads can be expected during code review.",
        "展示上下文峰值达到 80% 或单次输出达到 18,000 字符的会话。代码审查、阅读日志等任务可能需要这些内容。")}</p>
      {resources.slice(0, resourceLimit).map((session) => {
        const outputs = session.largeOutputs ?? [];
        return <div key={session.sessionKey} className="diag-resource">
          <span>{session.harnessLabel} · {session.title}</span>
          {session.peakFillPercent >= NEAR_WINDOW_FILL_PERCENT && <button className="obs-link"
            onClick={() => onOpen(session.sessionKey)}>{l("Peak context", "上下文峰值")} {session.peakFillPercent}%</button>}
          {outputs.length > 0 && <button className="obs-link"
            onClick={() => onOpen(session.sessionKey, outputs.map((item) => item.spanId))}>
            {l("Large outputs", "大输出")} × {outputs.length} →
          </button>}
        </div>;
      })}
      {resources.length > resourceLimit && <button className="obs-link" onClick={() => setResourceLimit(resourceLimit + 10)}>
        {l("Load more", "加载更多")}
      </button>}
    </details>}
    <div className="diag-charts">
      <div className="obs-card">
        <div className="obs-card-head">
          <h3>{l("Occurrences by day", "每日发生次数")}</h3>
          {day ? <button className="obs-link" onClick={() => setDay("")}>{day} ×</button>
            : <span className="obs-muted">{l("Select a date to filter", "按发生日统计，点击筛选")}</span>}
        </div>
        {days.length > 0 ? <div className="diag-days">
          {days.map((key) => <button key={key} aria-pressed={day === key} title={key} disabled={!counts.get(key)}
            onClick={() => setDay(day === key ? "" : key)}>
            {counts.get(key)}<i style={{ height: 4 + 52 * counts.get(key)! / peak }} />{key.slice(5)}
          </button>)}
        </div> : <span className="obs-muted">{l("No dated findings", "暂无可展示的日期")}</span>}
      </div>
      <div className="obs-card">
        <div className="obs-card-head"><h3>{l("Problems by type", "各类问题数")}</h3></div>
        <div className="diag-distribution">
          {(Object.keys(labels) as Rule[]).map((key) => {
            const count = byType.get(key) ?? 0;
            return <button key={key} aria-pressed={rule === key} disabled={!count && rule !== key}
              onClick={() => setRule(rule === key ? "" : key)}>
              {labels[key]}<i style={{ width: (count * 100 / Math.max(matching.length, 1)) + "%" }} />{count}
            </button>;
          })}
        </div>
      </div>
    </div>
    <div className="obs-card">
      <div className="obs-card-head">
        <h3>{l("Problems", "问题列表")} <span className="obs-count">{shown.length}</span></h3>
        {rule && <button className="obs-link" onClick={() => setRule("")}>{labels[rule]} ×</button>}
        <button className="obs-link" aria-pressed={hidden} onClick={() => { setHidden(!hidden); setDay(""); }}>
          {hidden ? l("Show active", "返回待处理") : l("False positives & ignored", "查看误报与忽略项") + " (" + excluded + ")"}
        </button>
      </div>
      {feedback === null && <span role="alert">{l("Local feedback unavailable", "无法读取本机反馈")}</span>}
      <div className="obs-head-controls">
        <input type="search" aria-label={l("Search findings", "搜索异常")} placeholder={l("Session, tool or project", "会话、工具或项目")}
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <select className="obs-select" aria-label={l("Project", "项目")} value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="">{l("All projects", "全部项目")}</option>
          {projects.map((path) => <option key={path}>{path}</option>)}
        </select>
        <select className="obs-select" aria-label={l("Severity", "严重程度")} value={severity} onChange={(e) => setSeverity(e.target.value)}>
          <option value="">{l("All levels", "全部级别")}</option>
          <option value="critical">{l("Critical", "严重")}</option><option value="warning">{l("Warning", "警告")}</option>
        </select>
        <select className="obs-select" aria-label={l("Sort", "排序")} value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="impact">{l("Impact", "影响优先")}</option><option value="recent">{l("Newest", "最近发生")}</option>
          <option value="tokens">{l("Most tokens", "Token 最多")}</option><option value="time">{l("Longest", "耗时最长")}</option>
        </select>
      </div>
      {!shown.length && <div className="obs-state">{!activeSessions.length ? l("Not enough tool data", "工具记录不足，无法诊断")
        : groups.length ? l("No matching findings", "没有符合当前筛选的异常") : l("No issues detected", "未发现异常")}</div>}
      {shown.slice(0, limit).map(({ key, session, latest, critical, tools, episodes, tokens: size, duration }) => {
        const level = critical ? "critical" : "warning";
        const first = episodes[0]!;
        const row = <>
          <span className="diag-level" data-level={level}><CircleAlert size={14}/>{severityText(level)}</span>
          <span><strong>{labels[latest.rule]} · {tools}</strong>
            <small>{category(latest)} · {session.harnessLabel} · {session.title} · {dateText(latest.occurredAt)}</small></span>
          <span>{episodes.length > 1
            ? l(episodes.length + " occurrences", "发生 " + episodes.length + " 次")
            : feedback?.has(first.id) && feedbackLabels[feedback.get(first.id)!]}</span>
          <span>{tokens(size)} tok<small>{formatDuration(duration)}</small></span>
          <ChevronRight size={16} />
        </>;
        if (episodes.length === 1) {
          return <button key={key} className="diag-row" onClick={() => { setSelected(first.id); setNotice(""); }}>{row}</button>;
        }
        return <details key={key} className="diag-group">
          <summary className="diag-row">{row}</summary>
          {episodes.map(({ id, finding }) => (
            <button key={id} className="diag-episode" onClick={() => { setSelected(id); setNotice(""); }}>
              <span>{dateText(finding.occurredAt)}</span>
              <span>#{finding.evidence[0]!.turnIndex + 1} · {finding.evidence.length} {l("calls", "次调用")}</span>
              <span>{severityText(finding.severity)}</span>
              <span>{feedback?.has(id) && feedbackLabels[feedback.get(id)!]}</span>
              <ChevronRight size={14} />
            </button>
          ))}
        </details>;
      })}
      {shown.length > limit && <button className="obs-link" onClick={() => setLimit(limit + 30)}>{l("Load more", "加载更多")}</button>}
    </div>
    {current && <dialog className="diag-drawer" ref={dialog} aria-label={title} onCancel={() => setSelected("")}>
      <div className="obs-card-head">
        <h3>{title}</h3>
        <button className="obs-button" aria-label={l("Close", "关闭")} onClick={() => setSelected("")}><X size={16}/></button>
      </div>
      <h2>{labels[current.finding.rule]}</h2>
      <small>{category(current.finding)} · {current.session.harnessLabel} · {current.session.title} · {dateText(current.finding.occurredAt)}</small>
      <p>{guidance[current.finding.rule][0]}</p>
      <p>{current.finding.rule === "editRetry" && (current.finding.count + l(" cycles · ", " 轮 · "))}
        {current.finding.rule === "repeat" || current.finding.rule === "editRetry"
          ? l("Pattern match · verify in the trajectory", "行为推断，需结合轨迹确认")
          : l("Based on recorded results", "依据工具记录统计")}
      </p>
      <p>{current.finding.evidence.length} {l("calls", "次调用")} · {tokens(current.tokens)} tok · {formatDuration(current.duration)}</p>
      <section className="obs-card">
        <h3>{l("Recommendation", "优化建议")}</h3>
        <div>{guidance[current.finding.rule][1]}</div>
        <div className="obs-head-controls">
          <button className="obs-button" onClick={() => {
            setSelected("");
            onOpen(current.session.sessionKey, current.finding.evidence.map((item) => item.spanId));
          }}>{l("Open trajectory", "查看完整轨迹")} →</button>
          <button className="obs-button" disabled={copying} onClick={async () => {
            const source = dialog.current;
            setCopying(true);
            try {
              await navigator.clipboard.writeText(guidance[current.finding.rule][1]);
              if (source === dialog.current) setNotice(l("Copied", "建议已复制"));
            } catch {
              if (source === dialog.current) setNotice(l("Copy failed. Select the suggestion to copy it.", "复制失败，请选中建议后手动复制。"));
            } finally {
              setCopying(false);
            }
          }}><Copy size={13}/>{l("Copy", "复制建议")}</button>
        </div>
        <div className="obs-head-controls">{(Object.keys(feedbackLabels) as Feedback[]).map((key) =>
          <button className="obs-button" key={key} aria-pressed={feedback?.get(current.id) === key}
            onClick={() => record(current.id, key)}>{feedbackLabels[key]}</button>)}</div>
        {notice && <span role="status">{notice}</span>}
      </section>
      <section className="obs-card">
        <h3>{l("Evidence", "执行证据")}</h3>
        {current.finding.evidence.map((item) => <div className="diag-evidence" key={item.spanId}>
          <small>{item.startedAt ? new Date(item.startedAt).toLocaleTimeString() : "—"}</small>
          <span>#{item.turnIndex + 1} · {item.tool}</span>
          <span>{item.failed ? l("Failed", "失败") : item.outputChars.toLocaleString() + l(" chars", " 字符")}</span>
        </div>)}
      </section>
    </dialog>}
  </section>;
}
