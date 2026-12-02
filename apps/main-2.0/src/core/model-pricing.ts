import type { TokenUsage } from "./types";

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
  // Anthropic Claude 4.x / 3.x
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

  // OpenAI GPT-5 / Codex / GPT-4 / o-series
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

  // Google Gemini
  ["gemini-3.1-pro", { input: 2.0, output: 12.0, cacheWrite: 2.0, cacheRead: 0.2 }],
  ["gemini-3-pro", { input: 2.0, output: 12.0, cacheWrite: 2.0, cacheRead: 0.2 }],
  ["gemini-3-flash", { input: 0.5, output: 3.0, cacheWrite: 0.5, cacheRead: 0.05 }],
  ["gemini-2.5-pro", { input: 1.25, output: 10.0, cacheWrite: 1.25, cacheRead: 0.125 }],
  ["gemini-2.5-flash-lite", { input: 0.1, output: 0.4, cacheWrite: 0.1, cacheRead: 0.01 }],
  ["gemini-2.5-flash", { input: 0.3, output: 2.5, cacheWrite: 0.3, cacheRead: 0.03 }],
  ["gemini-2.0-flash", { input: 0.1, output: 0.4, cacheWrite: 0.1, cacheRead: 0.025 }],

  // DeepSeek
  ["deepseek-v3.2", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-v3", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-chat", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-reasoner", { input: 0.28, output: 0.42, cacheWrite: 0.28, cacheRead: 0.028 }],
  ["deepseek-r1", { input: 0.55, output: 2.19, cacheWrite: 0.55, cacheRead: 0.14 }],

  // Qwen / Moonshot / Zhipu / MiniMax
  ["qwen3-coder", { input: 0.3, output: 1.2, cacheWrite: 0.3, cacheRead: 0.03 }],
  ["qwen3-max", { input: 1.2, output: 6.0, cacheWrite: 1.2, cacheRead: 0.24 }],
  ["kimi-k2.5", { input: 0.6, output: 3.0, cacheWrite: 0.6, cacheRead: 0.1 }],
  ["kimi-k2", { input: 0.6, output: 2.5, cacheWrite: 0.6, cacheRead: 0.15 }],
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
  value = value.replace(/(?:-\d{8}|-v\d+(?::\d+)?|-latest|-preview|-thinking|-high|-medium|-low)+$/g, "");
  return value || null;
}

/** Looks up the built-in USD/1M token rate for a model identifier, or null when unpriced. */
export function lookupModelPrice(model: string | null | undefined): ModelPriceRate | null {
  const normalized = normalizeModelIdentifier(model);
  if (!normalized) return null;
  for (const [prefix, rate] of MODEL_PRICE_ENTRIES) {
    if (
      normalized === prefix
      || normalized.startsWith(`${prefix}-`)
      || normalized.startsWith(`${prefix}.`)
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
  const rate = lookupModelPrice(event.model);
  if (!rate) return null;

  const inputTokens = clampTokens(event.inputTokens);
  const outputTokens = clampTokens(event.outputTokens) + clampTokens(event.reasoningOutputTokens);
  const cacheReadTokens = clampTokens(event.cachedInputTokens);
  const cacheWriteTokens = clampTokens(event.cacheCreationInputTokens);

  const totalUsd =
    (inputTokens * rate.input
      + outputTokens * rate.output
      + cacheReadTokens * (rate.cacheRead ?? rate.input)
      + cacheWriteTokens * (rate.cacheWrite ?? rate.input))
    / TOKENS_PER_MILLION;

  return roundUsd(totalUsd);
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
