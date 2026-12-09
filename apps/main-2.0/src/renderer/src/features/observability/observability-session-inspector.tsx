import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { ArrowUpRight, Grid3X3, LayoutGrid } from "lucide-react";
import {
  buildContextTreemapTiles,
  buildSessionContextWaffle,
  type HarnessWaffleLayerId,
} from "../../../../core/harness-observability";
import type { SessionContextComponents } from "../../../../core/session-context-components";
import { analyzeContextAttribution } from "../../../../core/session-observability";
import type {
  ObservabilitySessionRow,
  SessionContextSample,
  SessionTurnDetail,
} from "../../../../core/types";
import type { GatewayRequestRecord } from "../../../../shared/ipc/model-gateway";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "../workbench/workbench-economics";

export interface ObservabilitySessionInspectorProps {
  row: ObservabilitySessionRow;
  language: LanguageMode;
  gatewayRequests?: readonly GatewayRequestRecord[];
  onOpenFullSession: (sessionKey: string) => void;
  loadContext?: (sessionKey: string) => Promise<SessionContextSample[]>;
  loadTrajectory?: (sessionKey: string) => Promise<SessionTurnDetail[]>;
  loadContextComponents?: (sessionKey: string) => Promise<SessionContextComponents | null>;
}

export function obsLayerLabels(language: LanguageMode): Record<HarnessWaffleLayerId, string> {
  return {
    system_prompt: localize(language, "System prompt", "系统提示词"),
    project_instructions: localize(language, "Project rules (CLAUDE.md / AGENTS.md)", "项目规范 (CLAUDE.md / AGENTS.md)"),
    builtin_tools: localize(language, "Built-in tools", "内置工具定义"),
    mcp_tools: localize(language, "MCP tools", "MCP 工具与说明"),
    skills_and_memory: localize(language, "Skills & subagents", "Skills 与子代理"),
    dialogue: localize(language, "Conversation", "对话与推理"),
    tool_outputs: localize(language, "Tool results", "工具执行输出"),
    free_space: localize(language, "Free space", "剩余空闲窗口"),
  };
}

export function ObservabilitySessionInspector({
  row,
  language,
  gatewayRequests = [],
  onOpenFullSession,
  loadContext,
  loadTrajectory,
  loadContextComponents,
}: ObservabilitySessionInspectorProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [samples, setSamples] = useState<SessionContextSample[] | null>(null);
  const [turns, setTurns] = useState<SessionTurnDetail[]>([]);
  const [components, setComponents] = useState<SessionContextComponents | null>(null);
  const [look, setLook] = useState<"map" | "grid">("map");
  const [selectedCallIdx, setSelectedCallIdx] = useState<number | null>(null);
  const [focusedLayer, setFocusedLayer] = useState<HarnessWaffleLayerId | null>(null);

  useEffect(() => {
    let active = true;
    setSamples(null);
    setSelectedCallIdx(null);
    setFocusedLayer(null);

    const ctxFn = loadContext ?? window.sessionSearch?.getSessionContext;
    const trajFn = loadTrajectory ?? window.sessionSearch?.getSessionTrajectory;
    const compFn = loadContextComponents ?? window.sessionSearch?.getSessionContextComponents;

    if (ctxFn) {
      void ctxFn(row.sessionKey)
        .then((res) => { if (active) setSamples(res); })
        .catch(() => { if (active) setSamples([]); });
    } else {
      setSamples([]);
    }
    if (trajFn) {
      void trajFn(row.sessionKey)
        .then((res) => { if (active) setTurns(res); })
        .catch(() => undefined);
    }
    if (compFn) {
      void compFn(row.sessionKey)
        .then((res) => { if (active) setComponents(res); })
        .catch(() => undefined);
    }
    return () => { active = false; };
  }, [loadContext, loadContextComponents, loadTrajectory, row.sessionKey]);

  const effectiveSamples = useMemo(() => {
    if (samples && samples.length > 0) return samples;
    return row.points.map<SessionContextSample>((pt, index) => ({
      turnId: null,
      turnIndex: index,
      occurredAt: new Date(row.lastActivityAt).toISOString(),
      inputTokens: row.cacheHitPercent !== null
        ? Math.round(pt * (1 - row.cacheHitPercent / 100))
        : pt,
      cachedInputTokens: row.cacheHitPercent !== null
        ? Math.round(pt * (row.cacheHitPercent / 100))
        : 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
      model: row.primaryModel,
    }));
  }, [row.cacheHitPercent, row.lastActivityAt, row.points, row.primaryModel, samples]);

  const activeCallIndex = selectedCallIdx !== null && selectedCallIdx < effectiveSamples.length
    ? selectedCallIdx
    : Math.max(0, effectiveSamples.length - 1);

  const slicedSamples = useMemo(
    () => effectiveSamples.slice(0, activeCallIndex + 1),
    [activeCallIndex, effectiveSamples],
  );

  const activeSample = slicedSamples.at(-1) ?? null;
  const slicedTurns = useMemo(() => {
    const maxTurnIdx = activeSample?.turnIndex;
    if (maxTurnIdx === null || maxTurnIdx === undefined) return turns;
    const filtered = turns.filter((t) => t.turnIndex <= maxTurnIdx);
    return filtered.length > 0 ? filtered : turns;
  }, [activeSample?.turnIndex, turns]);

  const attribution = useMemo(
    () => analyzeContextAttribution({
      turns: slicedTurns,
      samples: slicedSamples,
      components,
      gatewayRequests,
      sessionRawId: row.rawId,
      sessionKey: row.sessionKey,
    }),
    [components, gatewayRequests, row.rawId, row.sessionKey, slicedSamples, slicedTurns],
  );

  const waffle = useMemo(
    () => buildSessionContextWaffle({
      samples: slicedSamples,
      attribution,
      components,
      primaryModel: row.primaryModel,
    }),
    [attribution, components, row.primaryModel, slicedSamples],
  );

  const labels = useMemo(() => obsLayerLabels(language), [language]);
  const treemapTiles = useMemo(
    () => buildContextTreemapTiles({
      waffle,
      topOffenders: attribution.topOffenders,
      layerLabels: labels,
    }),
    [attribution.topOffenders, labels, waffle],
  );

  const activePromptTotal = activeSample
    ? activeSample.inputTokens + activeSample.cachedInputTokens + activeSample.cacheCreationInputTokens
    : waffle.usedTokens;
  const activeCached = activeSample?.cachedInputTokens ?? 0;
  const activeCachePct = activePromptTotal > 0 && (activeCached > 0 || row.cacheHitPercent !== null)
    ? Math.round((activeCached / Math.max(1, activePromptTotal)) * 100)
    : row.cacheHitPercent;

  const healthLabel = waffle.headroom.healthTone === "good"
    ? l("Healthy", "水位健康")
    : waffle.headroom.healthTone === "warn"
      ? l("Filling up", "接近高水位")
      : l("Near full", "临近窗口上限");

  return (
    <div className="obs-inspector-card">
      <div className="obs-inspector-head">
        <div className="obs-inspector-title">
          <strong>{l("Context window explorer", "上下文窗口空间透视")}</strong>
          <span className="obs-precision-pill" data-precision={attribution.precision}>
            {attribution.precision === "wire"
              ? l("Wire-exact", "网关报文实测")
              : samples === null
                ? l("Loading details…", "正在加载明细…")
                : l("Counted", "会话实测归因")}
          </span>
          {row.subagentCount > 0 ? (
            <span className="obs-subagent-pill">
              {l(
                `+${row.subagentCount} subagents (${formatTokenCount(row.subagentTotalTokens)}${row.subagentCostUsd > 0 ? ` · ${formatUsd(row.subagentCostUsd)}` : ""})`,
                `协同 ${row.subagentCount} 个子 Agent（${formatTokenCount(row.subagentTotalTokens)}${row.subagentCostUsd > 0 ? ` · ${formatUsd(row.subagentCostUsd)}` : ""}）`,
              )}
            </span>
          ) : null}
        </div>

        <div className="obs-inspector-actions">
          <div className="obs-look-toggle" role="group" aria-label={l("Visualization mode", "空间图样式")}>
            <button
              type="button"
              className={`obs-look-btn${look === "map" ? " is-active" : ""}`}
              aria-pressed={look === "map"}
              onClick={() => setLook("map")}
              title={l("Context treemap", "空间矩形树图")}
            >
              <LayoutGrid size={13} />
              <span>{l("Context map", "矩形树图")}</span>
            </button>
            <button
              type="button"
              className={`obs-look-btn${look === "grid" ? " is-active" : ""}`}
              aria-pressed={look === "grid"}
              onClick={() => setLook("grid")}
              title={l("100-cell block grid", "百格网格图")}
            >
              <Grid3X3 size={13} />
              <span>{l("Block grid", "百格图")}</span>
            </button>
          </div>

          <button
            type="button"
            className="obs-open-modal-btn"
            onClick={() => onOpenFullSession(row.sessionKey)}
          >
            <span>{l("Open trajectory & flamegraph", "查看轨迹与瀑布火焰图")}</span>
            <ArrowUpRight size={13} />
          </button>
        </div>
      </div>

      <div className="obs-inspector-stats">
        <div className="obs-inspector-stat">
          <div className="obs-inspector-stat-k">
            <span>{l("Context used", "当前窗口占用")}</span>
            <em className="obs-health-badge" data-tone={waffle.headroom.healthTone}>
              {healthLabel}
            </em>
          </div>
          <div className="obs-inspector-stat-big">
            <strong>{formatTokenCount(waffle.usedTokens)}</strong>
            <span>{`/ ${formatTokenCount(waffle.windowTokens)} tokens`}</span>
          </div>
          <div className="obs-inspector-stat-sub">
            {waffle.headroom.estimatedCallsRemaining !== null
              ? l(
                  `${waffle.usedPercent}% full · ~${waffle.headroom.estimatedCallsRemaining} calls of headroom (+${formatTokenCount(waffle.headroom.medianGrowthTokens)}/call)`,
                  `已用 ${waffle.usedPercent}% · 按 +${formatTokenCount(waffle.headroom.medianGrowthTokens)}/次 预计还可运行 ~${waffle.headroom.estimatedCallsRemaining} 次调用`,
                )
              : l(
                  `${waffle.usedPercent}% full · ${formatTokenCount(waffle.freeTokens)} free`,
                  `已用 ${waffle.usedPercent}% · 剩余空闲 ${formatTokenCount(waffle.freeTokens)}`,
                )}
          </div>
        </div>

        <div className="obs-inspector-stat">
          <div className="obs-inspector-stat-k">
            <span>{l("Prompt cache", "提示词缓存复用")}</span>
          </div>
          <div className="obs-inspector-stat-big">
            <strong>{activeCachePct !== null ? `${activeCachePct}%` : "—"}</strong>
            <span>{l("hit", "命中")}</span>
          </div>
          <div className="obs-cache-track" aria-hidden="true">
            <i style={{ width: `${Math.max(0, Math.min(100, activeCachePct ?? 0))}%` } as CSSProperties} />
          </div>
          <div className="obs-inspector-stat-sub">
            {activeSample
              ? l(
                  `${formatTokenCount(activeCached)} cached · ${formatTokenCount(Math.max(0, activePromptTotal - activeCached))} new`,
                  `缓存读取 ${formatTokenCount(activeCached)} · 新增输入 ${formatTokenCount(Math.max(0, activePromptTotal - activeCached))}`,
                )
              : l("Measured across session calls", "按会话调用序列统计")}
          </div>
        </div>
      </div>

      {look === "map" ? (
        <div
          className="obs-treemap"
          role="img"
          aria-label={l(
            `Context window treemap: ${formatTokenCount(waffle.usedTokens)} of ${formatTokenCount(waffle.windowTokens)} used`,
            `上下文空间矩形树图：${formatTokenCount(waffle.windowTokens)} 窗口已占用 ${formatTokenCount(waffle.usedTokens)}`,
          )}
          onMouseLeave={() => setFocusedLayer(null)}
        >
          {treemapTiles.map((tile) => {
            const compact = tile.wPct < 13 || tile.hPct < 20;
            const dimmed = focusedLayer !== null && focusedLayer !== tile.layerId;
            return (
              <div
                key={tile.key}
                className={`obs-treemap-tile${tile.isFree ? " is-free" : ""}${compact ? " is-compact" : ""}`}
                data-layer={tile.layerId}
                data-dimmed={dimmed ? "true" : undefined}
                style={{
                  left: `calc(${tile.xPct}% + 1.5px)`,
                  top: `calc(${tile.yPct}% + 1.5px)`,
                  width: `max(0px, calc(${tile.wPct}% - 3px))`,
                  height: `max(0px, calc(${tile.hPct}% - 3px))`,
                } as CSSProperties}
                onMouseEnter={() => setFocusedLayer(tile.layerId)}
                onClick={() => {
                  if (!tile.isFree) onOpenFullSession(row.sessionKey);
                }}
                title={`${tile.label} · ${formatTokenCount(tile.tokens)} (${tile.shareOfWindowPercent}%)`}
              >
                <strong className="obs-tile-label">{tile.label}</strong>
                <span className="obs-tile-val">
                  {`${formatTokenCount(tile.tokens)} · ${tile.shareOfWindowPercent}%`}
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div
          className="obs-waffle-grid"
          role="img"
          aria-label={l("100-cell context block grid", "上下文百格空间图")}
          onMouseLeave={() => setFocusedLayer(null)}
        >
          {waffle.cells.map((layerId, idx) => (
            <i
              key={`obs-cell-${idx}`}
              className="obs-waffle-cell"
              data-layer={layerId}
              data-dimmed={focusedLayer !== null && focusedLayer !== layerId ? "true" : undefined}
              onMouseEnter={() => setFocusedLayer(layerId)}
              title={`${labels[layerId]} (${idx + 1}/100)`}
            />
          ))}
        </div>
      )}

      <div className="obs-legend-row">
        {waffle.segments
          .filter((seg) => seg.tokens > 0 || seg.id === "free_space")
          .map((seg) => (
            <button
              key={seg.id}
              type="button"
              className={`obs-legend-chip${focusedLayer === seg.id ? " is-active" : ""}`}
              onMouseEnter={() => setFocusedLayer(seg.id)}
              onMouseLeave={() => setFocusedLayer(null)}
              onClick={() => setFocusedLayer((cur) => (cur === seg.id ? null : seg.id))}
            >
              <i className="obs-layer-dot" data-layer={seg.id} aria-hidden="true" />
              <span>{labels[seg.id]}</span>
              <strong>{formatTokenCount(seg.tokens)}</strong>
            </button>
          ))}
      </div>

      {effectiveSamples.length > 1 ? (
        <div className="obs-scrubber-row">
          <span className="obs-scrubber-label">
            {l(
              `Request ${activeCallIndex + 1} of ${effectiveSamples.length}`,
              `回放进度：第 ${activeCallIndex + 1} / ${effectiveSamples.length} 次调用`,
            )}
          </span>
          <input
            type="range"
            min={0}
            max={effectiveSamples.length - 1}
            value={activeCallIndex}
            aria-label={l("Scrub session requests", "拖动回放每次调用的上下文填充变化")}
            className="obs-scrubber-slider"
            onChange={(ev) => setSelectedCallIdx(Number(ev.target.value))}
          />
          <span className="obs-scrubber-meta">
            {row.primaryModel ? <code>{row.primaryModel}</code> : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}
