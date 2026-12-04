import { estimateTokenCostBreakdown } from "../../core/model-pricing";
import type { SessionModelUsage, TokenUsage } from "../../core/types";
import { localize, type LanguageMode } from "./language";

export function formatCompactNumber(value: number): string {
  const safeValue = Math.max(0, value);
  if (safeValue >= 1_000_000_000) return `${trimCompactDecimal(safeValue / 1_000_000_000)}B`;
  if (safeValue >= 1_000_000) return `${trimCompactDecimal(safeValue / 1_000_000)}M`;
  if (safeValue >= 1_000) return `${trimCompactDecimal(safeValue / 1_000)}K`;
  return String(Math.floor(safeValue));
}

export function formatTokenCount(value: number): string {
  return formatCompactNumber(value);
}

export function formatEstimatedCost(
  costUsd: number | null | undefined,
  options: { precise?: boolean } = {},
): string | null {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) return null;
  if (costUsd < 0.01) {
    if (!options.precise) return "<$0.01";
    return costUsd < 0.0001 ? "<$0.0001" : `$${costUsd.toFixed(4)}`;
  }
  return `$${costUsd.toFixed(2)}`;
}

export function formatApproxCost(
  costUsd: number | null | undefined,
  language: LanguageMode,
  options: { compact?: boolean; precise?: boolean } = {},
): string | null {
  const formatted = formatEstimatedCost(costUsd, { precise: options.precise });
  if (!formatted) return null;
  if (formatted.startsWith("<") || options.compact) return formatted;
  return localize(language, `~${formatted}`, `约 ${formatted}`);
}

const MODEL_PROVIDER_PREFIX = /^(?:anthropic|openai|google|deepseek|openrouter|bedrock|vertex|azure|moonshot|qwen|zhipu|zai|minimax|x-ai|fireworks|together|groq|stepfun)\//i;

export function formatModelDisplayName(raw: string): string {
  let name = raw.trim();
  while (MODEL_PROVIDER_PREFIX.test(name)) {
    name = name.replace(MODEL_PROVIDER_PREFIX, "");
  }
  name = name.replace(/^(?:us|eu|ap|global)\.[a-z0-9-]+\./i, "");
  name = name.replace(/-v\d+:\d+$/i, "");
  return name || raw.trim();
}

export function formatModelUsageTooltip(
  models: readonly SessionModelUsage[],
  language: LanguageMode,
): string {
  return models
    .map((entry) => {
      const parts = [
        entry.model,
        localize(
          language,
          entry.calls === 1 ? "1 call" : `${entry.calls} calls`,
          `${entry.calls} 次`,
        ),
      ];
      if (entry.totalTokens > 0) {
        parts.push(
          localize(
            language,
            `${formatTokenCount(entry.totalTokens)} tokens`,
            `${formatTokenCount(entry.totalTokens)} token`,
          ),
        );
      }
      const cost = formatApproxCost(entry.estimatedCostUsd, language, { precise: true });
      if (cost) parts.push(cost);
      return parts.join(" · ");
    })
    .join("\n");
}

export function formatCostBreakdownTooltip({
  estimatedCostUsd,
  tokenUsage,
  modelNames,
  models,
  language,
}: {
  estimatedCostUsd: number | null | undefined;
  tokenUsage?: Pick<
    TokenUsage,
    "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningOutputTokens"
  >;
  modelNames?: readonly string[];
  models?: readonly SessionModelUsage[];
  language: LanguageMode;
}): string | undefined {
  const detailedCost = formatEstimatedCost(estimatedCostUsd, { precise: true });
  if (!detailedCost) return undefined;
  const lines = [
    localize(
      language,
      `Estimated API cost: ${detailedCost} (standard list pricing)`,
      `估算 API 费用：${detailedCost}（按官方标准费率估算）`,
    ),
  ];

  const resolvedModelNames = modelNames ?? models?.map((entry) => entry.model) ?? [];
  if (tokenUsage && resolvedModelNames.length === 1) {
    const breakdown = estimateTokenCostBreakdown(tokenUsage, resolvedModelNames[0]);
    if (breakdown) {
      const savings = breakdown.cacheSavingsUsd >= 0.005
        ? formatEstimatedCost(breakdown.cacheSavingsUsd)
        : null;
      if (savings) {
        lines.push(
          localize(
            language,
            `Est. cache savings: ${savings}`,
            `缓存命中约省 ${savings}`,
          ),
        );
      }
      const bucketParts: string[] = [];
      const addBucket = (en: string, zh: string, amount: number): void => {
        const formatted = formatEstimatedCost(amount);
        if (formatted) bucketParts.push(`${localize(language, en, zh)} ${formatted}`);
      };
      addBucket("Input", "输入", breakdown.inputUsd);
      addBucket("Output", "输出", breakdown.outputUsd);
      addBucket("Cache write", "缓存写", breakdown.cacheWriteUsd);
      addBucket("Cache read", "缓存读", breakdown.cacheReadUsd);
      if (bucketParts.length > 0) lines.push(bucketParts.join(" · "));
    }
  } else if (models && models.length > 1) {
    const perModel = models
      .map((entry) => {
        const cost = formatEstimatedCost(entry.estimatedCostUsd, { precise: true });
        return cost ? `${formatModelDisplayName(entry.model)} ${cost}` : null;
      })
      .filter((item): item is string => item !== null);
    if (perModel.length > 0) lines.push(perModel.join(" · "));
  }

  return lines.join("\n");
}

function trimCompactDecimal(value: number): string {
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}
