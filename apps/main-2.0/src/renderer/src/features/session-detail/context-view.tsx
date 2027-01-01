import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowUpRight, Flame, Radio, ZoomIn, ZoomOut } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { formatMessageTime } from "../../../../core/format-session";
import {
  canonicalModelName,
  estimateTokenCostBreakdown,
  estimateTokenUsageCostUsd,
} from "../../../../core/model-pricing";
import {
  buildSessionContextWaffle,
  type HarnessWaffleLayerId,
} from "../../../../core/harness-observability";
import type { SessionContextComponents } from "../../../../core/session-context-components";
import {
  analyzeCacheBustEvents,
  analyzeContextAttribution,
  type CacheBustEvent,
  type CacheBustReason,
} from "../../../../core/session-observability";
import type {
  SessionContextSample,
  SessionSearchResult,
  SessionTurnDetail,
} from "../../../../core/types";
import type { GatewayRequestRecord } from "../../../../shared/ipc/model-gateway";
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
import { durationLabel } from "./turn-timeline";

const ZOOM_STEP = 1.5;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 16;
const CHART_HEIGHT = 215;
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

function waffleLayerTitle(id: HarnessWaffleLayerId, language: LanguageMode): string {
  switch (id) {
    case "system_prompt":
      return localize(language, "System prompt", "系统提示词");
    case "project_instructions":
      return localize(language, "Project rules (CLAUDE.md / AGENTS.md)", "项目规范 (CLAUDE.md / AGENTS.md)");
    case "builtin_tools":
      return localize(language, "Built-in tool schemas", "内置工具定义");
    case "mcp_tools":
      return localize(language, "MCP tools & instructions", "MCP 工具与说明");
    case "skills_and_memory":
      return localize(language, "Skills & subagents", "Skills 与子代理清单");
    case "dialogue":
      return localize(language, "Dialogue & reasoning", "对话与思考推理");
    case "tool_outputs":
      return localize(language, "Tool outputs (Read / Bash / MCP)", "工具执行输出 (Read / Bash / MCP)");
    case "free_space":
      return localize(language, "Free window headroom", "剩余空闲窗口");
  }
}

function cacheBustBadgeLabel(reason: CacheBustReason, language: LanguageMode): string {
  switch (reason) {
    case "ttl_expired":
      return localize(language, "5m TTL expired", "超 5m 缓存过期");
    case "model_switch":
      return localize(language, "Model switch", "中途切换模型");
    case "prefix_mutation":
      return localize(language, "Prefix mutated", "前缀指令变动");
    case "compaction_rebuild":
      return localize(language, "Compaction rebuild", "压缩后重建");
  }
}

function cacheBustDetailText(event: CacheBustEvent, language: LanguageMode): string {
  const rebuilt = formatTokenCount(event.rebuiltTokens);
  switch (event.reason) {
    case "ttl_expired": {
      const gap = durationLabel(event.idleGapMs) ?? "5m+";
      return localize(
        language,
        `Idle ${gap} exceeded prompt cache TTL · rewrote ${rebuilt}`,
        `距上次调用间隔 ${gap} 超过缓存 TTL，重新写入 ${rebuilt}`,
      );
    }
    case "model_switch":
      return localize(
        language,
        `${event.fromModel ?? "model"} → ${event.toModel ?? "model"} · rewrote ${rebuilt}`,
        `${event.fromModel ?? "原模型"} → ${event.toModel ?? "新模型"} · 重建 ${rebuilt}`,
      );
    case "prefix_mutation":
      return localize(
        language,
        `Early prompt prefix changed within TTL · rewrote ${rebuilt}`,
        `短间隔同模型下前序提示词/工具定义变动，重写 ${rebuilt}`,
      );
    case "compaction_rebuild":
      return localize(
        language,
        `Context compacted and rebuilt fresh ${rebuilt} prefix`,
        `上下文压缩截断后重建新缓存前缀 ${rebuilt}`,
      );
  }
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
  loadTrajectory,
  loadGatewayRequests,
  loadContextComponents,
}: {
  session?: SessionSearchResult;
  sessionKey: string;
  /** Changes when the Session's records change; the chart reloads in place. */
  version: string;
  language: LanguageMode;
  matchedTurnId: string | null;
  onOpenTurn(turnId: string): void;
  loadContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
  loadTrajectory?: (sessionKey: string) => Promise<SessionTurnDetail[]>;
  loadGatewayRequests?: () => Promise<GatewayRequestRecord[]>;
  loadContextComponents?: (sessionKey: string) => Promise<SessionContextComponents | null>;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const cacheKey = JSON.stringify([sessionKey, version]);
  const contextCache = !loadContext && window.sessionSearch
    ? sessionReadCache(window.sessionSearch).contexts
    : null;
  const trajectoryCache = !loadTrajectory && window.sessionSearch
    ? sessionReadCache(window.sessionSearch).trajectories
    : null;
  const cachedSamples = contextCache?.peek(cacheKey);
  const cachedTrajectory = trajectoryCache?.peek(cacheKey);

  const [samplesState, setSamplesState] = useState<{
    sessionKey: string;
    samples: SessionContextSample[] | null;
  }>(() => ({ sessionKey, samples: cachedSamples ?? null }));
  const [trajectoryState, setTrajectoryState] = useState<{
    sessionKey: string;
    turns: SessionTurnDetail[];
  }>(() => ({ sessionKey, turns: cachedTrajectory ?? [] }));
  const [componentsState, setComponentsState] = useState<{
    sessionKey: string;
    payload: SessionContextComponents | null;
  }>({ sessionKey, payload: null });
  const [gatewayRequests, setGatewayRequests] = useState<GatewayRequestRecord[]>([]);
  const [loadErrorState, setLoadErrorState] = useState<{
    sessionKey: string;
    message: string;
  } | null>(null);
  const [showLoading, setShowLoading] = useState(false);
  const [hovered, setHovered] = useState<number | null>(null);
  const [focusedWaffleLayer, setFocusedWaffleLayer] = useState<HarnessWaffleLayerId | null>(null);
  const [diagTab, setDiagTab] = useState<"busts" | "offenders" | null>(null);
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
  const trajectory = trajectoryState.sessionKey === sessionKey
    ? trajectoryState.turns
    : (cachedTrajectory ?? []);
  const contextComponents = componentsState.sessionKey === sessionKey
    ? componentsState.payload
    : null;
  const loadError = loadErrorState?.sessionKey === sessionKey ? loadErrorState.message : null;

  useEffect(() => {
    setHovered(null);
    setZoom(1);
    setDiagTab(null);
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

  // Load trajectory, context components, and live gateway records in the background for deep attribution.
  useEffect(() => {
    let active = true;
    if (trajectoryCache) {
      const hit = trajectoryCache.peek(cacheKey);
      if (hit !== undefined) {
        setTrajectoryState({ sessionKey, turns: hit });
        return;
      }
    }
    const getter = loadTrajectory ?? window.sessionSearch?.getSessionTrajectory;
    if (!getter) return;
    const req = trajectoryCache
      ? trajectoryCache.read(cacheKey, () => window.sessionSearch.getSessionTrajectory(sessionKey))
      : getter(sessionKey);
    req.then(
      (loaded) => { if (active) setTrajectoryState({ sessionKey, turns: loaded }); },
      () => { if (active) setTrajectoryState({ sessionKey, turns: [] }); },
    );
    return () => { active = false; };
  }, [cacheKey, loadTrajectory, sessionKey, trajectoryCache]);

  useEffect(() => {
    let active = true;
    const getComp = loadContextComponents ?? window.sessionSearch?.getSessionContextComponents;
    if (getComp) {
      void getComp(sessionKey)
        .then((payload) => { if (active) setComponentsState({ sessionKey, payload }); })
        .catch(() => undefined);
    }
    if (loadGatewayRequests) {
      void loadGatewayRequests()
        .then((reqs) => { if (active) setGatewayRequests(reqs); })
        .catch(() => undefined);
    } else if (window.sessionSearch?.getGatewaySnapshot) {
      void window.sessionSearch.getGatewaySnapshot()
        .then((snap) => { if (active) setGatewayRequests(snap.requests); })
        .catch(() => undefined);
    }
    return () => { active = false; };
  }, [loadContextComponents, loadGatewayRequests, sessionKey]);

  const chart = useMemo(() => contextChart(samples ?? []), [samples]);
  const cacheBusts = useMemo(() => analyzeCacheBustEvents(samples ?? []), [samples]);
  const cacheBustByIndex = useMemo(
    () => new Map<number, CacheBustEvent>(cacheBusts.map((ev) => [ev.sampleIndex, ev])),
    [cacheBusts],
  );
  const attribution = useMemo(
    () => analyzeContextAttribution({
      turns: trajectory,
      samples: samples ?? [],
      components: contextComponents,
      gatewayRequests,
      sessionRawId: session?.rawId ?? null,
      sessionKey,
    }),
    [contextComponents, gatewayRequests, samples, session?.rawId, sessionKey, trajectory],
  );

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
    const measure = () => {
      if (scroller.clientWidth > 0) setViewport(scroller.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    let frame: number | null = null;
    let timer: number | null = null;
    const flush = () => {
      timer = null;
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    const observer = new ResizeObserver(() => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(flush, 100);
    });
    observer.observe(scroller);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [hasPoints, loadError, sessionKey]);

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

  const svgWidth = chart.points.length > 0 ? Math.max(width, viewport) : width;

  const labelledTurns = useMemo(() => {
    const placed: Array<{ turn: (typeof chart.turns)[number]; x: number; alignEnd: boolean }> = [];
    let lastRight = -Infinity;
    for (let i = 0; i < chart.turns.length; i += 1) {
      const turn = chart.turns[i];
      const rawX = turn.index * callWidth;
      const alignEnd = svgWidth > 80 && rawX > svgWidth - 68;
      const textX = alignEnd ? svgWidth - 6 : rawX + 2;
      const effectiveLeft = alignEnd ? textX - 56 : textX;
      if (effectiveLeft < lastRight) continue;
      placed.push({ turn, x: textX, alignEnd });
      lastRight = alignEnd ? svgWidth : textX + TURN_LABEL_GAP;
    }
    return placed;
  }, [callWidth, chart, svgWidth]);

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
  const hoveredBust = hovered === null ? undefined : cacheBustByIndex.get(hovered);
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
    if (typeof sessionCost === "number" && Number.isFinite(sessionCost) && sessionCost > 0) {
      return sessionCost;
    }
    let modelsCost = 0;
    let hasModelsCost = false;
    for (const model of session?.models ?? []) {
      const cost = model.estimatedCostUsd;
      if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
        modelsCost += cost;
        hasModelsCost = true;
      }
    }
    return hasModelsCost ? modelsCost : null;
  }, [samples, session?.tokenUsage.estimatedCostUsd, session?.models]);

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

  const totalCacheBustPenaltyUsd = useMemo(() => {
    const sum = cacheBusts
      .filter((ev) => ev.reason !== "compaction_rebuild")
      .reduce((acc, ev) => acc + (ev.extraCostUsd ?? 0), 0);
    return sum >= 0.01 ? sum : null;
  }, [cacheBusts]);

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
  const bustPenaltyText = formatEstimatedCost(totalCacheBustPenaltyUsd);
  const pointCostText = formatApproxCost(point?.sample.estimatedCostUsd, language, { precise: true });
  const pointModelText = point?.sample.model ? formatModelDisplayName(point.sample.model) : null;
  const nonZeroBuckets = attribution.buckets.filter((b) => b.estimatedTokens > 0 || b.sharePercent > 0);
  const waffle = useMemo(
    () => buildSessionContextWaffle({
      samples: samples ?? [],
      attribution,
      components: contextComponents,
      primaryModel: modelLedgerRows[0]?.model ?? null,
    }),
    [attribution, contextComponents, modelLedgerRows, samples],
  );
  const visibleWaffleSegments = useMemo(
    () => waffle.segments.filter((seg) => seg.tokens > 0 || seg.id === "free_space"),
    [waffle.segments],
  );
  const nonCompactionBusts = useMemo(
    () => cacheBusts.filter((ev) => ev.reason !== "compaction_rebuild"),
    [cacheBusts],
  );
  const hasPerCallSamples = chart.points.length > 0;
  const showWaffle = hasPerCallSamples && nonZeroBuckets.length > 0 && attribution.referencePromptTokens > 0;
  const hasBusts = cacheBusts.length > 0;
  const hasOffenders = attribution.topOffenders.length > 0;
  const activeDiagTab: "busts" | "offenders" =
    diagTab === "busts" && hasBusts
      ? "busts"
      : diagTab === "offenders" && hasOffenders
        ? "offenders"
        : hasBusts
          ? "busts"
          : "offenders";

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
      {hasPerCallSamples ? (
      <dl className="context-stats context-kpi-grid" data-cols={totalCostText ? "4" : "3"}>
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
          <span className={`context-kpi-sub${nonCompactionBusts.length > 0 ? " is-amber" : ""}`}>
            {nonCompactionBusts.length > 0
              ? l(
                  `${summary.calls.toLocaleString()} calls · ${nonCompactionBusts.length} cache busts`,
                  `共 ${summary.calls.toLocaleString()} 次调用 · ${nonCompactionBusts.length} 次意外失效`,
                )
              : l(`${summary.calls.toLocaleString()} model calls`, `共 ${summary.calls.toLocaleString()} 次模型调用`)}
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
            {attribution.gateway?.avgTokensPerSec
              ? l(
                  `Gateway ${attribution.gateway.avgTokensPerSec} tok/s`,
                  `网关实测 ${attribution.gateway.avgTokensPerSec} tok/s`,
                )
              : modelLedgerRows.length > 0
                ? l(`${modelLedgerRows.length} models used`, `使用 ${modelLedgerRows.length} 个模型`)
                : l("Session total", "当前会话累计")}
          </span>
        </div>
      </dl>
      ) : null}

      {attribution.gateway ? (
        <div className="context-gateway-strip" aria-label={l("Correlated local gateway wire telemetry", "关联本地网关实测遥测")}>
          <span className="context-gateway-title">
            <Radio size={13} aria-hidden="true" />
            <strong>{l("Wire Telemetry", "网关报文级实测")}</strong>
            <span>{l(`${attribution.gateway.matchedRequests} calls`, `匹配 ${attribution.gateway.matchedRequests} 次请求`)}</span>
          </span>
          <div className="context-gateway-metrics">
            {attribution.gateway.p50TtftMs !== null ? (
              <span>
                {`TTFT P50 ${attribution.gateway.p50TtftMs}ms`}
                {attribution.gateway.p95TtftMs !== null ? ` / P95 ${attribution.gateway.p95TtftMs}ms` : ""}
              </span>
            ) : null}
            {attribution.gateway.avgTokensPerSec !== null ? (
              <span className="is-emerald">{`${attribution.gateway.avgTokensPerSec} tok/s`}</span>
            ) : null}
            {attribution.gateway.fallbackCount > 0 ? (
              <span className="is-amber">
                {l(`${attribution.gateway.fallbackCount} fallback rescues`, `自动切备 ${attribution.gateway.fallbackCount} 次`)}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {chart.points.length > 0 ? (
      <section className="context-model-card context-chart-card" aria-label={l("Context evolution and cache", "上下文演变与缓存水位")}>
        <header className="context-model-head">
          <strong>{l("Context evolution & cache", "上下文演变与缓存水位")}</strong>
          <div className="context-zoom" role="group" aria-label={l("Zoom", "缩放")}>
            <IconButton size="sm" label={l("Show more Turns", "显示更多轮次")} icon={<ZoomOut size={14} />} disabled={zoom <= MIN_ZOOM} onClick={() => zoomBy(1 / ZOOM_STEP)} />
            <Button size="sm" variant="ghost" disabled={zoom === 1} onClick={() => zoomBy(1 / zoom)}>
              {chart.turns.length > 100 ? l("About 100 Turns", "约 100 轮") : l("Fit all", "适配全部")}
            </Button>
            <IconButton size="sm" label={l("Show fewer Turns", "显示更少轮次")} icon={<ZoomIn size={14} />} disabled={zoom >= MAX_ZOOM} onClick={() => zoomBy(ZOOM_STEP)} />
          </div>
        </header>
        <div className="context-legend" aria-hidden="true">
          <span data-layer="cached">{l("Read from cache", "缓存读取")}</span>
          <span data-layer="created">{l("Written to cache", "本次新写入缓存")}</span>
          <span data-layer="input">{l("Not cached", "未缓存")}</span>
          <span data-layer="compaction">{l("Compaction", "压缩")}</span>
          {nonCompactionBusts.length > 0 ? (
            <span data-layer="bust">{l("Cache bust", "缓存失效点")}</span>
          ) : null}
        </div>
        <div className="context-chart">
          <div className="context-axis" aria-hidden="true">
            {gridLines.map((value) => (
              <span key={value} style={{ top: scale(value) }}>{formatTokenCount(value)}</span>
            ))}
          </div>
          <div className="context-scroll" ref={scrollRef} data-no-history-swipe="true">
            <svg
              width={svgWidth}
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
              {nonCompactionBusts.map((bust) => {
                const pt = chart.points[bust.sampleIndex];
                if (!pt) return null;
                return (
                  <circle
                    key={`bust-dot-${bust.sampleIndex}`}
                    className="context-bust-marker"
                    cx={bust.sampleIndex * callWidth + callWidth / 2}
                    cy={scale(pt.total)}
                    r={4}
                  />
                );
              })}
              {labelledTurns.map(({ turn, x, alignEnd }) => (
                <text
                  key={`label-${turn.index}`}
                  className="context-turn-label"
                  x={x}
                  y={CHART_HEIGHT + 15}
                  textAnchor={alignEnd ? "end" : undefined}
                >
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
                {hoveredBust ? (
                  <span className="context-tip-bust">
                    {`${cacheBustBadgeLabel(hoveredBust.reason, language)} · ${cacheBustDetailText(hoveredBust, language)}`}
                  </span>
                ) : null}
                <span>{l(`Output ${formatTokenCount(point.sample.outputTokens)}`, `输出 ${formatTokenCount(point.sample.outputTokens)}`)}</span>
                {pointModelText || pointCostText ? (
                  <span>{[pointModelText, pointCostText].filter(Boolean).join(" · ")}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </section>
      ) : null}

      {showWaffle || modelLedgerRows.length > 0 ? (
        <div className="context-breakdown-grid">
          {showWaffle ? (
            <section className="context-model-card context-attribution-card" aria-label={l("Context window waffle and attribution", "上下文百格空间图与构成归因")}>
              <header className="context-model-head">
                <strong>{l("Context window waffle & attribution", "上下文百格空间图与构成归因")}</strong>
                <span className="context-precision-badge" data-precision={attribution.precision}>
                  {attribution.precision === "wire"
                    ? l("Gateway wire-exact", "网关报文字节实测")
                    : l(`Calibrated to ${formatTokenCount(waffle.usedTokens)} live`, `按当前 ${formatTokenCount(waffle.usedTokens)} 载荷归因`)}
                </span>
              </header>

              <div className="context-headroom-bar">
                <span className="context-headroom-usage">
                  {l(
                    `Window ${formatTokenCount(waffle.usedTokens)} / ${formatTokenCount(waffle.windowTokens)} (${waffle.usedPercent}%) · Free ${formatTokenCount(waffle.freeTokens)}`,
                    `窗口占用 ${formatTokenCount(waffle.usedTokens)} / ${formatTokenCount(waffle.windowTokens)} (${waffle.usedPercent}%) · 空闲 ${formatTokenCount(waffle.freeTokens)}`,
                  )}
                </span>
                <span className="context-headroom-pill" data-tone={waffle.headroom.healthTone}>
                  {waffle.headroom.estimatedCallsRemaining !== null
                    ? l(
                        `+${formatTokenCount(waffle.headroom.medianGrowthTokens)}/call · ~${waffle.headroom.estimatedCallsRemaining} calls left`,
                        `+${formatTokenCount(waffle.headroom.medianGrowthTokens)}/次 · 预计还可运行 ~${waffle.headroom.estimatedCallsRemaining} 次调用`,
                      )
                    : l(
                        `${Math.max(0, 100 - waffle.usedPercent)}% headroom free`,
                        `剩余容量 ${Math.max(0, 100 - waffle.usedPercent)}%`,
                      )}
                </span>
              </div>

              <div className="context-waffle-layout">
                <div
                  className="context-waffle-grid"
                  role="img"
                  aria-label={l(
                    `100-cell context window waffle map: ${waffle.usedPercent}% used of ${formatTokenCount(waffle.windowTokens)} window`,
                    `上下文百格空间图：${formatTokenCount(waffle.windowTokens)} 窗口已占用 ${waffle.usedPercent}%`,
                  )}
                  onMouseLeave={() => setFocusedWaffleLayer(null)}
                >
                  {waffle.cells.map((layerId, cellIdx) => (
                    <i
                      key={`waffle-${cellIdx}`}
                      className="context-waffle-cell"
                      data-layer={layerId}
                      data-dimmed={focusedWaffleLayer !== null && focusedWaffleLayer !== layerId ? "true" : undefined}
                      onMouseEnter={() => setFocusedWaffleLayer(layerId)}
                      title={`${waffleLayerTitle(layerId, language)} (${cellIdx + 1}/100)`}
                    />
                  ))}
                </div>

                <div className="context-attr-grid" data-layout={visibleWaffleSegments.length <= 2 ? "stack" : "grid"}>
                  {visibleWaffleSegments.map((seg, idx) => {
                    const spanFull = visibleWaffleSegments.length % 2 === 1 && idx === visibleWaffleSegments.length - 1;
                    return (
                      <div
                        key={seg.id}
                        className={`context-attr-item${spanFull ? " is-span-full" : ""}`}
                        data-active={focusedWaffleLayer === seg.id ? "true" : undefined}
                        onMouseEnter={() => setFocusedWaffleLayer(seg.id)}
                        onMouseLeave={() => setFocusedWaffleLayer(null)}
                        title={seg.items.length > 0 ? seg.items.join(", ") : undefined}
                      >
                        <div className="context-attr-top">
                          <span className="context-attr-label">
                            <i className="context-attr-dot" data-layer={seg.id} aria-hidden="true" />
                            <span>{waffleLayerTitle(seg.id, language)}</span>
                          </span>
                          <span className="context-attr-val">
                            <strong>
                              {seg.id === "free_space"
                                ? formatTokenCount(seg.tokens)
                                : `~${formatTokenCount(seg.tokens)}`}
                            </strong>
                            <em>{`${seg.shareOfWindowPercent}%`}</em>
                          </span>
                        </div>
                        <span className="context-attr-bar" aria-hidden="true">
                          <i data-layer={seg.id} style={{ width: `${Math.min(100, Math.max(2, seg.shareOfWindowPercent))}%` } as CSSProperties} />
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          ) : null}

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
                      <span
                        className="context-model-cell"
                        title={row.outputTokens <= 0 && row.totalTokens > 0
                          ? l(
                            `Total ${formatTokenCount(row.totalTokens)} tokens (no per-direction breakdown)`,
                            `总计 ${formatTokenCount(row.totalTokens)} Token（无输入/输出拆分记录）`,
                          )
                          : undefined}
                      >
                        {row.outputTokens > 0 ? formatTokenCount(row.outputTokens) : "—"}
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
        </div>
      ) : null}

      {hasOffenders || hasBusts ? (
        <section className="context-model-card context-diagnostics-card" aria-label={l("Diagnostics and top offenders", "缓存失效与上下文吞金诊断")}>
          <header className="context-model-head">
            {hasOffenders && hasBusts ? (
              <div className="context-diag-tabs" role="group" aria-label={l("Diagnostic view", "诊断视图")}>
                <button
                  type="button"
                  className="context-diag-tab"
                  aria-pressed={activeDiagTab === "busts"}
                  onClick={() => setDiagTab("busts")}
                >
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span>{l("Cache invalidation", "缓存失效诊断")}</span>
                  <span className="context-diag-tab-count">
                    {bustPenaltyText ? `${cacheBusts.length} · +${bustPenaltyText}` : cacheBusts.length}
                  </span>
                </button>
                <button
                  type="button"
                  className="context-diag-tab"
                  aria-pressed={activeDiagTab === "offenders"}
                  onClick={() => setDiagTab("offenders")}
                >
                  <Flame size={12} aria-hidden="true" />
                  <span>{l("Top context offenders", "Top 上下文吞金")}</span>
                  <span className="context-diag-tab-count">{Math.min(5, attribution.topOffenders.length)}</span>
                </button>
              </div>
            ) : hasBusts ? (
              <strong>
                <AlertTriangle size={13} aria-hidden="true" />
                {" "}
                {l("Cache invalidation diagnostics", "缓存失效根因诊断")}
              </strong>
            ) : (
              <strong>
                <Flame size={13} aria-hidden="true" />
                {" "}
                {l("Top context offenders", "Top 上下文吞金操作")}
              </strong>
            )}
            <span>
              {activeDiagTab === "busts" && !hasOffenders && bustPenaltyText
                ? l(`Extra rebuild cost +${bustPenaltyText}`, `重写多耗费 +${bustPenaltyText}`)
                : l("Click to open Turn", "点击跳转对应轮次")}
            </span>
          </header>

          {activeDiagTab === "busts" && hasBusts ? (
            <div className="context-bust-list" role="list">
              {cacheBusts.slice(0, 5).map((ev) => {
                const extraText = formatEstimatedCost(ev.extraCostUsd);
                const clickable = Boolean(ev.turnId);
                return (
                  <button
                    key={`bust-${ev.sampleIndex}`}
                    type="button"
                    role="listitem"
                    className="context-bust-row"
                    disabled={!clickable}
                    onClick={() => { if (ev.turnId) onOpenTurn(ev.turnId); }}
                  >
                    <span className="context-bust-badge" data-reason={ev.reason}>
                      {cacheBustBadgeLabel(ev.reason, language)}
                    </span>
                    <span className="context-bust-detail">
                      {cacheBustDetailText(ev, language)}
                    </span>
                    {extraText && ev.reason !== "compaction_rebuild" ? (
                      <strong className="context-bust-cost">{`+${extraText}`}</strong>
                    ) : null}
                    {ev.turnIndex !== null ? (
                      <span className="context-offender-turn">
                        {l(`T${ev.turnIndex + 1}`, `第 ${ev.turnIndex + 1} 轮`)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : hasOffenders ? (
            <div className="context-offender-list" role="list">
              {attribution.topOffenders.slice(0, 5).map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className="context-offender-row"
                  onClick={() => onOpenTurn(item.turnId)}
                >
                  <span className="context-offender-rank">{`#${idx + 1}`}</span>
                  <span className="context-offender-main">
                    <code>{item.toolName}</code>
                    {item.targetLabel ? <span>{item.targetLabel}</span> : null}
                  </span>
                  <span className="context-offender-turn">
                    {l(`Turn ${item.turnIndex + 1}`, `第 ${item.turnIndex + 1} 轮`)}
                  </span>
                  <strong className="context-offender-tok">
                    {`~${formatTokenCount(item.estimatedTokens)}`}
                  </strong>
                  <ArrowUpRight size={12} className="context-offender-go" aria-hidden="true" />
                </button>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {session ? <SessionContextComponentsPanel session={session} language={language} /> : null}
    </section>
  );
}
