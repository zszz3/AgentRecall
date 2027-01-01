import type { SessionModelUsage, TokenUsage, TokenUsageEvent } from "./types";

/**
 * Standard API unit pricing in USD per 1,000,000 tokens.
 *
 * AgentRecall stores disjoint token buckets:
 * - `inputTokens`: uncached prompt tokens (excludes cache reads and cache writes)
 * - `cachedInputTokens`: prompt tokens read from provider cache
 * - `cacheCreationInputTokens`: prompt tokens written to provider cache
 * - `outputTokens`: visible completion tokens (excludes reasoning tokens)
 * - `reasoningOutputTokens`: reasoning/thinking tokens billed at output rate
 */
export interface ModelPriceRate {
  readonly input: number;
  readonly output: number;
  readonly cacheWrite?: number;
  readonly cacheRead?: number;
}

const TOKENS_PER_MILLION = 1_000_000;

/**
 * Built-in standard-tier API pricing table (USD / 1M tokens).
 * Keys are matched by longest boundary prefix after stripping provider namespaces and date/variant tags.
 */
const RAW_MODEL_PRICE_ENTRIES: ReadonlyArray<readonly [string, ModelPriceRate]> = [
  // Anthropic Claude 5.x / 4.x / 3.x
  ["claude-opus-5-5", { input: 4.0, output: 20.0, cacheWrite: 5.0, cacheRead: 0.2 }],
  ["claude-opus-5", { input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5 }],
  ["claude-sonnet-5-5", { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 }],
  ["claude-sonnet-5", { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 }],
  ["claude-opus-4-6", { input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5 }],
  ["claude-opus-4-5", { input: 5.0, output: 25.0, cacheWrite: 6.25, cacheRead: 0.5 }],
  ["claude-opus-4-1", { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 }],
  ["claude-opus-4", { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 }],
  ["claude-3-opus", { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 }],
  ["claude-sonnet-4-6", { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 }],
  ["claude-sonnet-4-5", { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 }],
  ["claude-sonnet-4", { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 }],
  ["claude-3-7-sonnet", { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 }],
  ["claude-3-5-sonnet", { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 }],
  ["claude-haiku-4-5", { input: 1.0, output: 5.0, cacheWrite: 1.25, cacheRead: 0.1 }],
  ["claude-3-5-haiku", { input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08 }],
  ["claude-3-haiku", { input: 0.25, output: 1.25, cacheWrite: 0.3, cacheRead: 0.03 }],

  // OpenAI GPT-6 / GPT-5 / Codex / GPT-4 / o-series
  ["gpt-6.3-astra", { input: 8.0, output: 40.0, cacheWrite: 8.0, cacheRead: 0.4 }],
  ["gpt-6.2-astra", { input: 8.0, output: 40.0, cacheWrite: 8.0, cacheRead: 0.4 }],
  ["gpt-6-astra", { input: 10.0, output: 50.0, cacheWrite: 10.0, cacheRead: 1.0 }],
  ["gpt-6.2-sol", { input: 2.0, output: 10.0, cacheWrite: 2.0, cacheRead: 0.1 }],
  ["gpt-6.1-sol", { input: 2.0, output: 10.0, cacheWrite: 2.0, cacheRead: 0.1 }],
  ["gpt-6-sol", { input: 2.0, output: 10.0, cacheWrite: 2.0, cacheRead: 0.1 }],
  ["gpt-6.1-terra", { input: 1.0, output: 5.0, cacheWrite: 1.0, cacheRead: 0.05 }],
  ["gpt-6-terra", { input: 1.0, output: 5.0, cacheWrite: 1.0, cacheRead: 0.05 }],
  ["gpt-6-luna", { input: 0.1, output: 0.5, cacheWrite: 0.1, cacheRead: 0.01 }],
  ["gpt-5.6-astra", { input: 8.0, output: 40.0, cacheWrite: 8.0, cacheRead: 0.4 }],
  ["gpt-5.6-sol", { input: 2.0, output: 10.0, cacheWrite: 2.0, cacheRead: 0.1 }],
  ["gpt-5.6-terra", { input: 1.0, output: 5.0, cacheWrite: 1.0, cacheRead: 0.05 }],
  ["gpt-5.6-luna", { input: 0.1, output: 0.5, cacheWrite: 0.1, cacheRead: 0.01 }],
  ["gpt-5.5", { input: 1.75, output: 14.0, cacheWrite: 1.75, cacheRead: 0.175 }],
  ["gpt-5.4-mini", { input: 0.75, output: 4.5, cacheWrite: 0.75, cacheRead: 0.075 }],
  ["gpt-5.4-nano", { input: 0.2, output: 1.25, cacheWrite: 0.2, cacheRead: 0.02 }],
  ["gpt-5.4", { input: 2.5, output: 15.0, cacheWrite: 2.5, cacheRead: 0.25 }],
  ["gpt-5.3-codex", { input: 1.75, output: 14.0, cacheWrite: 1.75, cacheRead: 0.175 }],
  ["gpt-5.2-codex", { input: 1.75, output: 14.0, cacheWrite: 1.75, cacheRead: 0.175 }],
  ["gpt-5.2", { input: 1.75, output: 14.0, cacheWrite: 1.75, cacheRead: 0.175 }],
  ["gpt-5.1-codex-mini", { input: 0.25, output: 2.0, cacheWrite: 0.25, cacheRead: 0.025 }],
  ["gpt-5.1-codex", { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 }],
  ["gpt-5.1", { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 }],
  ["gpt-5-codex", { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 }],
  ["gpt-5-mini", { input: 0.25, output: 2.0, cacheWrite: 0.25, cacheRead: 0.025 }],
  ["gpt-5-nano", { input: 0.05, output: 0.4, cacheWrite: 0.05, cacheRead: 0.005 }],
  ["gpt-5", { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 }],
  ["gpt-4.1-mini", { input: 0.4, output: 1.6, cacheWrite: 0.4, cacheRead: 0.1 }],
  ["gpt-4.1-nano", { input: 0.1, output: 0.4, cacheWrite: 0.1, cacheRead: 0.025 }],
  ["gpt-4.1", { input: 2.0, output: 8.0, cacheWrite: 2.0, cacheRead: 0.5 }],
  ["gpt-4o-mini", { input: 0.15, output: 0.6, cacheWrite: 0.15, cacheRead: 0.075 }],
  ["gpt-4o", { input: 2.5, output: 10.0, cacheWrite: 2.5, cacheRead: 1.25 }],
  ["codex-mini", { input: 1.5, output: 6.0, cacheWrite: 1.5, cacheRead: 0.375 }],
  ["o4-mini", { input: 1.1, output: 4.4, cacheWrite: 1.1, cacheRead: 0.275 }],
  ["o3-mini", { input: 1.1, output: 4.4, cacheWrite: 1.1, cacheRead: 0.55 }],
  ["o3", { input: 2.0, output: 8.0, cacheWrite: 2.0, cacheRead: 0.5 }],

  // Google Gemini 4 / 3 / 2.x (includes Antigravity short aliases without `-4-`)
  ["gemini-4-hydrogen", { input: 1.5, output: 7.5, cacheWrite: 1.5, cacheRead: 0.075 }],
  ["gemini-4-helium", { input: 0.5, output: 2.5, cacheWrite: 0.5, cacheRead: 0.05 }],
  ["gemini-4-neon", { input: 3.0, output: 15.0, cacheWrite: 3.0, cacheRead: 0.15 }],
  ["gemini-4-argon", { input: 4.0, output: 20.0, cacheWrite: 4.0, cacheRead: 0.2 }],
  ["gemini-4-carbon", { input: 4.0, output: 20.0, cacheWrite: 4.0, cacheRead: 0.2 }],
  ["gemini-hydrogen", { input: 1.5, output: 7.5, cacheWrite: 1.5, cacheRead: 0.075 }],
  ["gemini-helium", { input: 0.5, output: 2.5, cacheWrite: 0.5, cacheRead: 0.05 }],
  ["gemini-neon", { input: 3.0, output: 15.0, cacheWrite: 3.0, cacheRead: 0.15 }],
  ["gemini-argon", { input: 4.0, output: 20.0, cacheWrite: 4.0, cacheRead: 0.2 }],
  ["gemini-carbon", { input: 4.0, output: 20.0, cacheWrite: 4.0, cacheRead: 0.2 }],
  ["gemini-3.8-flash", { input: 0.5, output: 3.0, cacheWrite: 0.5, cacheRead: 0.05 }],
  ["gemini-3.5-flash-lite", { input: 0.1, output: 0.4, cacheWrite: 0.1, cacheRead: 0.01 }],
  ["gemini-3.5-flash", { input: 0.3, output: 2.5, cacheWrite: 0.3, cacheRead: 0.03 }],
  ["gemini-3.1-pro", { input: 2.0, output: 12.0, cacheWrite: 2.0, cacheRead: 0.2 }],
  ["gemini-3-pro", { input: 2.0, output: 12.0, cacheWrite: 2.0, cacheRead: 0.2 }],
  ["gemini-3-flash", { input: 0.5, output: 3.0, cacheWrite: 0.5, cacheRead: 0.05 }],
  ["gemini-2.5-pro", { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 }],
  ["gemini-2.5-flash-lite", { input: 0.1, output: 0.4, cacheWrite: 0.1, cacheRead: 0.01 }],
  ["gemini-2.5-flash", { input: 0.3, output: 2.5, cacheWrite: 0.3, cacheRead: 0.03 }],
  ["gemini-2.0-flash", { input: 0.1, output: 0.4, cacheWrite: 0.1, cacheRead: 0.025 }],

  // DeepSeek V4 / V3 / R1
  ["deepseek-v4.1-flash", { input: 0.15, output: 0.6, cacheWrite: 0.15, cacheRead: 0.003 }],
  ["deepseek-v4-flash", { input: 0.15, output: 0.6, cacheWrite: 0.15, cacheRead: 0.003 }],
  ["deepseek-flash", { input: 0.15, output: 0.6, cacheWrite: 0.15, cacheRead: 0.003 }],
  ["deepseek-v4.1-pro", { input: 0.66, output: 1.98, cacheWrite: 0.66, cacheRead: 0.022 }],
  ["deepseek-v4-pro", { input: 0.66, output: 1.98, cacheWrite: 0.66, cacheRead: 0.022 }],
  ["deepseek-pro", { input: 0.66, output: 1.98, cacheWrite: 0.66, cacheRead: 0.022 }],
  ["deepseek-v3.2", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-v3", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-chat", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-reasoner", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-r1", { input: 0.55, output: 2.19, cacheWrite: 0.55, cacheRead: 0.14 }],

  // StepFun / Qwen / Moonshot / Zhipu / MiniMax
  ["step-5", { input: 1.0, output: 2.7, cacheWrite: 1.0, cacheRead: 0.1 }],
  ["qwen3-coder", { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.03 }],
  ["qwen3-max", { input: 1.2, output: 6.0, cacheWrite: 1.2, cacheRead: 0.24 }],
  ["kimi-k2.5", { input: 0.6, output: 3.0, cacheWrite: 0.6, cacheRead: 0.1 }],
  ["kimi-k2", { input: 0.6, output: 2.5, cacheWrite: 0.6, cacheRead: 0.15 }],
  ["glm-5.3-flash", { input: 0.2, output: 0.8, cacheWrite: 0.2, cacheRead: 0.04 }],
  ["glm-5", { input: 0.6, output: 2.2, cacheWrite: 0.6, cacheRead: 0.11 }],
  ["glm-4.7", { input: 0.6, output: 2.2, cacheWrite: 0.6, cacheRead: 0.11 }],
  ["glm-4.6", { input: 0.6, output: 2.2, cacheWrite: 0.6, cacheRead: 0.11 }],
  ["glm-4.5", { input: 0.6, output: 2.2, cacheWrite: 0.6, cacheRead: 0.11 }],
  ["minimax-m2.5", { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.03 }],
];

const MODEL_PRICE_ENTRIES: ReadonlyArray<readonly [string, ModelPriceRate]> = [...RAW_MODEL_PRICE_ENTRIES]
  .sort((left, right) => right[0].length - left[0].length);

const KNOWN_PROVIDER_PREFIX = /^(?:anthropic|openai|google|deepseek|openrouter|bedrock|vertex|azure|moonshot|qwen|zhipu|zai|minimax|x-ai|fireworks|together|groq)\//i;

/** Normalizes a raw model identifier into a canonical lowercase lookup string. */
export function normalizeModelIdentifier(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;

  // Strip stacked provider prefixes (e.g. "openrouter/anthropic/claude-sonnet-4-6")
  while (KNOWN_PROVIDER_PREFIX.test(value)) {
    value = value.replace(KNOWN_PROVIDER_PREFIX, "");
  }
  // Strip Bedrock regional prefixes like "us.anthropic.claude-sonnet-4-6-v1:0"
  value = value.replace(/^(?:us|eu|ap|global)\.(?:anthropic|amazon|meta)\./, "");
  value = value.replace(/^anthropic\./, "");
  // Strip Bedrock/OpenRouter colon suffixes except ":free" which marks zero-cost endpoints
  if (value.endsWith(":free")) return null;
  value = value.replace(/:[^/]+$/, "");
  // Normalize underscores and Claude dotted versions (e.g. "claude-opus-4.6" -> "claude-opus-4-6")
  value = value.replace(/_/g, "-");
  value = value.replace(/(claude-(?:opus|sonnet|haiku)-)(\d+)\.(\d+)/g, "$1$2-$3");
  value = value.replace(/(claude-)(\d+)\.(\d+)(-)/g, "$1$2-$3$4");
  // Strip trailing dated release / effort / preview tags
  value = value.replace(/(?:-\d{8}|-v\d+(?::\d+)?|-latest|-preview|-thinking|-tiered|-xhigh|-high|-medium|-low)+$/g, "");
  return value || null;
}

/** Models served from the user's own machine cost nothing per token, even when a hosted one shares their name. */
const LOCAL_RUNTIME_PREFIX = /^(?:local|localhost|ollama|lmstudio|lm-studio|llama\.cpp|llama-cpp|llamacpp|vllm|mlx)\//;

/**
 * Looks up the built-in USD/1M token rate for a model identifier, or null when unpriced.
 * Relay channels are named by the user (`gpt/gpt-6.2-sol`), so any prefix but a local runtime is ignored.
 */
export function lookupModelPrice(model: string | null | undefined): ModelPriceRate | null {
  const normalized = normalizeModelIdentifier(model);
  if (!normalized || LOCAL_RUNTIME_PREFIX.test(normalized)) return null;
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  for (const [prefix, rate] of MODEL_PRICE_ENTRIES) {
    if (
      name === prefix
      || name.startsWith(`${prefix}-`)
      || name.startsWith(`${prefix}.`)
    ) {
      return rate;
    }
  }
  return null;
}

export type PricedTokenUsageInput = Pick<
  TokenUsage,
  "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningOutputTokens"
> & {
  model?: string | null;
  estimatedCostUsd?: number | null;
};

function clampTokens(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export interface TokenCostBreakdown {
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheWriteUsd: number;
  readonly cacheReadUsd: number;
  readonly totalUsd: number;
  /** USD saved by cache hits compared to paying full input rate for those tokens. */
  readonly cacheSavingsUsd: number;
}

/**
 * Estimates per-bucket USD cost and cache savings for a single known model.
 * Returns `null` when the model has no built-in rate table entry.
 */
export function estimateTokenCostBreakdown(
  usage: Pick<
    TokenUsage,
    "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningOutputTokens"
  >,
  model: string | null | undefined,
): TokenCostBreakdown | null {
  const rate = lookupModelPrice(model);
  if (!rate) return null;

  const inputTokens = clampTokens(usage.inputTokens);
  const outputTokens = clampTokens(usage.outputTokens) + clampTokens(usage.reasoningOutputTokens);
  const cacheReadTokens = clampTokens(usage.cachedInputTokens);
  const cacheWriteTokens = clampTokens(usage.cacheCreationInputTokens);
  const cacheReadRate = rate.cacheRead ?? rate.input;
  const cacheWriteRate = rate.cacheWrite ?? rate.input;

  const inputUsd = roundUsd((inputTokens * rate.input) / TOKENS_PER_MILLION);
  const outputUsd = roundUsd((outputTokens * rate.output) / TOKENS_PER_MILLION);
  const cacheWriteUsd = roundUsd((cacheWriteTokens * cacheWriteRate) / TOKENS_PER_MILLION);
  const cacheReadUsd = roundUsd((cacheReadTokens * cacheReadRate) / TOKENS_PER_MILLION);
  const totalUsd = roundUsd(
    (inputTokens * rate.input
      + outputTokens * rate.output
      + cacheWriteTokens * cacheWriteRate
      + cacheReadTokens * cacheReadRate)
    / TOKENS_PER_MILLION,
  );
  const cacheSavingsUsd = roundUsd(
    Math.max(0, (cacheReadTokens * (rate.input - cacheReadRate)) / TOKENS_PER_MILLION),
  );

  return {
    inputUsd,
    outputUsd,
    cacheWriteUsd,
    cacheReadUsd,
    totalUsd,
    cacheSavingsUsd,
  };
}

/**
 * Estimates the USD cost of a single token usage record.
 * Uses an explicit reported cost when present; otherwise computes from disjoint token buckets
 * against the built-in model rate table. Returns `null` when the model is unknown/unpriced.
 */
export function estimateTokenUsageCostUsd(event: PricedTokenUsageInput): number | null {
  if (
    typeof event.estimatedCostUsd === "number"
    && Number.isFinite(event.estimatedCostUsd)
    && event.estimatedCostUsd >= 0
  ) {
    return roundUsd(event.estimatedCostUsd);
  }
  return estimateTokenCostBreakdown(event, event.model)?.totalUsd ?? null;
}

/** Sums estimated USD costs across records, returning `null` if no record had a known price. */
export function sumEstimatedCostUsd(
  events: ReadonlyArray<PricedTokenUsageInput>,
): number | null {
  let total = 0;
  let pricedCount = 0;
  for (const event of events) {
    const cost = estimateTokenUsageCostUsd(event);
    if (cost !== null) {
      total += cost;
      pricedCount += 1;
    }
  }
  return pricedCount > 0 ? roundUsd(total) : null;
}

/**
 * Qoder records opaque tier ids such as `qmodel_latest` instead of model names.
 * Labels come from the model table bundled with Qoder 2026-12; Qoder can point a
 * tier at a newer model later, so an old session shows the current label.
 */
const QODER_MODEL_TIERS: Readonly<Record<string, string>> = {
  cmodel: "cantus",
  dmodel: "deepseek-v4-pro",
  gmodel: "glm-5.3",
  gmodel_latest: "glm-5.4",
  hmodel: "hungerg",
  kmodel: "kimi-k2.8-preview",
  kmodel_latest: "kimi-k3.1-pro",
  lmodel: "qoduck",
  mmodel: "minimax-m3.1-flash",
  qmodel: "qwen3.7-plus",
  qmodel_38max: "qwen3.8-max",
  qmodel_latest: "qwen4-max",
  qmodel_latest_preview: "qwen4-max-preview",
  smodel: "sonus",
};

/** Unknown Qoder tiers stay whole: generic normalization would fold `mmodel_latest` into `mmodel`. */
const QODER_TIER_ID = /^[a-z]model(?:_[a-z0-9]+)*$/;

/**
 * Normalizes a raw model identifier into a canonical display and grouping key so
 * relay/provider variants (such as `claude-opus-5.5`, `claude-opus-5-5`, and
 * `anthropic/claude-opus-5-5-20260101`) merge into a single model row.
 */
export function canonicalModelName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const qoderModel = QODER_MODEL_TIERS[lower];
  if (qoderModel) return qoderModel;
  if (QODER_TIER_ID.test(lower)) return lower;
  if (trimmed.toLowerCase().endsWith(":free")) {
    const base = normalizeModelIdentifier(trimmed.slice(0, -5));
    return base ? `${base}:free` : trimmed.toLowerCase();
  }
  return normalizeModelIdentifier(trimmed) ?? trimmed.toLowerCase();
}

/**
 * Merges session model usage entries that resolve to the same canonical model key.
 */
export function mergeSessionModelUsages(
  models: readonly SessionModelUsage[] | null | undefined,
): SessionModelUsage[] {
  if (!models || models.length === 0) return [];
  const byModel = new Map<string, { calls: number; totalTokens: number; costSum: number; hasCost: boolean }>();
  for (const item of models) {
    const model = canonicalModelName(item.model);
    if (!model) continue;
    const entry = byModel.get(model) ?? { calls: 0, totalTokens: 0, costSum: 0, hasCost: false };
    entry.calls += clampTokens(item.calls);
    entry.totalTokens += clampTokens(item.totalTokens);
    if (typeof item.estimatedCostUsd === "number" && Number.isFinite(item.estimatedCostUsd) && item.estimatedCostUsd >= 0) {
      entry.costSum += item.estimatedCostUsd;
      entry.hasCost = true;
    }
    byModel.set(model, entry);
  }
  return [...byModel.entries()]
    .map(([model, entry]) => ({
      model,
      calls: entry.calls,
      totalTokens: entry.totalTokens,
      estimatedCostUsd: entry.hasCost ? roundUsd(entry.costSum) : null,
    }))
    .sort((left, right) =>
      right.totalTokens - left.totalTokens
      || right.calls - left.calls
      || left.model.localeCompare(right.model),
    );
}

/**
 * Aggregates per-model call counts, total tokens, and estimated USD cost for a
 * sequence of token events, ordered by token volume descending.
 */
export function summarizeModelUsage(
  events: ReadonlyArray<TokenUsageEvent>,
): SessionModelUsage[] {
  const byModel = new Map<string, { calls: number; totalTokens: number; costSum: number; hasCost: boolean }>();
  for (const event of events) {
    const model = canonicalModelName(event.model);
    if (!model) continue;
    const entry = byModel.get(model) ?? { calls: 0, totalTokens: 0, costSum: 0, hasCost: false };
    entry.calls += 1;
    entry.totalTokens += clampTokens(event.totalTokens);
    const cost = estimateTokenUsageCostUsd(event);
    if (cost !== null) {
      entry.costSum += cost;
      entry.hasCost = true;
    }
    byModel.set(model, entry);
  }
  return [...byModel.entries()]
    .map(([model, entry]) => ({
      model,
      calls: entry.calls,
      totalTokens: entry.totalTokens,
      estimatedCostUsd: entry.hasCost ? roundUsd(entry.costSum) : null,
    }))
    .sort((left, right) =>
      right.totalTokens - left.totalTokens
      || right.calls - left.calls
      || left.model.localeCompare(right.model),
    );
}
