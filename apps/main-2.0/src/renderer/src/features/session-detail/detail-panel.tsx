import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { canonicalModelName, estimateTokenCostBreakdown, lookupModelPrice } from "../../../../core/model-pricing";
import { tracePresentation } from "../../../../core/trace-presentation";
import type {
  SessionMessage,
  SessionSearchResult,
  SessionTraceEvent,
  SessionContextSample,
  SessionTurnDetail,
  SessionTurnSummary,
} from "../../../../core/types";
import {
  formatApproxCost,
  formatCostBreakdownTooltip,
  formatEstimatedCost,
  formatModelDisplayName,
  formatModelUsageTooltip,
  formatTokenCount,
  mergeSessionModelUsages,
} from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { Collapsible } from "../../ui/collapsible";
import type { LiveSessionState } from "../../live-filter";
import type { ActionStatus } from "../../app-types";
import { searchHighlightTerms } from "../../search-highlight";
import { hasTokenUsage, isBranchTag, usageCacheRate } from "../../session-ui";
import { readInitialToolEventsVisibility, storeToolEventsVisibility } from "../../tool-events-visibility";
import { classifyModelSpendTone } from "../workbench/workbench-economics";
import { TurnAccordion } from "./turn-accordion";
import type { SessionFamily } from "../../../../core/storage/types";
import { SubagentSessionTree } from "./subagent-session-tree";
import {
  conversationTimeline,
  filterConversationTimeline,
  timelineFindMatchKeys,
  type ConversationRoleFilter,
} from "./conversation-timeline";
import { ConversationToolbar } from "./conversation-toolbar";
import { DetailActions } from "./detail-actions";
import { DetailHeader, PanelSearchBar } from "./detail-header";
import { DetailSheet } from "./detail-sheet";
import { RuntimeInvocationHistory } from "./invocation-history";
import { MessageBlock, TraceEventBlock } from "./message-blocks";
import { ContextView } from "./context-view";
import { TrajectoryView } from "./trajectory-view";
import { Segmented } from "../../ui/primitives";

type DetailView = "trajectory" | "context" | "turns";

function conversationRoleEmptyLabel(filter: Exclude<ConversationRoleFilter, "all">, language: LanguageMode): string {
  return filter === "user"
    ? localize(language, "No User messages in the loaded conversation.", "当前已加载内容中没有用户消息。")
    : localize(language, "No Assistant messages in the loaded conversation.", "当前已加载内容中没有助手消息。");
}

export function DetailPanel({
  session,
  turns,
  turnsLoading,
  diagnosticSpanIds,
  matchedTurnId,
  onLoadTurn,
  onLoadTrajectory,
  onLoadContext,
  onMigrateTurn,
  onShareTurns,
  messages,
  matchedContextMessages,
  matchedMessageIndex,
  traceEvents,
  loading,
  actionStatus,
  query,
  liveState,
  language,
  revealLabel,
  showItermAction,
  messagePageSize,
  olderMessageCount,
  onClose,
  onShowMore,
  onRename,
  onAddTag,
  onRemoveTag,
  onToggleFavorite,
  onToggleHidden,
  canResume,
  canOpenApp,
  canMigrate,
  migrationTitle,
  onResume,
  onResumeIterm,
  onOpenApp,
  onMigrate,
  onUploadRemote,
  remoteUploadDisabled = false,
  onCopyResume,
  onCopyMarkdown,
  onExportMarkdown,
  onExportJson,
  onCopyPlain,
  onDelete,
  onReveal,
  readOnly = false,
  inline = false,
  backdropClassName = "",
  sessionFamily,
  onOpenFamilySession,
  sessionFamilyLoadFailed = false,
  onRetrySessionFamily,
}: {
  session: SessionSearchResult;
  turns: SessionTurnSummary[] | null;
  turnsLoading: boolean;
  diagnosticSpanIds?: readonly string[];
  matchedTurnId: string | null;
  onLoadTurn: (turnId: string) => Promise<SessionTurnDetail | null>;
  /** Loads every Turn with short previews; defaults to the preload bridge. */
  onLoadTrajectory?: (sessionKey: string) => Promise<SessionTurnDetail[]>;
  onLoadContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
  onMigrateTurn?: (turn: SessionTurnSummary) => void;
  onShareTurns?: (turnIds: string[]) => void;
  messages: SessionMessage[];
  matchedContextMessages: SessionMessage[];
  matchedMessageIndex: number | null;
  traceEvents: SessionTraceEvent[];
  loading: boolean;
  actionStatus: ActionStatus | null;
  query: string;
  liveState: LiveSessionState;
  language: LanguageMode;
  revealLabel: string;
  showItermAction: boolean;
  messagePageSize: number;
  olderMessageCount: number;
  onClose: () => void;
  onShowMore: () => void;
  onRename: () => void;
  onAddTag: () => void;
  onRemoveTag: (tagName: string) => void;
  onToggleFavorite?: () => void;
  onToggleHidden?: () => void;
  canResume: boolean;
  canOpenApp?: boolean;
  canMigrate: boolean;
  migrationTitle: string;
  onResume: () => void;
  onResumeIterm: () => void;
  onOpenApp?: () => void;
  onMigrate: () => void;
  onUploadRemote?: () => void;
  remoteUploadDisabled?: boolean;
  onCopyResume: () => void;
  onCopyMarkdown: () => void;
  onExportMarkdown: (includeToolTrace: boolean) => void;
  onExportJson: () => void;
  onCopyPlain: () => void;
  onDelete: () => void;
  onReveal: () => void;
  readOnly?: boolean;
  inline?: boolean;
  backdropClassName?: string;
  sessionFamily: SessionFamily;
  onOpenFamilySession?: (sessionKey: string) => void;
  sessionFamilyLoadFailed?: boolean;
  onRetrySessionFamily?: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const traceCount = useMemo(() => (turns === null
    ? traceEvents.filter((event) => tracePresentation(event).visibility !== "hidden").length
    : turns.reduce((total, turn) => total + turn.spanCount, 0)), [traceEvents, turns]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inlineRootRef = useRef<HTMLElement>(null);
  const pendingInitialScrollRef = useRef<string | null>(session.sessionKey);
  const [roleFilter, setRoleFilter] = useState<ConversationRoleFilter>("all");
  const [showTools, setShowTools] = useState(readInitialToolEventsVisibility);
  const timelineItems = useMemo(() => conversationTimeline(messages, traceEvents), [messages, traceEvents]);
  const visibleTimelineItems = useMemo(
    () => filterConversationTimeline(timelineItems, roleFilter, showTools),
    [roleFilter, showTools, timelineItems],
  );

  const roleFilterEmpty = !loading
    && messages.length > 0
    && roleFilter !== "all"
    && !messages.some((message) => message.role === roleFilter);

  const toggleTools = () => {
    setShowTools((current) => {
      const next = !current;
      storeToolEventsVisibility(next);
      return next;
    });
  };

  const [view, setView] = useState<DetailView>(() => (diagnosticSpanIds !== undefined ? "trajectory" : "turns"));
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [trajectoryFindRequest, setTrajectoryFindRequest] = useState(0);
  /** The Turn a click on the context chart asked the trajectory to open at. */
  const [trajectoryTurnId, setTrajectoryTurnId] = useState<string | null>(null);
  const trajectoryMode = turns !== null && view === "trajectory";
  const contextMode = turns !== null && view === "context";
  const [panelSearchOpen, setPanelSearchOpen] = useState(false);
  const [panelSearchQuery, setPanelSearchQuery] = useState("");
  const [debouncedPanelSearchQuery, setDebouncedPanelSearchQuery] = useState("");
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0);
  const [turnSearchMatchCount, setTurnSearchMatchCount] = useState(0);
  const panelSearchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!panelSearchOpen || !panelSearchQuery) {
      setDebouncedPanelSearchQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedPanelSearchQuery(panelSearchQuery), 180);
    return () => window.clearTimeout(timer);
  }, [panelSearchOpen, panelSearchQuery]);

  const activePanelSearchQuery = panelSearchOpen ? debouncedPanelSearchQuery : "";
  const panelSearchPending = panelSearchOpen && panelSearchQuery !== debouncedPanelSearchQuery;

  const panelSearchTerms = useMemo(
    () => (activePanelSearchQuery ? searchHighlightTerms(activePanelSearchQuery) : []),
    [activePanelSearchQuery],
  );

  const panelSearchMatchKeys = useMemo(
    () => timelineFindMatchKeys(visibleTimelineItems, panelSearchTerms),
    [visibleTimelineItems, panelSearchTerms],
  );
  const panelSearchMatchKeySet = useMemo(() => new Set(panelSearchMatchKeys), [panelSearchMatchKeys]);
  const panelSearchMatchCount = turns === null
    ? panelSearchMatchKeys.length
    : turnSearchMatchCount;

  useEffect(() => {
    if (panelSearchOpen && panelSearchInputRef.current) {
      panelSearchInputRef.current.focus();
      panelSearchInputRef.current.select();
    }
  }, [panelSearchOpen]);

  useEffect(() => {
    setCurrentMatchIndex(0);
    if (turns === null && panelSearchMatchKeys.length > 0) {
      requestAnimationFrame(() => scrollToPanelMatch(0));
    }
  }, [activePanelSearchQuery, roleFilter, showTools, turns]);

  useEffect(() => {
    setCurrentMatchIndex((current) => panelSearchMatchCount === 0
      ? 0
      : Math.min(current, panelSearchMatchCount - 1));
  }, [panelSearchMatchCount]);

  const scrollToPanelMatch = (index: number) => {
    if (turns !== null) return;
    const el = bodyRef.current;
    if (!el) return;
    const key = panelSearchMatchKeys[index];
    if (key === undefined) return;
    const target = el.querySelector(`[data-timeline-key="${key}"]`) as HTMLElement | null;
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const nextPanelMatch = () => {
    if (panelSearchPending) {
      setDebouncedPanelSearchQuery(panelSearchQuery);
      setCurrentMatchIndex(0);
      return;
    }
    if (panelSearchMatchCount === 0) return;
    const next = (currentMatchIndex + 1) % panelSearchMatchCount;
    setCurrentMatchIndex(next);
    scrollToPanelMatch(next);
  };

  const prevPanelMatch = () => {
    if (panelSearchPending) {
      setDebouncedPanelSearchQuery(panelSearchQuery);
      setCurrentMatchIndex(0);
      return;
    }
    if (panelSearchMatchCount === 0) return;
    const prev = (currentMatchIndex - 1 + panelSearchMatchCount) % panelSearchMatchCount;
    setCurrentMatchIndex(prev);
    scrollToPanelMatch(prev);
  };

  const closePanelSearch = () => {
    setPanelSearchOpen(false);
    setPanelSearchQuery("");
    setDebouncedPanelSearchQuery("");
    setCurrentMatchIndex(0);
  };

  useEffect(() => {
    pendingInitialScrollRef.current = session.sessionKey;
    setView(diagnosticSpanIds !== undefined ? "trajectory" : "turns");
    setModelsExpanded(false);
    setTrajectoryTurnId(null);
    setTrajectoryFindRequest(0);
    setRoleFilter("all");
    setTurnSearchMatchCount(0);
    setPanelSearchOpen(false);
    setPanelSearchQuery("");
    setDebouncedPanelSearchQuery("");
    setCurrentMatchIndex(0);
  }, [session.sessionKey, diagnosticSpanIds]);

  useEffect(() => {
    if (pendingInitialScrollRef.current !== session.sessionKey) return;
    if (turns !== null) {
      if (turnsLoading || turns.length === 0) return;
      const frame = window.requestAnimationFrame(() => {
        if (matchedTurnId === null) {
          bodyRef.current?.querySelector<HTMLElement>('.turn-list[data-virtualized="true"], .conversation')?.scrollTo({ top: 0 });
          bodyRef.current?.scrollTo({ top: 0 });
        }
        pendingInitialScrollRef.current = null;
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (loading || messages.length === 0) return;
    const frame = window.requestAnimationFrame(() => {
      if (matchedMessageIndex !== null) {
        const target = bodyRef.current?.querySelector(`[data-message-index="${matchedMessageIndex}"]`) as HTMLElement | null;
        if (target) {
          target.scrollIntoView({ behavior: "auto", block: "center" });
        } else {
          bodyRef.current?.scrollTo({ top: 0 });
        }
      } else {
        bodyRef.current?.scrollTo({ top: 0 });
      }
      pendingInitialScrollRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    loading,
    matchedMessageIndex,
    matchedTurnId,
    messages.length,
    session.sessionKey,
    turns,
    turnsLoading,
  ]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const el = bodyRef.current;
      if (!el) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      const focusInsideDetail = !inline
        || Boolean(inlineRootRef.current && document.activeElement && inlineRootRef.current.contains(document.activeElement));

      // Ctrl+F / Cmd+F: search the trajectory, or open panel search in the other views.
      // When embedded inline on the Sessions page, leave Cmd/Ctrl+F to the main session
      // search unless focus is inside the reading stage or in-panel search is already open.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        if (inline && !focusInsideDetail && !panelSearchOpen) return;
        event.preventDefault();
        event.stopPropagation();
        if (trajectoryMode || contextMode) {
          if (contextMode) setView("trajectory");
          setTrajectoryFindRequest((current) => current + 1);
          return;
        }
        setPanelSearchOpen(true);
        panelSearchInputRef.current?.focus();
        panelSearchInputRef.current?.select();
        return;
      }

      if (event.key === "Escape" && panelSearchOpen) {
        closePanelSearch();
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (!focusInsideDetail) return;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return;
      // The trajectory ledger and the context chart scroll themselves; the panel body around them does not move.
      if (trajectoryMode || contextMode) return;
      const scrollEl = el.querySelector<HTMLElement>('.turn-list[data-virtualized="true"], .turn-conversation, .conversation') ?? el;
      const page = Math.max(120, scrollEl.clientHeight * 0.9);
      switch (event.key) {
        case "ArrowDown":
          scrollEl.scrollBy({ top: 64 });
          break;
        case "ArrowUp":
          scrollEl.scrollBy({ top: -64 });
          break;
        case "PageDown":
        case " ":
          scrollEl.scrollBy({ top: page });
          break;
        case "PageUp":
          scrollEl.scrollBy({ top: -page });
          break;
        case "Home":
          scrollEl.scrollTo({ top: 0 });
          break;
        case "End":
          scrollEl.scrollTo({ top: scrollEl.scrollHeight });
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    const useCapture = inline || panelSearchOpen;
    window.addEventListener("keydown", onKey, useCapture);
    return () => window.removeEventListener("keydown", onKey, useCapture);
  }, [contextMode, inline, panelSearchOpen, trajectoryMode, turns]);

  const chooseView = (next: DetailView) => {
    if (next !== "turns") closePanelSearch();
    setTrajectoryTurnId(null);
    setView(next);
  };

  const openTurnInTrajectory = (turnId: string) => {
    setTrajectoryTurnId(turnId);
    setView("trajectory");
  };

  const mergedModels = useMemo(() => {
    const base = mergeSessionModelUsages(session.models);
    if (!turns || base.length === 0) return base;
    const promptTurns = turns.filter((turn) => !turn.synthetic);
    if (promptTurns.length === 0 || !base.some((entry) => entry.calls > promptTurns.length)) {
      return base;
    }
    const promptCounts = new Map<string, number>();
    for (const turn of promptTurns) {
      const turnModels = new Set(
        (turn.models ?? [])
          .map((model) => canonicalModelName(model))
          .filter((model): model is string => Boolean(model)),
      );
      for (const model of turnModels) {
        promptCounts.set(model, (promptCounts.get(model) ?? 0) + 1);
      }
    }
    if (promptCounts.size === 0) return base;
    return base.map((entry) => ({
      ...entry,
      calls: promptCounts.get(entry.model) ?? Math.min(entry.calls, promptTurns.length),
    }));
  }, [session.models, turns]);
  const estimatedCost = formatApproxCost(session.tokenUsage.estimatedCostUsd, language);
  const cacheRate = usageCacheRate(session.tokenUsage);
  const costTooltip = useMemo(() => formatCostBreakdownTooltip({
    estimatedCostUsd: session.tokenUsage.estimatedCostUsd,
    tokenUsage: session.tokenUsage,
    models: mergedModels,
    language,
  }), [language, mergedModels, session.tokenUsage]);

  const cacheSavedText = useMemo(() => {
    const cachedTokens = Math.max(0, session.tokenUsage.cachedInputTokens);
    if (cachedTokens <= 0 || mergedModels.length === 0) return null;
    if (mergedModels.length === 1) {
      const single = estimateTokenCostBreakdown(session.tokenUsage, mergedModels[0].model);
      return single && single.cacheSavingsUsd >= 0.01 ? formatEstimatedCost(single.cacheSavingsUsd) : null;
    }
    const modelTokensTotal = mergedModels.reduce((sum, item) => sum + Math.max(0, item.totalTokens), 0);
    if (modelTokensTotal <= 0) return null;
    let savedUsd = 0;
    for (const item of mergedModels) {
      const rate = lookupModelPrice(item.model);
      if (!rate) continue;
      const share = Math.max(0, item.totalTokens) / modelTokensTotal;
      const diff = Math.max(0, rate.input - (rate.cacheRead ?? rate.input));
      savedUsd += ((cachedTokens * share) * diff) / 1_000_000;
    }
    return savedUsd >= 0.01 ? formatEstimatedCost(savedUsd) : null;
  }, [mergedModels, session.tokenUsage]);

  const totalModelCost = useMemo(
    () => mergedModels.reduce((sum, item) => sum + Math.max(0, item.estimatedCostUsd ?? 0), 0),
    [mergedModels],
  );
  const showTelemetryStrip = hasTokenUsage(session.tokenUsage) || mergedModels.length > 0;

  const detailBody = (
      <div className="detail-body" ref={bodyRef}>
        <DetailHeader
          session={session}
          liveState={liveState}
          language={language}
          readOnly={readOnly}
          hideClose={false}
          traceCount={traceCount}
          actions={!readOnly ? (
            <DetailActions
              session={session}
              language={language}
              actionRunning={actionStatus?.kind === "running"}
              revealLabel={revealLabel}
              showItermAction={showItermAction}
              canResume={canResume}
              canOpenApp={canOpenApp}
              canMigrate={canMigrate}
              migrationTitle={migrationTitle}
              remoteUploadDisabled={remoteUploadDisabled}
              onResume={onResume}
              onResumeIterm={onResumeIterm}
              onOpenApp={onOpenApp}
              onReveal={onReveal}
              onAddTag={onAddTag}
              onToggleFavorite={onToggleFavorite}
              onToggleHidden={onToggleHidden}
              onMigrate={onMigrate}
              onUploadRemote={onUploadRemote}
              onCopyResume={onCopyResume}
              onCopyMarkdown={onCopyMarkdown}
              onExportMarkdown={onExportMarkdown}
              onExportJson={onExportJson}
              onCopyPlain={onCopyPlain}
              onDelete={onDelete}
            />
          ) : undefined}
          onRename={onRename}
          onClose={onClose}
        >
          {panelSearchOpen ? (
            <PanelSearchBar
              inputRef={panelSearchInputRef}
              query={panelSearchQuery}
              matchCount={panelSearchMatchCount}
              currentMatchIndex={currentMatchIndex}
              searching={panelSearchPending}
              language={language}
              onQueryChange={(value) => {
                setPanelSearchQuery(value);
                setCurrentMatchIndex(0);
              }}
              onPrevious={prevPanelMatch}
              onNext={nextPanelMatch}
              onClose={closePanelSearch}
            />
          ) : null}
        </DetailHeader>
        <div className="detail-body-chrome">
          <RuntimeInvocationHistory session={session} language={language} />

          {showTelemetryStrip ? (
            <div className="detail-telemetry-strip" aria-label={l("Current session telemetry", "当前会话统计")}>
              <div className="detail-telemetry-metrics">
                {estimatedCost ? (
                  <span className="detail-telemetry-item">
                    <span className="detail-telemetry-label">{l("Cost", "花费")}</span>
                    <strong className="detail-meta-cost" title={costTooltip}>{estimatedCost}</strong>
                    {cacheSavedText ? (
                      <em className="detail-telemetry-saved" title={costTooltip}>
                        {l(`Saved ${cacheSavedText}`, `省 ${cacheSavedText}`)}
                      </em>
                    ) : null}
                  </span>
                ) : null}
                {hasTokenUsage(session.tokenUsage) ? (
                  <span className="detail-telemetry-item">
                    <span className="detail-telemetry-label">{l("Usage", "用量")}</span>
                    <strong>{formatTokenCount(session.tokenUsage.totalTokens)}</strong>
                    {cacheRate !== null ? (
                      <span className="detail-telemetry-muted">
                        {l(`(${cacheRate}% cache)`, `(${cacheRate}% 缓存)`)}
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>

              {mergedModels.length > 0 ? (
                <div className="detail-model-list" aria-label={l("Models used", "使用的模型")}>
                  {mergedModels.slice(0, 2).map((entry) => {
                    const entryCost = formatApproxCost(entry.estimatedCostUsd, language, { compact: true });
                    const sharePct = mergedModels.length > 1 && totalModelCost > 0 && (entry.estimatedCostUsd ?? 0) > 0
                      ? `${Math.round(((entry.estimatedCostUsd ?? 0) / totalModelCost) * 100)}%`
                      : null;
                    const tone = classifyModelSpendTone(entry.model);
                    const multiModel = mergedModels.length > 1;
                    const labelParts = [
                      formatModelDisplayName(entry.model),
                      l(entry.calls === 1 ? "1 prompt" : `${entry.calls} prompts`, `${entry.calls} 次提问`),
                      ...(multiModel && entry.totalTokens > 0 ? [formatTokenCount(entry.totalTokens)] : []),
                      ...(multiModel && entryCost ? [entryCost] : []),
                      ...(sharePct ? [sharePct] : []),
                    ];
                    return turns !== null ? (
                      <button
                        key={entry.model}
                        type="button"
                        className="detail-model-chip is-clickable"
                        title={`${formatModelUsageTooltip([entry], language)}\n${l("Click to view model & context breakdown", "点击查看本会话分模型账单与上下文明细")}`}
                        onClick={() => chooseView("context")}
                      >
                        <i className="detail-model-dot" data-tone={tone} aria-hidden="true" />
                        <span>{labelParts.join(" · ")}</span>
                      </button>
                    ) : (
                      <span
                        key={entry.model}
                        className="detail-model-chip"
                        title={formatModelUsageTooltip([entry], language)}
                      >
                        <i className="detail-model-dot" data-tone={tone} aria-hidden="true" />
                        <span>{labelParts.join(" · ")}</span>
                      </span>
                    );
                  })}
                  {mergedModels.length > 2 ? (
                    <button
                      type="button"
                      className="detail-model-chip is-clickable"
                      onClick={() => setModelsExpanded((current) => !current)}
                      aria-expanded={modelsExpanded}
                    >
                      <span>
                        {modelsExpanded
                          ? l("Collapse", "收起")
                          : l(`+${mergedModels.length - 2} models`, `+${mergedModels.length - 2} 个模型`)}
                      </span>
                    </button>
                  ) : null}
                  {mergedModels.length > 2 ? (
                    <Collapsible open={modelsExpanded} animate className="detail-model-list-collapsible">
                      <div className="detail-model-list-extra">
                        {mergedModels.slice(2).map((entry) => {
                          const entryCost = formatApproxCost(entry.estimatedCostUsd, language, { compact: true });
                          const sharePct = mergedModels.length > 1 && totalModelCost > 0 && (entry.estimatedCostUsd ?? 0) > 0
                            ? `${Math.round(((entry.estimatedCostUsd ?? 0) / totalModelCost) * 100)}%`
                            : null;
                          const tone = classifyModelSpendTone(entry.model);
                          const labelParts = [
                            formatModelDisplayName(entry.model),
                            l(entry.calls === 1 ? "1 prompt" : `${entry.calls} prompts`, `${entry.calls} 次提问`),
                            ...(entry.totalTokens > 0 ? [formatTokenCount(entry.totalTokens)] : []),
                            ...(entryCost ? [entryCost] : []),
                            ...(sharePct ? [sharePct] : []),
                          ];
                          return turns !== null ? (
                            <button
                              key={entry.model}
                              type="button"
                              className="detail-model-chip is-clickable"
                              title={`${formatModelUsageTooltip([entry], language)}\n${l("Click to view model & context breakdown", "点击查看本会话分模型账单与上下文明细")}`}
                              onClick={() => chooseView("context")}
                            >
                              <i className="detail-model-dot" data-tone={tone} aria-hidden="true" />
                              <span>{labelParts.join(" · ")}</span>
                            </button>
                          ) : (
                            <span
                              key={entry.model}
                              className="detail-model-chip"
                              title={formatModelUsageTooltip([entry], language)}
                            >
                              <i className="detail-model-dot" data-tone={tone} aria-hidden="true" />
                              <span>{labelParts.join(" · ")}</span>
                            </span>
                          );
                        })}
                      </div>
                    </Collapsible>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="detail-subbar">
            <div className="detail-subbar-leading">
              {turns !== null ? (
                <Segmented<DetailView>
                  label={l("Session view", "会话视图")}
                  value={view}
                  onChange={chooseView}
                  options={[
                    { value: "turns", label: l("Turns", "对话") },
                    { value: "trajectory", label: l("Trajectory", "轨迹") },
                    { value: "context", label: l("Context", "模型与上下文") },
                  ]}
                />
              ) : null}
              {onOpenFamilySession ? (
                <SubagentSessionTree
                  key={session.sessionKey}
                  family={sessionFamily}
                  language={language}
                  onOpen={onOpenFamilySession}
                  loadFailed={sessionFamilyLoadFailed}
                  onRetry={onRetrySessionFamily}
                />
              ) : null}
            </div>

            {trajectoryMode || contextMode ? null : (
              <ConversationToolbar
                compact
                turnCount={turns?.length ?? null}
                turnsLoading={turnsLoading}
                roleFilter={roleFilter}
                showTools={showTools}
                language={language}
                onRoleFilterChange={setRoleFilter}
                onToggleTools={toggleTools}
                onOpenFind={() => {
                  setPanelSearchOpen(true);
                  panelSearchInputRef.current?.focus();
                }}
              />
            )}
          </div>

          {(() => {
            const manualTags = session.tags.filter((tagName) => !isBranchTag(tagName));
            return manualTags.length > 0 ? (
              <div className="detail-tags">
                {manualTags.map((tagName) => (
                  <button key={tagName} className="chip" onClick={() => onRemoveTag(tagName)} disabled={readOnly}>
                    #{tagName} ×
                  </button>
                ))}
              </div>
            ) : null;
          })()}
        </div>
        {trajectoryMode ? (
          <section className="conversation trajectory-conversation">
            <TrajectoryView
              key={session.sessionKey}
              sessionKey={session.sessionKey}
              version={JSON.stringify([session.fileMtimeMs, session.fileSize])}
              language={language}
              diagnosticSpanIds={trajectoryTurnId ? undefined : diagnosticSpanIds}
              matchedTurnId={trajectoryTurnId ?? matchedTurnId}
              matchedMessageIndex={trajectoryTurnId ? null : matchedMessageIndex}
              query={query}
              findRequest={trajectoryFindRequest}
              onLoadTurn={onLoadTurn}
              onOpenContext={() => chooseView("context")}
              loadTrajectory={onLoadTrajectory}
              loadContext={onLoadContext}
            />
          </section>
        ) : contextMode ? (
          <section className="conversation trajectory-conversation">
            <ContextView
              key={session.sessionKey}
              session={session}
              sessionKey={session.sessionKey}
              version={JSON.stringify([session.fileMtimeMs, session.fileSize])}
              language={language}
              matchedTurnId={matchedTurnId}
              onOpenTurn={openTurnInTrajectory}
              loadContext={onLoadContext}
              loadTrajectory={onLoadTrajectory}
            />
          </section>
        ) : turns !== null ? (
          <section className="conversation turn-conversation">
            <TurnAccordion
              key={session.sessionKey}
              sessionKey={session.sessionKey}
              turns={turns}
              turnNumbering="source"
              loading={turnsLoading}
              matchedTurnId={matchedTurnId}
              matchedMessageIndex={matchedMessageIndex}
              showTools={showTools}
              roleFilter={roleFilter}
              query={query}
              findQuery={panelSearchOpen ? debouncedPanelSearchQuery : ""}
              activeFindMatchIndex={panelSearchOpen && debouncedPanelSearchQuery ? currentMatchIndex : null}
              language={language}
              live={liveState === "open"}
              isSubagent={session.isSubagent === true}
              sessionModelCount={mergedModels.length}
              onLoadTurn={onLoadTurn}
              onMigrateTurn={onMigrateTurn}
              onShareTurns={onShareTurns}
              onFindMatchCountChange={setTurnSearchMatchCount}
            />
          </section>
        ) : (
          <>
            {matchedContextMessages.length > 0 ? (
              <section className="matched">
                <h3>{l("Matched Context", "命中上下文")}</h3>
                {matchedContextMessages.map((message) => (
                  <MessageBlock
                    key={message.index}
                    timelineKey={`ctx-${message.index}`}
                    sessionKey={session.sessionKey}
                    message={message}
                    query={query}
                    language={language}
                    highlight
                    target={message.index === matchedMessageIndex}
                  />
                ))}
              </section>
            ) : null}
            <section className="conversation">
              {loading ? <div className="loading-state">{l("Loading conversation...", "正在加载会话...")}</div> : null}
              {!loading && messages.length === 0 ? <div className="loading-state">{l("No visible messages indexed for this session.", "这个会话没有可见消息被索引。")}</div> : null}
              {!loading && olderMessageCount > 0 ? (
                <button className="show-more" onClick={onShowMore}>
                  {l(`Show ${Math.min(messagePageSize, olderMessageCount)} older messages`, `再显示 ${Math.min(messagePageSize, olderMessageCount)} 条更早消息`)}
                </button>
              ) : null}
              {roleFilter !== "all" && roleFilterEmpty ? (
                <div className="conversation-empty">{conversationRoleEmptyLabel(roleFilter, language)}</div>
              ) : null}
              {visibleTimelineItems.map((item) => (
                item.kind === "message" ? (
                  <MessageBlock
                    key={item.key}
                    timelineKey={item.key}
                    sessionKey={session.sessionKey}
                    message={item.message}
                    query={activePanelSearchQuery || query}
                    language={language}
                    highlight={activePanelSearchQuery ? panelSearchMatchKeySet.has(item.key) : false}
                  />
                ) : (
                  <TraceEventBlock key={item.key} timelineKey={item.key} event={item.event} language={language} />
                )
              ))}
            </section>
          </>
        )}
      </div>
  );

  if (inline) {
    return (
      <section
        ref={inlineRootRef}
        className="detail detail-inline"
        tabIndex={-1}
        aria-label={l("Conversation details", "会话详情")}
      >
        {detailBody}
      </section>
    );
  }

  return (
    <DetailSheet backdropClassName={backdropClassName} language={language} onClose={onClose}>
      {detailBody}
    </DetailSheet>
  );
}
