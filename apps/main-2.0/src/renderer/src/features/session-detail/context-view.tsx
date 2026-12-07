import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ZoomIn, ZoomOut } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { formatMessageTime } from "../../../../core/format-session";
import {
  canonicalModelName,
  estimateTokenCostBreakdown,
  estimateTokenUsageCostUsd,
} from "../../../../core/model-pricing";
import type { SessionContextSample, SessionSearchResult } from "../../../../core/types";
import {
  formatApproxCost,
  formatEstimatedCost,
  formatModelDisplayName,
  formatTokenCount,
  mergeSessionModelUsages,
} from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { ipcErrorText } from "../status/status-messages";
import { sessionReadCache } from "../sessions/session-read-cache";
import { classifyModelSpendTone, type ModelSpendTone } from "../workbench/workbench-economics";
import { Button, IconButton, Notice } from "../../ui/primitives";
import { contextCallWidth, contextChart, sampleContextIndices, type ContextPoint } from "./context-chart";
import { SessionContextComponentsPanel } from "./session-context-components-panel";

const ZOOM_STEP = 1.5;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 16;
const CHART_HEIGHT = 300;
const TOP_GAP = 12;
const TURN_LABEL_GAP = 72;
const TURN_LINE_MIN_GAP = 4;
const LOADING_INDICATOR_DELAY_MS = 120;

function niceStep(peak: number): number {
  const rough = peak / 4;
  const power = 10 ** Math.floor(Math.log10(Math.max(rough, 1)));
  return [1, 2, 2.5, 5, 10].map((factor) => factor * power).find((step) => step >= rough) ?? rough;
}

function areaPath(
  indices: readonly number[],
  values: readonly number[],
  scale: (value: number) => number,
  base: readonly number[],
  callWidth: number,
): string {
  if (indices.length === 0) return "";
  const top = indices.map((index) => `${index * callWidth + callWidth / 2},${scale(values[index])}`);
  const bottom: string[] = [];
  for (let pos = indices.length - 1; pos >= 0; pos -= 1) {
    const index = indices[pos];
    bottom.push(`${index * callWidth + callWidth / 2},${scale(base[index])}`);
  }
  return `M${top.join("L")}L${bottom.join("L")}Z`;
}

interface SessionModelLedgerRow {
  model: string;
  tone: ModelSpendTone;
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitPercent: number | null;
  costSharePercent: number;
  estimatedCostUsd: number | null;
}

export function ContextView({
  session,
  sessionKey,
  version,
  language,
  matchedTurnId,
  onOpenTurn,
  loadContext,
}: {
  session?: SessionSearchResult;
  sessionKey: string;
  /** Changes when the Session's records change; the chart reloads in place. */
  version: string;
  language: LanguageMode;
  matchedTurnId: string | null;
  onOpenTurn(turnId: string): void;
  loadContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const cacheKey = JSON.stringify([sessionKey, version]);
  const contextCache = !loadContext && window.sessionSearch
    ? sessionReadCache(window.sessionSearch).contexts
    : null;
  const cachedSamples = contextCache?.peek(cacheKey);

  const [samplesState, setSamplesState] = useState<{
    sessionKey: string;
    samples: SessionContextSample[] | null;
  }>(() => ({ sessionKey, samples: cachedSamples ?? null }));
  const [loadErrorState, setLoadErrorState] = useState<{
    sessionKey: string;
    message: string;
  } | null>(null);
  const [showLoading, setShowLoading] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  /** Show the tip left of the cursor when it would run past the visible part of the chart. */
  const [tipOnLeft, setTipOnLeft] = useState(false);
  const [viewport, setViewport] = useState(0);
  /** Multiplies the width that shows about a hundred Turns at once. */
  const [zoom, setZoom] = useState(1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const positionedSessionRef = useRef<string | null>(null);
  /** Where in the chart, and where on screen, to keep the same call after a zoom. */
  const anchorRef = useRef<{ fraction: number; offset: number } | null>(null);

  const samples = samplesState.sessionKey === sessionKey
    ? samplesState.samples
    : (cachedSamples ?? null);
  const loadError = loadErrorState?.sessionKey === sessionKey ? loadErrorState.message : null;

  useEffect(() => {
    setHovered(null);
    setZoom(1);
  }, [sessionKey]);

  useEffect(() => {
    if (samples !== null || loadError !== null) {
      setShowLoading(false);
      return;
    }
    setShowLoading(false);
    const timer = window.setTimeout(() => setShowLoading(true), LOADING_INDICATOR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loadError, samples, sessionKey]);

  useEffect(() => {
    let active = true;
    setLoadErrorState((current) => (current?.sessionKey === sessionKey ? null : current));
    if (contextCache) {
      const hit = contextCache.peek(cacheKey);
      if (hit !== undefined) {
        setSamplesState({ sessionKey, samples: hit });
        return;
      }
    }
    const request = contextCache
      ? contextCache.read(cacheKey, () => window.sessionSearch.getSessionContext(sessionKey))
      : (loadContext ?? window.sessionSearch.getSessionContext)(sessionKey);
    request.then(
      (loaded) => { if (active) setSamplesState({ sessionKey, samples: loaded }); },
      (error: unknown) => { if (active) setLoadErrorState({ sessionKey, message: ipcErrorText(error) }); },
    );
    return () => { active = false; };
  }, [cacheKey, contextCache, loadContext, sessionKey]);

  const chart = useMemo(() => contextChart(samples ?? []), [samples]);
  const hasPoints = chart.points.length > 0;
  const callWidth = contextCallWidth({ calls: chart.points.length, turns: chart.turns.length, viewport, zoom });
  const width = chart.points.length * callWidth;
  const widthRef = useRef(width);
  widthRef.current = width;
  const step = niceStep(chart.summary.peak);
  const top = Math.max(step * Math.ceil(chart.summary.peak / step), 1);
  const scale = useCallback((value: number) => TOP_GAP + (CHART_HEIGHT - TOP_GAP) * (1 - value / top), [top]);
  const gridLines = useMemo(
    () => Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step),
    [step, top],
  );

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    setViewport(scroller.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setViewport(scroller.clientWidth));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [hasPoints]);

  /** Zooms around a point of the visible chart, the centre unless the pointer gives one. */
  const zoomBy = useCallback((factor: number, offset?: number) => {
    const scroller = scrollRef.current;
    if (scroller && widthRef.current > 0) {
      const at = offset ?? scroller.clientWidth / 2;
      anchorRef.current = { fraction: (scroller.scrollLeft + at) / widthRef.current, offset: at };
    }
    setZoom((current) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current * factor)));
  }, []);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const anchor = anchorRef.current;
    if (!scroller || !anchor) return;
    anchorRef.current = null;
    scroller.scrollLeft = anchor.fraction * width - anchor.offset;
  }, [width]);

  // A plain mouse wheel only scrolls vertically, so it moves along the calls; with Ctrl or ⌘ (and a
  // trackpad pinch, which arrives the same way) it zooms around the pointer.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        zoomBy(Math.exp(-event.deltaY / 200), event.clientX - scroller.getBoundingClientRect().left);
        return;
      }
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      scroller.scrollLeft += event.deltaY;
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", onWheel);
  }, [hasPoints, zoomBy]);

  // Open at the Turn the reader came for, otherwise at the newest calls.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (positionedSessionRef.current === sessionKey || !scroller || chart.points.length === 0 || viewport === 0) return;
    positionedSessionRef.current = sessionKey;
    const turn = matchedTurnId === null ? undefined : chart.turns.find((item) => item.turnId === matchedTurnId);
    scroller.scrollLeft = turn ? Math.max(0, turn.index * callWidth - 40) : scroller.scrollWidth;
  }, [callWidth, chart, matchedTurnId, sessionKey, viewport]);

  const layers = useMemo(() => {
    const zero = chart.points.map(() => 0);
    const cached = chart.points.map((point) => point.sample.cachedInputTokens);
    const created = chart.points.map((point, index) => cached[index] + point.sample.cacheCreationInputTokens);
    const total = chart.points.map((point) => point.total);
    return { zero, cached, created, total };
  }, [chart]);

  const labelledTurns = useMemo(() => {
    let lastX = -Infinity;
    return chart.turns.filter((turn) => {
      const x = turn.index * callWidth;
      if (x - lastX < TURN_LABEL_GAP) return false;
      lastX = x;
      return true;
    });
  }, [callWidth, chart]);

  const visibleTurnLines = useMemo(() => {
    let lastX = -Infinity;
    return chart.turns.filter((turn) => {
      const x = turn.index * callWidth;
      if (x - lastX < TURN_LINE_MIN_GAP) return false;
      lastX = x;
      return true;
    });
  }, [callWidth, chart]);

  const svgGeometry = useMemo(() => {
    const sampled = sampleContextIndices(chart.points, Math.max(400, Math.ceil(width * 2)));
    return {
      cachedArea: areaPath(sampled, layers.cached, scale, layers.zero, callWidth),
      createdArea: areaPath(sampled, layers.created, scale, layers.cached, callWidth),
      inputArea: areaPath(sampled, layers.total, scale, layers.created, callWidth),
      totalLine: sampled.map((index) => `${index * callWidth + callWidth / 2},${scale(layers.total[index])}`).join(" "),
      compactionIndices: chart.compactionIndices,
    };
  }, [callWidth, chart.compactionIndices, chart.points, layers, scale, width]);

  const point: ContextPoint | null = hovered === null ? null : chart.points[hovered] ?? null;
  const { summary } = chart;
  const totalEstimatedCostUsd = useMemo(() => {
    let total = 0;
    let priced = false;
    for (const sample of samples ?? []) {
      const cost = estimateTokenUsageCostUsd({
        model: sample.model,
        inputTokens: sample.inputTokens,
        outputTokens: sample.outputTokens,
        cachedInputTokens: sample.cachedInputTokens,
        cacheCreationInputTokens: sample.cacheCreationInputTokens,
        reasoningOutputTokens: 0,
        estimatedCostUsd: sample.estimatedCostUsd,
      });
      if (cost === null) continue;
      total += cost;
      priced = true;
    }
    if (priced) return total;
    const sessionCost = session?.tokenUsage.estimatedCostUsd;
    return typeof sessionCost === "number" && Number.isFinite(sessionCost) && sessionCost > 0 ? sessionCost : null;
  }, [samples, session?.tokenUsage.estimatedCostUsd]);

  const totalCacheSavingsUsd = useMemo(() => {
    let saved = 0;
    for (const sample of samples ?? []) {
      if (!sample.model) continue;
      const breakdown = estimateTokenCostBreakdown({
        inputTokens: sample.inputTokens,
        outputTokens: sample.outputTokens,
        cachedInputTokens: sample.cachedInputTokens,
        cacheCreationInputTokens: sample.cacheCreationInputTokens,
        reasoningOutputTokens: 0,
      }, sample.model);
      if (breakdown) saved += breakdown.cacheSavingsUsd;
    }
    return saved >= 0.01 ? saved : null;
  }, [samples]);

  const modelLedgerRows = useMemo<SessionModelLedgerRow[]>(() => {
    const byModel = new Map<string, {
      calls: number;
      turnIds: Set<string>;
      inputTokens: number;
      cachedInputTokens: number;
      cacheCreationInputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costSum: number;
      hasCost: boolean;
    }>();
    for (const sample of samples ?? []) {
      const model = canonicalModelName(sample.model);
      if (!model) continue;
      const bucket = byModel.get(model) ?? {
        calls: 0,
        turnIds: new Set<string>(),
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costSum: 0,
        hasCost: false,
      };
      bucket.calls += 1;
      if (sample.turnId) bucket.turnIds.add(sample.turnId);
      bucket.inputTokens += Math.max(0, sample.inputTokens);
      bucket.cachedInputTokens += Math.max(0, sample.cachedInputTokens);
      bucket.cacheCreationInputTokens += Math.max(0, sample.cacheCreationInputTokens);
      bucket.outputTokens += Math.max(0, sample.outputTokens);
      bucket.totalTokens += Math.max(
        0,
        sample.inputTokens + sample.cachedInputTokens + sample.cacheCreationInputTokens + sample.outputTokens,
      );
      const cost = estimateTokenUsageCostUsd({
        model,
        inputTokens: sample.inputTokens,
        outputTokens: sample.outputTokens,
        cachedInputTokens: sample.cachedInputTokens,
        cacheCreationInputTokens: sample.cacheCreationInputTokens,
        reasoningOutputTokens: 0,
        estimatedCostUsd: sample.estimatedCostUsd,
      });
      if (cost !== null) {
        bucket.costSum += cost;
        bucket.hasCost = true;
      }
      byModel.set(model, bucket);
    }

    if (byModel.size === 0 && session?.models && session.models.length > 0) {
      const merged = mergeSessionModelUsages(session.models);
      const fallbackCostTotal = merged.reduce((sum, item) => sum + Math.max(0, item.estimatedCostUsd ?? 0), 0);
      const fallbackTokTotal = merged.reduce((sum, item) => sum + Math.max(0, item.totalTokens), 0);
      return merged.map((item) => {
        const share = fallbackCostTotal > 0
          ? Math.max(0, item.estimatedCostUsd ?? 0) / fallbackCostTotal
          : fallbackTokTotal > 0
            ? Math.max(0, item.totalTokens) / fallbackTokTotal
            : 0;
        return {
          model: item.model,
          tone: classifyModelSpendTone(item.model),
          calls: item.calls,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 0,
          totalTokens: item.totalTokens,
          cacheHitPercent: null,
          costSharePercent: Math.round(share * 1000) / 10,
          estimatedCostUsd: item.estimatedCostUsd,
        };
      });
    }

    const totalCost = [...byModel.values()].reduce((sum, item) => sum + (item.hasCost ? item.costSum : 0), 0);
    const totalTokens = [...byModel.values()].reduce((sum, item) => sum + item.totalTokens, 0);
    return [...byModel.entries()]
      .sort(([, left], [, right]) =>
        right.costSum - left.costSum
        || right.totalTokens - left.totalTokens
        || right.calls - left.calls,
      )
      .map(([model, bucket]) => {
        const promptDenom = bucket.inputTokens + bucket.cachedInputTokens + bucket.cacheCreationInputTokens;
        const share = totalCost > 0
          ? (bucket.hasCost ? bucket.costSum : 0) / totalCost
          : totalTokens > 0
            ? bucket.totalTokens / totalTokens
            : 0;
        return {
          model,
          tone: classifyModelSpendTone(model),
          calls: bucket.turnIds.size > 0 ? bucket.turnIds.size : bucket.calls,
          inputTokens: bucket.inputTokens,
          cachedInputTokens: bucket.cachedInputTokens,
          cacheCreationInputTokens: bucket.cacheCreationInputTokens,
          outputTokens: bucket.outputTokens,
          totalTokens: bucket.totalTokens,
          cacheHitPercent: promptDenom > 0 ? Math.round((bucket.cachedInputTokens / promptDenom) * 100) : null,
          costSharePercent: Math.round(share * 1000) / 10,
          estimatedCostUsd: bucket.hasCost ? bucket.costSum : null,
        };
      });
  }, [samples, session?.models]);

  const totalCostText = formatApproxCost(totalEstimatedCostUsd, language);
  const cacheSavingsText = formatEstimatedCost(totalCacheSavingsUsd);
  const pointCostText = formatApproxCost(point?.sample.estimatedCostUsd, language, { precise: true });
  const pointModelText = point?.sample.model ? formatModelDisplayName(point.sample.model) : null;

  if (loadError) return <Notice kind="error">{l(`Could not load the context: ${loadError}`, `没能读取上下文记录：${loadError}`)}</Notice>;
  if (samples === null) return <div className="context-empty">{showLoading ? l("Loading the context…", "正在读取上下文记录…") : null}</div>;
  if (chart.points.length === 0 && modelLedgerRows.length === 0) {
    return (
      <div className="context-empty">
        {l(
          "This Session has no usage recorded per model call.",
          "当前会话暂无逐次模型调用的用量记录。",
        )}
      </div>
    );
  }

  return (
    <section className="context-view" aria-label={l("Session model spend and context", "本会话分模型花费与上下文")}>
      <dl className="context-stats context-kpi-grid">
        {totalCostText ? (
          <div className="context-kpi-card">
            <dt>{l("Est. cost", "本会话估算花费")}</dt>
            <dd>{totalCostText}</dd>
            {cacheSavingsText ? (
              <span className="context-kpi-sub is-emerald">
                {l(`Prompt Cache saved ${cacheSavingsText}`, `缓存命中省 ${cacheSavingsText}`)}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className="context-kpi-card">
          <dt>{l("Read from cache", "缓存读取占比")}</dt>
          <dd>{`${Math.round(summary.cacheShare * 100)}%`}</dd>
          <span className="context-kpi-sub">
            {l(`${summary.calls.toLocaleString()} model calls`, `共 ${summary.calls.toLocaleString()} 次模型调用`)}
          </span>
        </div>
        <div className="context-kpi-card">
          <dt>{l("Largest context", "最大上下文水位")}</dt>
          <dd>{formatTokenCount(summary.peak)}</dd>
          <span className="context-kpi-sub">
            {l(`Latest ${formatTokenCount(summary.last)} · ${summary.compactions} compactions`, `最新 ${formatTokenCount(summary.last)} · 压缩 ${summary.compactions} 次`)}
          </span>
        </div>
        <div className="context-kpi-card">
          <dt>{l("Output", "输出 Token")}</dt>
          <dd>{formatTokenCount(summary.output)}</dd>
          <span className="context-kpi-sub">
            {modelLedgerRows.length > 0
              ? l(`${modelLedgerRows.length} models used`, `使用 ${modelLedgerRows.length} 个模型`)
              : l("Session total", "当前会话累计")}
          </span>
        </div>
      </dl>

      {modelLedgerRows.length > 0 ? (
        <section className="context-model-card" aria-label={l("Per-model spend in this session", "本会话分模型账单明细")}>
          <header className="context-model-head">
            <strong>{l("Per-model spend in this session", "本会话分模型账单明细")}</strong>
            <span>
              {l("Canonical merged model IDs", "已自动合并同模型不同渠道别名")}
            </span>
          </header>

          <div className="context-model-stack-bar" aria-hidden="true">
            {modelLedgerRows.map((row) => (
              <i
                key={row.model}
                data-tone={row.tone}
                style={{ width: `${Math.max(2, row.costSharePercent)}%` } as CSSProperties}
              />
            ))}
          </div>

          <div className="context-model-table">
            <div className="context-model-row is-head" aria-hidden="true">
              <span>{l("Model", "模型名称")}</span>
              <span>{l("Prompts", "提问次数")}</span>
              <span>{l("Uncached In", "新增输入")}</span>
              <span>{l("Cache Read", "缓存命中")}</span>
              <span>{l("Output", "输出")}</span>
              <span>{l("Share", "花费占比")}</span>
              <span className="is-end">{l("Est. Cost", "估算花费")}</span>
            </div>

            {modelLedgerRows.map((row) => {
              const rowCost = formatEstimatedCost(row.estimatedCostUsd);
              return (
                <div key={row.model} className="context-model-row">
                  <span className="context-model-name">
                    <i className="context-model-dot" data-tone={row.tone} aria-hidden="true" />
                    <code>{row.model}</code>
                  </span>
                  <span className="context-model-cell">{row.calls.toLocaleString()}</span>
                  <span className="context-model-cell">
                    {row.inputTokens > 0 ? formatTokenCount(row.inputTokens) : "—"}
                  </span>
                  <span className="context-model-cell">
                    {row.cachedInputTokens > 0 ? formatTokenCount(row.cachedInputTokens) : "—"}
                    {row.cacheHitPercent !== null ? (
                      <em className="context-model-cache">{` (${row.cacheHitPercent}%)`}</em>
                    ) : null}
                  </span>
                  <span className="context-model-cell">
                    {row.outputTokens > 0 ? formatTokenCount(row.outputTokens) : formatTokenCount(row.totalTokens)}
                  </span>
                  <span className="context-model-share">
                    <span className="context-model-share-track" aria-hidden="true">
                      <i
                        data-tone={row.tone}
                        style={{ width: `${Math.min(100, Math.max(2, row.costSharePercent))}%` } as CSSProperties}
                      />
                    </span>
                    <span>{`${row.costSharePercent}%`}</span>
                  </span>
                  <strong className="context-model-cost is-end">{rowCost ?? "—"}</strong>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {chart.points.length > 0 ? (
      <>
      <div className="context-toolbar">
        <div className="context-legend" aria-hidden="true">
          <span data-layer="cached">{l("Read from cache", "缓存读取")}</span>
          <span data-layer="created">{l("Written to cache", "本次新写入缓存")}</span>
          <span data-layer="input">{l("Not cached", "未缓存")}</span>
          <span data-layer="compaction">{l("Compaction", "压缩")}</span>
        </div>
        <div className="context-zoom" role="group" aria-label={l("Zoom", "缩放")}>
          <IconButton size="sm" label={l("Show more Turns", "显示更多轮次")} icon={<ZoomOut size={14} />} disabled={zoom <= MIN_ZOOM} onClick={() => zoomBy(1 / ZOOM_STEP)} />
          <Button size="sm" variant="ghost" disabled={zoom === 1} onClick={() => zoomBy(1 / zoom)}>{l("About 100 Turns", "约 100 轮")}</Button>
          <IconButton size="sm" label={l("Show fewer Turns", "显示更少轮次")} icon={<ZoomIn size={14} />} disabled={zoom >= MAX_ZOOM} onClick={() => zoomBy(ZOOM_STEP)} />
        </div>
      </div>
      <div className="context-chart">
        <div className="context-axis" aria-hidden="true">
          {gridLines.map((value) => (
            <span key={value} style={{ top: scale(value) }}>{formatTokenCount(value)}</span>
          ))}
        </div>
        <div className="context-scroll" ref={scrollRef}>
          <svg
            width={width}
            height={CHART_HEIGHT + 22}
            role="img"
            aria-label={l(
              `Context sent by each of ${summary.calls} model calls, up to ${formatTokenCount(summary.peak)} tokens. Click a call to open its Turn in the trajectory.`,
              `${summary.calls} 次模型调用各自发送的上下文，最多 ${formatTokenCount(summary.peak)} Token。点击某次调用，在轨迹中打开它所在的轮次。`,
            )}
            onMouseMove={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              const index = Math.floor((event.clientX - rect.left) / callWidth);
              setHovered(index >= 0 && index < chart.points.length ? index : null);
              const visible = scrollRef.current?.getBoundingClientRect();
              setTipOnLeft(visible !== undefined && event.clientX > visible.left + visible.width / 2);
            }}
            onMouseLeave={() => setHovered(null)}
            onClick={() => {
              const turnId = point?.sample.turnId;
              if (turnId) onOpenTurn(turnId);
            }}
          >
            {gridLines.map((value) => (
              <line key={value} className="context-grid" x1={0} x2={width} y1={scale(value)} y2={scale(value)} />
            ))}
            {visibleTurnLines.map((turn) => (
              <line key={`turn-${turn.index}`} className="context-turn" x1={turn.index * callWidth} x2={turn.index * callWidth} y1={TOP_GAP} y2={CHART_HEIGHT} />
            ))}
            <path className="context-area" data-layer="cached" d={svgGeometry.cachedArea} />
            <path className="context-area" data-layer="created" d={svgGeometry.createdArea} />
            <path className="context-area" data-layer="input" d={svgGeometry.inputArea} />
            <polyline className="context-line" points={svgGeometry.totalLine} />
            {svgGeometry.compactionIndices.map((index) => (
              <line key={`compaction-${index}`} className="context-compaction" x1={index * callWidth} x2={index * callWidth} y1={TOP_GAP} y2={CHART_HEIGHT} />
            ))}
            {labelledTurns.map((turn) => (
              <text key={`label-${turn.index}`} className="context-turn-label" x={turn.index * callWidth + 2} y={CHART_HEIGHT + 15}>
                {turn.turnIndex === null ? "" : l(`Turn ${turn.turnIndex + 1}`, `第 ${turn.turnIndex + 1} 轮`)}
              </text>
            ))}
            {hovered !== null ? (
              <line className="context-cursor" x1={hovered * callWidth + callWidth / 2} x2={hovered * callWidth + callWidth / 2} y1={TOP_GAP} y2={CHART_HEIGHT} />
            ) : null}
          </svg>
          {point && hovered !== null ? (
            <div
              className="context-tip"
              role="status"
              data-side={tipOnLeft ? "left" : "right"}
              style={{ left: tipOnLeft ? hovered * callWidth - 8 : hovered * callWidth + callWidth + 8 }}
            >
              <strong>
                {point.sample.turnIndex === null ? l("Before the first Turn", "第一轮之前") : l(`Turn ${point.sample.turnIndex + 1}`, `第 ${point.sample.turnIndex + 1} 轮`)}
                {" · "}
                {formatMessageTime(point.sample.occurredAt, language)}
              </strong>
              <span>{l(`Context ${point.total.toLocaleString()}`, `上下文 ${point.total.toLocaleString()}`)}{point.compacted ? l(" · after a compaction", " · 压缩之后") : ""}</span>
              <span>
                {l(
                  `Cache ${formatTokenCount(point.sample.cachedInputTokens)} · written ${formatTokenCount(point.sample.cacheCreationInputTokens)} · uncached ${formatTokenCount(point.sample.inputTokens)}`,
                  `缓存 ${formatTokenCount(point.sample.cachedInputTokens)} · 新写入 ${formatTokenCount(point.sample.cacheCreationInputTokens)} · 未缓存 ${formatTokenCount(point.sample.inputTokens)}`,
                )}
              </span>
              <span>{l(`Output ${formatTokenCount(point.sample.outputTokens)}`, `输出 ${formatTokenCount(point.sample.outputTokens)}`)}</span>
              {pointModelText || pointCostText ? (
                <span>{[pointModelText, pointCostText].filter(Boolean).join(" · ")}</span>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      </>
      ) : null}

      {session ? <SessionContextComponentsPanel session={session} language={language} /> : null}
    </section>
  );
}
