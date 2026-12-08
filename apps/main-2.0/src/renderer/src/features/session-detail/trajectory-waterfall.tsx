import type { CSSProperties, ReactElement } from "react";
import { AlertTriangle, Cpu, Flame, Layers } from "lucide-react";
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

const LANE_ROW_PX = 24;
const TRACK_PAD_PX = 8;

export function anomalyKindShortLabel(kind: SessionAnomalyKind, language: LanguageMode): string {
  if (kind === "doom_loop") return localize(language, "Doom loop", "死循环试错");
  if (kind === "error_storm") return localize(language, "Error storm", "连续报错");
  return localize(language, "Context bloat", "上下文污染");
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

export function TrajectoryWaterfall({
  waterfall,
  query,
  language,
  selectedSpanId,
  selectedTurnId,
  onSelectSpan,
  onSelectTurnAssistant,
}: {
  waterfall: TrajectoryWaterfallModel;
  query: string;
  language: LanguageMode;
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
          ? l("Nothing matches in the flamegraph.", "火焰图中没有匹配的记录。")
          : l("No turns in this Session.", "当前会话暂无轮次记录。")}
      </div>
    );
  }

  return (
    <div className="trajectory-waterfall" role="list" aria-label={l("Execution waterfall flamegraph", "执行瀑布火焰图")}>
      <div className="trajectory-wf-legend" aria-hidden="true">
        <span data-kind="llm">{l("Model inference (TTFT)", "模型推理 (含 TTFT)")}</span>
        <span data-kind="tool">{l("Tool execution", "工具调用")}</span>
        <span data-kind="subagent">{l("Parallel / Subagent", "子任务 / 协作")}</span>
        <span data-kind="critical">{l("Critical path", "关键耗时路径")}</span>
        <span data-kind="failed">{l("Failed / Anomaly", "失败 / 异常")}</span>
      </div>

      {visibleTracks.map((track) => (
        <WaterfallTurnCard
          key={track.turn.id}
          track={track}
          language={language}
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
  selectedSpanId,
  selectedTurnId,
  onSelectSpan,
  onSelectTurnAssistant,
}: {
  track: WaterfallTurnTrack;
  language: LanguageMode;
  selectedSpanId: string | null;
  selectedTurnId: string | null;
  onSelectSpan: (turnId: string, spanId: string) => void;
  onSelectTurnAssistant: (turn: WaterfallTurnTrack["turn"]) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { turn } = track;
  const wallText = durationLabel(track.wallDurationMs);
  const llmText = durationLabel(track.llmInferenceMs);
  const toolText = track.toolBusyMs > 0 ? durationLabel(track.toolBusyMs) : null;
  const savedText = track.parallelSavedMs >= 300 ? durationLabel(track.parallelSavedMs) : null;
  const turnCost = formatApproxCost(turn.estimatedCostUsd, language);
  const turnModels = turn.models ?? [];
  const primaryModel = turnModels[0] ? formatModelDisplayName(turnModels[0]) : null;
  const canvasHeight = Math.max(1, track.laneCount) * LANE_ROW_PX + TRACK_PAD_PX;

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

      <div
        className="trajectory-wf-stage"
        style={{ height: `${canvasHeight}px` } as CSSProperties}
      >
        <i className="trajectory-wf-grid" style={{ left: "25%" } as CSSProperties} aria-hidden="true" />
        <i className="trajectory-wf-grid" style={{ left: "50%" } as CSSProperties} aria-hidden="true" />
        <i className="trajectory-wf-grid" style={{ left: "75%" } as CSSProperties} aria-hidden="true" />

        {track.bars.map((bar: WaterfallSpanBar) => {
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

          return (
            <button
              key={bar.id}
              type="button"
              className="trajectory-wf-bar"
              data-kind={bar.kind}
              data-status={bar.status}
              data-critical={bar.isCriticalPath ? "true" : undefined}
              data-bottleneck={bar.isBottleneck ? "true" : undefined}
              data-anomaly={bar.anomalyKind ?? undefined}
              aria-current={isSelected ? "true" : undefined}
              title={barTitle}
              style={{
                left: `${(bar.startRatio * 100).toFixed(2)}%`,
                width: `${Math.max(2.2, bar.widthRatio * 100).toFixed(2)}%`,
                top: `${TRACK_PAD_PX / 2 + bar.lane * LANE_ROW_PX}px`,
              } as CSSProperties}
              onClick={() => {
                if (bar.spanId) {
                  onSelectSpan(turn.id, bar.spanId);
                } else {
                  onSelectTurnAssistant(turn);
                }
              }}
            >
              {bar.ttftRatio !== null ? (
                <i
                  className="trajectory-wf-ttft"
                  style={{ left: `${(bar.ttftRatio * 100).toFixed(1)}%` } as CSSProperties}
                  aria-hidden="true"
                />
              ) : null}
              {bar.isBottleneck ? <Flame size={11} className="trajectory-wf-flame" aria-hidden="true" /> : null}
              <span className="trajectory-wf-bar-label">
                {bar.label}
                {bar.detail ? <em>{` ${bar.detail}`}</em> : null}
              </span>
              {durText ? <span className="trajectory-wf-bar-dur">{durText}</span> : null}
            </button>
          );
        })}
      </div>
    </article>
  );
}
