import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactElement } from "react";
import { ArrowRight, Check, Copy } from "lucide-react";
import type {
  HarnessCompactionTune,
  HarnessDiagnosticTag,
  HarnessObservabilityCard,
  HarnessScorePart,
  SessionSourceFilter,
} from "../../../../core/types";
import { formatCompactNumber, formatTokenCount } from "../../format-count";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";
import { AgentIcon } from "../sessions/agent-icon";
import { formatUsd } from "./workbench-economics";

export interface HarnessObservabilityPanelProps {
  cards: readonly HarnessObservabilityCard[];
  loading: boolean;
  language: LanguageMode;
  headerAction: ReactElement;
  onFilterSessionsBySource?: (source: SessionSourceFilter) => void;
  onShowSessions: (query: string) => void;
}

function harnessToSourceFilter(card: HarnessObservabilityCard): SessionSourceFilter {
  if (card.harnessId === "claude-code") return "claude";
  if (card.harnessId === "codex") return "codex";
  if (card.harnessId === "stepcode") return "stepcode";
  return card.iconSource;
}

function resolveScoreTone(score: number): "emerald" | "amber" | "danger" {
  if (score >= 78) return "emerald";
  if (score >= 58) return "amber";
  return "danger";
}

function subScoreLabel(key: HarnessScorePart["key"], language: LanguageMode): string {
  switch (key) {
    case "cache":
      return localize(language, "Cache", "缓存复用");
    case "lean":
      return localize(language, "Lean Start", "冷启动精简");
    case "pace":
      return localize(language, "Growth Pace", "膨胀克制");
    case "reliable":
      return localize(language, "Reliability", "执行可靠度");
  }
}

function formatDiagnosticTag(tag: HarnessDiagnosticTag, language: LanguageMode): string {
  switch (tag.key) {
    case "cache-friendly":
      return localize(language, `Cache ${tag.value ?? 0}%`, `缓存高复用 ${tag.value ?? 0}%`);
    case "cache-misses":
      return localize(language, `Low cache ${tag.value ?? 0}%`, `缓存命中偏低 ${tag.value ?? 0}%`);
    case "lean-start":
      return localize(
        language,
        `Lean baseline ${formatTokenCount(tag.value ?? 0)}`,
        `冷启动极简 ${formatTokenCount(tag.value ?? 0)}`,
      );
    case "heavy-baseline":
      return localize(
        language,
        `Heavy baseline ${formatTokenCount(tag.value ?? 0)}`,
        `冷启动底座偏重 ${formatTokenCount(tag.value ?? 0)}`,
      );
    case "fast-bloat":
      return localize(
        language,
        `Fast growth +${formatTokenCount(tag.value ?? 0)}/call`,
        `单步膨胀偏快 +${formatTokenCount(tag.value ?? 0)}`,
      );
    case "pause-5m-window":
      return localize(
        language,
        `${tag.value ?? 0}% pauses in 5m–1h`,
        `5m–1h 思考易丢缓存 (${tag.value ?? 0}%)`,
      );
    case "frequent-compact":
      return localize(
        language,
        `${tag.value ?? 0} compactions`,
        `触发 ${tag.value ?? 0} 次自动压缩`,
      );
  }
}

function CompactionSparkline({ tune }: { tune: HarnessCompactionTune }): ReactElement | null {
  if (tune.curve.length < 2) return null;
  const width = 104;
  const height = 26;
  const padX = 5;
  const padY = 4;
  const minT = tune.curve[0]!.thresholdTokens;
  const maxT = tune.curve.at(-1)!.thresholdTokens;
  const spanT = Math.max(1, maxT - minT);
  const costs = tune.curve.map((pt) => pt.estimatedCostUsd);
  const minC = Math.min(...costs);
  const maxC = Math.max(...costs);
  const spanC = Math.max(0.0001, maxC - minC);

  const toPoint = (thresholdTokens: number, costUsd: number) => {
    const x = padX + ((thresholdTokens - minT) / spanT) * (width - padX * 2);
    const y = height - padY - ((costUsd - minC) / spanC) * (height - padY * 2);
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  };

  const polyline = tune.curve
    .map((pt) => {
      const p = toPoint(pt.thresholdTokens, pt.estimatedCostUsd);
      return `${p.x},${p.y}`;
    })
    .join(" ");

  const bestPt = tune.curve.find((pt) => pt.thresholdTokens === tune.recommendedThresholdTokens) ?? tune.curve[0]!;
  const curPt = tune.curve.find((pt) => pt.thresholdTokens === tune.currentThresholdTokens) ?? tune.curve.at(-1)!;
  const bestCoord = toPoint(bestPt.thresholdTokens, bestPt.estimatedCostUsd);
  const curCoord = toPoint(curPt.thresholdTokens, curPt.estimatedCostUsd);

  return (
    <svg
      className="workbench-harness-sparkline"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
    >
      <polyline points={polyline} fill="none" className="workbench-harness-spark-path" />
      {curPt.thresholdTokens !== bestPt.thresholdTokens ? (
        <circle cx={curCoord.x} cy={curCoord.y} r="2.3" className="workbench-harness-spark-cur" />
      ) : null}
      <circle cx={bestCoord.x} cy={bestCoord.y} r="3" className="workbench-harness-spark-best" />
    </svg>
  );
}

export function HarnessObservabilityPanel({
  cards,
  loading,
  language,
  headerAction,
  onFilterSessionsBySource,
  onShowSessions,
}: HarnessObservabilityPanelProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [selectedHarnessId, setSelectedHarnessId] = useState<string | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeCard = useMemo(() => {
    if (cards.length === 0) return null;
    if (selectedHarnessId) {
      const match = cards.find((item) => item.harnessId === selectedHarnessId);
      if (match) return match;
    }
    return cards[0]!;
  }, [cards, selectedHarnessId]);

  const weightedScore = useMemo(() => {
    if (cards.length === 0) return null;
    let weightedSum = 0;
    let totalCalls = 0;
    for (const card of cards) {
      const weight = Math.max(1, card.callCount);
      weightedSum += card.score * weight;
      totalCalls += weight;
    }
    return totalCalls > 0 ? Math.round(weightedSum / totalCalls) : cards[0]!.score;
  }, [cards]);

  const handleCopySnippet = (snippet: string) => {
    void navigator.clipboard?.writeText(snippet);
    setCopiedSnippet(snippet);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedSnippet(null);
    }, 1_800);
  };

  const handleOpenHarnessSessions = (card: HarnessObservabilityCard) => {
    if (onFilterSessionsBySource) {
      onFilterSessionsBySource(harnessToSourceFilter(card));
      return;
    }
    onShowSessions(card.topModels[0] ?? card.label);
  };

  return (
    <section
      className="workbench-surface-card workbench-model-spend workbench-harness-panel"
      aria-label={l("Harness observability", "Harness 架构观测")}
    >
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Harness observability", "Harness 架构观测")}</strong>
          {weightedScore !== null ? (
            <span
              className={`workbench-pill is-compact ${
                weightedScore >= 78 ? "is-emerald" : "is-amber"
              }`}
            >
              {l(`Score ${weightedScore}/100`, `健康分 ${weightedScore}`)}
            </span>
          ) : null}
        </div>
        <div className="workbench-panel-actions">{headerAction}</div>
      </header>

      {activeCard ? (
        <div className="workbench-harness-body">
          <div className="workbench-harness-selector-row">
            <div
              className="workbench-harness-tabs"
              role="tablist"
              aria-label={l("Active coding harnesses", "活跃编码 Harness")}
            >
              {cards.map((card) => {
                const selected = card.harnessId === activeCard.harnessId;
                const tone = resolveScoreTone(card.score);
                return (
                  <button
                    key={card.harnessId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`workbench-harness-tab${selected ? " is-active" : ""}`}
                    onClick={() => setSelectedHarnessId(card.harnessId)}
                  >
                    <AgentIcon source={card.iconSource} size={13} />
                    <span>{card.label}</span>
                    <em className="workbench-harness-tab-score" data-health={tone}>
                      {card.score}
                    </em>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              className="workbench-harness-filter-btn"
              onClick={() => handleOpenHarnessSessions(activeCard)}
              title={l(
                `View ${activeCard.label} sessions`,
                `筛选 ${activeCard.label} 会话`,
              )}
            >
              <span>{l("Sessions", "查看会话")}</span>
              <ArrowRight size={12} />
            </button>
          </div>

          <div className="workbench-harness-scorecard">
            <div className="workbench-harness-hero">
              <div
                className="workbench-harness-ring"
                data-health={resolveScoreTone(activeCard.score)}
              >
                <strong>{activeCard.score}</strong>
                <span>/100</span>
              </div>
              <div className="workbench-harness-hero-meta">
                <div className="workbench-harness-hero-title">
                  <span>{activeCard.label}</span>
                  <small>
                    {l(
                      `${activeCard.sessionCount} sess · ${formatCompactNumber(activeCard.callCount)} calls`,
                      `${activeCard.sessionCount} 会话 · ${formatCompactNumber(activeCard.callCount)} 次调用`,
                    )}
                  </small>
                </div>
                <span className="workbench-harness-models">
                  {activeCard.topModels.length > 0
                    ? activeCard.topModels.join(" · ")
                    : l(
                        `Window ${formatTokenCount(activeCard.windowTokens)}`,
                        `上下文窗口 ${formatTokenCount(activeCard.windowTokens)}`,
                      )}
                </span>
              </div>
            </div>

            <div className="workbench-harness-subscores">
              {activeCard.subScores.map((part) => {
                const pct = Math.round((part.points / Math.max(1, part.maxPoints)) * 100);
                const partTone = pct >= 75 ? "emerald" : pct >= 50 ? "amber" : "danger";
                return (
                  <div key={part.key} className="workbench-harness-subscore">
                    <div className="workbench-harness-subscore-top">
                      <span>{subScoreLabel(part.key, language)}</span>
                      <strong>{`${part.points}/${part.maxPoints}`}</strong>
                    </div>
                    <span className="workbench-model-share-track" aria-hidden="true">
                      <i
                        className="workbench-health-fill"
                        data-health={partTone}
                        style={{ width: `${Math.max(5, pct)}%` } as CSSProperties}
                      />
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="workbench-harness-metrics">
            <div className="workbench-harness-metric">
              <span>{l("Turn-1 Baseline", "冷启动底座税")}</span>
              <strong>{formatTokenCount(activeCard.baselineTokens)}</strong>
              <small>
                {l(
                  `${Math.round((activeCard.baselineTokens / Math.max(1, activeCard.windowTokens)) * 100)}% of ${formatTokenCount(activeCard.windowTokens)}`,
                  `占 ${formatTokenCount(activeCard.windowTokens)} 窗口 ${Math.round((activeCard.baselineTokens / Math.max(1, activeCard.windowTokens)) * 100)}%`,
                )}
              </small>
            </div>

            <div className="workbench-harness-metric">
              <span>{l("Growth / Call", "单步膨胀增速")}</span>
              <strong>
                {activeCard.medianGrowthTokens > 0
                  ? `+${formatTokenCount(activeCard.medianGrowthTokens)}`
                  : "—"}
              </strong>
              <small>
                {l(
                  `P50 ${formatTokenCount(activeCard.medianPromptTokens)} · P90 ${formatTokenCount(activeCard.p90PromptTokens)}`,
                  `中位 ${formatTokenCount(activeCard.medianPromptTokens)} · P90 ${formatTokenCount(activeCard.p90PromptTokens)}`,
                )}
              </small>
            </div>

            <div className="workbench-harness-metric">
              <span>{l("Peak & Compacts", "峰值水位与压缩")}</span>
              <strong>{`${activeCard.peakFillPercent}%`}</strong>
              <small>
                {l(
                  `Peak ${formatTokenCount(activeCard.peakPromptTokens)} · ${activeCard.compactionCount} compacts`,
                  `峰值 ${formatTokenCount(activeCard.peakPromptTokens)} · 压缩 ${activeCard.compactionCount} 次`,
                )}
              </small>
            </div>

            <div className="workbench-harness-metric">
              <span>
                {activeCard.pauseProfile
                  ? l("Pause Cadence", "思考停顿分布")
                  : l("Cache & Clean", "缓存与无错率")}
              </span>
              <strong>
                {activeCard.cacheHitPercent !== null
                  ? l(`Cache ${activeCard.cacheHitPercent}%`, `缓存 ${activeCard.cacheHitPercent}%`)
                  : activeCard.cleanTurnPercent !== null
                    ? `${activeCard.cleanTurnPercent}%`
                    : "—"}
              </strong>
              <small>
                {activeCard.pauseProfile
                  ? `<5m ${activeCard.pauseProfile.quickUnder5mPercent}% · 5m-1h ${activeCard.pauseProfile.pause5mTo1hPercent}%`
                  : activeCard.cleanTurnPercent !== null
                    ? l(`Clean turns ${activeCard.cleanTurnPercent}%`, `一次无错率 ${activeCard.cleanTurnPercent}%`)
                    : l("No multi-turn gaps", "单轮短对话")}
              </small>
            </div>
          </div>

          {activeCard.tags.length > 0 || activeCard.compactionTune || activeCard.cacheTtlTune ? (
            <div className="workbench-harness-diagnostics">
              {activeCard.tags.length > 0 ? (
                <div className="workbench-harness-tags">
                  {activeCard.tags.map((tag) => (
                    <span
                      key={tag.key}
                      className="workbench-harness-tag"
                      data-tone={tag.tone}
                    >
                      {formatDiagnosticTag(tag, language)}
                    </span>
                  ))}
                </div>
              ) : null}

              {activeCard.compactionTune ? (
                <div className="workbench-harness-tune-row">
                  <div className="workbench-harness-tune-copy">
                    <strong>
                      {activeCard.compactionTune.estimatedSavingsPercent >= 3
                        ? l(
                            `Replay tune: auto-compact at ${formatTokenCount(activeCard.compactionTune.recommendedThresholdTokens)} (was ${formatTokenCount(activeCard.compactionTune.currentThresholdTokens)}) saves ~${activeCard.compactionTune.estimatedSavingsPercent}% (${formatUsd(activeCard.compactionTune.estimatedSavingsUsd)})`,
                            `历史回放建议：自动压缩水位 ${formatTokenCount(activeCard.compactionTune.currentThresholdTokens)} → ${formatTokenCount(activeCard.compactionTune.recommendedThresholdTokens)} 可省 ~${activeCard.compactionTune.estimatedSavingsPercent}% (${formatUsd(activeCard.compactionTune.estimatedSavingsUsd)})`,
                          )
                        : l(
                            `Replay verified: current auto-compact threshold (${formatTokenCount(activeCard.compactionTune.currentThresholdTokens)}) is already cost-optimal`,
                            `历史回放验证：当前自动压缩水位 (${formatTokenCount(activeCard.compactionTune.currentThresholdTokens)}) 已处成本最优区间`,
                          )}
                    </strong>
                    {activeCard.compactionTune.configSnippet ? (
                      <button
                        type="button"
                        className="workbench-harness-snippet"
                        onClick={() => handleCopySnippet(activeCard.compactionTune!.configSnippet!)}
                        title={l("Copy tuning config", "复制调优配置")}
                      >
                        <code>{activeCard.compactionTune.configSnippet}</code>
                        {copiedSnippet === activeCard.compactionTune.configSnippet ? (
                          <Check size={11} />
                        ) : (
                          <Copy size={11} />
                        )}
                      </button>
                    ) : null}
                  </div>
                  <CompactionSparkline tune={activeCard.compactionTune} />
                </div>
              ) : null}

              {activeCard.cacheTtlTune ? (
                <div className="workbench-harness-ttl-row">
                  <span>
                    {activeCard.cacheTtlTune.recommendedTtl === "1h"
                      ? l(
                          `Cache TTL replay: 1h extended cache saves ${formatUsd(activeCard.cacheTtlTune.estimatedSavingsUsd)} over 5m (${formatUsd(activeCard.cacheTtlTune.cost5mUsd)} → ${formatUsd(activeCard.cacheTtlTune.cost1hUsd)})`,
                          `缓存 TTL 回放：启用 1h 长效缓存比默认 5m 预计省 ${formatUsd(activeCard.cacheTtlTune.estimatedSavingsUsd)} (${formatUsd(activeCard.cacheTtlTune.cost5mUsd)} → ${formatUsd(activeCard.cacheTtlTune.cost1hUsd)})`,
                        )
                      : l(
                          `Cache TTL replay: default 5m cache is ${formatUsd(activeCard.cacheTtlTune.estimatedSavingsUsd)} cheaper than 1h writes (${formatUsd(activeCard.cacheTtlTune.cost5mUsd)} vs ${formatUsd(activeCard.cacheTtlTune.cost1hUsd)})`,
                          `缓存 TTL 回放：保持默认 5m 缓存比 1h 写入更省 ${formatUsd(activeCard.cacheTtlTune.estimatedSavingsUsd)} (5m ${formatUsd(activeCard.cacheTtlTune.cost5mUsd)} vs 1h ${formatUsd(activeCard.cacheTtlTune.cost1hUsd)})`,
                        )}
                  </span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="workbench-pool-empty">
          <span>
            {loading
              ? l("Evaluating Harness baselines & replay curves…", "正在评估各 Harness 冷启动底座与历史回放曲线…")
              : l(
                  "No Harness prompt telemetry recorded in this period yet.",
                  "当前统计周期暂无 Harness 上下文调用样本，可切换时间范围查看。",
                )}
          </span>
        </div>
      )}
    </section>
  );
}
