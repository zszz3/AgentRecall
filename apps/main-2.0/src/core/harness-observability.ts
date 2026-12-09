import { canonicalModelName, lookupModelPrice } from "./model-pricing";
import type { SessionContextComponents } from "./session-context-components";
import type { SessionContextAttribution } from "./session-observability";
import type {
  SessionContextSample,
  HarnessObservabilityCard,
  HarnessScorePart,
  HarnessDiagnosticTag,
  HarnessCompactionTune,
  HarnessCacheTtlTune,
  SessionSource,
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
    case "stepcode-claude":
    case "stepcode-codex":
      return { id: "stepcode", label: "StepCode", iconSource: "stepcode-claude" };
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
  if (lower.includes("[1m]") || lower.includes("1m")) return 1_000_000;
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
  source: SessionSource;
  sessionKey: string;
  occurredAtMs: number;
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  isSubagent: boolean;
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

interface StreamCall {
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
function filterMainConversationCalls(calls: readonly StreamCall[]): StreamCall[] {
  if (calls.length < 3) return [...calls];
  const maxPrompt = calls.reduce((m, c) => Math.max(m, c.prompt), 0);
  if (maxPrompt < 15_000) return [...calls];
  const filtered: StreamCall[] = [];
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
    modelCounts: Map<string, number>;
    cachedTokensSum: number;
    countedPromptSum: number;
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
        modelCounts: new Map(),
        cachedTokensSum: 0,
        countedPromptSum: 0,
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
    bucket.countedPromptSum += prompt;
    bucket.cachedTokensSum += Math.min(prompt, Math.max(0, call.cachedInputTokens));

    if (!call.isSubagent) {
      const list = bucket.mainBySession.get(call.sessionKey) ?? [];
      list.push({
        occurredAtMs: call.occurredAtMs,
        prompt,
        cached: Math.max(0, call.cachedInputTokens),
        wrote: Math.max(0, call.cacheCreationInputTokens),
        output: Math.max(0, call.outputTokens),
        model: canonical ?? call.model,
      });
      bucket.mainBySession.set(call.sessionKey, list);
    } else {
      bucket.allPrompts.push(prompt);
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
    let peakPromptTokens = 0;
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
        if (curr.prompt > peakPromptTokens) peakPromptTokens = curr.prompt;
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

    if (bucket.allPrompts.length === 0) continue;
    for (const p of bucket.allPrompts) {
      if (p > peakPromptTokens) peakPromptTokens = p;
    }

    const topModels = [...bucket.modelCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([m]) => m)
      .slice(0, 3);
    const primaryModel = topModels[0] ?? null;
    const nominalWindow = lookupModelContextWindow(primaryModel);
    const windowTokens = Math.max(nominalWindow, roundUpStep(peakPromptTokens, 50_000));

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
    });
  }

  return cards.sort((a, b) => b.callCount - a.callCount || b.sessionCount - a.sessionCount);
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

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    const total = Math.max(0, s.inputTokens + s.cachedInputTokens + s.cacheCreationInputTokens);
    latestPrompt = total;
    if (total > peakPrompt) peakPrompt = total;
    if (s.model) resolvedModel = s.model;
    if (i > 0) {
      const prev = samples[i - 1]!;
      const prevTotal = Math.max(0, prev.inputTokens + prev.cachedInputTokens + prev.cacheCreationInputTokens);
      if (total > prevTotal && total >= prevTotal * COMPACTION_DROP_RATIO) {
        growths.push(total - prevTotal);
      }
    }
  }

  const usedTokens = latestPrompt > 0 ? latestPrompt : attribution.referencePromptTokens;
  const nominalWindow = lookupModelContextWindow(resolvedModel);
  const windowTokens = Math.max(nominalWindow, usedTokens, 1);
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
