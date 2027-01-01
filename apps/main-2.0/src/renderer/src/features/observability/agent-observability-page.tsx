import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { RefreshCw } from "lucide-react";
import type { IndexStatus } from "../../../../core/indexer";
import type { ObservabilityIssueReport, ObservabilityIssueScope } from "../../../../core/observability-issues";
import type { SessionStatsPeriod } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { statsPeriodLabel } from "../../session-ui";
import { Segmented } from "../../ui/primitives";
import { ModelDiagnostics } from "./model-diagnostics";
import { ObservabilityIssues, type LoadIssueSteps, type TurnFocus } from "./observability-issues";

const PERIODS: SessionStatsPeriod[] = ["today", "sevenDay", "thirtyDay", "allTime"];
const VIEWS = ["issues", "models"] as const;

export interface AgentObservabilityPageProps {
  active?: boolean;
  language: LanguageMode;
  indexStatus?: IndexStatus | null;
  /** Opens a session, focused on `focus` (tool calls or a Turn) when given. */
  onOpenSessionByKey: (sessionKey: string, focus?: readonly string[] | TurnFocus) => void;
  loadIssues?: (scope: ObservabilityIssueScope) => Promise<ObservabilityIssueReport>;
  loadIssueSteps?: LoadIssueSteps;
  /** Shows one agent's problems, or everyone's for `all`. */
  focusRequest?: { harnessId: string; requestId: number };
  view?: (typeof VIEWS)[number];
  onViewChange?: (view: (typeof VIEWS)[number]) => void;
  selectedIssueKey?: string | null;
  onSelectIssueKey?: (key: string | null) => void;
  onBackFromIssue?: () => void;
}

const defaultLoadIssues = (scope: ObservabilityIssueScope) => window.sessionSearch.listObservabilityIssues(scope);
const defaultLoadIssueSteps: LoadIssueSteps = (target) => window.sessionSearch.getObservabilityIssueSteps(target);

interface Loaded<T> {
  data: T | null;
  loadedAt: number;
  error: string | null;
  isLoading: boolean;
}

const NOT_LOADED: Loaded<never> = { data: null, loadedAt: 0, error: null, isLoading: false };

/**
 * Loads one view's data while it is shown, and again when `revision` changes. What was read for each
 * key is kept: returning to a key shows it at once, and a refresh leaves it on screen meanwhile.
 * With `isLoadedAhead`, the first load does not wait for the view to be shown.
 */
function useViewData<T, K>(isShown: boolean, key: K, revision: unknown, load: (key: K) => Promise<T>, isLoadedAhead = false) {
  const [loaded, setLoaded] = useState<ReadonlyMap<K, Loaded<T>>>(new Map());
  /** The latest request of each key; one that failed is removed so that showing the view tries again. */
  const requests = useRef(new Map<K, { revision: unknown }>());

  const reload = useCallback(async () => {
    const request = { revision };
    requests.current.set(key, request);
    const update = (changes: Partial<Loaded<T>>) => {
      if (requests.current.get(key) !== request) return;
      setLoaded((previous) => new Map(previous).set(key, { ...previous.get(key) ?? NOT_LOADED, ...changes }));
    };
    update({ isLoading: true, error: null });
    try {
      const data = await load(key);
      update({ data, loadedAt: Date.now(), isLoading: false });
    } catch (error) {
      update({ error: error instanceof Error ? error.message : String(error), isLoading: false });
      if (requests.current.get(key) === request) requests.current.delete(key);
    }
  }, [key, load, revision]);

  useEffect(() => {
    const latest = requests.current.get(key);
    if (latest ? !isShown || latest.revision === revision : !isShown && !isLoadedAhead) return;
    void reload();
  }, [isLoadedAhead, isShown, key, reload, revision]);

  // Results of a request that outlives the page are ignored.
  useEffect(() => () => requests.current.clear(), []);

  return { ...loaded.get(key) ?? NOT_LOADED, reload };
}

export function AgentObservabilityPage({
  active = true,
  language,
  indexStatus,
  onOpenSessionByKey,
  loadIssues = defaultLoadIssues,
  loadIssueSteps = defaultLoadIssueSteps,
  focusRequest,
  view: controlledView,
  onViewChange,
  selectedIssueKey,
  onSelectIssueKey,
  onBackFromIssue,
}: AgentObservabilityPageProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [period, setPeriod] = useState<SessionStatsPeriod>("sevenDay");
  const [internalView, setInternalView] = useState<(typeof VIEWS)[number]>("issues");
  const view = controlledView ?? internalView;
  const setView = (next: (typeof VIEWS)[number]) => {
    if (onViewChange) onViewChange(next);
    else setInternalView(next);
  };
  const [harnessId, setHarnessId] = useState<string | null>(null);
  const revision = indexStatus?.lastIndexedAt ?? null;
  // Shorter periods are parts of the same 30 days, so choosing one needs no new request.
  const issues = useViewData<ObservabilityIssueReport, ObservabilityIssueScope>(
    active && view === "issues", period === "allTime" ? "allTime" : "thirtyDay", revision, loadIssues, true,
  );

  const [viewNow, setViewNow] = useState(() => Date.now());
  const loadedAtRef = useRef(0);
  loadedAtRef.current = issues.loadedAt;
  const reloadIssues = issues.reload;
  useEffect(() => {
    if (active) setViewNow(Date.now());
  }, [active, issues.loadedAt]);

  useEffect(() => {
    if (!active || view !== "issues") return;
    const STALE_IDLE_MS = 5 * 60_000;
    const refreshIfStale = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      setViewNow(now);
      if (loadedAtRef.current > 0 && now - loadedAtRef.current > STALE_IDLE_MS) {
        void reloadIssues();
      }
    };
    window.addEventListener("focus", refreshIfStale);
    document.addEventListener("visibilitychange", refreshIfStale);
    return () => {
      window.removeEventListener("focus", refreshIfStale);
      document.removeEventListener("visibilitychange", refreshIfStale);
    };
  }, [active, reloadIssues, view]);

  useEffect(() => {
    if (!focusRequest) return;
    setView("issues");
    setHarnessId(focusRequest.harnessId === "all" ? null : focusRequest.harnessId);
  }, [focusRequest]);

  const viewLabels = {
    issues: l("Problems", "问题"),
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
    if (!issues.data) {
      return (
        <div className="obs-page-content">
          {issues.error !== null ? (
            <div className="obs-state" role="alert">
              <strong>{l("Couldn't load observability data", "观测数据加载失败")}</strong>
              <span className="obs-muted">{issues.error}</span>
              <button type="button" className="obs-button" onClick={() => void issues.reload()}>{l("Retry", "重试")}</button>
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
        {issues.error !== null ? (
          <div className="obs-banner" role="alert">
            <span>{l(`Refresh failed: ${issues.error}`, `刷新失败：${issues.error}`)}</span>
            <button type="button" className="obs-link" onClick={() => void issues.reload()}>{l("Retry", "重试")}</button>
          </div>
        ) : null}
        <ObservabilityIssues
          report={issues.data}
          loadedAt={Math.max(issues.loadedAt, viewNow)}
          period={period}
          harnessId={harnessId}
          onHarnessChange={setHarnessId}
          language={language}
          loadSteps={loadIssueSteps}
          onOpenSession={onOpenSessionByKey}
          selectedKey={selectedIssueKey}
          onSelectedKeyChange={onSelectIssueKey}
          onBackFromIssue={onBackFromIssue}
        />
      </>
    );
  };

  return (
    <div className="obs-page">
      <header className="app-page-head obs-page-head">
        <div className="app-page-head-inner">
          <section className="obs-head-controls">
            <h2>{l("Observability", "观测")}</h2>
            <Segmented<(typeof VIEWS)[number]>
              mode="group"
              label={l("Observability view", "观测视图")}
              value={view}
              onChange={setView}
              options={VIEWS.map((tab) => ({
                value: tab,
                label: viewLabels[tab],
              }))}
            />
          </section>
          <div className="obs-head-controls">
            {view !== "models" ? (
              <Segmented<SessionStatsPeriod>
                mode="group"
                label={l("Period", "时间范围")}
                value={period}
                onChange={setPeriod}
                options={PERIODS.map((value) => ({
                  value,
                  label: statsPeriodLabel(value, language),
                }))}
              />
            ) : null}
            {view !== "models" ? (
              <button
                type="button"
                className="workbench-icon-button"
                disabled={issues.isLoading}
                onClick={() => void issues.reload()}
                aria-label={l("Refresh", "刷新")}
                title={l("Refresh", "刷新")}
              >
                <RefreshCw size={14} className={issues.isLoading ? "obs-spin" : undefined} />
              </button>
            ) : null}
          </div>
        </div>
      </header>
      {view === "models" ? <ModelDiagnostics active={active} language={language} /> : null}
      {view === "issues" ? (
        <>
          {renderNotice()}
          {renderData()}
        </>
      ) : null}
    </div>
  );
}
