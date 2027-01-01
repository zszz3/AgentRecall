import { useState, type CSSProperties, type ReactElement } from "react";
import { AlertTriangle, ChevronRight, Cpu, Flame, Layers } from "lucide-react";
import { Collapsible } from "../../ui/collapsible";
import { formatMessageTime } from "../../../../core/format-session";
import type {
  SessionAnomaly,
  SessionAnomalyKind,
  TrajectoryWaterfallModel,
  WaterfallSpanBar,
  WaterfallTurnTrack,
} from "../../../../core/session-observability";
import {
  formatApproxCost,
  formatModelDisplayName,
  formatTokenCount,
} from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { durationLabel } from "./turn-timeline";

const SLOW_FILTER_MS = 1_000;
const CLUSTER_MAX_DURATION_MS = 1_800;
const CLUSTER_MAX_WIDTH_RATIO = 0.06;
const CLUSTER_MIN_SIZE = 3;

export function anomalyKindShortLabel(kind: SessionAnomalyKind, language: LanguageMode): string {
  if (kind === "doom_loop") return localize(language, "Doom loop", "死循环试错");
  return localize(language, "Error storm", "连续报错");
}

function matchesTrackQuery(track: WaterfallTurnTrack, query: string): boolean {
  if (!query) return true;
  const { turn } = track;
  if (turn.userPreview.toLocaleLowerCase().includes(query)) return true;
  if (turn.assistantPreview.toLocaleLowerCase().includes(query)) return true;
  for (const msg of turn.messages) {
    if (msg.content.toLocaleLowerCase().includes(query)) return true;
  }
  for (const bar of track.bars) {
    if (
      bar.label.toLocaleLowerCase().includes(query)
      || bar.detail.toLocaleLowerCase().includes(query)
    ) {
      return true;
    }
  }
  return false;
}

type WaterfallRowItem =
  | { kind: "bar"; id: string; bar: WaterfallSpanBar }
  | {
      kind: "cluster";
      id: string;
      label: string;
      detail: string;
      startRatio: number;
      endRatio: number;
      durationMs: number | null;
      barKind: WaterfallSpanBar["kind"];
      bars: WaterfallSpanBar[];
    };

function isClusterable(bar: WaterfallSpanBar): boolean {
  if (bar.kind === "llm") return false;
  if (bar.status === "failed" || bar.anomalyKind !== null) return false;
  if (bar.isBottleneck || bar.isCriticalPath) return false;
  if ((bar.durationMs ?? 0) >= CLUSTER_MAX_DURATION_MS) return false;
  if (bar.widthRatio >= CLUSTER_MAX_WIDTH_RATIO) return false;
  return true;
}

function buildClusterLabel(bars: readonly WaterfallSpanBar[], language: LanguageMode): { label: string; detail: string } {
  const names = [...new Set(bars.map((bar) => bar.label))];
  const uniqueDetails = [...new Set(bars.map((bar) => bar.detail).filter(Boolean))];
  if (names.length === 1) {
    return {
      label: `${names[0]} ×${bars.length}`,
      detail: uniqueDetails.slice(0, 2).join(", "),
    };
  }
  const head = names.slice(0, 2).join(" / ");
  return {
    label: localize(language, `${head} ×${bars.length}`, `${head} 等 ×${bars.length}`),
    detail: uniqueDetails.slice(0, 2).join(", "),
  };
}

function groupBarsIntoRows(
  bars: readonly WaterfallSpanBar[],
  wallDurationMs: number | null,
  language: LanguageMode,
): WaterfallRowItem[] {
  const ordered = [...bars].sort((a, b) => a.startRatio - b.startRatio || b.widthRatio - a.widthRatio);
  const rows: WaterfallRowItem[] = [];
  let bucket: WaterfallSpanBar[] = [];

  const flushBucket = () => {
    if (bucket.length === 0) return;
    if (bucket.length < CLUSTER_MIN_SIZE) {
      for (const bar of bucket) {
        rows.push({ kind: "bar", id: bar.id, bar });
      }
      bucket = [];
      return;
    }
    const startRatio = Math.min(...bucket.map((item) => item.startRatio));
    const endRatio = Math.max(...bucket.map((item) => item.startRatio + item.widthRatio));
    const sumMs = bucket.reduce((sum, item) => sum + (item.durationMs ?? 0), 0);
    const hasExactMs = bucket.some((item) => item.durationMs !== null);
    const spanWallMs = wallDurationMs !== null && wallDurationMs > 0
      ? Math.round((endRatio - startRatio) * wallDurationMs)
      : null;
    const { label, detail } = buildClusterLabel(bucket, language);
    rows.push({
      kind: "cluster",
      id: `cluster:${bucket[0]!.id}:${bucket.length}`,
      label,
      detail,
      startRatio,
      endRatio: Math.min(1, Math.max(startRatio + 0.008, endRatio)),
      durationMs: hasExactMs ? Math.max(sumMs, spanWallMs ?? 0) : spanWallMs,
      barKind: bucket.every((item) => item.kind === "subagent") ? "subagent" : "tool",
      bars: bucket,
    });
    bucket = [];
  };

  for (const bar of ordered) {
    if (isClusterable(bar)) {
      bucket.push(bar);
    } else {
      flushBucket();
      rows.push({ kind: "bar", id: bar.id, bar });
    }
  }
  flushBucket();
  return rows;
}

function durationPositionStyle(startRatio: number, endRatio: number): CSSProperties {
  const safeStart = Math.max(0, Math.min(1, startRatio));
  const safeEnd = Math.max(safeStart, Math.min(1, endRatio));
  if (safeEnd >= 0.78) {
    return { right: `calc(${((1 - safeStart) * 100).toFixed(2)}% + 6px)` };
  }
  return { left: `calc(${(safeEnd * 100).toFixed(2)}% + 6px)` };
}

function barGeometryStyle(startRatio: number, widthRatio: number): CSSProperties {
  const safeStart = Math.max(0, Math.min(0.992, startRatio));
  const safeWidth = Math.max(0.008, Math.min(1 - safeStart, widthRatio));
  return {
    left: `${(safeStart * 100).toFixed(2)}%`,
    width: `${(safeWidth * 100).toFixed(2)}%`,
  };
}

function isSlowOrFailedBar(bar: WaterfallSpanBar): boolean {
  if (bar.kind === "llm") return true;
  if (bar.status === "failed" || bar.anomalyKind !== null) return true;
  if (bar.isBottleneck || bar.isCriticalPath) return true;
  return (bar.durationMs ?? 0) >= SLOW_FILTER_MS;
}

export function TrajectoryWaterfall({
  waterfall,
  query,
  language,
  slowOnly = false,
  selectedSpanId,
  selectedTurnId,
  onSelectSpan,
  onSelectTurnAssistant,
}: {
  waterfall: TrajectoryWaterfallModel;
  query: string;
  language: LanguageMode;
  slowOnly?: boolean;
  selectedSpanId: string | null;
  selectedTurnId: string | null;
  onSelectSpan: (turnId: string, spanId: string) => void;
  onSelectTurnAssistant: (turn: WaterfallTurnTrack["turn"]) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visibleTracks = normalizedQuery
    ? waterfall.turns.filter((track) => matchesTrackQuery(track, normalizedQuery))
    : waterfall.turns;

  if (visibleTracks.length === 0) {
    return (
      <div className="trajectory-empty">
        {normalizedQuery
          ? l("Nothing matches in the waterfall.", "时序瀑布图中没有匹配的记录。")
          : l("No turns in this Session.", "当前会话暂无轮次记录。")}
      </div>
    );
  }

  return (
    <div className="trajectory-waterfall" role="list" aria-label={l("Execution waterfall timeline", "执行时序瀑布图")}>
      <div className="trajectory-wf-legend" aria-hidden="true">
        <span data-kind="llm">{l("Model inference (TTFT)", "模型推理 (含 TTFT)")}</span>
        <span data-kind="tool">{l("Tool call / burst", "工具调用 / 聚合批次")}</span>
        <span data-kind="subagent">{l("Parallel / Subagent", "子任务 / 协作")}</span>
        <span data-kind="critical">{l("Critical path", "关键耗时路径")}</span>
        <span data-kind="failed">{l("Failed / Anomaly", "失败 / 异常")}</span>
      </div>

      {visibleTracks.map((track) => (
        <WaterfallTurnCard
          key={track.turn.id}
          track={track}
          language={language}
          slowOnly={slowOnly && !normalizedQuery}
          selectedSpanId={selectedSpanId}
          selectedTurnId={selectedTurnId}
          onSelectSpan={onSelectSpan}
          onSelectTurnAssistant={onSelectTurnAssistant}
        />
      ))}
    </div>
  );
}

function WaterfallTurnCard({
  track,
  language,
  slowOnly,
  selectedSpanId,
  selectedTurnId,
  onSelectSpan,
  onSelectTurnAssistant,
}: {
  track: WaterfallTurnTrack;
  language: LanguageMode;
  slowOnly: boolean;
  selectedSpanId: string | null;
  selectedTurnId: string | null;
  onSelectSpan: (turnId: string, spanId: string) => void;
  onSelectTurnAssistant: (turn: WaterfallTurnTrack["turn"]) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [expandedClusters, setExpandedClusters] = useState<ReadonlySet<string>>(() => new Set());
  const { turn } = track;
  const wallText = durationLabel(track.wallDurationMs);
  const llmText = durationLabel(track.llmInferenceMs);
  const toolText = track.toolBusyMs > 0 ? durationLabel(track.toolBusyMs) : null;
  const savedText = track.parallelSavedMs >= 300 ? durationLabel(track.parallelSavedMs) : null;
  const turnCost = formatApproxCost(turn.estimatedCostUsd, language);
  const turnModels = turn.models ?? [];
  const primaryModel = turnModels[0] ? formatModelDisplayName(turnModels[0]) : null;

  const groupedRows = groupBarsIntoRows(track.bars, track.wallDurationMs, language);
  const shownRows = slowOnly
    ? groupedRows.filter((item) => (
        item.kind === "bar"
          ? isSlowOrFailedBar(item.bar)
          : (item.durationMs ?? 0) >= SLOW_FILTER_MS
      ))
    : groupedRows;

  const toggleCluster = (clusterId: string) => {
    setExpandedClusters((current) => {
      const next = new Set(current);
      if (next.has(clusterId)) next.delete(clusterId);
      else next.add(clusterId);
      return next;
    });
  };

  const renderSingleBarRow = (bar: WaterfallSpanBar, indented = false): ReactElement => {
    const isSelected = bar.spanId !== null
      ? selectedSpanId === bar.spanId
      : (selectedSpanId === null && selectedTurnId === turn.id);
    const durText = durationLabel(bar.durationMs);
    const barTitle = [
      bar.detail ? `${bar.label} · ${bar.detail}` : bar.label,
      durText,
      bar.isBottleneck ? l("Session bottleneck", "全会话最慢瓶颈") : null,
      bar.isCriticalPath ? l("Critical path", "关键耗时路径") : null,
      bar.anomalyKind ? anomalyKindShortLabel(bar.anomalyKind, language) : null,
    ].filter(Boolean).join(" · ");
    const endRatio = Math.min(1, bar.startRatio + Math.max(0.008, bar.widthRatio));

    return (
      <div
        key={bar.id}
        className={`trajectory-wf-row${indented ? " is-child" : ""}`}
        data-selected={isSelected ? "true" : undefined}
      >
        <button
          type="button"
          className="trajectory-wf-name"
          title={barTitle}
          onClick={() => {
            if (bar.spanId) onSelectSpan(turn.id, bar.spanId);
            else onSelectTurnAssistant(turn);
          }}
        >
          {indented ? <span className="trajectory-wf-branch" aria-hidden="true">└</span> : (
            bar.isBottleneck
              ? <Flame size={12} className="trajectory-wf-icon-flame" aria-hidden="true" />
              : bar.status === "failed" || bar.anomalyKind
                ? <AlertTriangle size={12} className="trajectory-wf-icon-danger" aria-hidden="true" />
                : <i className="trajectory-wf-kind-dot" data-kind={bar.kind} aria-hidden="true" />
          )}
          <span className="trajectory-wf-name-main">{bar.label}</span>
          {bar.detail ? <span className="trajectory-wf-name-detail">{bar.detail}</span> : null}
        </button>

        <div className="trajectory-wf-track">
          <i className="trajectory-wf-grid" style={{ left: "25%" } as CSSProperties} aria-hidden="true" />
          <i className="trajectory-wf-grid" style={{ left: "50%" } as CSSProperties} aria-hidden="true" />
          <i className="trajectory-wf-grid" style={{ left: "75%" } as CSSProperties} aria-hidden="true" />
          <button
            type="button"
            className="trajectory-wf-bar"
            data-kind={bar.kind}
            data-status={bar.status}
            data-critical={bar.isCriticalPath ? "true" : undefined}
            data-bottleneck={bar.isBottleneck ? "true" : undefined}
            data-anomaly={bar.anomalyKind ?? undefined}
            aria-label={barTitle}
            aria-current={isSelected ? "true" : undefined}
            title={barTitle}
            style={barGeometryStyle(bar.startRatio, bar.widthRatio)}
            onClick={() => {
              if (bar.spanId) onSelectSpan(turn.id, bar.spanId);
              else onSelectTurnAssistant(turn);
            }}
          >
            {bar.ttftRatio !== null ? (
              <i
                className="trajectory-wf-ttft"
                style={{ left: `${(bar.ttftRatio * 100).toFixed(1)}%` } as CSSProperties}
                aria-hidden="true"
              />
            ) : null}
          </button>
          {durText ? (
            <span className="trajectory-wf-dur-out" style={durationPositionStyle(bar.startRatio, endRatio)}>
              {durText}
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  const midTick = track.wallDurationMs ? durationLabel(Math.round(track.wallDurationMs / 2)) : null;

  return (
    <article
      className="trajectory-wf-turn"
      role="listitem"
      data-turn-id={turn.id}
      data-has-anomaly={track.anomalies.length > 0 ? "true" : undefined}
    >
      <header className="trajectory-wf-head">
        <div className="trajectory-wf-title">
          <strong>{l(`Turn ${turn.turnIndex + 1}`, `第 ${turn.turnIndex + 1} 轮`)}</strong>
          {turn.startedAt ? <span>{formatMessageTime(turn.startedAt, language)}</span> : null}
          {wallText ? <span className="trajectory-wf-wall">{wallText}</span> : null}
          {typeof turn.timeToFirstTokenMs === "number" && turn.timeToFirstTokenMs > 0 ? (
            <span className="trajectory-wf-pill" data-tone="indigo">
              {`TTFT ${turn.timeToFirstTokenMs}ms`}
            </span>
          ) : null}
          {track.maxConcurrency > 1 ? (
            <span className="trajectory-wf-pill" data-tone="emerald" title={l("Concurrent tool execution lanes", "并行工具执行车道数")}>
              <Layers size={11} aria-hidden="true" />
              {l(`${track.maxConcurrency}x parallel`, `${track.maxConcurrency}x 并行`)}
              {savedText ? ` (-${savedText})` : ""}
            </span>
          ) : null}
          {track.anomalies.map((anomaly: SessionAnomaly) => (
            <span
              key={anomaly.id}
              className="trajectory-wf-pill"
              data-tone={anomaly.severity === "critical" ? "danger" : "warning"}
              title={anomaly.detail}
            >
              <AlertTriangle size={11} aria-hidden="true" />
              {anomalyKindShortLabel(anomaly.kind, language)}
            </span>
          ))}
        </div>

        <div className="trajectory-wf-meta">
          {llmText && toolText ? (
            <span className="trajectory-wf-split">
              <Cpu size={11} aria-hidden="true" />
              {l(`Think ${llmText} · Tools ${toolText}`, `推理 ${llmText} · 工具 ${toolText}`)}
            </span>
          ) : null}
          {primaryModel ? <code className="trajectory-turn-model">{primaryModel}</code> : null}
          {turn.totalTokens > 0 ? <span>{`${formatTokenCount(turn.totalTokens)} tok`}</span> : null}
          {turnCost ? <strong className="trajectory-turn-cost">{turnCost}</strong> : null}
        </div>
      </header>

      {turn.userPreview ? (
        <p className="trajectory-wf-prompt">{turn.userPreview}</p>
      ) : null}

      <div className="trajectory-wf-table">
        <div className="trajectory-wf-ruler" aria-hidden="true">
          <span className="trajectory-wf-ruler-name">{l("Step / Burst cluster", "执行步骤 / 聚合批次")}</span>
          <span className="trajectory-wf-ruler-axis">
            <span>+0s</span>
            {midTick ? <span>{`+${midTick}`}</span> : <span />}
            {wallText ? <span>{`+${wallText}`}</span> : <span />}
          </span>
        </div>

        {shownRows.length === 0 ? (
          <div className="trajectory-wf-empty-turn">
            {l("Only fast calls (< 1s) in this turn.", "本轮均为 <1s 的快速调用。")}
          </div>
        ) : shownRows.map((item) => {
          if (item.kind === "bar") return renderSingleBarRow(item.bar);
          const expanded = expandedClusters.has(item.id);
          const durText = durationLabel(item.durationMs);
          return (
            <div key={item.id} className="trajectory-wf-cluster-group">
              <div className="trajectory-wf-row is-cluster" data-expanded={expanded ? "true" : undefined}>
                <button
                  type="button"
                  className="trajectory-wf-name"
                  aria-expanded={expanded}
                  title={item.detail ? `${item.label} · ${item.detail}` : item.label}
                  onClick={() => toggleCluster(item.id)}
                >
                  <ChevronRight size={12} className={`trajectory-wf-chevron motion-chevron${expanded ? " is-open" : ""}`} aria-hidden="true" />
                  <span className="trajectory-wf-name-main">{item.label}</span>
                  {item.detail ? <span className="trajectory-wf-name-detail">{item.detail}</span> : null}
                </button>
                <div className="trajectory-wf-track">
                  <i className="trajectory-wf-grid" style={{ left: "25%" } as CSSProperties} aria-hidden="true" />
                  <i className="trajectory-wf-grid" style={{ left: "50%" } as CSSProperties} aria-hidden="true" />
                  <i className="trajectory-wf-grid" style={{ left: "75%" } as CSSProperties} aria-hidden="true" />
                  <button
                    type="button"
                    className="trajectory-wf-bar is-cluster"
                    data-kind={item.barKind}
                    aria-label={item.label}
                    aria-expanded={expanded}
                    title={l(`Click to expand ${item.bars.length} calls`, `点击展开 ${item.bars.length} 次短调用`)}
                    style={barGeometryStyle(item.startRatio, item.endRatio - item.startRatio)}
                    onClick={() => toggleCluster(item.id)}
                  />
                  {durText ? (
                    <span className="trajectory-wf-dur-out" style={durationPositionStyle(item.startRatio, item.endRatio)}>
                      {durText}
                    </span>
                  ) : null}
                </div>
              </div>
              <Collapsible open={expanded} animate>
                {item.bars.map((child) => renderSingleBarRow(child, true))}
              </Collapsible>
            </div>
          );
        })}
      </div>
    </article>
  );
}
