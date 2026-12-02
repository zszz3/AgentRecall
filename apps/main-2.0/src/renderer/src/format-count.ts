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
  if (formatted.startsWith("<")) return formatted;
  if (options.compact) return `~${formatted}`;
  return localize(language, `~${formatted}`, `约 ${formatted}`);
}

function trimCompactDecimal(value: number): string {
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}
