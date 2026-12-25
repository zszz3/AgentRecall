import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { RefreshCw } from "lucide-react";
import type { IndexStatus } from "../../../../core/indexer";
import type { ObservabilityIssueReport, ObservabilityIssueScope } from "../../../../core/observability-issues";
import type { SessionStats, SessionStatsPeriod, SessionTurnSummary } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { statsPeriodLabel } from "../../session-ui";
import { ModelDiagnostics } from "./model-diagnostics";
import { ObservabilityIssues, type LoadIssueSteps, type TurnFocus } from "./observability-issues";
import { ObservabilityStatistics } from "./observability-statistics";

const PERIODS: SessionStatsPeriod[] = ["today", "sevenDay", "thirtyDay", "allTime"];
const VIEWS = ["issues", "statistics", "models"] as const;

export interface AgentObservabilityPageProps {
  active?: boolean;
  language: LanguageMode;
  indexStatus?: IndexStatus | null;
  /** Opens a session, focused on `focus` (tool calls or a Turn) when given. */
  onOpenSessionByKey: (sessionKey: string, focus?: readonly string[] | TurnFocus) => void;
  /** Opens the Session at its first Turn that ended in an error without an answer. */
  onOpenFailedTurn: (sessionKey: string) => void;
  loadIssues?: (scope: ObservabilityIssueScope) => Promise<ObservabilityIssueReport>;
  loadIssueSteps?: LoadIssueSteps;
  loadStats?: (period: SessionStatsPeriod) => Promise<SessionStats>;
  loadSessionTurns?: (sessionKey: string) => Promise<SessionTurnSummary[]>;
  /** Shows one agent's problems, or everyone's for `all`. */
  focusRequest?: { harnessId: string; requestId: number };
}

const defaultLoadIssues = (scope: ObservabilityIssueScope) => window.sessionSearch.listObservabilityIssues(scope);
const defaultLoadIssueSteps: LoadIssueSteps = (target) => window.sessionSearch.getObservabilityIssueSteps(target);
const defaultLoadStats = (period: SessionStatsPeriod) =>
  window.sessionSearch.getStats({ period, origin: "ordinary", includeObservability: true });
const defaultLoadSessionTurns = (sessionKey: string) => window.sessionSearch.listSessionTurns(sessionKey);

interface Loaded<T, K> {
  key: K;
  revision: unknown;
  data: T | null;
  loadedAt: number;
  error: string | null;
  isLoading: boolean;
}

/**
 * Loads one view's data while it is shown, and again when `key` or `revision` changes. A refresh
 * keeps the previous data on screen; data of another key is never shown under the new one.
 */
function useViewData<T, K>(isShown: boolean, key: K, revision: unknown, load: (key: K) => Promise<T>) {
  const [state, setState] = useState<Loaded<T, K>>({ key, revision: undefined, data: null, loadedAt: 0, error: null, isLoading: false });
  const requestId = useRef(0);
  const settled = useRef<Pick<Loaded<T, K>, "key" | "revision"> | null>(null);

  const reload = useCallback(async () => {
    const id = ++requestId.current;
    settled.current = { key, revision };
    setState((previous) => previous.key === key
      ? { ...previous, isLoading: true, error: null }
      : { key, revision, data: null, loadedAt: 0, error: null, isLoading: true });
    try {
      const data = await load(key);
      if (id === requestId.current) setState({ key, revision, data, loadedAt: Date.now(), error: null, isLoading: false });
    } catch (error) {
      if (id !== requestId.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setState((previous) => ({ ...previous, error: message, isLoading: false }));
    }
  }, [key, load, revision]);

  useEffect(() => {
    if (!isShown || (settled.current?.key === key && settled.current.revision === revision)) return;
    void reload();
  }, [isShown, key, reload, revision]);

  useEffect(() => () => {
    // Results of a request that outlives the page are ignored.
    requestId.current += 1;
  }, []);

  return { ...state, data: state.key === key ? state.data : null, reload };
}

export function AgentObservabilityPage({
  active = true,
  language,
  indexStatus,
  onOpenSessionByKey,
  onOpenFailedTurn,
  loadIssues = defaultLoadIssues,
  loadIssueSteps = defaultLoadIssueSteps,
  loadStats = defaultLoadStats,
  loadSessionTurns = defaultLoadSessionTurns,
  focusRequest,
}: AgentObservabilityPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [period, setPeriod] = useState<SessionStatsPeriod>("sevenDay");
  const [view, setView] = useState<(typeof VIEWS)[number]>("issues");
  const [harnessId, setHarnessId] = useState<string | null>(null);
  const revision = indexStatus?.lastIndexedAt ?? null;
  // Shorter periods are parts of the same 30 days, so choosing one needs no new request.
  const issues = useViewData<ObservabilityIssueReport, ObservabilityIssueScope>(
    active && view === "issues", period === "allTime" ? "allTime" : "thirtyDay", revision, loadIssues,
  );
  const stats = useViewData(active && view === "statistics", period, revision, loadStats);
  const current = view === "statistics" ? stats : issues;

  useEffect(() => {
    if (!focusRequest) return;
    setView("issues");
    setHarnessId(focusRequest.harnessId === "all" ? null : focusRequest.harnessId);
  }, [focusRequest]);

  const viewLabels = {
    issues: l("Problems", "问题"),
    statistics: l("Statistics", "详细统计"),
    models: l("Model checks", "模型检测"),
  } satisfies Record<(typeof VIEWS)[number], string>;

  const renderNotice = (): ReactElement | null => {
    if (indexStatus?.running) {
      return (
        <div role="status" className="obs-notice">
          <RefreshCw className="obs-spin" size={14} aria-hidden="true" />
          {l("Indexing sessions", "正在索引会话")}
          {indexStatus.total > 0 && l(` · ${indexStatus.total} processed`, ` · 已处理 ${indexStatus.total} 条`)}
          {l(". Counts are provisional and will refresh when indexing finishes.", "，当前统计尚不完整，索引完成后自动更新。")}
        </div>
      );
    }
    if (indexStatus?.error || indexStatus?.failedSessions) {
      return (
        <div role="status" className="obs-notice">
          {l("Indexing was incomplete. Retry indexing from Sessions.", "索引未完整更新，统计可能不全。请在会话页重新索引。")}
        </div>
      );
    }
    return null;
  };

  const renderData = (): ReactElement | null => {
    if (!current.data) {
      return (
        <div className="obs-page-content">
          {current.error !== null ? (
            <div className="obs-state" role="alert">
              <strong>{l("Couldn't load observability data", "观测数据加载失败")}</strong>
              <span className="obs-muted">{current.error}</span>
              <button type="button" className="obs-button" onClick={() => void current.reload()}>{l("Retry", "重试")}</button>
            </div>
          ) : (
            <div className="obs-skeleton" aria-busy="true" aria-label={l("Loading", "加载中")}>
              <span /><span /><span /><span />
            </div>
          )}
        </div>
      );
    }
    return (
      <>
        {current.error !== null ? (
          <div className="obs-banner" role="alert">
            <span>{l(`Refresh failed: ${current.error}`, `刷新失败：${current.error}`)}</span>
            <button type="button" className="obs-link" onClick={() => void current.reload()}>{l("Retry", "重试")}</button>
          </div>
        ) : null}
        {view === "statistics" && stats.data ? (
          <ObservabilityStatistics
            stats={stats.data}
            harnessId={harnessId}
            onHarnessChange={setHarnessId}
            isIndexing={indexStatus?.running === true}
            language={language}
            onOpenSession={onOpenSessionByKey}
            onOpenFailedTurn={onOpenFailedTurn}
            loadSessionTurns={loadSessionTurns}
          />
        ) : null}
        {view === "issues" && issues.data ? (
          <ObservabilityIssues
            report={issues.data}
            loadedAt={issues.loadedAt}
            period={period}
            harnessId={harnessId}
            onHarnessChange={setHarnessId}
            language={language}
            loadSteps={loadIssueSteps}
            onOpenSession={onOpenSessionByKey}
          />
        ) : null}
      </>
    );
  };

  return (
    <div className="obs-page">
      <header className="app-page-head obs-page-head">
        <section className="obs-head-controls">
          <h2>{l("Observability", "观测")}</h2>
          <div className="workbench-period-segmented" role="group" aria-label={l("Observability view", "观测视图")}>
            {VIEWS.map((tab) => (
              <button key={tab} type="button" className={view === tab ? "workbench-period-option is-active" : "workbench-period-option"}
                aria-pressed={view === tab} onClick={() => setView(tab)}>
                {viewLabels[tab]}
              </button>
            ))}
          </div>
        </section>
        {view !== "models" && <div className="obs-head-controls">
          <div className="workbench-period-segmented" role="group" aria-label={l("Period", "时间范围")}>
            {PERIODS.map((value) => (
              <button
                key={value}
                type="button"
                className={`workbench-period-option${period === value ? " is-active" : ""}`}
                aria-pressed={period === value}
                onClick={() => setPeriod(value)}
              >
                {statsPeriodLabel(value, language)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="workbench-icon-button"
            disabled={current.isLoading}
            onClick={() => void current.reload()}
            aria-label={l("Refresh", "刷新")}
            title={l("Refresh", "刷新")}
          >
            <RefreshCw size={14} className={current.isLoading ? "obs-spin" : undefined} />
          </button>
        </div>}
      </header>
      {view === "models" ? active && <ModelDiagnostics language={language} /> : <>
        {renderNotice()}
        {renderData()}
      </>}
    </div>
  );
}
