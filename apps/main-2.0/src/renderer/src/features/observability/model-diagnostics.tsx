import { useEffect, useRef, useState } from "react";
import { CircleAlert, Gauge, RefreshCw, ScanLine } from "lucide-react";
import { AGENT_MODEL_IMPORT_SOURCE_LABELS } from "../../../../core/agent-model-config";
import { formatRelativeTime } from "../../../../core/format-session";
import {
  MAX_DIAGNOSTIC_TARGETS,
  type DiagnosticProgress,
  type DiagnosticReport,
  type DiagnosticSnapshot,
  type DiagnosticTarget,
  type UntestableChannel,
} from "../../../../shared/ipc/model-diagnostics";
import { localize, type LanguageMode } from "../../language";

type Level = NonNullable<DiagnosticReport["identity"]>["level"];
type Outcome = Level | "unknown";

const SEVERITY: Record<Level, number> = { trustworthy: 0, questionable: 1, untrustworthy: 2 };

/** An unverified identity or an inconclusive ability check keeps a channel from reading as clear. */
function verdictOf(report: DiagnosticReport): Outcome {
  const { identity, ability } = report;
  if (!identity && ability.inconclusive) return "unknown";
  const levels: Level[] = [identity?.level ?? "questionable", ability.inconclusive ? "questionable" : ability.level];
  return levels.reduce((worst, level) => SEVERITY[level] > SEVERITY[worst] ? level : worst);
}

function labels(language: LanguageMode) {
  const label = (en: string, zh: string) => localize(language, en, zh);
  return {
    trustworthy: label("No issues found", "未发现异常"), questionable: label("Questionable", "存疑"),
    untrustworthy: label("Likely swapped or degraded", "疑似掉包或降智"), unknown: label("Inconclusive", "无法判断"),
    identity: label("Identity", "身份"), ability: label("Ability", "能力"),
    request: label("Request failed", "请求失败"), timeout: label("Timed out", "超时"), quota: label("Quota limit", "额度不足"),
    auth: label("Auth failed", "鉴权失败"), unsupported: label("Unsupported", "不支持"),
    gateway: label("Gateway", "网关"), saved: label("Saved", "已保存"), import: label("Imported", "导入"),
    claude: label("Subscription", "订阅"), codex: label("Subscription", "订阅"), antigravity: label("Subscription", "订阅"),
  };
}

/** What kind of channel this is, or whose key a check of PI-Desktop's channel uses. */
function sourceText({ source, keyFrom }: DiagnosticTarget, language: LanguageMode): string {
  const text = labels(language);
  if (!keyFrom) return text[source];
  const names = keyFrom.map((from) => (from === "gateway" || from === "saved" ? text[from] : AGENT_MODEL_IMPORT_SOURCE_LABELS[from]));
  return localize(language, `Used by PI-Desktop, key from ${names.join(", ")}`, `PI-Desktop 在用，密钥取自 ${names.join("、")}`);
}

function untestableText({ name, models, reason }: UntestableChannel, language: LanguageMode): string {
  const why = reason === "key"
    ? localize(language, "PI-Desktop keeps its keys encrypted. Add the same channel in Gateway to check it.", "PI-Desktop 的密钥是加密的，读不到。在“网关”里添加同一个渠道就能检测。")
    : localize(language, "Checks run through the `agy` command line tool, which was not found.", "检测要通过命令行工具 agy 进行，本机没有找到。");
  return localize(language, `${name} (${models.join(", ")}): ${why}`, `${name}（${models.join("、")}）：${why}`);
}

const percent = (rate: number | null) => rate === null ? "—" : `${Math.round(rate * 100)}%`;
const mark = (found: boolean) => found ? "✓" : "✗";

function DiagnosticEvidence({ language, history, selected, onSelect }: {
  language: LanguageMode;
  history: DiagnosticReport[];
  selected: DiagnosticReport;
  onSelect: (report: DiagnosticReport) => void;
}) {
  const label = (en: string, zh: string) => localize(language, en, zh);
  const text = labels(language);
  const sameSet = history.filter((item) => item.seed === selected.seed && item.target.model === selected.target.model);
  const prior = history.find((item) => item.target.id === selected.target.id && item.finishedAt < selected.finishedAt);
  const { identity, ability } = selected;
  const findings = [
    ...(identity?.flags ?? []).map((message) => ({ strong: identity?.level === "untrustworthy", message })),
    ...ability.flags.filter((flag) => !flag.note),
  ];
  const notes = [...(identity?.notes ?? []), ...ability.flags.filter((flag) => flag.note).map((flag) => flag.message)];
  const verdict = verdictOf(selected);
  return (
    <section className="diagnostic-report">
      <div className="diagnostic-heading">
        <h3>{sameSet.length > 1 ? label("Same-test comparison", "同题对比") : label("Test results", "检测报告")}</h3>
        <select aria-label={label("Report history", "历史报告")} value={history.indexOf(selected)} onChange={(event) => onSelect(history[Number(event.target.value)])}>
          {history.map((item, index) => (
            <option key={`${item.target.id}:${item.finishedAt}`} value={index}>
              {new Date(item.finishedAt).toLocaleString(language)} · {item.target.name} / {item.target.model} · {text[verdictOf(item)]}
            </option>
          ))}
        </select>
      </div>
      <div className="diagnostic-table-wrap">
        <table className="diagnostic-matrix" aria-label={label("Results by channel", "各渠道检测结果")}>
          <thead><tr>
            <th>{label("Channel", "渠道")}</th>
            <th>{label("Identity confidence", "身份可信度")}</th>
            <th>{label("Knows events up to", "已知事件截至")}</th>
            <th>{label("Easy", "简单题")}</th><th>{label("Medium", "中等题")}</th><th>{label("Hard", "难题")}</th>
            <th>{label("Long context", "长上下文")}</th>
            <th>{label("Ability score", "能力分")}</th>
          </tr></thead>
          <tbody>
            {sameSet.map((item) => (
              <tr key={item.target.id} aria-current={item === selected}>
                <td><button type="button" className="obs-link" onClick={() => onSelect(item)}>{item.target.name}</button></td>
                <td data-verdict={item.identity?.level ?? "unknown"}>{item.identity?.confidence ?? "—"}</td>
                <td>{item.identity?.latestKnown ?? "—"}</td>
                <td>{percent(item.ability.easy)}</td><td>{percent(item.ability.medium)}</td><td>{percent(item.ability.hard)}</td>
                <td>{item.ability.context ? [item.ability.context.start, item.ability.context.middle, item.ability.context.end].map(mark).join(" ") : "—"}</td>
                <td data-verdict={item.ability.inconclusive ? "unknown" : item.ability.level}>{item.ability.score ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="diagnostic-evidence">
        <strong data-verdict={verdict}>{text[verdict]}</strong>
        <span>{selected.target.name} / {selected.target.model}</span>
        <span>{label("Reported ID: ", "返回标识：")}{identity?.returnedModels.join(", ") || label("Not reported", "未返回")}</span>
        {selected.error && <span>{label(`Failed requests: ${selected.failed} / ${selected.requests} (${text[selected.error]})`, `失败请求：${selected.failed} / ${selected.requests}（${text[selected.error]}）`)}</span>}
        {prior?.ability.score != null && <span>{label("Previous ability score: ", "上次能力分：")}{prior.ability.score}</span>}
        <span>{label("Test set", "题组")} #{selected.seed} · {label("Dataset", "题库")} {selected.dataset}</span>
      </div>
      {findings.length > 0 && (
        <ul className="diagnostic-findings" aria-label={label("Findings", "发现的问题")}>
          {findings.map((finding, index) => <li key={index} data-strong={finding.strong}>{finding.message}</li>)}
        </ul>
      )}
      {notes.length > 0 && (
        <ul className="diagnostic-notes" aria-label={label("Notes", "备注")}>
          {notes.map((note, index) => <li key={index}>{note}</li>)}
        </ul>
      )}
      <p>{label(
        "Identity checks whether the channel knows what the requested model must know and whether the API answers consistently; ability uses freshly generated tasks. Both use ccfingerprint. Without an official baseline, same-family downgrades can go unnoticed.",
        "身份项检查渠道是否知道所请求模型应知道的事件，以及接口响应是否一致；能力项使用每次重新生成的题目。两者均基于 ccfingerprint。没有官方基准时，同系列降级可能检测不出。",
      )}</p>
    </section>
  );
}

function CheckConsent({ language, targets, requests, onClose, onConfirm }: {
  language: LanguageMode;
  targets: DiagnosticTarget[];
  requests: number;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = (en: string, zh: string) => localize(language, en, zh);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog className="diagnostic-consent" aria-labelledby="diagnostic-consent-title" ref={dialog} onCancel={onClose}>
      <h3 id="diagnostic-consent-title">{label("Run model checks?", "开始模型检测？")}</h3>
      <p>{label(
        `Up to ${requests} requests using your own channels, including one long-context request of about 8,000 tokens per model. API charges or subscription usage apply.`,
        `将通过以下渠道发起最多 ${requests} 次请求，每个模型含一次约 8000 token 的长上下文请求，会产生 API 费用或消耗订阅额度。`,
      )}</p>
      {targets.some((target) => target.source === "antigravity") && <p>{label(
        "Antigravity adds its own instructions of about 18,000 tokens to every request, which count toward your subscription.",
        "Antigravity 每次请求还会带上约 1.8 万 token 的自带提示词，也算在订阅额度里。",
      )}</p>}
      <ul>{targets.map((target) => <li key={target.id}>{target.name} / {target.model}</li>)}</ul>
      <p>{label("Requests contain ccfingerprint probe questions, never your conversations. A batch takes several minutes; leaving this view stops remaining checks.", "请求内容是 ccfingerprint 探针题，不发送会话内容。每批需要数分钟，离开此页面会停止后续检测。")}</p>
      <footer>
        <button type="button" className="control-btn" onClick={onClose}>{label("Cancel", "取消")}</button>
        <button type="button" className="control-btn primary" onClick={onConfirm}>{label("Confirm checks", "确认检测")}</button>
      </footer>
    </dialog>
  );
}

export function ModelDiagnostics({ active = true, language }: { active?: boolean; language: LanguageMode }) {
  const label = (en: string, zh: string) => localize(language, en, zh);
  const text = labels(language);
  const [snapshot, setSnapshot] = useState<DiagnosticSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [chosen, setChosen] = useState<string[]>([]);
  const [pending, setPending] = useState<DiagnosticTarget[]>([]);
  const [selected, setSelected] = useState<DiagnosticReport | null>(null);
  const [progress, setProgress] = useState<DiagnosticProgress | null>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<"load" | "run" | "cancel" | null>(null);
  const [outcome, setOutcome] = useState<{ completed: number; total: number; partial: number } | null>(null);
  const generation = useRef(0);
  const running = useRef(false);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const { targets = [], untestable = [], history = [], requestsPerTarget = 0 } = snapshot ?? {};
  const batch = chosen.length ? targets.filter((target) => chosen.includes(target.id)) : targets;
  const maxSelectable = Math.min(targets.length, MAX_DIAGNOSTIC_TARGETS);
  const allSelected = maxSelectable > 0 && chosen.length === maxSelectable;
  const busy = loading || Boolean(progress);
  const current = targets.find((target) => target.id === progress?.targetId);

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = chosen.length > 0 && !allSelected;
    }
  }, [allSelected, chosen.length]);

  async function refresh() {
    const version = ++generation.current;
    setLoading(true);
    setError(null);
    setOutcome(null);
    try {
      const next = await window.sessionSearch.getModelDiagnostics();
      if (version !== generation.current) return;
      setSnapshot(next);
      setChosen([]);
      setSelected(null);
    } catch {
      if (version === generation.current) setError("load");
    } finally {
      if (version === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!active && running.current) {
      setStopping(true);
      void window.sessionSearch.cancelModelDiagnostics().catch(() => {
        setStopping(false);
        console.warn("Unable to cancel model checks while leaving Observability.");
      });
    }
  }, [active]);

  useEffect(() => {
    void refresh();
    const unsubscribe = window.sessionSearch.onModelDiagnosticProgress((next) => {
      if (running.current) setProgress(next);
    });
    return () => {
      generation.current++;
      unsubscribe();
      if (running.current) void window.sessionSearch.cancelModelDiagnostics().catch(() => {
        console.warn("Unable to cancel model checks while leaving Observability.");
      });
    };
  }, []);

  async function cancel() {
    const version = generation.current;
    setStopping(true);
    setError(null);
    try {
      await window.sessionSearch.cancelModelDiagnostics();
    } catch {
      if (version !== generation.current || !running.current) return;
      setStopping(false);
      setError("cancel");
    }
  }

  async function run() {
    if (!snapshot || running.current || !pending.length) return;
    const version = ++generation.current;
    running.current = true;
    setProgress({ targetId: pending[0].id, phase: "identity", completed: 0, total: pending.length * requestsPerTarget });
    setPending([]);
    setOutcome(null);
    setError(null);
    try {
      const reports = await window.sessionSearch.runModelDiagnostics(pending.map((target) => target.id));
      if (version !== generation.current) return;
      const partial = reports.filter((item) => item.error);
      const completed = new Set(reports.map((item) => item.target.id));
      setChosen(pending.filter((item) => !completed.has(item.id)).map((item) => item.id));
      setSnapshot({ ...snapshot, history: [...reports, ...history] });
      setSelected(partial[0] ?? reports[0] ?? selected);
      setOutcome({ completed: reports.length, total: pending.length, partial: partial.length });
    } catch {
      if (version === generation.current) setError("run");
    } finally {
      if (version === generation.current) {
        running.current = false;
        setProgress(null);
        setStopping(false);
      }
    }
  }

  return (
    <div className="obs-page-content diagnostic-page">
      <section className="diagnostic-targets">
        <div className="diagnostic-heading">
          <h3>{label("Models used in the last 7 days", "近 7 天使用的模型")} {snapshot && <span className="obs-count">{targets.length}</span>}</h3>
          <div className="obs-head-controls">
            <button type="button" className="workbench-icon-button" disabled={busy} onClick={() => void refresh()} aria-label={label("Refresh list", "刷新列表")}>
              <RefreshCw size={14} className={loading ? "obs-spin" : undefined} />
            </button>
            {progress ? (
              <button type="button" className="control-btn" disabled={stopping} onClick={() => void cancel()}>
                {stopping ? label("Stopping…", "正在停止…") : label("Stop checks", "停止检测")}
              </button>
            ) : (
              <button
                type="button"
                className="control-btn primary"
                disabled={busy || !batch.length || batch.length > MAX_DIAGNOSTIC_TARGETS}
                title={batch.length > MAX_DIAGNOSTIC_TARGETS
                  ? label(`Select up to ${MAX_DIAGNOSTIC_TARGETS} models per run.`, `每批最多检测 ${MAX_DIAGNOSTIC_TARGETS} 项，请先勾选。`)
                  : undefined}
                onClick={() => setPending(batch)}
              >
                <ScanLine size={15} aria-hidden="true" />
                {chosen.length ? label(`Check selected (${chosen.length})`, `检测所选（${chosen.length}）`) : label("Check all", "检测全部")}
              </button>
            )}
          </div>
        </div>
        <p>{label("Asks a channel questions with known answers to see whether it serves the model you asked for.", "向渠道提一组有标准答案的问题，看它给的是不是你要的模型。")}</p>
        {targets.length > MAX_DIAGNOSTIC_TARGETS && <p>{label(`Select up to ${MAX_DIAGNOSTIC_TARGETS} rows per run.`, `请勾选要检测的模型，每批最多 ${MAX_DIAGNOSTIC_TARGETS} 项。`)}</p>}
        {error && (
          <div role="alert" className="obs-banner">
            <CircleAlert size={15} aria-hidden="true" />
            <span>{error === "load" ? label("Could not load recent activity. Refresh to retry.", "读取本机使用记录失败，请刷新重试。")
              : error === "cancel" ? label("Could not confirm cancellation. Try stopping again.", "无法确认检测已停止，请重试。")
                : label("Checks were interrupted. Refresh the list and review saved results before retrying.", "检测中断。请刷新列表，查看已保存的结果后再试。")}</span>
            {error !== "cancel" && <button type="button" className="obs-link" disabled={busy} onClick={() => void refresh()}>{label("Refresh", "刷新")}</button>}
          </div>
        )}
        {progress && (
          <div className="diagnostic-progress" role="status">
            <span>{current?.name} / {current?.model} · {text[progress.phase]}</span>
            <progress value={progress.completed} max={progress.total} />
            <span>{progress.completed} / {progress.total}</span>
          </div>
        )}
        {outcome && (
          <p role="status">
            {outcome.completed < outcome.total ? label("Stopped. ", "已停止。") : null}
            {label(`${outcome.completed} of ${outcome.total} reports saved.`, `已保存 ${outcome.completed} / ${outcome.total} 份报告。`)}
            {outcome.partial > 0 && label(` ${outcome.partial} had failed requests. See the report below to retry a channel.`, `其中 ${outcome.partial} 份有请求失败，请查看下方报告后单独重试。`)}
          </p>
        )}
        {!snapshot && loading && <p role="status">{label("Reading local activity…", "正在读取本机使用记录…")}</p>}
        {snapshot && !targets.length && (
          <div className="diagnostic-empty">
            <Gauge size={24} aria-hidden="true" />
            <strong>{label("No model to check", "没有能检测的模型")}</strong>
            <p>{label(
              "Models show up here after you use them in PI-Desktop, DeepSeek Harness, Antigravity, ZCode, CC Switch, Magpie, Codex, or this app's gateway.",
              "在 PI-Desktop、DeepSeek Harness、Antigravity、ZCode、CC Switch、Magpie、Codex 或本应用的网关里用过的模型，会出现在这里。",
            )}</p>
          </div>
        )}
        {!!targets.length && (
          <div className="diagnostic-table-wrap">
            <table aria-label={label("Recent models", "近期使用的模型")}>
              <thead><tr>
                <th>
                  <label>
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      aria-label={targets.length > MAX_DIAGNOSTIC_TARGETS
                        ? label(`Select first ${MAX_DIAGNOSTIC_TARGETS} models`, `全选前 ${MAX_DIAGNOSTIC_TARGETS} 项模型`)
                        : label("Select all models", "全选模型")}
                      title={targets.length > MAX_DIAGNOSTIC_TARGETS
                        ? label(`Select up to ${MAX_DIAGNOSTIC_TARGETS} models per run`, `每批最多勾选 ${MAX_DIAGNOSTIC_TARGETS} 项`)
                        : undefined}
                      checked={allSelected}
                      disabled={busy}
                      onChange={() => {
                        if (allSelected) setChosen([]);
                        else setChosen(targets.slice(0, MAX_DIAGNOSTIC_TARGETS).map((target) => target.id));
                      }}
                    />
                    {label("Model", "模型")}
                  </label>
                </th><th>{label("Channel", "渠道")}</th><th>{label("Last used", "最近使用")}</th>
                <th>{label("Identity", "身份可信度")}</th><th>{label("Ability", "能力分")}</th>
                <th>{label("Last result", "最近检测")}</th><th>{label("Action", "操作")}</th>
              </tr></thead>
              <tbody>
                {targets.map((target) => {
                  const report = history.find((item) => item.target.id === target.id);
                  const checked = chosen.includes(target.id);
                  return (
                    <tr key={target.id} data-active={current?.id === target.id || checked}>
                      <td><label>
                        <input type="checkbox" aria-label={`${target.name} / ${target.model}`} checked={checked} disabled={busy || (!checked && chosen.length >= MAX_DIAGNOSTIC_TARGETS)}
                          onChange={() => setChosen(checked ? chosen.filter((id) => id !== target.id) : [...chosen, target.id])} />
                        <strong title={target.model}>{target.model}</strong>
                      </label></td>
                      <td><strong title={target.name}>{target.name}</strong><small>{sourceText(target, language)}</small></td>
                      <td title={new Date(target.lastUsedAt).toLocaleString(language)}>{formatRelativeTime(target.lastUsedAt, language)}</td>
                      <td>{report?.identity?.confidence ?? "—"}</td>
                      <td>{report?.ability.score ?? "—"}</td>
                      <td>{report ? <button type="button" className="obs-link" data-verdict={verdictOf(report)} onClick={() => setSelected(report)}>
                        {text[verdictOf(report)]}
                      </button> : <span className="obs-muted">{label("Not checked", "未检测")}</span>}</td>
                      <td><button type="button" className="obs-link" disabled={busy} onClick={() => setPending([target])}>
                        {report?.error ? label("Retry", "重试") : report ? label("Recheck", "复测") : label("Check", "检测")}
                      </button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {untestable.length > 0 && (
          <div className="diagnostic-untestable">
            <strong>{label("Cannot be checked", "测不了的")}</strong>
            <ul>{untestable.map((channel) => <li key={`${channel.reason}:${channel.name}`}>{untestableText(channel, language)}</li>)}</ul>
          </div>
        )}
      </section>
      {history.length > 0 && <DiagnosticEvidence language={language} history={history} selected={selected ?? history[0]} onSelect={setSelected} />}
      {pending.length > 0 && <CheckConsent language={language} targets={pending} requests={pending.length * requestsPerTarget}
        onClose={() => setPending([])} onConfirm={() => void run()} />}
    </div>
  );
}
