import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock3,
  CornerDownRight,
  Flame,
  List,
  Rows3,
  Search,
  Wrench,
  X,
} from "lucide-react";
import { formatMessageTime } from "../../../../core/format-session";
import {
  analyzeSessionAnomalies,
  buildTrajectoryWaterfall,
  type SessionAnomaly,
} from "../../../../core/session-observability";
import type { SessionContextSample, SessionTraceSpan, SessionTurnDetail, SessionTurnMessage } from "../../../../core/types";
import {
  formatApproxCost,
  formatCostBreakdownTooltip,
  formatModelDisplayName,
  formatTokenCount,
} from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { HighlightedSearchText, searchHighlightTerms } from "../../search-highlight";
import { Markdown } from "../../markdown";
import { markdownPreview } from "../../markdown-preview";
import { ipcErrorText } from "../status/status-messages";
import { sessionReadCache } from "../sessions/session-read-cache";
import { Collapsible } from "../../ui/collapsible";
import { IconButton, Notice } from "../../ui/primitives";
import { contextChart } from "./context-chart";
import { ContextLine } from "./context-line";
import { trajectoryRows, type TrajectoryOptions, type TrajectoryRow } from "./trajectory-rows";
import { TrajectoryWaterfall, anomalyKindShortLabel } from "./trajectory-waterfall";
import { durationLabel, durationMs, payloadText, spanDisplayName, spanStatusLabel, turnStatusLabel } from "./turn-timeline";

type TrajectoryMode = "ledger" | "waterfall";

type Selection =
  | { key: string; turnId: string; kind: "message"; messageIndex: number }
  | { key: string; turnId: string; kind: "span"; spanId: string };

const TURN_ROW_HEIGHT = 36;
const ROW_HEIGHT = 32;
const MAX_FLIP_SHIFT_PX = 260;
const FLIP_CLEANUP_MS = 210;
const INSPECTOR_TEXT_LIMIT = 60_000;
const LOADING_INDICATOR_DELAY_MS = 120;
const NO_TURNS: ReadonlySet<string> = new Set();

function roleLabel(role: SessionTurnMessage["role"], language: LanguageMode): string {
  if (role === "user") return localize(language, "User", "用户");
  if (role === "assistant") return localize(language, "Assistant", "助手");
  return role;
}

function spanBadge(row: Extract<TrajectoryRow, { kind: "span" }>, language: LanguageMode): string {
  if (!row.tool) return localize(language, "Event", "事件");
  return row.depth === 1 ? localize(language, "Subcall", "子调用") : localize(language, "Tool", "工具");
}

function rowTurnId(row: TrajectoryRow): string {
  return row.kind === "turn" ? row.turn.id : row.turnId;
}

function selectionOf(row: TrajectoryRow): Selection | null {
  if (row.kind === "message") return { key: row.key, turnId: row.turnId, kind: "message", messageIndex: row.message.messageIndex };
  if (row.kind === "span" || row.kind === "step") return { key: row.key, turnId: row.turnId, kind: "span", spanId: row.span.id };
  return null;
}

/**
 * The Session as a run trajectory: an interactive profiler supporting both a virtualized
 * call ledger and a multi-lane execution waterfall flamegraph with critical-path bottleneck
 * focus and behavioral anomaly diagnostics.
 */
export function TrajectoryView({
  sessionKey,
  version,
  language,
  diagnosticSpanIds,
  matchedTurnId,
  matchedMessageIndex = null,
  query = "",
  findRequest,
  onLoadTurn,
  onOpenContext,
  loadTrajectory,
  loadContext,
}: {
  sessionKey: string;
  /** Changes when the Session's records change; the ledger reloads in place. */
  version: string;
  language: LanguageMode;
  diagnosticSpanIds?: readonly string[];
  matchedTurnId: string | null;
  /** Source index of the message a session search found; the ledger opens with it selected. */
  matchedMessageIndex?: number | null;
  /** The session search, marked in the message it found. */
  query?: string;
  /** Changes each time the reader asks to search the panel. */
  findRequest: number;
  onLoadTurn: (turnId: string) => Promise<SessionTurnDetail | null>;
  onOpenContext?: () => void;
  loadTrajectory?: (sessionKey: string) => Promise<SessionTurnDetail[]>;
  loadContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const cacheKey = JSON.stringify([sessionKey, version]);
  const trajectoryCache = !loadTrajectory && window.sessionSearch
    ? sessionReadCache(window.sessionSearch).trajectories
    : null;
  const contextCache = !loadContext && window.sessionSearch
    ? sessionReadCache(window.sessionSearch).contexts
    : null;
  const cachedTrajectory = trajectoryCache?.peek(cacheKey);
  const cachedContext = contextCache?.peek(cacheKey);

  const [trajectoryState, setTrajectoryState] = useState<{
    sessionKey: string;
    turns: SessionTurnDetail[] | null;
  }>(() => ({ sessionKey, turns: cachedTrajectory ?? null }));
  const [contextState, setContextState] = useState<{
    sessionKey: string;
    samples: SessionContextSample[];
  }>(() => ({ sessionKey, samples: cachedContext ?? [] }));
  const [loadErrorState, setLoadErrorState] = useState<{
    sessionKey: string;
    message: string;
  } | null>(null);
  const [showLoading, setShowLoading] = useState(false);
  const [mode, setMode] = useState<TrajectoryMode>("ledger");
  const [slowOnly, setSlowOnly] = useState(false);
  const [options, setOptions] = useState<Omit<TrajectoryOptions, "query">>({ turns: true, calls: true, subcalls: true });
  // A filter typed for one Session or search hit must not hide the next one.
  const target = JSON.stringify([sessionKey, matchedTurnId, matchedMessageIndex]);
  const [filter, setFilter] = useState({ target, text: "" });
  const filterText = filter.target === target ? filter.text : "";
  const [showDuration, setShowDuration] = useState(true);
  const [showContextChart, setShowContextChart] = useState(false);
  const [foldedState, setFoldedState] = useState<{ sessionKey: string | null; turnIds: ReadonlySet<string> }>({ sessionKey: null, turnIds: NO_TURNS });
  /** A row to bring into view once the ledger has rendered it. */
  const [reveal, setReveal] = useState<{ key: string; align: "start" | "center" } | null>(null);
  const [selectionState, setSelectionState] = useState<{
    sessionKey: string;
    selection: Selection;
  } | null>(null);
  const [enteringTurnId, setEnteringTurnId] = useState<string | null>(null);
  const enteringTimerRef = useRef<number | null>(null);
  const pendingFlipRef = useRef<{
    turnId: string;
    direction: "expand" | "collapse";
    rawDeltaPx: number;
    prevScrollTop: number;
    seq: number;
  } | null>(null);
  const flipSeqRef = useRef(0);
  const shiftTimerRef = useRef<number | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const ledgerRef = useRef<HTMLDivElement>(null);
  const waterfallWrapRef = useRef<HTMLDivElement>(null);
  const positionedSessionRef = useRef<string | null>(null);

  const clearEnteringTurn = useCallback(() => {
    if (enteringTimerRef.current !== null) {
      window.clearTimeout(enteringTimerRef.current);
      enteringTimerRef.current = null;
    }
    setEnteringTurnId(null);
  }, []);

  const clearShiftAnimation = useCallback(() => {
    if (shiftTimerRef.current !== null) {
      window.clearTimeout(shiftTimerRef.current);
      shiftTimerRef.current = null;
    }
    pendingFlipRef.current = null;
    const container = ledgerRef.current;
    if (!container) return;
    for (const slot of container.querySelectorAll<HTMLElement>(".trajectory-slot[data-shifting]")) {
      delete slot.dataset.shifting;
      delete slot.dataset.shiftPhase;
      (slot.firstElementChild as HTMLElement | null)?.style.removeProperty("--flip-from-y");
    }
  }, []);

  useEffect(() => () => {
    if (enteringTimerRef.current !== null) {
      window.clearTimeout(enteringTimerRef.current);
      enteringTimerRef.current = null;
    }
    if (shiftTimerRef.current !== null) {
      window.clearTimeout(shiftTimerRef.current);
      shiftTimerRef.current = null;
    }
    pendingFlipRef.current = null;
  }, []);

  useEffect(() => {
    clearEnteringTurn();
    clearShiftAnimation();
  }, [clearEnteringTurn, clearShiftAnimation, filterText, mode, sessionKey]);

  const trajectory = trajectoryState.sessionKey === sessionKey
    ? trajectoryState.turns
    : (cachedTrajectory ?? null);
  const defaultFolded = useMemo(
    () => (trajectory && trajectory.length > 1 ? new Set(trajectory.map((turn) => turn.id)) : NO_TURNS),
    [trajectory],
  );
  const folded = foldedState.sessionKey === sessionKey ? foldedState.turnIds : defaultFolded;
  const context = contextState.sessionKey === sessionKey
    ? contextState.samples
    : (cachedContext ?? []);
  const loadError = loadErrorState?.sessionKey === sessionKey ? loadErrorState.message : null;
  const selection = selectionState?.sessionKey === sessionKey ? selectionState.selection : null;

  useLayoutEffect(() => {
    positionedSessionRef.current = null;
    setSelectionState(null);
    waterfallWrapRef.current?.scrollTo?.({ top: 0, left: 0 });
    if (matchedMessageIndex !== null) setMode("ledger");
  }, [diagnosticSpanIds, matchedMessageIndex, target]);

  useEffect(() => {
    if (trajectory !== null || loadError !== null) {
      setShowLoading(false);
      return;
    }
    setShowLoading(false);
    const timer = window.setTimeout(() => setShowLoading(true), LOADING_INDICATOR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loadError, sessionKey, trajectory]);

  useEffect(() => {
    let active = true;
    setLoadErrorState((current) => (current?.sessionKey === sessionKey ? null : current));
    if (trajectoryCache) {
      const hit = trajectoryCache.peek(cacheKey);
      if (hit !== undefined) {
        setTrajectoryState({ sessionKey, turns: hit });
        return;
      }
    }
    const request = trajectoryCache
      ? trajectoryCache.read(cacheKey, () => window.sessionSearch.getSessionTrajectory(sessionKey))
      : (loadTrajectory ?? window.sessionSearch.getSessionTrajectory)(sessionKey);
    request.then(
      (loaded) => { if (active) setTrajectoryState({ sessionKey, turns: loaded }); },
      (error: unknown) => { if (active) setLoadErrorState({ sessionKey, message: ipcErrorText(error) }); },
    );
    return () => { active = false; };
  }, [cacheKey, loadTrajectory, sessionKey, trajectoryCache]);

  // The line above the ledger is an extra; without it the trajectory still reads in full.
  useEffect(() => {
    let active = true;
    if (contextCache) {
      const hit = contextCache.peek(cacheKey);
      if (hit !== undefined) {
        setContextState({ sessionKey, samples: hit });
        return;
      }
    }
    const request = contextCache
      ? contextCache.read(cacheKey, () => window.sessionSearch.getSessionContext(sessionKey))
      : (loadContext ?? window.sessionSearch.getSessionContext)(sessionKey);
    request.then(
      (loaded) => { if (active) setContextState({ sessionKey, samples: loaded }); },
      (error: unknown) => {
        console.warn("Could not load the context of the Session's model calls", error);
        if (active) setContextState({ sessionKey, samples: [] });
      },
    );
    return () => { active = false; };
  }, [cacheKey, contextCache, loadContext, sessionKey]);

  useEffect(() => {
    if (findRequest === 0) return;
    searchRef.current?.focus();
    searchRef.current?.select();
  }, [findRequest]);

  const allRows = useMemo(() => (trajectory ? trajectoryRows(trajectory, { ...options, query: filterText }) : []), [filterText, options, trajectory]);
  // A search shows every match, and a Turn without its header could not be unfolded again.
  const foldable = options.turns && !filterText.trim();
  const rows = useMemo(
    () => (foldable && folded.size > 0 ? allRows.filter((row) => row.kind === "turn" || !folded.has(row.turnId)) : allRows),
    [allRows, foldable, folded],
  );
  const chart = useMemo(() => (context.length > 0 ? contextChart(context) : null), [context]);
  const anomalyReport = useMemo(
    () => (trajectory ? analyzeSessionAnomalies(trajectory) : null),
    [trajectory],
  );
  const waterfall = useMemo(
    () => (trajectory && anomalyReport ? buildTrajectoryWaterfall(trajectory, anomalyReport) : null),
    [anomalyReport, trajectory],
  );
  const callCount = useMemo(
    () => trajectory?.reduce((total, turn) => total + turn.spans.filter((span) => span.kind === "tool").length, 0) ?? 0,
    [trajectory],
  );
  const maxSpanDurationMs = waterfall?.slowestBar?.durationMs ?? 0;

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => ledgerRef.current,
    estimateSize: (index) => (rows[index]?.kind === "turn" ? TURN_ROW_HEIGHT : ROW_HEIGHT),
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 20,
  });

  useLayoutEffect(() => {
    if (!reveal) return;
    const index = rows.findIndex((row) => row.key === reveal.key);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: reveal.align });
    setReveal(null);
  }, [reveal, rows, virtualizer]);

  const setTurnFolded = useCallback((turnId: string, fold: boolean) => {
    setFoldedState((current) => {
      const turnIds = new Set(current.sessionKey === sessionKey ? current.turnIds : defaultFolded);
      if (fold) turnIds.add(turnId);
      else turnIds.delete(turnId);
      return { sessionKey, turnIds };
    });
  }, [defaultFolded, sessionKey]);

  const toggleSingleTurn = useCallback((turnId: string, fold: boolean) => {
    const reduced = typeof window !== "undefined"
      && (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);
    const childCount = allRows.reduce(
      (count, candidate) => (candidate.kind !== "turn" && candidate.turnId === turnId ? count + 1 : count),
      0,
    );
    const rawDeltaPx = childCount * ROW_HEIGHT;

    if (!reduced && rawDeltaPx > 0) {
      pendingFlipRef.current = {
        turnId,
        direction: fold ? "collapse" : "expand",
        rawDeltaPx,
        prevScrollTop: ledgerRef.current?.scrollTop ?? 0,
        seq: ++flipSeqRef.current,
      };
    } else {
      pendingFlipRef.current = null;
    }

    setTurnFolded(turnId, fold);

    if (!fold && !reduced) {
      if (enteringTimerRef.current !== null) {
        window.clearTimeout(enteringTimerRef.current);
        enteringTimerRef.current = null;
      }
      setEnteringTurnId(turnId);
      enteringTimerRef.current = window.setTimeout(() => {
        enteringTimerRef.current = null;
        setEnteringTurnId(null);
      }, 280);
    } else {
      clearEnteringTurn();
    }
  }, [allRows, clearEnteringTurn, setTurnFolded]);

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current;
    if (!pending) return;
    pendingFlipRef.current = null;
    const container = ledgerRef.current;
    if (!container) return;

    const turnHeaderIndex = rows.findIndex((candidate) => candidate.kind === "turn" && candidate.turn.id === pending.turnId);
    if (turnHeaderIndex < 0) return;
    let afterRowIndex = turnHeaderIndex;
    while (rows[afterRowIndex + 1] && rowTurnId(rows[afterRowIndex + 1]!) === pending.turnId) {
      afterRowIndex += 1;
    }

    const nextScrollTop = container.scrollTop;
    const scrollDiff = nextScrollTop - pending.prevScrollTop;
    const signedShift = pending.direction === "collapse"
      ? pending.rawDeltaPx + scrollDiff
      : -(pending.rawDeltaPx - scrollDiff);

    let shiftPx = 0;
    let wasClamped = false;
    if (pending.direction === "collapse") {
      if (signedShift <= 1) return;
      wasClamped = signedShift > MAX_FLIP_SHIFT_PX;
      shiftPx = Math.min(MAX_FLIP_SHIFT_PX, signedShift);
    } else {
      if (signedShift >= -1) return;
      wasClamped = -signedShift > MAX_FLIP_SHIFT_PX;
      shiftPx = -Math.min(MAX_FLIP_SHIFT_PX, -signedShift);
    }

    if (shiftTimerRef.current !== null) {
      window.clearTimeout(shiftTimerRef.current);
      shiftTimerRef.current = null;
    }
    for (const stale of container.querySelectorAll<HTMLElement>(".trajectory-slot[data-shifting]")) {
      delete stale.dataset.shifting;
      delete stale.dataset.shiftPhase;
      (stale.firstElementChild as HTMLElement | null)?.style.removeProperty("--flip-from-y");
    }

    const phaseKey = `${wasClamped ? "clamped-" : ""}${pending.seq % 2 === 0 ? "a" : "b"}`;
    const roundedShift = `${Math.round(shiftPx)}px`;
    let applied = false;
    for (const slot of container.querySelectorAll<HTMLElement>(".trajectory-slot")) {
      const idx = Number(slot.dataset.rowIndex);
      if (!Number.isFinite(idx) || idx <= afterRowIndex) continue;
      const inner = slot.firstElementChild as HTMLElement | null;
      if (!inner) continue;
      inner.style.setProperty("--flip-from-y", roundedShift);
      slot.dataset.shiftPhase = pending.direction;
      slot.dataset.shifting = phaseKey;
      applied = true;
    }
    if (applied) {
      shiftTimerRef.current = window.setTimeout(() => {
        shiftTimerRef.current = null;
        clearShiftAnimation();
      }, FLIP_CLEANUP_MS);
    }
  }, [clearShiftAnimation, rows]);

  // Evidence is counted over every row, so folding its Turn does not make it disappear.
  const linked = useMemo(() => {
    const evidence = new Map<string, TrajectoryRow>();
    if (diagnosticSpanIds) for (const row of allRows) if (row.kind === "span") evidence.set(row.span.id, row);
    return diagnosticSpanIds?.flatMap((id) => evidence.get(id) ?? []) ?? [];
  }, [allRows, diagnosticSpanIds]);
  const linkedKeys = useMemo(() => new Set(linked.map((row) => row.key)), [linked]);
  const linkedIndex = linked.findIndex((row) => row.key === selection?.key);
  const selectRow = useCallback((row: TrajectoryRow) => {
    clearEnteringTurn();
    clearShiftAnimation();
    const next = selectionOf(row);
    if (next) setSelectionState({ sessionKey, selection: next });
    setTurnFolded(rowTurnId(row), false);
    setReveal({ key: row.key, align: "center" });
  }, [clearEnteringTurn, clearShiftAnimation, sessionKey, setTurnFolded]);

  // Open at the Turn the reader came for, otherwise at the newest records, like a log.
  useLayoutEffect(() => {
    if (mode !== "ledger" || positionedSessionRef.current === sessionKey || rows.length === 0) return;
    positionedSessionRef.current = sessionKey;
    if (linked.length) {
      selectRow(linked[0]!);
      return;
    }
    const matched = matchedMessageIndex === null ? undefined : allRows.find((row) =>
      row.kind === "message" && row.message.sourceMessageIndex === matchedMessageIndex && (matchedTurnId === null || row.turnId === matchedTurnId));
    if (matched) {
      selectRow(matched);
      return;
    }
    if (matchedTurnId !== null) {
      const start = allRows.findIndex((row) => rowTurnId(row) === matchedTurnId);
      if (start >= 0) {
        setTurnFolded(matchedTurnId, false);
        setReveal({ key: `turn:${matchedTurnId}`, align: "start" });
        return;
      }
    }
    const openFoldedOverview = folded.size > 0 && trajectory !== null && trajectory.length > 1;
    virtualizer.scrollToIndex(openFoldedOverview ? 0 : rows.length - 1, { align: openFoldedOverview ? "start" : "end" });
  }, [allRows, folded.size, linked, matchedMessageIndex, matchedTurnId, mode, rows, selectRow, sessionKey, setTurnFolded, trajectory, virtualizer]);

  const jumpToTurn = useCallback((turnId: string) => {
    clearEnteringTurn();
    clearShiftAnimation();
    if (mode === "waterfall") {
      const targetEl = waterfallWrapRef.current?.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(turnId)}"]`);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    setTurnFolded(turnId, false);
    setReveal({ key: `turn:${turnId}`, align: "start" });
  }, [clearEnteringTurn, clearShiftAnimation, mode, setTurnFolded]);

  const focusSpan = useCallback((turnId: string, spanId: string | null) => {
    const row = mode === "ledger" && spanId ? allRows.find((candidate) => candidate.key === `span:${spanId}`) : undefined;
    if (row) {
      selectRow(row);
      return;
    }
    jumpToTurn(turnId);
    if (spanId) {
      setSelectionState({
        sessionKey,
        selection: { key: `span:${spanId}`, turnId, kind: "span", spanId },
      });
    }
  }, [allRows, jumpToTurn, mode, selectRow, sessionKey]);

  const scrollOffset = virtualizer.scrollOffset ?? 0;
  const viewport = virtualizer.scrollRect?.height ?? 0;
  const items = virtualizer.getVirtualItems();
  let firstVisibleTurnId: string | null = null;
  let lastVisibleTurnId: string | null = null;
  let firstVisibleRow: TrajectoryRow | null = null;
  for (const item of items) {
    if (item.end <= scrollOffset || item.start >= scrollOffset + viewport) continue;
    const row = rows[item.index];
    if (!row) continue;
    const turnId = rowTurnId(row);
    firstVisibleRow ??= row;
    if (firstVisibleTurnId === null) firstVisibleTurnId = turnId;
    lastVisibleTurnId = turnId;
  }
  // Deep in a long Turn its header has scrolled away; pin it so the Turn still has a name and a fold.
  const pinnedTurn = firstVisibleRow && firstVisibleRow.kind !== "turn"
    ? rows.find((row) => row.kind === "turn" && row.turn.id === firstVisibleTurnId)
    : undefined;

  const allFolded = trajectory !== null && trajectory.length > 0 && trajectory.every((turn) => folded.has(turn.id));
  const toggleAllTurns = () => {
    if (!trajectory) return;
    clearEnteringTurn();
    clearShiftAnimation();
    setFoldedState({ sessionKey, turnIds: allFolded ? NO_TURNS : new Set(trajectory.map((turn) => turn.id)) });
    if (firstVisibleTurnId) setReveal({ key: `turn:${firstVisibleTurnId}`, align: "start" });
  };

  const toggle = (part: "turns" | "calls" | "subcalls") => setOptions((current) => ({ ...current, [part]: !current[part] }));
  const toggles = [
    { label: l("Duration", "耗时"), icon: <Clock3 size={13} />, pressed: showDuration, onClick: () => setShowDuration((value) => !value) },
    { label: l("Turns", "轮次"), icon: <Rows3 size={13} />, pressed: options.turns, onClick: () => toggle("turns") },
    { label: l("Calls", "调用"), icon: <Wrench size={13} />, pressed: options.calls, onClick: () => toggle("calls") },
    { label: l("Subcalls", "子调用"), icon: <CornerDownRight size={13} />, pressed: options.subcalls, onClick: () => toggle("subcalls") },
    ...(chart
      ? [{ label: l("Context", "上下文"), icon: <Activity size={13} />, pressed: showContextChart, onClick: () => setShowContextChart((value) => !value) }]
      : []),
  ];

  const selectedAnomalies = useMemo(() => {
    if (!selection || !anomalyReport) return undefined;
    if (selection.kind === "span") return anomalyReport.bySpanId.get(selection.spanId);
    return anomalyReport.byTurnId.get(selection.turnId);
  }, [anomalyReport, selection]);

  const selectEvidenceRow = useCallback((row: TrajectoryRow) => {
    if (mode === "waterfall") {
      focusSpan(rowTurnId(row), row.kind === "span" ? row.span.id : null);
      return;
    }
    selectRow(row);
  }, [focusSpan, mode, selectRow]);

  const showDiagnosticsStrip = Boolean(
    waterfall
    && trajectory
    && trajectory.length > 0
    && (
      waterfall.totalWallDurationMs > 0
      || (anomalyReport && anomalyReport.anomalies.length > 0)
    ),
  );

  return (
    <section className="trajectory" aria-label={l("Run trajectory", "运行轨迹")} data-duration={showDuration ? "shown" : "hidden"}>
      <div className="trajectory-toolbar">
        {diagnosticSpanIds && trajectory && (
          <div className="obs-head-controls">
            {linked.length ? <>
              <button type="button" className="obs-button" aria-label={l("Previous evidence", "上一条证据")}
                onClick={() => selectEvidenceRow(linked[(linkedIndex <= 0 ? linked.length : linkedIndex) - 1]!)}>↑</button>
              <span>{l("Evidence", "关联调用")} {linkedIndex + 1}/{linked.length}</span>
              <button type="button" className="obs-button" aria-label={l("Next evidence", "下一条证据")}
                onClick={() => selectEvidenceRow(linked[(linkedIndex + 1) % linked.length]!)}>↓</button>
            </> : <span role="status">{l("Evidence unavailable. Check filters or refresh diagnostics.", "证据不可见，请检查筛选或刷新诊断。")}</span>}
          </div>
        )}
        <div className="trajectory-mode-switch" role="tablist" aria-label={l("Trajectory display mode", "轨迹展示模式")}>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "ledger"}
            className={mode === "ledger" ? "is-active" : ""}
            onClick={() => setMode("ledger")}
          >
            <List size={13} aria-hidden="true" />
            <span>{l("Ledger", "轨迹列表")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "waterfall"}
            className={mode === "waterfall" ? "is-active" : ""}
            onClick={() => setMode("waterfall")}
          >
            <BarChart3 size={13} aria-hidden="true" />
            <span>{l("Waterfall", "时序瀑布图")}</span>
          </button>
        </div>

        {mode === "ledger" ? (
          <div className="trajectory-toggles" role="group" aria-label={l("Show in the ledger", "显示内容")}>
            {toggles.map((item) => (
              <button key={item.label} type="button" aria-pressed={item.pressed} onClick={item.onClick}>
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
            <button type="button" className="trajectory-fold-all" disabled={!foldable || !trajectory?.length} onClick={toggleAllTurns}>
              {allFolded ? <ChevronsUpDown size={13} aria-hidden="true" /> : <ChevronsDownUp size={13} aria-hidden="true" />}
              <span>{allFolded ? l("Unfold all", "全部展开") : l("Fold all", "全部折叠")}</span>
            </button>
          </div>
        ) : (
          <div className="trajectory-toggles" role="group" aria-label={l("Waterfall filters", "瀑布图筛选")}>
            <button type="button" aria-pressed={slowOnly} onClick={() => setSlowOnly((value) => !value)}>
              <Flame size={13} aria-hidden="true" />
              <span>{l("Slow & errors", "仅看慢调用与异常")}</span>
            </button>
          </div>
        )}

        {trajectory ? (
          <span className="trajectory-count">
            {l(`${trajectory.length} Turns · ${callCount.toLocaleString()} calls`, `${trajectory.length} 轮 · ${callCount.toLocaleString()} 次调用`)}
          </span>
        ) : null}
        <label className="trajectory-search">
          <Search size={13} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={filterText}
            placeholder={l("Search the trajectory", "搜索轨迹")}
            aria-label={l("Search the trajectory", "搜索轨迹")}
            onChange={(event) => {
              const text = event.currentTarget.value;
              setFilter({ target, text });
              // Back from a search, show the match the reader picked among its neighbours.
              if (!text && selection) {
                setTurnFolded(selection.turnId, false);
                setReveal({ key: selection.key, align: "center" });
              }
            }}
          />
        </label>
      </div>

      {showDiagnosticsStrip && waterfall && anomalyReport ? (
        <div className="trajectory-diagnostics" aria-label={l("Execution diagnostics", "执行耗时与异常诊断")}>
          <div className="trajectory-diag-metrics">
            <span
              className="trajectory-health-pill"
              data-tone={
                anomalyReport.healthScore >= 85
                  ? "emerald"
                  : anomalyReport.healthScore >= 60
                    ? "amber"
                    : "danger"
              }
              title={l("Behavioral execution health score", "会话执行健康度评分")}
            >
              <Activity size={12} aria-hidden="true" />
              {l(`Health ${anomalyReport.healthScore}`, `健康度 ${anomalyReport.healthScore}`)}
            </span>

            {waterfall.llmSharePercent !== null && waterfall.toolSharePercent !== null ? (
              <span className="trajectory-diag-split" title={l("Share of active turn wall time", "轮次活跃耗时占比")}>
                <span className="trajectory-diag-bar" aria-hidden="true">
                  <i style={{ width: `${Math.max(4, waterfall.llmSharePercent)}%` } as CSSProperties} />
                </span>
                <span>
                  {l(
                    `Think ${waterfall.llmSharePercent}% · Tools ${waterfall.toolSharePercent}%`,
                    `推理 ${waterfall.llmSharePercent}% · 工具 ${waterfall.toolSharePercent}%`,
                  )}
                </span>
              </span>
            ) : null}

            {waterfall.totalParallelSavedMs >= 500 ? (
              <span className="trajectory-diag-saved">
                {l(
                  `Parallel saved ${durationLabel(waterfall.totalParallelSavedMs)}`,
                  `并行省时 ${durationLabel(waterfall.totalParallelSavedMs)}`,
                )}
              </span>
            ) : null}

            {waterfall.slowestBar && waterfall.slowestBar.durationMs >= 500 ? (
              <button
                type="button"
                className="trajectory-bottleneck-btn"
                onClick={() => focusSpan(waterfall.slowestBar!.turnId, waterfall.slowestBar!.spanId)}
                title={l("Click to inspect slowest bottleneck span", "点击定位全会话最慢瓶颈调用")}
              >
                <Flame size={12} aria-hidden="true" />
                <span>
                  {l(
                    `Bottleneck: ${waterfall.slowestBar.label} (${durationLabel(waterfall.slowestBar.durationMs)})`,
                    `最慢瓶颈: ${waterfall.slowestBar.label} (${durationLabel(waterfall.slowestBar.durationMs)})`,
                  )}
                </span>
              </button>
            ) : null}
          </div>

          {anomalyReport.anomalies.length > 0 ? (
            <div className="trajectory-anomaly-list" role="list" aria-label={l("Detected anomalies", "检测到的异常行为")}>
              {anomalyReport.anomalies.slice(0, 4).map((anomaly) => (
                <button
                  key={anomaly.id}
                  type="button"
                  role="listitem"
                  className="trajectory-anomaly-chip"
                  data-severity={anomaly.severity}
                  title={anomaly.detail}
                  onClick={() => focusSpan(anomaly.primaryTurnId, anomaly.primarySpanId)}
                >
                  <AlertTriangle size={11} aria-hidden="true" />
                  <strong>{anomalyKindShortLabel(anomaly.kind, language)}</strong>
                  <span>
                    {anomaly.targetLabel} (×{anomaly.count})
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {chart ? (
        <Collapsible open={showContextChart} animate className="trajectory-context-collapsible">
          <ContextLine
            chart={chart}
            firstVisibleTurnId={firstVisibleTurnId}
            lastVisibleTurnId={lastVisibleTurnId}
            language={language}
            onJump={jumpToTurn}
            onOpenContext={onOpenContext}
          />
        </Collapsible>
      ) : null}
      {loadError ? <Notice kind="error">{l(`Could not load the trajectory: ${loadError}`, `没能读取运行轨迹：${loadError}`)}</Notice> : null}
      <div className="trajectory-body" data-inspecting={selection ? "true" : "false"}>
        {mode === "waterfall" ? (
          <div className="trajectory-ledger" ref={waterfallWrapRef}>
            {trajectory === null && !loadError && showLoading ? (
              <div className="trajectory-empty">{l("Loading the trajectory…", "正在读取运行轨迹…")}</div>
            ) : null}
            {waterfall ? (
              <TrajectoryWaterfall
                waterfall={waterfall}
                query={filterText}
                language={language}
                slowOnly={slowOnly}
                selectedSpanId={selection?.kind === "span" ? selection.spanId : null}
                selectedTurnId={selection?.turnId ?? null}
                onSelectSpan={(turnId, spanId) => {
                  setSelectionState({
                    sessionKey,
                    selection: { key: `span:${spanId}`, turnId, kind: "span", spanId },
                  });
                }}
                onSelectTurnAssistant={(turn) => {
                  const assistantMsg = [...turn.messages].reverse().find((m) => m.role === "assistant") ?? turn.messages[0];
                  if (assistantMsg) {
                    setSelectionState({
                      sessionKey,
                      selection: {
                        key: `message:${turn.id}:${assistantMsg.messageIndex}`,
                        turnId: turn.id,
                        kind: "message",
                        messageIndex: assistantMsg.messageIndex,
                      },
                    });
                  }
                }}
              />
            ) : null}
          </div>
        ) : (
          <div className="trajectory-ledger" ref={ledgerRef} role="list" aria-label={l("Trajectory records", "轨迹记录")}>
            {trajectory === null && !loadError && showLoading ? <div className="trajectory-empty">{l("Loading the trajectory…", "正在读取运行轨迹…")}</div> : null}
            {trajectory !== null && rows.length === 0 ? (
              <div className="trajectory-empty">{filterText ? l("Nothing matches.", "没有匹配的记录。") : l("No records in this Session.", "这个会话没有记录。")}</div>
            ) : null}
            {pinnedTurn?.kind === "turn" ? (
              <div className="trajectory-pinned">
                <TurnHeader
                  row={pinnedTurn}
                  language={language}
                  folded={false}
                  pinned
                  anomaly={anomalyReport?.byTurnId.get(pinnedTurn.turn.id)?.[0]}
                  onToggle={foldable ? () => {
                    clearEnteringTurn();
                    clearShiftAnimation();
                    setTurnFolded(pinnedTurn.turn.id, true);
                    setReveal({ key: pinnedTurn.key, align: "start" });
                  } : undefined}
                />
              </div>
            ) : null}
            <div className="trajectory-rows" style={{ height: virtualizer.getTotalSize() }}>
              {(() => {
                const enteringTurnStartIndex = enteringTurnId
                  ? rows.findIndex((candidate) => candidate.kind === "turn" && candidate.turn.id === enteringTurnId)
                  : -1;
                return items.map((item) => {
                  const row = rows[item.index];
                  if (!row) return null;
                  const position: CSSProperties = { height: item.size, transform: `translateY(${item.start}px)` };
                  if (row.kind === "turn") {
                    const turnFolded = foldable && folded.has(row.turn.id);
                    return (
                      <div key={item.key} className="trajectory-slot" data-row-index={item.index} role="listitem" style={position}>
                        <TurnHeader
                          row={row}
                          language={language}
                          folded={turnFolded}
                          anomaly={anomalyReport?.byTurnId.get(row.turn.id)?.[0]}
                          onToggle={foldable ? () => toggleSingleTurn(row.turn.id, !turnFolded) : undefined}
                        />
                      </div>
                    );
                  }
                  const entering = enteringTurnId !== null && row.turnId === enteringTurnId && enteringTurnStartIndex >= 0;
                  const enterDelayMs = entering ? Math.min(Math.max(0, item.index - enteringTurnStartIndex - 1), 6) * 14 : 0;
                  const slotStyle = entering
                    ? ({ ...position, "--row-enter-delay": `${enterDelayMs}ms` } as CSSProperties)
                    : position;
                  return (
                    <div
                      key={item.key}
                      className="trajectory-slot"
                      data-row-index={item.index}
                      data-evidence={linkedKeys.has(row.key) || undefined}
                      data-entering={entering ? "true" : undefined}
                      style={slotStyle}
                    >
                      <LedgerRow
                        row={row}
                        language={language}
                        selected={selection?.key === row.key}
                        anomalies={row.kind === "span" ? anomalyReport?.bySpanId.get(row.span.id) : undefined}
                        maxSpanDurationMs={maxSpanDurationMs}
                        onSelect={() => {
                          const next = selectionOf(row);
                          setSelectionState(next ? { sessionKey, selection: next } : null);
                        }}
                      />
                    </div>
                  );
                });
              })()}
            </div>
          </div>
        )}
        {selection ? (
          <Inspector
            key={selection.key}
            selection={selection}
            anomalies={selectedAnomalies}
            query={query}
            matchedMessageIndex={matchedMessageIndex}
            language={language}
            onLoadTurn={onLoadTurn}
            onClose={() => setSelectionState(null)}
          />
        ) : null}
      </div>
    </section>
  );
}

function TurnHeader({
  row,
  language,
  folded,
  pinned = false,
  anomaly,
  onToggle,
}: {
  row: Extract<TrajectoryRow, { kind: "turn" }>;
  language: LanguageMode;
  folded: boolean;
  /** Shown over the ledger while the Turn's own header is scrolled away. */
  pinned?: boolean;
  anomaly?: SessionAnomaly;
  /** Absent while a search decides which rows show. */
  onToggle?: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { turn, question, calls } = row;
  const duration = durationLabel(durationMs(turn.startedAt, turn.endedAt));
  const turnCost = formatApproxCost(turn.estimatedCostUsd, language);
  const turnModels = turn.models ?? [];
  const turnModelLabel = turnModels.length > 0
    ? `${formatModelDisplayName(turnModels[0])}${turnModels.length > 1 ? ` +${turnModels.length - 1}` : ""}`
    : null;
  const turnCostTooltip = formatCostBreakdownTooltip({
    estimatedCostUsd: turn.estimatedCostUsd,
    tokenUsage: turn,
    modelNames: turnModels,
    language,
  });
  return (
    <button
      type="button"
      className="trajectory-turn"
      data-row-kind={pinned ? undefined : "turn"}
      data-status={turn.status}
      aria-expanded={!folded}
      disabled={!onToggle}
      onClick={onToggle}
    >
      <ChevronRight size={13} className={`motion-chevron${folded ? "" : " is-open"}`} aria-hidden="true" />
      <strong>{l(`Turn ${turn.turnIndex + 1}`, `第 ${turn.turnIndex + 1} 轮`)}</strong>
      <span className="trajectory-turn-question">{folded || pinned ? question : ""}</span>
      {anomaly ? (
        <span className="trajectory-anomaly-tag" data-severity={anomaly.severity} title={anomaly.detail}>
          {anomalyKindShortLabel(anomaly.kind, language)}
        </span>
      ) : null}
      {turn.status === "failed" || turn.status === "running" || turn.status === "aborted" ? (
        <span className="trajectory-status" data-status={turn.status}>{turnStatusLabel(turn.status, language)}</span>
      ) : null}
      {turn.startedAt ? <span>{formatMessageTime(turn.startedAt, language)}</span> : null}
      {duration ? <span>{duration}</span> : null}
      {calls > 0 ? <span>{l(`${calls} calls`, `${calls} 次调用`)}</span> : null}
      {turnModelLabel ? <span className="trajectory-turn-model" title={turnModels.join(", ")}>{turnModelLabel}</span> : null}
      {turn.totalTokens > 0 ? <span className="trajectory-turn-tokens">{l(`${formatTokenCount(turn.totalTokens)} tokens`, `${formatTokenCount(turn.totalTokens)} token`)}</span> : null}
      {turnCost ? <strong className="trajectory-turn-cost" title={turnCostTooltip}>{turnCost}</strong> : null}
    </button>
  );
}

function LedgerRow({
  row,
  language,
  selected,
  anomalies,
  maxSpanDurationMs,
  onSelect,
}: {
  row: Exclude<TrajectoryRow, { kind: "turn" }>;
  language: LanguageMode;
  selected: boolean;
  anomalies?: readonly SessionAnomaly[];
  maxSpanDurationMs: number;
  onSelect(): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const topAnomaly = anomalies?.[0];
  if (row.kind === "message") {
    return (
      <button type="button" className="trajectory-row" role="listitem" data-row-kind="message" aria-current={selected ? "true" : undefined} onClick={onSelect}>
        <span className="trajectory-badge" data-role={row.message.role}>{roleLabel(row.message.role, language)}</span>
        <span className="trajectory-text">{row.text}</span>
      </button>
    );
  }
  if (row.kind === "step") {
    const duration = durationLabel(durationMs(row.span.startedAt, row.span.endedAt));
    return (
      <button type="button" className="trajectory-row" role="listitem" data-row-kind="step" aria-current={selected ? "true" : undefined} onClick={onSelect}>
        <span className="trajectory-badge" data-role="assistant">{roleLabel("assistant", language)}</span>
        {row.text
          ? <span className="trajectory-text trajectory-reasoning">{row.text}</span>
          : <span className="trajectory-text trajectory-quiet">{l("(called tools only)", "（只调用了工具）")}</span>}
        {duration ? <span className="trajectory-duration">{duration}</span> : null}
      </button>
    );
  }
  const { span } = row;
  const rawDurMs = durationMs(span.startedAt, span.endedAt);
  const duration = durationLabel(rawDurMs);
  const durFillPct = rawDurMs && maxSpanDurationMs > 0
    ? Math.min(100, Math.max(8, Math.round((rawDurMs / maxSpanDurationMs) * 100)))
    : 0;
  const attention = span.status === "failed" || span.status === "running" || span.status === "aborted";
  return (
    <button
      type="button"
      className="trajectory-row"
      role="listitem"
      data-row-kind="span"
      data-depth={row.depth}
      data-status={span.status}
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
    >
      <span className="trajectory-badge" data-role={row.tool ? (row.depth === 1 ? "subcall" : "tool") : "event"}>{spanBadge(row, language)}</span>
      <span className="trajectory-name">{spanDisplayName(span)}</span>
      <span className="trajectory-text trajectory-code">
        {row.input}
        {row.output ? <span className="trajectory-output">{` → ${row.output}`}</span> : null}
      </span>
      {topAnomaly ? (
        <span className="trajectory-anomaly-tag" data-severity={topAnomaly.severity} title={topAnomaly.detail}>
          {anomalyKindShortLabel(topAnomaly.kind, language)}
        </span>
      ) : null}
      {attention ? <span className="trajectory-status" data-status={span.status}>{spanStatusLabel(span, language)}</span> : null}
      {row.foldedSubcalls > 0 ? <span className="trajectory-folded" title={l(`${row.foldedSubcalls} subcalls folded`, `折叠了 ${row.foldedSubcalls} 个子调用`)}>+{row.foldedSubcalls}</span> : null}
      {duration ? (
        <span
          className="trajectory-duration"
          style={durFillPct > 0 ? ({ "--dur-fill": `${durFillPct}%` } as CSSProperties) : undefined}
        >
          {duration}
        </span>
      ) : null}
    </button>
  );
}

function Inspector({
  selection,
  anomalies,
  query,
  matchedMessageIndex,
  language,
  onLoadTurn,
  onClose,
}: {
  selection: Selection;
  anomalies?: readonly SessionAnomaly[];
  query: string;
  matchedMessageIndex: number | null;
  language: LanguageMode;
  onLoadTurn: (turnId: string) => Promise<SessionTurnDetail | null>;
  onClose(): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [turn, setTurn] = useState<SessionTurnDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    onLoadTurn(selection.turnId).then(
      (loaded) => {
        if (!active) return;
        if (loaded) setTurn(loaded);
        else setError(l("This Turn is no longer in the index. Refresh the Session and try again.", "索引里已经没有这一轮了，请刷新会话后再试。"));
      },
      (cause: unknown) => { if (active) setError(ipcErrorText(cause)); },
    );
    return () => { active = false; };
    // The parent keys this component by selection, so one load per mount is enough.
  }, []);

  const message = selection.kind === "message" ? turn?.messages.find((item) => item.messageIndex === selection.messageIndex) : undefined;
  const terms = message && matchedMessageIndex !== null && message.sourceMessageIndex === matchedMessageIndex ? searchHighlightTerms(query) : [];
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bodyRef.current?.querySelector("mark")?.scrollIntoView({ block: "center" });
  }, [message]);
  const span: SessionTraceSpan | undefined = selection.kind === "span" ? turn?.spans.find((item) => item.id === selection.spanId) : undefined;
  const step = span?.kind === "event" && span.attributes.eventType === "deepseek.step";
  const title = step ? l("Model step", "模型步骤") : span ? spanDisplayName(span) : message ? roleLabel(message.role, language) : "";
  const meta = span
    ? [spanStatusLabel(span, language), span.startedAt ? formatMessageTime(span.startedAt, language) : null, durationLabel(durationMs(span.startedAt, span.endedAt))]
    : message ? [message.timestamp ? formatMessageTime(message.timestamp, language) : null] : [];

  return (
    <aside className="trajectory-inspector" aria-label={l("Record details", "记录详情")}>
      <header>
        <div>
          <h3>{title}</h3>
          <p>{meta.filter(Boolean).join(" · ")}</p>
        </div>
        <IconButton label={l("Close", "关闭")} icon={<X size={15} />} onClick={onClose} />
      </header>
      {anomalies && anomalies.length > 0 ? (
        <div className="trajectory-inspector-anomalies">
          {anomalies.map((anomaly) => (
            <div key={anomaly.id} className="trajectory-inspector-anomaly" data-severity={anomaly.severity}>
              <strong>
                <AlertTriangle size={12} aria-hidden="true" />
                {anomalyKindShortLabel(anomaly.kind, language)}
              </strong>
              <span>{anomaly.detail}</span>
            </div>
          ))}
        </div>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!turn && !error ? <p className="trajectory-empty">{l("Loading…", "正在读取…")}</p> : null}
      {message ? (
        <div ref={bodyRef} className="trajectory-inspector-body catalog-markdown">
          {terms.length > 0
            ? <pre><HighlightedSearchText text={message.content} terms={terms} /></pre>
            : <Markdown text={markdownPreview(message.content, INSPECTOR_TEXT_LIMIT, l("…(truncated)", "…（已截断）"))} language={language} />}
        </div>
      ) : null}
      {span ? (
        <div className="trajectory-inspector-body">
          {span.input ? <Section title={l("Input", "输入")} text={payloadText(span.input)} /> : null}
          {span.output ? <Section title={step ? l("Reasoning", "思考") : l("Output", "输出")} text={payloadText(span.output)} /> : null}
          {step && !span.output ? <p className="trajectory-empty">{l("The model called tools without writing any reasoning.", "模型没有写思考，直接调用了工具。")}</p> : null}
          {span.error ? <Section title={l("Error", "错误")} text={span.error} /> : null}
        </div>
      ) : null}
      {turn && !message && !span ? <p className="trajectory-empty">{l("This record changed since the list loaded. Refresh the Session.", "这条记录在列表加载后已变化，请刷新会话。")}</p> : null}
    </aside>
  );
}

function Section({ title, text }: { title: string; text: string }): ReactElement {
  return (
    <section>
      <h4>{title}</h4>
      <pre>{text.length > INSPECTOR_TEXT_LIMIT ? `${text.slice(0, INSPECTOR_TEXT_LIMIT)}…` : text}</pre>
    </section>
  );
}
