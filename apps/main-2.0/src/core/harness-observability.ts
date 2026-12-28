import { canonicalModelName, estimateTokenCostBreakdown, lookupModelPrice } from "./model-pricing";
import type { SessionContextComponents } from "./session-context-components";
import type { ContextTopOffender, SessionContextAttribution } from "./session-observability";
import type {
  SessionContextSample,
  HarnessObservabilityCard,
  HarnessScorePart,
  HarnessDiagnosticTag,
  HarnessCompactionTune,
  HarnessCacheTtlTune,
  SessionSource,
  ModelCallChange,
  ObservabilityCacheBreak,
} from "./types";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const FIVE_MINUTES_MS = 5 * 60 * 1_000;
const ONE_HOUR_MS = 60 * 60 * 1_000;
const COMPACTION_DROP_RATIO = 0.6;
const COMPACTION_MIN_FROM_TOKENS = 20_000;

export interface HarnessFamilyInfo {
  id: string;
  label: string;
  iconSource: SessionSource;
}

export function normalizeHarnessFamily(source: SessionSource): HarnessFamilyInfo {
  switch (source) {
    case "claude-cli":
    case "claude-app":
    case "tclaude-cli":
      return { id: "claude-code", label: "Claude Code", iconSource: "claude-cli" };
    case "codex-cli":
    case "codex-app":
    case "tcodex-cli":
      return { id: "codex", label: "Codex", iconSource: "codex-cli" };
    case "deepseek-cli":
      return { id: "deepseek-harness", label: "DeepSeek Harness", iconSource: "deepseek-cli" };
    case "antigravity":
    case "antigravity-cli":
      return { id: "antigravity", label: "Antigravity", iconSource: "antigravity" };
    case "cursor-agent":
      return { id: "cursor", label: "Cursor", iconSource: "cursor-agent" };
    case "opencode-cli":
      return { id: "opencode", label: "OpenCode", iconSource: "opencode-cli" };
    case "pi-cli":
      return { id: "pi", label: "Pi", iconSource: "pi-cli" };
    case "pi-desktop":
      return { id: "pi-desktop", label: "PI-Desktop", iconSource: "pi-desktop" };
    case "omp-cli":
      return { id: "omp", label: "Oh My Pi", iconSource: "omp-cli" };
    case "gemini-cli":
      return { id: "gemini-cli", label: "Gemini CLI", iconSource: "gemini-cli" };
    case "kimi-cli":
      return { id: "kimi-code", label: "Kimi Code", iconSource: "kimi-cli" };
    case "qwen-code":
      return { id: "qwen-code", label: "Qwen Code", iconSource: "qwen-code" };
    case "zcode-cli":
      return { id: "zcode", label: "ZCode", iconSource: "zcode-cli" };
    case "trae":
      return { id: "trae", label: "Trae", iconSource: "trae" };
    case "qoder":
    case "qoder-ide":
      return { id: "qoder", label: "Qoder", iconSource: "qoder" };
    case "codebuddy-cli":
    case "workbuddy-cli":
    case "codewiz-cli":
      return { id: "codebuddy", label: "CodeBuddy", iconSource: "codebuddy-cli" };
    case "openclaw":
      return { id: "openclaw", label: "OpenClaw", iconSource: "openclaw" };
    case "hermes":
      return { id: "hermes", label: "Hermes", iconSource: "hermes" };
  }
}

/**
 * Resolves the nominal prompt context window (in tokens) for a model identifier.
 */
export function lookupModelContextWindow(rawModel: string | null | undefined): number {
  if (!rawModel) return DEFAULT_CONTEXT_WINDOW;
  const lower = rawModel.trim().toLowerCase();
  if (!lower) return DEFAULT_CONTEXT_WINDOW;
  if (/(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/u.test(lower)) return 1_000_000;
  const canonical = (canonicalModelName(lower) ?? lower).toLowerCase();
  if (canonical.includes("gemini")) return 1_000_000;
  if (canonical.includes("gpt-5") || canonical.includes("codex")) return 272_000;
  if (canonical.startsWith("gpt-4.1")) return 1_000_000;
  if (canonical.startsWith("deepseek")) return 128_000;
  if (canonical.startsWith("kimi") || canonical.includes("moonshot")) return 256_000;
  if (canonical.startsWith("claude")) return 200_000;
  return DEFAULT_CONTEXT_WINDOW;
}

export interface RawHarnessCallRecord {
  reportedWindow?: number | null;
  source: SessionSource;
  sessionKey: string;
  occurredAtMs: number;
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  isSubagent: boolean;
  /** Set for calls of a subagent whose record is part of this session. */
  conversationId?: string | null;
  contextChange?: ModelCallChange | null;
}

export interface RawHarnessTurnHealthRecord {
  source: SessionSource;
  evaluatedTurns: number;
  failedOrErroredTurns: number;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function medianInt(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)]!);
}

function quantileInt(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
  return Math.round(sorted[idx]!);
}

function roundUpStep(value: number, step: number): number {
  if (step <= 0) return value;
  return Math.ceil(value / step) * step;
}

function roundNearestStep(value: number, step: number): number {
  if (step <= 0) return value;
  return Math.round(value / step) * step;
}

type PromptPeak = Pick<StreamCall, "prompt" | "reportedWindow">;

function isReportedWindow(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// A paginated session can start with a cumulative usage event larger than
// the actual window. Keep the reported capacity and cap the fill percentage.
function peakWindow(peak: PromptPeak | null, model: string | null): number {
  if (isReportedWindow(peak?.reportedWindow)) return peak.reportedWindow;
  return Math.max(lookupModelContextWindow(model), roundUpStep(peak?.prompt ?? 0, 50_000));
}

interface StreamCall {
  reportedWindow?: number | null;
  occurredAtMs: number;
  prompt: number;
  cached: number;
  wrote: number;
  output: number;
  model: string | null;
}

/**
 * Filters out isolated side/helper calls (such as Haiku title generation or auto-mode classifiers)
 * that emit a tiny prompt inside a large conversation and immediately rebound on the next call,
 * preventing false compaction counts and skewed baseline medians.
 */
function filterMainConversationCalls<T extends StreamCall>(calls: readonly T[]): T[] {
  if (calls.length < 3) return [...calls];
  const maxPrompt = calls.reduce((m, c) => Math.max(m, c.prompt), 0);
  if (maxPrompt < 15_000) return [...calls];
  const filtered: T[] = [];
  for (let i = 0; i < calls.length; i += 1) {
    const curr = calls[i]!;
    const prev = filtered.at(-1);
    const next = calls[i + 1];
    if (
      prev
      && next
      && prev.prompt >= 20_000
      && curr.prompt < Math.min(6_000, prev.prompt * 0.25)
      && next.prompt >= prev.prompt * 0.85
    ) {
      continue;
    }
    filtered.push(curr);
  }
  return filtered;
}

function resolveEffectiveRates(model: string | null): {
  inputPerM: number;
  cacheReadPerM: number;
  cacheWrite5mPerM: number;
  cacheWrite1hPerM: number;
  outputPerM: number;
  isAnthropicStyleCache: boolean;
} {
  const rate = lookupModelPrice(model);
  const lower = (model ?? "").toLowerCase();
  const isAnthropic = lower.includes("claude");
  if (rate) {
    const input = rate.input;
    const cacheRead = rate.cacheRead ?? input * 0.1;
    const cacheWrite5m = rate.cacheWrite ?? (isAnthropic ? input * 1.25 : input);
    const cacheWrite1h = isAnthropic ? input * 2.0 : cacheWrite5m;
    return {
      inputPerM: input,
      cacheReadPerM: cacheRead,
      cacheWrite5mPerM: cacheWrite5m,
      cacheWrite1hPerM: cacheWrite1h,
      outputPerM: rate.output,
      isAnthropicStyleCache: isAnthropic,
    };
  }
  return {
    inputPerM: isAnthropic ? 3.0 : 2.5,
    cacheReadPerM: isAnthropic ? 0.3 : 0.25,
    cacheWrite5mPerM: isAnthropic ? 3.75 : 2.5,
    cacheWrite1hPerM: isAnthropic ? 6.0 : 2.5,
    outputPerM: isAnthropic ? 15.0 : 10.0,
    isAnthropicStyleCache: isAnthropic,
  };
}

function simulateCompactionWindow(
  streams: ReadonlyArray<readonly StreamCall[]>,
  harnessId: string,
  primaryModel: string | null,
  windowTokens: number,
  baselineTokens: number,
  medianGrowthTokens: number,
  observedCompactionPeaks: readonly number[],
  observedPostCompactions: readonly number[],
): HarnessCompactionTune | null {
  const totalCalls = streams.reduce((sum, s) => sum + s.length, 0);
  const maxObservedPeak = streams.reduce(
    (max, s) => s.reduce((m, c) => Math.max(m, c.prompt), max),
    0,
  );
  // Need meaningful multi-turn depth before recommending an auto-compaction knob.
  if (totalCalls < 10 || maxObservedPeak < 45_000) return null;

  const rates = resolveEffectiveRates(primaryModel);
  const reserveTokens = harnessId === "claude-code" ? Math.round(windowTokens * 0.15) : Math.round(windowTokens * 0.08);
  const stepTokens = windowTokens >= 400_000 ? 40_000 : 20_000;
  const afterTokens = observedPostCompactions.length > 0
    ? medianInt(observedPostCompactions)
    : Math.min(Math.round(windowTokens * 0.35), baselineTokens + 10_000);
  const reworkTokens = 8_000;
  const summaryOutputTokens = 2_200;

  const currentThreshold = observedCompactionPeaks.length >= 2
    ? Math.min(windowTokens, roundNearestStep(medianInt(observedCompactionPeaks) + reserveTokens, stepTokens))
    : windowTokens;

  const floorThreshold = Math.max(
    60_000,
    roundUpStep(afterTokens + Math.max(Math.round(afterTokens * 0.5), 10 * Math.max(1_000, medianGrowthTokens)) + reserveTokens, stepTokens),
  );
  if (floorThreshold >= windowTokens) return null;

  // Extract positive step deltas per stream so we replay identical work under each threshold.
  const replayRun = (thresholdSetting: number): { costUsd: number; compactions: number } => {
    const triggerAt = Math.max(afterTokens + 4_000, thresholdSetting - reserveTokens);
    let totalCostUsd = 0;
    let compactions = 0;

    for (const stream of streams) {
      if (stream.length === 0) continue;
      let ctx = stream[0]!.prompt;
      totalCostUsd +=
        (ctx * rates.cacheWrite5mPerM + stream[0]!.output * rates.outputPerM) / 1_000_000;

      for (let i = 1; i < stream.length; i += 1) {
        const prev = stream[i - 1]!;
        const curr = stream[i]!;
        const rawDelta = curr.prompt - prev.prompt;
        const stepDelta = rawDelta > 0
          ? rawDelta
          : (prev.prompt >= COMPACTION_MIN_FROM_TOKENS && curr.prompt < prev.prompt * COMPACTION_DROP_RATIO
              ? Math.max(1_200, medianGrowthTokens)
              : Math.max(400, Math.round(medianGrowthTokens * 0.5)));

        if (ctx + stepDelta > triggerAt && ctx > afterTokens) {
          // Compaction summarization turn + fresh post-compaction prefix write.
          totalCostUsd +=
            (ctx * rates.cacheReadPerM
              + summaryOutputTokens * rates.outputPerM
              + (afterTokens + reworkTokens) * rates.cacheWrite5mPerM)
            / 1_000_000;
          ctx = afterTokens + reworkTokens;
          compactions += 1;
        }

        const gapMs = curr.occurredAtMs - prev.occurredAtMs;
        const cacheExpired = rates.isAnthropicStyleCache && gapMs >= FIVE_MINUTES_MS;
        if (cacheExpired) {
          totalCostUsd +=
            ((ctx + stepDelta) * rates.cacheWrite5mPerM + curr.output * rates.outputPerM) / 1_000_000;
        } else {
          totalCostUsd +=
            (ctx * rates.cacheReadPerM + stepDelta * rates.cacheWrite5mPerM + curr.output * rates.outputPerM)
            / 1_000_000;
        }
        ctx += stepDelta;
      }
    }

    return {
      costUsd: Math.round(totalCostUsd * 10_000) / 10_000,
      compactions,
    };
  };

  const curve: HarnessCompactionTune["curve"] = [];
  for (let cand = floorThreshold; cand <= windowTokens; cand += stepTokens) {
    const res = replayRun(cand);
    curve.push({
      thresholdTokens: cand,
      estimatedCostUsd: res.costUsd,
      compactions: res.compactions,
    });
  }
  if (!curve.some((p) => p.thresholdTokens === currentThreshold)) {
    const curRes = replayRun(currentThreshold);
    curve.push({
      thresholdTokens: currentThreshold,
      estimatedCostUsd: curRes.costUsd,
      compactions: curRes.compactions,
    });
    curve.sort((a, b) => a.thresholdTokens - b.thresholdTokens);
  }
  if (curve.length < 2) return null;

  const currentPoint = curve.find((p) => p.thresholdTokens === currentThreshold) ?? curve.at(-1)!;
  let minCost = Infinity;
  for (const pt of curve) {
    if (pt.estimatedCostUsd < minCost) minCost = pt.estimatedCostUsd;
  }
  // Among windows within 1% of the cheapest, prefer the largest window so fewer compactions interrupt work.
  let bestPoint = currentPoint;
  for (const pt of curve) {
    if (pt.estimatedCostUsd <= minCost * 1.01) {
      if (bestPoint.estimatedCostUsd > minCost * 1.01 || pt.thresholdTokens > bestPoint.thresholdTokens) {
        bestPoint = pt;
      }
    }
  }

  const rawSavingsRatio = currentPoint.estimatedCostUsd > 0
    ? (currentPoint.estimatedCostUsd - bestPoint.estimatedCostUsd) / currentPoint.estimatedCostUsd
    : 0;
  // Only advise changing the knob if counterfactual replay saves >= 3%.
  const effectiveBest = rawSavingsRatio >= 0.03 ? bestPoint : currentPoint;
  const savingsUsd = Math.max(0, Math.round((currentPoint.estimatedCostUsd - effectiveBest.estimatedCostUsd) * 100) / 100);
  const savingsPercent = rawSavingsRatio >= 0.03 ? Math.round(rawSavingsRatio * 100) : 0;

  let configSnippet: string | null = null;
  if (harnessId === "claude-code") {
    const pct = Math.max(30, Math.min(95, Math.round((effectiveBest.thresholdTokens / windowTokens) * 100)));
    configSnippet = `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${pct}`;
  } else if (harnessId === "codex") {
    configSnippet = `model_auto_compact_token_limit = ${effectiveBest.thresholdTokens}`;
  }

  return {
    currentThresholdTokens: currentPoint.thresholdTokens,
    recommendedThresholdTokens: effectiveBest.thresholdTokens,
    windowTokens,
    estimatedSavingsPercent: savingsPercent,
    estimatedSavingsUsd: savingsUsd,
    currentCompactions: currentPoint.compactions,
    recommendedCompactions: effectiveBest.compactions,
    configSnippet,
    curve,
  };
}

function simulateCacheTtl(
  streams: ReadonlyArray<readonly StreamCall[]>,
  harnessId: string,
  primaryModel: string | null,
): HarnessCacheTtlTune | null {
  const rates = resolveEffectiveRates(primaryModel);
  if (!rates.isAnthropicStyleCache && harnessId !== "claude-code") return null;

  let gapCount = 0;
  let cost5mUsd = 0;
  let cost1hUsd = 0;

  for (const stream of streams) {
    if (stream.length < 2) continue;
    for (let i = 1; i < stream.length; i += 1) {
      const prev = stream[i - 1]!;
      const curr = stream[i]!;
      const gapMs = curr.occurredAtMs - prev.occurredAtMs;
      if (gapMs <= 0) continue;
      gapCount += 1;
      const sharedPrefix = Math.max(0, Math.min(prev.prompt, curr.prompt));
      const freshDelta = Math.max(0, curr.prompt - sharedPrefix);

      // 5m ephemeral cache: hits if gap < 5m, full rewrite at 1.25x if gap >= 5m.
      if (gapMs < FIVE_MINUTES_MS) {
        cost5mUsd += (sharedPrefix * rates.cacheReadPerM + freshDelta * rates.cacheWrite5mPerM) / 1_000_000;
      } else {
        cost5mUsd += (curr.prompt * rates.cacheWrite5mPerM) / 1_000_000;
      }

      // 1h extended cache: hits if gap < 1h, writes fresh deltas at 2.0x.
      if (gapMs < ONE_HOUR_MS) {
        cost1hUsd += (sharedPrefix * rates.cacheReadPerM + freshDelta * rates.cacheWrite1hPerM) / 1_000_000;
      } else {
        cost1hUsd += (curr.prompt * rates.cacheWrite1hPerM) / 1_000_000;
      }
    }
  }

  if (gapCount < 6 || (cost5mUsd <= 0 && cost1hUsd <= 0)) return null;
  const recommendedTtl: "5m" | "1h" = cost1hUsd < cost5mUsd * 0.96 ? "1h" : "5m";
  const savingsUsd = recommendedTtl === "1h"
    ? Math.max(0, Math.round((cost5mUsd - cost1hUsd) * 100) / 100)
    : Math.max(0, Math.round((cost1hUsd - cost5mUsd) * 100) / 100);
  const denom = Math.max(cost5mUsd, cost1hUsd, 0.0001);
  const savingsPercent = Math.round((Math.abs(cost5mUsd - cost1hUsd) / denom) * 100);

  return {
    recommendedTtl,
    cost5mUsd: Math.round(cost5mUsd * 100) / 100,
    cost1hUsd: Math.round(cost1hUsd * 100) / 100,
    estimatedSavingsUsd: savingsUsd,
    estimatedSavingsPercent: savingsPercent,
  };
}

/**
 * Evaluates every active Coding Agent Harness over a period: computes a 100-point
 * Harness architecture health scorecard (Cache, Lean Baseline, Growth Pace, Reliability),
 * diagnostic tags, developer pause cadence, and counterfactual replay tuning curves.
 */
export function analyzeHarnessObservability(
  calls: readonly RawHarnessCallRecord[],
  turnHealthRecords: readonly RawHarnessTurnHealthRecord[] = [],
): HarnessObservabilityCard[] {
  if (calls.length === 0) return [];

  const turnHealthByHarness = new Map<string, { evaluated: number; failed: number }>();
  for (const rec of turnHealthRecords) {
    const family = normalizeHarnessFamily(rec.source);
    const cur = turnHealthByHarness.get(family.id) ?? { evaluated: 0, failed: 0 };
    cur.evaluated += Math.max(0, rec.evaluatedTurns);
    cur.failed += Math.max(0, rec.failedOrErroredTurns);
    turnHealthByHarness.set(family.id, cur);
  }

  const byHarness = new Map<string, {
    info: HarnessFamilyInfo;
    mainBySession: Map<string, StreamCall[]>;
    allPrompts: number[];
    peak: PromptPeak | null;
    modelCounts: Map<string, number>;
    cachedTokensSum: number;
    countedPromptSum: number;
    estimatedCostUsd: number;
    cacheSavingsUsd: number;
    totalCalls: number;
    allSessions: Set<string>;
  }>();

  for (const call of calls) {
    const prompt = Math.max(0, call.inputTokens) + Math.max(0, call.cachedInputTokens) + Math.max(0, call.cacheCreationInputTokens);
    if (prompt <= 0) continue;
    const info = normalizeHarnessFamily(call.source);
    let bucket = byHarness.get(info.id);
    if (!bucket) {
      bucket = {
        info,
        mainBySession: new Map(),
        allPrompts: [],
        peak: null,
        modelCounts: new Map(),
        cachedTokensSum: 0,
        countedPromptSum: 0,
        estimatedCostUsd: 0,
        cacheSavingsUsd: 0,
        totalCalls: 0,
        allSessions: new Set(),
      };
      byHarness.set(info.id, bucket);
    }
    bucket.totalCalls += 1;
    bucket.allSessions.add(call.sessionKey);
    const canonical = canonicalModelName(call.model);
    if (canonical) {
      bucket.modelCounts.set(canonical, (bucket.modelCounts.get(canonical) ?? 0) + 1);
    }
    const costBreakdown = estimateTokenCostBreakdown(
      {
        inputTokens: Math.max(0, call.inputTokens),
        outputTokens: Math.max(0, call.outputTokens),
        cachedInputTokens: Math.max(0, call.cachedInputTokens),
        cacheCreationInputTokens: Math.max(0, call.cacheCreationInputTokens),
        reasoningOutputTokens: 0,
      },
      canonical ?? call.model,
    );
    if (costBreakdown) {
      bucket.estimatedCostUsd += costBreakdown.totalUsd;
      bucket.cacheSavingsUsd += costBreakdown.cacheSavingsUsd;
    }
    bucket.countedPromptSum += prompt;
    bucket.cachedTokensSum += Math.min(prompt, Math.max(0, call.cachedInputTokens));

    if (!call.isSubagent) {
      const list = bucket.mainBySession.get(call.sessionKey) ?? [];
      list.push({
        occurredAtMs: call.occurredAtMs,
        reportedWindow: call.reportedWindow,
        prompt,
        cached: Math.max(0, call.cachedInputTokens),
        wrote: Math.max(0, call.cacheCreationInputTokens),
        output: Math.max(0, call.outputTokens),
        model: canonical ?? call.model,
      });
      bucket.mainBySession.set(call.sessionKey, list);
    } else {
      bucket.allPrompts.push(prompt);
      if (!bucket.peak || prompt > bucket.peak.prompt) {
        bucket.peak = { prompt, reportedWindow: call.reportedWindow };
      }
    }
  }

  const cards: HarnessObservabilityCard[] = [];

  for (const [harnessId, bucket] of byHarness.entries()) {
    const cleanStreams: StreamCall[][] = [];
    const baselines: number[] = [];
    const growths: number[] = [];
    const compactionPeaks: number[] = [];
    const postCompactions: number[] = [];
    let compactions = 0;
    let quickGaps = 0;
    let pause5mTo1hGaps = 0;
    let awayGaps = 0;

    const sessionStreamsSource = bucket.mainBySession.size > 0
      ? [...bucket.mainBySession.values()]
      : [];

    for (const rawStream of sessionStreamsSource) {
      const sorted = [...rawStream].sort((a, b) => a.occurredAtMs - b.occurredAtMs);
      const stream = filterMainConversationCalls(sorted);
      if (stream.length === 0) continue;
      cleanStreams.push(stream);

      baselines.push(stream[0]!.prompt);
      for (let i = 0; i < stream.length; i += 1) {
        const curr = stream[i]!;
        bucket.allPrompts.push(curr.prompt);
        if (!bucket.peak || curr.prompt > bucket.peak.prompt) bucket.peak = curr;
        if (i === 0) continue;
        const prev = stream[i - 1]!;
        const gap = curr.occurredAtMs - prev.occurredAtMs;
        if (gap > 0) {
          if (gap < FIVE_MINUTES_MS) quickGaps += 1;
          else if (gap <= ONE_HOUR_MS) pause5mTo1hGaps += 1;
          else awayGaps += 1;
        }
        if (prev.prompt >= COMPACTION_MIN_FROM_TOKENS && curr.prompt < prev.prompt * COMPACTION_DROP_RATIO) {
          compactions += 1;
          compactionPeaks.push(prev.prompt);
          postCompactions.push(curr.prompt);
        } else if (curr.prompt > prev.prompt) {
          growths.push(curr.prompt - prev.prompt);
        }
      }
    }

    if (!bucket.peak) continue;
    const peakPromptTokens = bucket.peak.prompt;

    const topModels = [...bucket.modelCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([m]) => m)
      .slice(0, 3);
    const primaryModel = topModels[0] ?? null;
    const windowTokens = peakWindow(bucket.peak, primaryModel);

    const baselineTokens = baselines.length > 0 ? medianInt(baselines) : medianInt(bucket.allPrompts);
    const medianPromptTokens = medianInt(bucket.allPrompts);
    const p90PromptTokens = quantileInt(bucket.allPrompts, 0.9);
    const medianGrowthTokens = growths.length > 0 ? medianInt(growths) : 0;
    const cacheKnown = bucket.cachedTokensSum > 0
      || harnessId === "claude-code"
      || harnessId === "codex"
      || harnessId === "deepseek-harness";
    const cacheShare = cacheKnown && bucket.countedPromptSum > 0
      ? bucket.cachedTokensSum / bucket.countedPromptSum
      : null;
    const cacheHitPercent = cacheShare !== null ? Math.round(cacheShare * 100) : null;
    const peakFillPercent = Math.min(100, Math.round((peakPromptTokens / Math.max(1, windowTokens)) * 100));

    const totalGaps = quickGaps + pause5mTo1hGaps + awayGaps;
    const pauseProfile = totalGaps > 0
      ? {
          quickUnder5mPercent: Math.round((quickGaps / totalGaps) * 100),
          pause5mTo1hPercent: Math.round((pause5mTo1hGaps / totalGaps) * 100),
          awayOver1hPercent: Math.max(
            0,
            100 - Math.round((quickGaps / totalGaps) * 100) - Math.round((pause5mTo1hGaps / totalGaps) * 100),
          ),
        }
      : null;

    // 4-Dimension 100-Point Harness Scorecard (Cache 35 + Lean 25 + Pace 20 + Reliable 20)
    const cacheNorm = cacheShare !== null ? clamp01(cacheShare / 0.9) : 0.6;
    const baselineRatio = baselineTokens / Math.max(1, windowTokens);
    const leanNorm = clamp01(1 - (baselineRatio - 0.05) / 0.25);
    const growthRatio = medianGrowthTokens / Math.max(1, windowTokens);
    const paceNorm = clamp01(1 - (growthRatio - 0.01) / 0.05);

    const turnHealth = turnHealthByHarness.get(harnessId);
    const errorRate = turnHealth && turnHealth.evaluated > 0
      ? turnHealth.failed / turnHealth.evaluated
      : 0;
    const reliableNorm = clamp01(1 - errorRate / 0.2);

    const subScores: HarnessScorePart[] = [
      { key: "cache", points: Math.round(cacheNorm * 35), maxPoints: 35 },
      { key: "lean", points: Math.round(leanNorm * 25), maxPoints: 25 },
      { key: "pace", points: Math.round(paceNorm * 20), maxPoints: 20 },
      { key: "reliable", points: Math.round(reliableNorm * 20), maxPoints: 20 },
    ];
    const score = subScores.reduce((sum, item) => sum + item.points, 0);

    const tags: HarnessDiagnosticTag[] = [];
    if (cacheHitPercent !== null) {
      if (cacheHitPercent >= 80) {
        tags.push({ key: "cache-friendly", tone: "good", value: cacheHitPercent });
      } else if (cacheHitPercent < 45 && bucket.totalCalls >= 5) {
        tags.push({ key: "cache-misses", tone: "warn", value: cacheHitPercent });
      }
    }
    if (baselineRatio <= 0.06) {
      tags.push({ key: "lean-start", tone: "good", value: baselineTokens });
    } else if (baselineRatio >= 0.18) {
      tags.push({ key: "heavy-baseline", tone: "warn", value: baselineTokens });
    }
    if (growthRatio >= 0.035 && medianGrowthTokens >= 5_000) {
      tags.push({ key: "fast-bloat", tone: "warn", value: medianGrowthTokens });
    }
    if (pauseProfile && pauseProfile.pause5mTo1hPercent >= 18 && totalGaps >= 6) {
      tags.push({ key: "pause-5m-window", tone: "info", value: pauseProfile.pause5mTo1hPercent });
    }
    if (compactions >= 3) {
      tags.push({ key: "frequent-compact", tone: "info", value: compactions });
    }

    const compactionTune = simulateCompactionWindow(
      cleanStreams,
      harnessId,
      primaryModel,
      windowTokens,
      baselineTokens,
      medianGrowthTokens,
      compactionPeaks,
      postCompactions,
    );
    const cacheTtlTune = simulateCacheTtl(cleanStreams, harnessId, primaryModel);

    cards.push({
      harnessId,
      label: bucket.info.label,
      iconSource: bucket.info.iconSource,
      sessionCount: bucket.allSessions.size,
      callCount: bucket.totalCalls,
      topModels,
      windowTokens,
      baselineTokens,
      medianPromptTokens,
      p90PromptTokens,
      peakPromptTokens,
      peakFillPercent,
      medianGrowthTokens,
      compactionCount: compactions,
      cacheHitPercent,
      cleanTurnPercent: turnHealth && turnHealth.evaluated > 0
        ? Math.round((1 - errorRate) * 100)
        : null,
      pauseProfile,
      score,
      subScores,
      tags,
      compactionTune,
      cacheTtlTune,
      estimatedCostUsd: Math.round(bucket.estimatedCostUsd * 10_000) / 10_000,
      cacheSavingsUsd: Math.round(bucket.cacheSavingsUsd * 10_000) / 10_000,
    });
  }

  return cards.sort((a, b) => b.callCount - a.callCount || b.sessionCount - a.sessionCount);
}

export interface SessionPromptStreamSummary {
  primaryModel: string | null;
  windowTokens: number;
  baselinePromptTokens: number;
  medianGrowthTokens: number;
  peakPromptTokens: number;
  latestPromptTokens: number;
  peakFillPercent: number;
  callCount: number;
  compactionCount: number;
  /** Cached share of prompt tokens excluding the first call, which can never hit a cache. */
  steadyCacheHitPercent: number | null;
  promptTokens: number;
  cachedPromptTokens: number;
  cacheBreaks: ObservabilityCacheBreak[];
  estimatedCostUsd: number;
  costByModel: Map<string, number>;
  lastCallAtMs: number;
  points: number[];
}

/** Smaller predecessors are too cheap for a lost cache to matter. */
const CACHE_BREAK_MIN_PREVIOUS_PROMPT = 10_000;
/** A prompt shrinking below this share of its predecessor is a compaction, which rewrites the prefix by design. */
const CACHE_BREAK_MIN_KEPT_RATIO = 0.7;
const CACHE_BREAK_MAX_HIT_RATIO = 0.5;

type PricedStreamCall = StreamCall & {
  costUsd: number;
  /** As recorded: channels and effort levels of one model have separate caches. */
  rawModel: string | null;
  conversationId: string | null;
  contextChange: ModelCallChange | null;
};

/** Providers keep a prompt cache for one of these lifetimes after its last use. */
const SHORT_CACHE_LIFETIME_MS = FIVE_MINUTES_MS;
const LONG_CACHE_LIFETIME_MS = ONE_HOUR_MS;
const CACHE_LIFETIME_MIN_SAMPLES = 5;
/** Reply tokens are counted by different tokenizers; smaller differences are not missing content. */
const REMOVED_CONTENT_MIN_TOKENS = 100;

/** Cache lifetime per agent and recorded model name. */
export type CacheLifetimes = ReadonlyMap<string, number>;

function cacheLifetimeKey(source: SessionSource, model: string | null): string {
  return `${normalizeHarnessFamily(source).id}\u0000${model ?? ""}`;
}

function groupByConversation<T extends { conversationId?: string | null }>(calls: readonly T[]): Map<string | null, T[]> {
  const groups = new Map<string | null, T[]>();
  for (const call of calls) {
    const key = call.conversationId ?? null;
    const group = groups.get(key);
    if (group) group.push(call);
    else groups.set(key, [call]);
  }
  return groups;
}

function promptTokensOf(call: RawHarnessCallRecord): number {
  return Math.max(0, call.inputTokens) + Math.max(0, call.cachedInputTokens) + Math.max(0, call.cacheCreationInputTokens);
}

interface CallPair {
  prev: RawHarnessCallRecord;
  curr: RawHarnessCallRecord;
  gapMs: number;
  isHit: boolean;
}

/** Consecutive calls of one conversation that could have shared a cache. */
function* pairsSharingCache(sessions: Iterable<readonly RawHarnessCallRecord[]>): Iterable<CallPair> {
  for (const calls of sessions) {
    for (const conversation of groupByConversation([...calls].sort((a, b) => a.occurredAtMs - b.occurredAtMs)).values()) {
      for (let i = 1; i < conversation.length; i += 1) {
        const prev = conversation[i - 1]!;
        const curr = conversation[i]!;
        const prevPrompt = promptTokensOf(prev);
        const prompt = promptTokensOf(curr);
        if (prev.model !== curr.model || prevPrompt < CACHE_BREAK_MIN_PREVIOUS_PROMPT || prompt < prevPrompt * CACHE_BREAK_MIN_KEPT_RATIO) continue;
        yield {
          prev, curr, gapMs: curr.occurredAtMs - prev.occurredAtMs,
          isHit: curr.cachedInputTokens >= Math.min(prevPrompt, prompt) * CACHE_BREAK_MAX_HIT_RATIO,
        };
      }
    }
  }
}

/**
 * Tells the short and the long lifetime apart from what happened when each agent and model was used
 * again after more than the short but less than the long one. The lifetime is a setting of the agent
 * and the channel that no source records.
 */
export function observeCacheLifetimes(sessions: Iterable<readonly RawHarnessCallRecord[]>): CacheLifetimes {
  const returns = new Map<string, { survived: number; total: number }>();
  for (const { curr, gapMs, isHit } of pairsSharingCache(sessions)) {
    if (gapMs < SHORT_CACHE_LIFETIME_MS || gapMs >= LONG_CACHE_LIFETIME_MS || curr.contextChange) continue;
    const key = cacheLifetimeKey(curr.source, curr.model);
    const entry = returns.get(key) ?? { survived: 0, total: 0 };
    entry.total += 1;
    if (isHit) entry.survived += 1;
    returns.set(key, entry);
  }
  return new Map([...returns].map(([key, { survived, total }]) => [
    key, total >= CACHE_LIFETIME_MIN_SAMPLES && survived * 2 >= total ? LONG_CACHE_LIFETIME_MS : SHORT_CACHE_LIFETIME_MS,
  ]));
}

export function toolLoadKey(model: string | null, route: string | undefined): string {
  return JSON.stringify([model, route ?? null]);
}

/** How often loading tools in mid-conversation lost the cache, by recorded model and provider. */
export function countToolLoads(sessions: Iterable<readonly RawHarnessCallRecord[]>, lifetimes: CacheLifetimes): Map<string, { total: number; lost: number }> {
  const loads = new Map<string, { total: number; lost: number }>();
  for (const { curr, gapMs, isHit } of pairsSharingCache(sessions)) {
    const { contextChange, source, model } = curr;
    if (!contextChange?.toolsAdded || contextChange.toolsUpdated || contextChange.provider) continue;
    if (gapMs >= (lifetimes.get(cacheLifetimeKey(source, model)) ?? SHORT_CACHE_LIFETIME_MS)) continue;
    const key = toolLoadKey(model, contextChange.route);
    const entry = loads.get(key) ?? { total: 0, lost: 0 };
    entry.total += 1;
    if (!isHit) entry.lost += 1;
    loads.set(key, entry);
  }
  return loads;
}

/** `stream` is one conversation in chronological order. */
function findCacheBreaks(stream: readonly PricedStreamCall[], source: SessionSource, lifetimes: CacheLifetimes): ObservabilityCacheBreak[] {
  const breaks: ObservabilityCacheBreak[] = [];
  const breakIndexes = new Set<number>();
  for (let i = 1; i < stream.length; i += 1) {
    const prev = stream[i - 1]!;
    const curr = stream[i]!;
    if (prev.prompt < CACHE_BREAK_MIN_PREVIOUS_PROMPT) continue;
    if (curr.prompt < prev.prompt * CACHE_BREAK_MIN_KEPT_RATIO) continue;
    const expected = Math.min(prev.prompt, curr.prompt);
    if (curr.cached >= expected * CACHE_BREAK_MAX_HIT_RATIO) continue;
    const gapMs = Math.max(0, curr.occurredAtMs - prev.occurredAtMs);
    const lifetimeMs = lifetimes.get(cacheLifetimeKey(source, curr.rawModel)) ?? SHORT_CACHE_LIFETIME_MS;
    const cause = prev.rawModel !== curr.rawModel
      ? "model-switch"
      : gapMs >= lifetimeMs ? "idle-expired" : "prefix-changed";
    const rate = lookupModelPrice(curr.model);
    const lost = expected - Math.min(curr.cached, expected);
    // The missed prefix costs what the call was billed: a premium for the part written back to the cache, plain input for the rest.
    const rewritten = Math.min(lost, curr.wrote);
    const extraCostUsd = rate
      ? (rewritten * (rate.cacheWrite ?? rate.input) + (lost - rewritten) * rate.input - lost * (rate.cacheRead ?? rate.input)) / 1_000_000
      : 0;
    const missing = prev.prompt + prev.output - curr.prompt;
    breakIndexes.add(i);
    breaks.push({
      callIndex: i + 1,
      occurredAtMs: curr.occurredAtMs,
      gapMs,
      cause,
      conversationId: curr.conversationId,
      contextChange: curr.contextChange,
      removedTokens: missing >= REMOVED_CONTENT_MIN_TOKENS ? missing : 0,
      previousCachedTokens: prev.cached,
      previousCostUsd: prev.costUsd,
      lifetimeMs,
      model: curr.rawModel,
      previousModel: prev.rawModel,
      promptTokens: curr.prompt,
      cachedTokens: curr.cached,
      expectedCachedTokens: expected,
      costUsd: curr.costUsd,
      typicalCostUsd: null,
      extraCostUsd,
    });
  }
  if (breaks.length === 0) return breaks;
  const normalCosts = stream.filter((_, index) => index > 0 && !breakIndexes.has(index)).map((call) => call.costUsd);
  const sorted = normalCosts.sort((a, b) => a - b);
  const typicalCostUsd = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)]! : null;
  for (const entry of breaks) entry.typicalCostUsd = typicalCostUsd;
  return breaks;
}

/**
 * Summarizes one session's model calls in chronological order. Cost covers every call;
 * context metrics use the main conversation stream so helper calls do not fake compactions.
 */
export function summarizeSessionPromptCalls(
  calls: readonly RawHarnessCallRecord[],
  maxSparklinePoints = 32,
  lifetimes: CacheLifetimes = new Map(),
): SessionPromptStreamSummary {
  const sorted = [...calls].sort((a, b) => a.occurredAtMs - b.occurredAtMs);
  const modelCounts = new Map<string, number>();
  const costByModel = new Map<string, number>();
  let costSum = 0;
  let lastCallAtMs = 0;
  let reportsCacheReads = false;
  const rawStream: PricedStreamCall[] = [];

  for (const call of sorted) {
    if (call.occurredAtMs > lastCallAtMs) lastCallAtMs = call.occurredAtMs;
    const canonical = canonicalModelName(call.model);
    const modelKey = canonical ?? call.model ?? "unknown";
    modelCounts.set(modelKey, (modelCounts.get(modelKey) ?? 0) + 1);
    const cached = Math.max(0, call.cachedInputTokens);
    if (cached > 0) reportsCacheReads = true;
    const breakdown = estimateTokenCostBreakdown(
      {
        inputTokens: Math.max(0, call.inputTokens),
        outputTokens: Math.max(0, call.outputTokens),
        cachedInputTokens: cached,
        cacheCreationInputTokens: Math.max(0, call.cacheCreationInputTokens),
        reasoningOutputTokens: 0,
      },
      canonical ?? call.model,
    );
    if (breakdown) {
      costSum += breakdown.totalUsd;
      costByModel.set(modelKey, (costByModel.get(modelKey) ?? 0) + breakdown.totalUsd);
    }
    const prompt = Math.max(0, call.inputTokens) + cached + Math.max(0, call.cacheCreationInputTokens);
    if (prompt <= 0) continue;
    rawStream.push({
      occurredAtMs: call.occurredAtMs,
      reportedWindow: call.reportedWindow,
      prompt,
      cached,
      wrote: Math.max(0, call.cacheCreationInputTokens),
      output: Math.max(0, call.outputTokens),
      model: modelKey,
      costUsd: breakdown?.totalUsd ?? 0,
      rawModel: call.model,
      conversationId: call.conversationId ?? null,
      contextChange: call.contextChange ?? null,
    });
  }

  const conversations = groupByConversation(rawStream);
  const stream = filterMainConversationCalls(conversations.get(null) ?? []);
  let peak: StreamCall | null = null;
  let compactionCount = 0;
  const growths: number[] = [];
  let steadyPrompt = 0;
  let steadyCached = 0;
  let promptTokens = 0;
  let cachedPromptTokens = 0;
  for (const call of rawStream) {
    promptTokens += call.prompt;
    cachedPromptTokens += Math.min(call.prompt, call.cached);
  }
  for (let i = 0; i < stream.length; i += 1) {
    const curr = stream[i]!;
    if (!peak || curr.prompt > peak.prompt) peak = curr;
    if (i === 0) continue;
    steadyPrompt += curr.prompt;
    steadyCached += Math.min(curr.prompt, curr.cached);
    const prev = stream[i - 1]!;
    if (prev.prompt >= COMPACTION_MIN_FROM_TOKENS && curr.prompt < prev.prompt * COMPACTION_DROP_RATIO) {
      compactionCount += 1;
    } else if (curr.prompt > prev.prompt) {
      growths.push(curr.prompt - prev.prompt);
    }
  }
  const peakPromptTokens = peak?.prompt ?? 0;
  const latestPromptTokens = stream.at(-1)?.prompt ?? 0;
  const primaryModel = [...modelCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const windowTokens = peakWindow(peak, primaryModel);
  const peakFillPercent = Math.min(100, Math.round((peakPromptTokens / Math.max(1, windowTokens)) * 100));
  const steadyCacheHitPercent = reportsCacheReads && steadyPrompt > 0
    ? Math.round((steadyCached / steadyPrompt) * 100)
    : null;

  const rawPoints = stream.map((c) => c.prompt);
  let points = rawPoints;
  if (rawPoints.length > maxSparklinePoints && maxSparklinePoints >= 4) {
    const sampled: number[] = [];
    const bucketSize = rawPoints.length / maxSparklinePoints;
    for (let b = 0; b < maxSparklinePoints; b += 1) {
      const start = Math.floor(b * bucketSize);
      const end = Math.min(rawPoints.length, Math.max(start + 1, Math.floor((b + 1) * bucketSize)));
      // Keep the extremum in each bucket so compaction drops and peaks stay crisp.
      let minVal = rawPoints[start]!;
      let maxVal = rawPoints[start]!;
      for (let j = start; j < end; j += 1) {
        const val = rawPoints[j]!;
        if (val < minVal) minVal = val;
        if (val > maxVal) maxVal = val;
      }
      const prevSample = sampled.at(-1);
      sampled.push(prevSample !== undefined && minVal < prevSample * COMPACTION_DROP_RATIO ? minVal : maxVal);
    }
    sampled[sampled.length - 1] = latestPromptTokens;
    points = sampled;
  }

  return {
    primaryModel,
    windowTokens,
    baselinePromptTokens: stream[0]?.prompt ?? 0,
    medianGrowthTokens: medianInt(growths),
    peakPromptTokens,
    latestPromptTokens,
    peakFillPercent,
    callCount: sorted.length,
    compactionCount,
    steadyCacheHitPercent,
    promptTokens,
    cachedPromptTokens,
    cacheBreaks: reportsCacheReads
      ? [...conversations.values()]
          .flatMap((conversation) => findCacheBreaks(filterMainConversationCalls(conversation), sorted[0]!.source, lifetimes))
          .sort((a, b) => a.occurredAtMs - b.occurredAtMs)
      : [],
    estimatedCostUsd: costSum,
    costByModel,
    lastCallAtMs,
    points,
  };
}

export type HarnessWaffleLayerId =
  | "system_prompt"
  | "project_instructions"
  | "builtin_tools"
  | "mcp_tools"
  | "skills_and_memory"
  | "dialogue"
  | "tool_outputs"
  | "free_space";

export interface HarnessWaffleSegment {
  id: HarnessWaffleLayerId;
  tokens: number;
  shareOfWindowPercent: number;
  cellCount: number;
  items: string[];
}

export interface SessionContextWaffleModel {
  usedTokens: number;
  windowTokens: number;
  usedPercent: number;
  freeTokens: number;
  cells: HarnessWaffleLayerId[];
  segments: HarnessWaffleSegment[];
  headroom: {
    medianGrowthTokens: number;
    estimatedCallsRemaining: number | null;
    healthTone: "good" | "warn" | "danger";
  };
}

const WAFFLE_TOTAL_CELLS = 100;

/**
 * Builds a 100-cell Context Window Waffle Map (separating System Prompt, CLAUDE.md/AGENTS.md,
 * Built-in Tools, MCP Schemas, Skills/Memory, Dialogue, Tool Outputs, and Free Window Space)
 * plus a per-call growth headroom predictor ("~N calls remaining before auto-compaction").
 */
export function buildSessionContextWaffle({
  samples,
  attribution,
  components,
  primaryModel,
}: {
  samples: readonly SessionContextSample[];
  attribution: Pick<SessionContextAttribution, "referencePromptTokens" | "buckets">;
  components?: SessionContextComponents | null;
  primaryModel?: string | null;
}): SessionContextWaffleModel {
  let latestPrompt = 0;
  let peakPrompt = 0;
  const growths: number[] = [];
  let resolvedModel = primaryModel ?? null;
  // The waffle shows the current context, so the latest reported window wins over the session peak's.
  let reportedWindow: number | null = null;

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    const total = Math.max(0, s.inputTokens + s.cachedInputTokens + s.cacheCreationInputTokens);
    latestPrompt = total;
    if (total > peakPrompt) peakPrompt = total;
    if (s.model) resolvedModel = s.model;
    if (isReportedWindow(s.reportedWindow)) reportedWindow = s.reportedWindow;
    if (i > 0) {
      const prev = samples[i - 1]!;
      const prevTotal = Math.max(0, prev.inputTokens + prev.cachedInputTokens + prev.cacheCreationInputTokens);
      if (total > prevTotal && total >= prevTotal * COMPACTION_DROP_RATIO) {
        growths.push(total - prevTotal);
      }
    }
  }

  const usedTokens = latestPrompt > 0 ? latestPrompt : attribution.referencePromptTokens;
  const windowTokens = Math.max(reportedWindow ?? lookupModelContextWindow(resolvedModel), usedTokens, 1);
  const freeTokens = Math.max(0, windowTokens - usedTokens);
  const usedRatio = clamp01(usedTokens / windowTokens);
  const usedPercent = Math.round(usedRatio * 100);

  // Split the 4 coarse attribution buckets into 7 Harness-aware layers when SessionContextComponents is present.
  const bucketMap = new Map(attribution.buckets.map((b) => [b.id, b.estimatedTokens]));
  const scaleFactor = attribution.referencePromptTokens > 0
    ? usedTokens / attribution.referencePromptTokens
    : 1;

  const totalSysAndInst = Math.round((bucketMap.get("system_and_instructions") ?? 0) * scaleFactor);
  const totalSchemas = Math.round((bucketMap.get("tool_and_mcp_schemas") ?? 0) * scaleFactor);
  const dialogueTokens = Math.round((bucketMap.get("dialogue_and_reasoning") ?? 0) * scaleFactor);
  const toolOutputsTokens = Math.round((bucketMap.get("tool_outputs") ?? 0) * scaleFactor);

  let sysWeight = 0;
  let projWeight = 0;
  let skillsWeight = 0;
  let builtinToolWeight = 0;
  let mcpToolWeight = 0;

  const sysItems: string[] = [];
  const projItems: string[] = [];
  const skillItems: string[] = [];
  const toolItems: string[] = [];
  const mcpItems: string[] = [];

  if (components?.status === "ok" && components.components.length > 0) {
    for (const comp of components.components) {
      const chars = (comp.text?.length ?? 0) || (comp.items?.length ?? 0) * 320;
      if (comp.kind === "system_instructions") {
        sysWeight += Math.max(200, chars);
        sysItems.push(comp.title);
      } else if (comp.kind === "developer_instructions") {
        projWeight += Math.max(200, chars);
        projItems.push(comp.sourceHint || comp.title);
      } else if (comp.kind === "skill_listing" || comp.kind === "agent_listing") {
        skillsWeight += Math.max(150, chars);
        skillItems.push(...(comp.items?.slice(0, 4) ?? [comp.title]));
      } else if (comp.kind === "mcp_instructions") {
        mcpToolWeight += Math.max(300, chars);
        mcpItems.push(comp.title);
      } else if (comp.kind === "tool_inventory" || comp.kind === "deferred_tools") {
        const items = comp.items ?? [];
        const mcpCount = items.filter((name) => name.startsWith("mcp__") || name.includes(":")).length;
        const builtinCount = Math.max(0, items.length - mcpCount);
        if (items.length > 0) {
          mcpToolWeight += mcpCount * 680;
          builtinToolWeight += builtinCount * 520;
          for (const item of items) {
            if (item.startsWith("mcp__") || item.includes(":")) {
              if (mcpItems.length < 5) mcpItems.push(item);
            } else if (toolItems.length < 5) {
              toolItems.push(item);
            }
          }
        } else {
          builtinToolWeight += Math.max(400, chars);
        }
      }
    }
  }

  const sysDenom = sysWeight + projWeight + skillsWeight;
  const systemTokens = sysDenom > 0
    ? Math.round(totalSysAndInst * (sysWeight / sysDenom))
    : totalSysAndInst;
  const projectInstTokens = sysDenom > 0
    ? Math.round(totalSysAndInst * (projWeight / sysDenom))
    : 0;
  const skillsTokens = sysDenom > 0
    ? Math.max(0, totalSysAndInst - systemTokens - projectInstTokens)
    : 0;

  const schemaDenom = builtinToolWeight + mcpToolWeight;
  const builtinToolTokens = schemaDenom > 0
    ? Math.round(totalSchemas * (builtinToolWeight / schemaDenom))
    : totalSchemas;
  const mcpToolTokens = schemaDenom > 0
    ? Math.max(0, totalSchemas - builtinToolTokens)
    : 0;

  type UsedWafflePart = { id: Exclude<HarnessWaffleLayerId, "free_space">; tokens: number; items: string[] };
  const allUsedParts: UsedWafflePart[] = [
    { id: "system_prompt", tokens: systemTokens, items: sysItems },
    { id: "project_instructions", tokens: projectInstTokens, items: projItems },
    { id: "builtin_tools", tokens: builtinToolTokens, items: toolItems },
    { id: "mcp_tools", tokens: mcpToolTokens, items: mcpItems },
    { id: "skills_and_memory", tokens: skillsTokens, items: skillItems },
    { id: "dialogue", tokens: dialogueTokens, items: [] },
    { id: "tool_outputs", tokens: toolOutputsTokens, items: [] },
  ];
  const rawUsedParts = allUsedParts.filter((part) => part.tokens > 0);

  const usedCellsTarget = usedTokens > 0
    ? Math.max(1, Math.min(WAFFLE_TOTAL_CELLS, Math.round((usedTokens / windowTokens) * WAFFLE_TOTAL_CELLS)))
    : 0;

  const partTokenSum = rawUsedParts.reduce((sum, p) => sum + p.tokens, 0) || 1;
  const exactCells = rawUsedParts.map((p) => (p.tokens / partTokenSum) * usedCellsTarget);
  const allocated = exactCells.map((val) => (usedCellsTarget >= rawUsedParts.length ? Math.max(1, Math.floor(val)) : Math.floor(val)));
  let remainder = usedCellsTarget - allocated.reduce((sum, n) => sum + n, 0);

  const orderByFrac = exactCells
    .map((val, idx) => ({ idx, frac: val - Math.floor(val) }))
    .sort((a, b) => b.frac - a.frac);
  let cursor = 0;
  while (remainder > 0 && orderByFrac.length > 0) {
    allocated[orderByFrac[cursor % orderByFrac.length]!.idx]! += 1;
    cursor += 1;
    remainder -= 1;
  }
  for (let idx = allocated.length - 1; remainder < 0 && idx >= 0; idx -= 1) {
    while (remainder < 0 && allocated[idx]! > 1) {
      allocated[idx]! -= 1;
      remainder += 1;
    }
  }

  const cells: HarnessWaffleLayerId[] = [];
  const segments: HarnessWaffleSegment[] = [];

  rawUsedParts.forEach((part, idx) => {
    const cellCount = allocated[idx] ?? 0;
    for (let c = 0; c < cellCount; c += 1) cells.push(part.id);
    segments.push({
      id: part.id,
      tokens: part.tokens,
      shareOfWindowPercent: Math.round((part.tokens / windowTokens) * 1_000) / 10,
      cellCount,
      items: part.items,
    });
  });

  const freeCells = Math.max(0, WAFFLE_TOTAL_CELLS - cells.length);
  for (let c = 0; c < freeCells; c += 1) cells.push("free_space");
  if (freeTokens > 0) {
    segments.push({
      id: "free_space",
      tokens: freeTokens,
      shareOfWindowPercent: Math.round((freeTokens / windowTokens) * 1_000) / 10,
      cellCount: freeCells,
      items: [],
    });
  }

  const medianGrowthTokens = growths.length > 0 ? medianInt(growths) : 0;
  const estimatedCallsRemaining = medianGrowthTokens > 0 && freeTokens > 0
    ? Math.floor(freeTokens / medianGrowthTokens)
    : null;
  const healthTone: "good" | "warn" | "danger" =
    usedRatio < 0.72 ? "good" : usedRatio < 0.88 ? "warn" : "danger";

  return {
    usedTokens,
    windowTokens,
    usedPercent,
    freeTokens,
    cells: cells.slice(0, WAFFLE_TOTAL_CELLS),
    segments,
    headroom: {
      medianGrowthTokens,
      estimatedCallsRemaining,
      healthTone,
    },
  };
}

export interface ContextTreemapTile {
  key: string;
  layerId: HarnessWaffleLayerId;
  label: string;
  tokens: number;
  shareOfWindowPercent: number;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  isFree: boolean;
  turnId: string | null;
}

interface SquarifyNode<T> {
  v: number;
  payload: T;
}

interface SquarifyRect<T> {
  payload: T;
  x: number;
  y: number;
  w: number;
  h: number;
}

function squarifyLayout<T>(
  nodes: ReadonlyArray<SquarifyNode<T>>,
  x0: number,
  y0: number,
  w0: number,
  h0: number,
): Array<SquarifyRect<T>> {
  const valid = nodes.filter((item) => item.v > 0);
  const total = valid.reduce((sum, item) => sum + item.v, 0);
  if (total <= 0 || w0 <= 0 || h0 <= 0) return [];

  let x = x0;
  let y = y0;
  let w = w0;
  let h = h0;
  const k = (w0 * h0) / total;
  const out: Array<SquarifyRect<T>> = [];

  const worstAspect = (row: ReadonlyArray<SquarifyNode<T>>, side: number): number => {
    let sum = 0;
    let hi = 0;
    let lo = Infinity;
    for (const item of row) {
      const area = item.v * k;
      sum += area;
      if (area > hi) hi = area;
      if (area < lo) lo = area;
    }
    if (sum <= 0 || lo <= 0 || side <= 0) return Infinity;
    return Math.max((side * side * hi) / (sum * sum), (sum * sum) / (side * side * lo));
  };

  const commitRow = (row: ReadonlyArray<SquarifyNode<T>>) => {
    const areaSum = row.reduce((sum, item) => sum + item.v * k, 0);
    if (w >= h) {
      const colW = h > 0 ? areaSum / h : 0;
      let cy = y;
      for (const item of row) {
        const cellH = colW > 0 ? (item.v * k) / colW : 0;
        out.push({ payload: item.payload, x, y: cy, w: colW, h: cellH });
        cy += cellH;
      }
      x += colW;
      w = Math.max(0, w - colW);
    } else {
      const rowH = w > 0 ? areaSum / w : 0;
      let cx = x;
      for (const item of row) {
        const cellW = rowH > 0 ? (item.v * k) / rowH : 0;
        out.push({ payload: item.payload, x: cx, y, w: cellW, h: rowH });
        cx += cellW;
      }
      y += rowH;
      h = Math.max(0, h - rowH);
    }
  };

  let row: Array<SquarifyNode<T>> = [];
  for (const item of valid) {
    const side = Math.min(w, h);
    if (row.length === 0 || worstAspect([...row, item], side) <= worstAspect(row, side)) {
      row.push(item);
    } else {
      commitRow(row);
      row = [item];
    }
  }
  if (row.length > 0) commitRow(row);
  return out;
}

/**
 * Lays out a Session's Context Window as a nested Bruls-Huizing-van Wijk Squarified Treemap
 * on a normalized [0..100] × [0..100] percentage canvas (with an eased used/free split so
 * lightly-filled prompts remain legible, and named sub-tiles for top tool/file/MCP offenders).
 */
export function buildContextTreemapTiles({
  waffle,
  topOffenders = [],
  layerLabels,
}: {
  waffle: SessionContextWaffleModel;
  topOffenders?: ReadonlyArray<
    Pick<ContextTopOffender, "id" | "turnId" | "toolName" | "targetLabel" | "estimatedTokens">
  >;
  layerLabels: Record<HarnessWaffleLayerId, string>;
}): ContextTreemapTile[] {
  const scale = Math.max(waffle.windowTokens, waffle.usedTokens, 1);
  const usedSegments = waffle.segments.filter((seg) => seg.id !== "free_space" && seg.tokens > 0);
  if (usedSegments.length === 0) {
    return [
      {
        key: "free_space",
        layerId: "free_space",
        label: layerLabels.free_space,
        tokens: scale,
        shareOfWindowPercent: 100,
        xPct: 0,
        yPct: 0,
        wPct: 100,
        hPct: 100,
        isFree: true,
        turnId: null,
      },
    ];
  }

  // Gentle power curve (`ratio^0.42`) keeps small prompts readable while full prompts occupy 100%.
  const rawUsedRatio = clamp01(waffle.usedTokens / scale);
  const usedWidthPct = waffle.usedTokens >= scale
    ? 100
    : Math.min(92, Math.max(30, Math.pow(rawUsedRatio, 0.42) * 100));

  const minFloorArea = 45; // out of (usedWidthPct * 100)
  const usedArea = usedWidthPct * 100;
  const segSum = usedSegments.reduce((sum, s) => sum + s.tokens, 0) || 1;
  const minTokenFloor = (segSum * minFloorArea) / Math.max(1, usedArea);

  const partNodes = usedSegments.map((seg) => ({
    v: Math.max(seg.tokens, minTokenFloor),
    payload: seg,
  }));
  let partRects = squarifyLayout(partNodes, 0, 0, usedWidthPct, 100);
  for (let pass = 0; pass < 4; pass += 1) {
    const thin = partRects.filter((r) => Math.min(r.w, r.h) < 9);
    if (thin.length === 0) break;
    for (const r of thin) {
      const node = partNodes.find((n) => n.payload.id === r.payload.id);
      if (node) node.v *= (9 / Math.max(1, Math.min(r.w, r.h))) * 1.05;
    }
    partRects = squarifyLayout(partNodes, 0, 0, usedWidthPct, 100);
  }

  const tiles: ContextTreemapTile[] = [];
  const round2 = (n: number) => Math.round(n * 100) / 100;

  for (const rect of partRects) {
    const seg = rect.payload;
    const rectArea = rect.w * rect.h;

    if (seg.id === "tool_outputs" && topOffenders.length >= 2 && rectArea >= 900) {
      const top = topOffenders.slice(0, 4).filter((o) => o.estimatedTokens > 0);
      const topSum = top.reduce((sum, o) => sum + o.estimatedTokens, 0);
      const restTokens = Math.max(0, seg.tokens - topSum);
      const subItems: Array<{ key: string; label: string; tokens: number; turnId: string | null }> = top.map((o) => ({
        key: `offender:${o.id}`,
        label: o.targetLabel ? `${o.toolName} · ${o.targetLabel.split("/").pop() || o.targetLabel}` : o.toolName,
        tokens: o.estimatedTokens,
        turnId: o.turnId,
      }));
      if (restTokens > seg.tokens * 0.08) {
        subItems.push({
          key: "tool_outputs:rest",
          label: layerLabels.tool_outputs,
          tokens: restTokens,
          turnId: null,
        });
      }
      const subSum = subItems.reduce((sum, item) => sum + item.tokens, 0) || 1;
      const subFloor = (subSum * 75) / Math.max(1, rectArea);
      const subRects = squarifyLayout(
        subItems.map((item) => ({ v: Math.max(item.tokens, subFloor), payload: item })),
        rect.x,
        rect.y,
        rect.w,
        rect.h,
      );
      if (subRects.every((sr) => Math.min(sr.w, sr.h) >= 8)) {
        for (const sr of subRects) {
          const scaledTokens = Math.round((sr.payload.tokens / subSum) * seg.tokens);
          tiles.push({
            key: sr.payload.key,
            layerId: "tool_outputs",
            label: sr.payload.label,
            tokens: scaledTokens,
            shareOfWindowPercent: Math.round((scaledTokens / scale) * 1_000) / 10,
            xPct: round2(sr.x),
            yPct: round2(sr.y),
            wPct: round2(sr.w),
            hPct: round2(sr.h),
            isFree: false,
            turnId: sr.payload.turnId,
          });
        }
        continue;
      }
    }

    const itemSuffix = seg.items.length > 0 && rect.w >= 18
      ? ` · ${seg.items[0]!.split("/").pop() || seg.items[0]}`
      : "";
    tiles.push({
      key: seg.id,
      layerId: seg.id,
      label: `${layerLabels[seg.id]}${itemSuffix}`,
      tokens: seg.tokens,
      shareOfWindowPercent: seg.shareOfWindowPercent,
      xPct: round2(rect.x),
      yPct: round2(rect.y),
      wPct: round2(rect.w),
      hPct: round2(rect.h),
      isFree: false,
      turnId: null,
    });
  }

  if (waffle.freeTokens > 0 && usedWidthPct < 100) {
    tiles.push({
      key: "free_space",
      layerId: "free_space",
      label: layerLabels.free_space,
      tokens: waffle.freeTokens,
      shareOfWindowPercent: Math.round((waffle.freeTokens / scale) * 1_000) / 10,
      xPct: round2(usedWidthPct),
      yPct: 0,
      wPct: round2(100 - usedWidthPct),
      hPct: 100,
      isFree: true,
      turnId: null,
    });
  }

  return tiles;
}
