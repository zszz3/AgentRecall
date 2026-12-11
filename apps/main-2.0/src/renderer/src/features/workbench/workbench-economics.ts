import type { AgentModelImport, AgentModelImportSource } from "../../../../core/agent-model-config";
import { canonicalModelName, mergeSessionModelUsages } from "../../../../core/model-pricing";
import type {
  SessionPeriodModelStats,
  SessionSearchResult,
  SessionSource,
  SessionSourceStats,
  SessionStats,
  SessionStatsSummary,
  TokenUsage,
  UsageQuotaCard,
  UsageQuotaSnapshot,
} from "../../../../core/types";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../../../shared/ipc/providers";
import type { PoolAccountQuotaEntry, PoolAccountQuotaSnapshot } from "../../../../shared/ipc/quota";
import { localize, type LanguageMode } from "../../language";
import { sourceUiFamily } from "../../session-ui";

interface PriceRatesPerMillion {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const RATES_BY_FAMILY: Record<string, PriceRatesPerMillion> = {
  claude: { input: 3.6, output: 16.5, cacheRead: 0.36, cacheWrite: 4.5 },
  codex: { input: 2.5, output: 10.0, cacheRead: 0.25, cacheWrite: 2.5 },
  deepseek: { input: 0.28, output: 1.1, cacheRead: 0.07, cacheWrite: 0.28 },
  default: { input: 2.2, output: 9.0, cacheRead: 0.22, cacheWrite: 2.2 },
};

function ratesForSource(source?: SessionSource | string): PriceRatesPerMillion {
  if (!source) return RATES_BY_FAMILY.default!;
  const lower = String(source).toLowerCase();
  if (lower.includes("claude")) return RATES_BY_FAMILY.claude!;
  if (lower.includes("codex")) return RATES_BY_FAMILY.codex!;
  if (lower.includes("deepseek") || lower.includes("dsh")) return RATES_BY_FAMILY.deepseek!;
  const family = sourceUiFamily(source as SessionSource);
  return RATES_BY_FAMILY[family] ?? RATES_BY_FAMILY.default!;
}

export function estimateSummaryEconomics(
  usage: Pick<TokenUsage, "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningOutputTokens">,
  source?: SessionSource | string,
): { costUsd: number; cacheSavedUsd: number } {
  const rates = ratesForSource(source);
  const inputM = Math.max(0, usage.inputTokens) / 1_000_000;
  const outputM = Math.max(0, usage.outputTokens + (usage.reasoningOutputTokens ?? 0)) / 1_000_000;
  const cachedM = Math.max(0, usage.cachedInputTokens) / 1_000_000;
  const cacheWriteM = Math.max(0, usage.cacheCreationInputTokens ?? 0) / 1_000_000;
  const costUsd = inputM * rates.input + outputM * rates.output + cachedM * rates.cacheRead + cacheWriteM * rates.cacheWrite;
  const cacheSavedUsd = Math.max(0, cachedM * (rates.input - rates.cacheRead));
  return { costUsd, cacheSavedUsd };
}

export interface WorkbenchEconomicsSummary {
  costUsd: number;
  cacheSavedUsd: number;
  previousCostUsd: number | null;
}

export function computeWorkbenchEconomics(stats: SessionStats): WorkbenchEconomicsSummary {
  let fallbackCostUsd = 0;
  let fallbackCacheSavedUsd = 0;
  if (stats.bySource.length > 0) {
    for (const row of stats.bySource as SessionSourceStats[]) {
      const part = estimateSummaryEconomics(row, row.source);
      fallbackCostUsd += part.costUsd;
      fallbackCacheSavedUsd += part.cacheSavedUsd;
    }
  } else {
    const total = estimateSummaryEconomics(stats.total);
    fallbackCostUsd = total.costUsd;
    fallbackCacheSavedUsd = total.cacheSavedUsd;
  }

  let costUsd = fallbackCostUsd;
  let cacheSavedUsd = fallbackCacheSavedUsd;
  if (stats.byModel && stats.byModel.length > 0) {
    let modelCostSum = 0;
    let modelSavedSum = 0;
    let modelTokenSum = 0;
    for (const item of stats.byModel) {
      modelCostSum += Math.max(0, item.estimatedCostUsd);
      modelSavedSum += Math.max(0, item.cacheSavingsUsd);
      modelTokenSum += Math.max(0, item.totalTokens);
    }
    const totalTokens = Math.max(0, stats.total.totalTokens);
    const unattributedRatio = totalTokens > modelTokenSum && totalTokens > 0
      ? (totalTokens - modelTokenSum) / totalTokens
      : 0;
    costUsd = modelCostSum + fallbackCostUsd * unattributedRatio;
    cacheSavedUsd = modelSavedSum + fallbackCacheSavedUsd * unattributedRatio;
  }

  let previousCostUsd: number | null = null;
  if (stats.previousTotal) {
    const prev: SessionStatsSummary = stats.previousTotal;
    previousCostUsd = estimateSummaryEconomics(prev).costUsd;
  }
  return { costUsd, cacheSavedUsd, previousCostUsd };
}

export type ModelSpendTone = "opus" | "sonnet" | "gpt" | "deepseek" | "gemini" | "other";

export function classifyModelSpendTone(model: string): ModelSpendTone {
  const lower = model.toLowerCase();
  if (lower.includes("opus")) return "opus";
  if (lower.includes("sonnet") || lower.includes("haiku") || lower.includes("claude")) return "sonnet";
  if (lower.includes("gpt") || lower.includes("codex") || /^o\d/.test(lower)) return "gpt";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("gemini")) return "gemini";
  return "other";
}

export interface WorkbenchModelSpendRow extends SessionPeriodModelStats {
  tone: ModelSpendTone;
  costSharePercent: number;
  cacheHitPercent: number | null;
  avgCostPerPromptUsd: number | null;
  avgStepsPerPrompt: number | null;
  cleanTurnPercent: number | null;
  gatewayAvgTokPerSec: number | null;
  gatewayP50TtftMs: number | null;
}

export function buildWorkbenchModelSpendRows(
  byModel: readonly SessionPeriodModelStats[] | undefined,
  gatewaySnapshot?: GatewaySnapshot | null,
): WorkbenchModelSpendRow[] {
  if (!byModel || byModel.length === 0) return [];
  const totalCost = byModel.reduce((sum, item) => sum + Math.max(0, item.estimatedCostUsd), 0);
  const totalTokens = byModel.reduce((sum, item) => sum + Math.max(0, item.totalTokens), 0);

  const gatewayByModel = new Map<string, { ttfts: number[]; speeds: number[] }>();
  for (const req of gatewaySnapshot?.requests ?? []) {
    if (req.statusCode >= 400) continue;
    const model = canonicalModelName(req.upstreamModel) ?? canonicalModelName(req.requestedModel);
    if (!model) continue;
    const bucket = gatewayByModel.get(model) ?? { ttfts: [], speeds: [] };
    if (typeof req.ttftMs === "number" && Number.isFinite(req.ttftMs) && req.ttftMs >= 0) {
      bucket.ttfts.push(req.ttftMs);
    }
    if (typeof req.outputTokensPerSec === "number" && Number.isFinite(req.outputTokensPerSec) && req.outputTokensPerSec > 0) {
      bucket.speeds.push(req.outputTokensPerSec);
    }
    gatewayByModel.set(model, bucket);
  }

  return [...byModel]
    .sort((left, right) =>
      right.estimatedCostUsd - left.estimatedCostUsd
      || right.totalTokens - left.totalTokens
      || left.model.localeCompare(right.model),
    )
    .map((item) => {
      const shareRatio = totalCost > 0
        ? Math.max(0, item.estimatedCostUsd) / totalCost
        : totalTokens > 0
          ? Math.max(0, item.totalTokens) / totalTokens
          : 0;
      const promptDenom = Math.max(
        0,
        item.inputTokens + item.cachedInputTokens + (item.cacheCreationInputTokens ?? 0),
      );
      const cacheHitPercent = promptDenom > 0
        ? Math.round((Math.max(0, item.cachedInputTokens) / promptDenom) * 100)
        : null;
      const avgCostPerPromptUsd = item.callCount > 0 && item.estimatedCostUsd > 0
        ? item.estimatedCostUsd / item.callCount
        : null;
      const evaluated = item.evaluatedTurnCount ?? 0;
      const avgStepsPerPrompt = evaluated > 0
        ? Math.round(((item.toolCallCount ?? 0) / evaluated) * 10) / 10
        : null;
      const cleanTurnPercent = evaluated > 0
        ? Math.round(((item.cleanTurnCount ?? 0) / evaluated) * 100)
        : null;

      const gw = gatewayByModel.get(item.model);
      let gatewayP50TtftMs: number | null = null;
      let gatewayAvgTokPerSec: number | null = null;
      if (gw) {
        if (gw.ttfts.length > 0) {
          const sorted = [...gw.ttfts].sort((a, b) => a - b);
          gatewayP50TtftMs = Math.round(sorted[Math.max(0, Math.ceil(sorted.length * 0.5) - 1)]!);
        }
        if (gw.speeds.length > 0) {
          gatewayAvgTokPerSec = Math.round(
            (gw.speeds.reduce((sum, v) => sum + v, 0) / gw.speeds.length) * 10,
          ) / 10;
        }
      }

      return {
        ...item,
        tone: classifyModelSpendTone(item.model),
        costSharePercent: Math.round(shareRatio * 1000) / 10,
        cacheHitPercent,
        avgCostPerPromptUsd,
        avgStepsPerPrompt,
        cleanTurnPercent,
        gatewayAvgTokPerSec,
        gatewayP50TtftMs,
      };
    });
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  if (amount < 100) return `$${amount.toFixed(2)}`;
  if (amount < 1_000) return `$${Math.round(amount).toLocaleString()}`;
  return `$${(amount / 1_000).toFixed(1)}k`;
}

export interface WorkbenchSessionModelEntry {
  model: string;
  calls: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

export function stripModelProviderPrefix(raw: string): string {
  return canonicalModelName(raw) ?? raw.trim();
}

export function formatWorkbenchSessionModel(
  models: readonly WorkbenchSessionModelEntry[] | undefined,
  language: LanguageMode,
): { label: string; extraCount: number; tooltip: string } | null {
  const merged = mergeSessionModelUsages(models);
  if (merged.length === 0) return null;
  const primary = merged[0];
  if (!primary || !primary.model.trim()) return null;
  const label = primary.model;
  const extraCount = Math.max(0, merged.length - 1);
  const tooltip = merged
    .map((entry) => {
      const callsText = localize(
        language,
        entry.calls === 1 ? "1 prompt" : `${entry.calls} prompts`,
        `${entry.calls} 次提问`,
      );
      const parts = [entry.model, callsText];
      if (entry.totalTokens > 0) {
        const tok = entry.totalTokens >= 1_000_000
          ? `${(entry.totalTokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
          : entry.totalTokens >= 1_000
            ? `${Math.round(entry.totalTokens / 1_000)}K`
            : String(entry.totalTokens);
        parts.push(localize(language, `${tok} tokens`, `${tok} token`));
      }
      if (typeof entry.estimatedCostUsd === "number" && entry.estimatedCostUsd > 0) {
        parts.push(formatUsd(entry.estimatedCostUsd));
      }
      return parts.join(" · ");
    })
    .join("\n");
  return { label, extraCount, tooltip };
}

export function estimateSessionCostUsd(
  session: Pick<SessionSearchResult, "tokenUsage" | "source">,
): number {
  if (!session.tokenUsage) return 0;
  const exact = (session.tokenUsage as { estimatedCostUsd?: number | null }).estimatedCostUsd;
  if (typeof exact === "number" && Number.isFinite(exact) && exact >= 0) {
    return exact;
  }
  return estimateSummaryEconomics(session.tokenUsage, session.source).costUsd;
}

const USD_TO_CNY = 7.25;

const IMPORT_SOURCE_TO_SESSION_SOURCES: Partial<Record<AgentModelImportSource, SessionSource[]>> = {
  "claude-code": ["claude-cli", "claude-app", "tclaude-cli"],
  codex: ["codex-cli", "codex-app", "tcodex-cli"],
  dsh: ["deepseek-cli"],
  zcode: ["zcode-cli"],
  stepcode: ["stepcode-claude", "stepcode-codex"],
  pi: ["pi-cli", "omp-cli"],
  opencode: ["opencode-cli"],
};

function estimateLocalSpendLabel(options: {
  sessionSources: SessionSource[];
  sourceShareCounts: Map<SessionSource, number>;
  deepseekDshCount: number;
  isDeepseekFamily: boolean;
  statsBySource: Map<SessionSource, SessionSourceStats>;
  modelHint: string;
  currency: "USD" | "CNY";
}): string | null {
  const {
    sessionSources,
    sourceShareCounts,
    deepseekDshCount,
    isDeepseekFamily,
    statsBySource,
    modelHint,
    currency,
  } = options;
  if (sessionSources.length === 0) return null;
  let costUsd = 0;
  let totalTokens = 0;
  let hasExclusiveSource = false;
  for (const src of sessionSources) {
    const share = sourceShareCounts.get(src) ?? 1;
    const exclusive =
      share <= 1 || (src === "deepseek-cli" && isDeepseekFamily && deepseekDshCount === 1);
    if (!exclusive) continue;
    hasExclusiveSource = true;
    const stat = statsBySource.get(src);
    if (!stat || stat.totalTokens <= 0) continue;
    totalTokens += stat.totalTokens;
    costUsd += estimateSummaryEconomics(stat, modelHint || src).costUsd;
  }
  if (!hasExclusiveSource) return null;
  if (totalTokens <= 0) {
    return formatPoolMoney(0, currency);
  }
  const amount = currency === "CNY" ? costUsd * USD_TO_CNY : costUsd;
  return `≈ ${formatPoolMoney(amount, currency)}`;
}

const CONTEXT_WINDOW_TOKENS = 200_000;

/**
 * Estimates active per-turn context fill (0..100%) against a standard 200k coding window.
 * Returns null when a session has no recorded token telemetry.
 */
export function estimateSessionContextPercent(
  session: Pick<SessionSearchResult, "tokenUsage" | "messageCount">,
): number | null {
  if (!session.tokenUsage) return null;
  const { inputTokens, cachedInputTokens, cacheCreationInputTokens = 0, totalTokens } = session.tokenUsage;
  if (totalTokens <= 0) return null;
  const totalPromptTokens = Math.max(0, inputTokens + cachedInputTokens + cacheCreationInputTokens);
  const assistantTurns = Math.max(1, Math.ceil(Math.max(1, session.messageCount) / 2));
  const avgTurnContext = totalPromptTokens > 0 ? totalPromptTokens / assistantTurns : totalTokens / assistantTurns;
  const pct = Math.round((avgTurnContext / CONTEXT_WINDOW_TOKENS) * 100);
  return Math.max(1, Math.min(99, pct));
}

export type QuotaPoolGroup = "claude" | "codex" | "other";
export type QuotaPoolRowTone = "active" | "low" | "cooling" | "standby" | "disabled";
export type QuotaPoolValueStyle = "meter" | "balance" | "unlimited" | "muted";

export interface QuotaPoolRow {
  id: string;
  name: string;
  sublabel?: string;
  group: QuotaPoolGroup;
  dotSource: "claude" | "codex" | "deepseek" | "other";
  statusLabel: string;
  tone: QuotaPoolRowTone;
  quotaStyle: QuotaPoolValueStyle;
  fiveHourPercent: number | null;
  fiveHourLabel: string;
  sevenDayLabel: string;
  resetLabel: string;
  lastUsedAt: number;
  sortRank: number;
}

export function formatPoolMoney(amount: number, currency: "USD" | "CNY" = "USD"): string {
  const symbol = currency === "CNY" ? "¥" : "$";
  if (!Number.isFinite(amount) || amount <= 0) return `${symbol}0.00`;
  if (amount < 0.01) return `<${symbol}0.01`;
  if (amount < 100) return `${symbol}${amount.toFixed(2)}`;
  if (amount < 10_000) return `${symbol}${amount.toFixed(1)}`;
  return `${symbol}${Math.round(amount).toLocaleString()}`;
}

function classifyGroup(text: string): { group: QuotaPoolGroup; dotSource: QuotaPoolRow["dotSource"] } {
  const lower = text.toLowerCase();
  if (lower.includes("deepseek") || lower.includes("dsh")) {
    return { group: "other", dotSource: "deepseek" };
  }
  if (
    lower.includes("openrouter") ||
    lower.includes("gemini") ||
    lower.includes("qwen") ||
    lower.includes("kimi") ||
    lower.includes("moonshot") ||
    lower.includes("glm")
  ) {
    return { group: "other", dotSource: "other" };
  }
  if (lower.includes("claude") || lower.includes("anthropic")) {
    return { group: "claude", dotSource: "claude" };
  }
  if (lower.includes("codex") || lower.includes("openai") || lower.includes("gpt")) {
    return { group: "codex", dotSource: "codex" };
  }
  return { group: "other", dotSource: "other" };
}

export function formatShortQuotaReset(resetsAt: string | undefined, language: LanguageMode): string {
  if (!resetsAt) return "—";
  const timestamp = Date.parse(resetsAt);
  if (!Number.isFinite(timestamp)) return "—";
  const minutes = Math.ceil((timestamp - Date.now()) / 60_000);
  if (minutes <= 0) return localize(language, "Reset due", "即将重置");
  if (minutes < 60) return localize(language, `${minutes}m`, `${minutes}m 后`);
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) {
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
  }
  const days = Math.ceil(hours / 24);
  return localize(language, `${days}d`, `${days}天后`);
}

function isCcSubscriptionLikeName(name: string): boolean {
  return /(?:^|[^a-z0-9])cc(?:\d+|[^a-z0-9]|$)|claude[\s_-]*code/i.test(name.trim());
}

function formatSevenDayWindowLabel(
  percent: number | null | undefined,
  language: LanguageMode,
): string {
  const prefix = localize(language, "7d", "7天");
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return `${prefix} —`;
  }
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  return `${prefix} ${clamped}%`;
}

function rowFromSubscriptionCard(
  card: UsageQuotaCard,
  language: LanguageMode,
  lastUsedAt: number,
  showWhenPending = false,
): QuotaPoolRow | null {
  if (card.status === "unsupported_api_key") return null;
  if (card.status === "not_configured" && !showWhenPending) return null;
  const l = (en: string, zh: string) => localize(language, en, zh);
  const fiveHour = card.quotas.find((item) => item.key === "five_hour") ?? null;
  const sevenDay = card.quotas.find((item) => item.key === "seven_day") ?? null;
  const group: QuotaPoolGroup = card.provider === "claude-code" ? "claude" : "codex";
  const dotSource = group;
  const planSuffix = card.plan ? ` (${card.plan})` : "";
  const baseName = card.provider === "claude-code" ? `Claude Code${planSuffix}` : `Codex${planSuffix}`;

  if (card.status !== "supported" || (!fiveHour && !sevenDay)) {
    return {
      id: `quota:${card.provider}`,
      name: baseName,
      sublabel: l("5h / 7d", "5h · 7天"),
      group,
      dotSource,
      statusLabel: l("Check", "待刷新"),
      tone: card.status === "error" ? "low" : "standby",
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: card.status === "error" ? l("5h auth", "5h 需刷新") : "5h —",
      sevenDayLabel: formatSevenDayWindowLabel(null, language),
      resetLabel: "—",
      lastUsedAt,
      sortRank: card.status === "error" ? 2 : 4,
    };
  }

  const pct = fiveHour ? Math.max(0, Math.min(100, Math.round(fiveHour.remainingPercent))) : null;
  const pct7 = sevenDay ? Math.max(0, Math.min(100, Math.round(sevenDay.remainingPercent))) : null;
  const effectivePct = pct ?? pct7 ?? 100;
  const tone: QuotaPoolRowTone = effectivePct <= 8
    ? "cooling"
    : effectivePct <= 25
      ? "low"
      : "active";
  const statusLabel = tone === "cooling"
    ? l("Cooling", "冷却")
    : tone === "low"
      ? l("Low", "低额")
      : l("Active", "活跃");

  const resetText = fiveHour?.stale
    ? l("Expired", "已过期")
    : formatShortQuotaReset(fiveHour?.resetsAt ?? sevenDay?.resetsAt, language);
  const sublabel = resetText && resetText !== "—"
    ? (fiveHour?.stale ? resetText : l(`Resets ${resetText}`, `${resetText}重置`))
    : l("5h / 7d", "5h · 7天");

  return {
    id: `quota:${card.provider}`,
    name: baseName,
    sublabel,
    group,
    dotSource,
    statusLabel,
    tone,
    quotaStyle: pct !== null ? "meter" : "balance",
    fiveHourPercent: pct,
    fiveHourLabel: pct !== null ? `5h ${pct}%` : "5h —",
    sevenDayLabel: formatSevenDayWindowLabel(pct7, language),
    resetLabel: resetText,
    lastUsedAt,
    sortRank: tone === "cooling" ? 0 : tone === "low" ? 1 : 2,
  };
}

function applyProbedQuota(
  base: Omit<QuotaPoolRow, "quotaStyle" | "fiveHourPercent" | "fiveHourLabel">,
  probed: PoolAccountQuotaEntry | undefined,
  poolQuotaLoading: boolean,
  language: LanguageMode,
  localSpendForCurrency: (currency: "USD" | "CNY") => string | null,
): QuotaPoolRow {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const isExplicitCc = isCcSubscriptionLikeName(base.name);

  if (base.tone === "disabled") {
    return {
      ...base,
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: l("Disabled", "已停用"),
    };
  }

  if (!probed) {
    if (isExplicitCc) {
      return {
        ...base,
        quotaStyle: "muted",
        fiveHourPercent: null,
        fiveHourLabel: poolQuotaLoading ? l("Querying…", "查询中…") : "5h —",
        sevenDayLabel: formatSevenDayWindowLabel(null, language),
      };
    }
    const fallbackUsed = localSpendForCurrency(base.dotSource === "deepseek" ? "CNY" : "USD");
    return {
      ...base,
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: poolQuotaLoading ? l("Querying…", "查询中…") : "—",
      sevenDayLabel: fallbackUsed ?? base.sevenDayLabel,
    };
  }

  const currency = probed.currency ?? (base.dotSource === "deepseek" ? "CNY" : "USD");
  const localSpend = localSpendForCurrency(currency);
  const formatSecondary = (fallback: string): string => {
    if (probed.secondaryPercent !== undefined) {
      return formatSevenDayWindowLabel(probed.secondaryPercent, language);
    }
    if (probed.used !== undefined && probed.used > 0) {
      return formatPoolMoney(probed.used, currency);
    }
    if (probed.secondaryAmount !== undefined && probed.secondaryAmount > 0 && probed.secondaryKind === "total_used") {
      return formatPoolMoney(probed.secondaryAmount, currency);
    }
    if (localSpend !== null) {
      return localSpend;
    }
    if (probed.used === 0) {
      return formatPoolMoney(0, currency);
    }
    return fallback;
  };

  const expirySuffix = probed.expiresAt ? formatShortQuotaReset(probed.expiresAt, language) : "";
  const mergedSublabel =
    expirySuffix && expirySuffix !== "—"
      ? base.sublabel
        ? `${base.sublabel} · ${expirySuffix}`
        : expirySuffix
      : base.sublabel;

  if (probed.kind === "quota") {
    const pct = Math.max(0, Math.min(100, Math.round(probed.remainingPercent ?? 0)));
    const isSevenDayOnlyWindow = probed.windowLabel === "7d";
    const isFiveHourWindow =
      !isSevenDayOnlyWindow &&
      (probed.windowLabel === "5h" ||
        (probed.remaining === undefined && probed.remainingPercent !== undefined) ||
        (probed.secondaryPercent !== undefined && probed.windowLabel !== "daily") ||
        (isExplicitCc && probed.windowLabel !== "daily"));
    const isDepleted =
      pct <= 8 || (!isFiveHourWindow && !isSevenDayOnlyWindow && probed.remaining !== undefined && probed.remaining <= 0);
    const isLow = !isDepleted && pct <= 25;
    const tone: QuotaPoolRowTone = isDepleted ? "cooling" : isLow ? "low" : base.tone === "standby" ? "active" : base.tone;
    const statusLabel = isDepleted
      ? l("Empty", "耗尽")
      : isLow
        ? l("Low", "低额")
        : base.statusLabel;

    if (isSevenDayOnlyWindow) {
      const pct7 = Math.max(0, Math.min(100, Math.round(probed.secondaryPercent ?? pct)));
      return {
        ...base,
        ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
        tone,
        statusLabel,
        quotaStyle: "balance",
        fiveHourPercent: null,
        fiveHourLabel: l("5h ∞", "5h 不限"),
        sevenDayLabel: formatSevenDayWindowLabel(pct7, language),
        resetLabel: expirySuffix || base.resetLabel,
        sortRank: isDepleted ? 0 : isLow ? 1 : Math.min(base.sortRank, 2.2),
      };
    }

    if (isFiveHourWindow) {
      return {
        ...base,
        ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
        tone,
        statusLabel,
        quotaStyle: "meter",
        fiveHourPercent: pct,
        fiveHourLabel: `5h ${pct}%`,
        sevenDayLabel: formatSevenDayWindowLabel(probed.secondaryPercent, language),
        resetLabel: expirySuffix || base.resetLabel,
        sortRank: isDepleted ? 0 : isLow ? 1 : Math.min(base.sortRank, 2.2),
      };
    }

    const remText = probed.remaining !== undefined ? formatPoolMoney(probed.remaining, currency) : `${pct}%`;
    return {
      ...base,
      ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
      tone,
      statusLabel,
      quotaStyle: "meter",
      fiveHourPercent: pct,
      fiveHourLabel: remText,
      sevenDayLabel: formatSecondary(base.sevenDayLabel),
      resetLabel: expirySuffix || base.resetLabel,
      sortRank: isDepleted ? 0 : isLow ? 1 : Math.min(base.sortRank, 2.2),
    };
  }

  if (probed.kind === "balance") {
    const rem = probed.remaining ?? 0;
    const lowThreshold = currency === "CNY" ? 10 : 2;
    const isDepleted = rem <= 0;
    const isLow = !isDepleted && rem < lowThreshold;
    const tone: QuotaPoolRowTone = isDepleted ? "cooling" : isLow ? "low" : base.tone === "standby" ? "active" : base.tone;
    const statusLabel = isDepleted
      ? l("Depleted", "欠费")
      : isLow
        ? l("Low", "低额")
        : base.statusLabel;
    return {
      ...base,
      ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
      tone,
      statusLabel,
      quotaStyle: "balance",
      fiveHourPercent: null,
      fiveHourLabel: l(`Bal ${formatPoolMoney(rem, currency)}`, `余额 ${formatPoolMoney(rem, currency)}`),
      sevenDayLabel: formatSecondary(formatPoolMoney(0, currency)),
      resetLabel: expirySuffix || base.resetLabel,
      sortRank: isDepleted ? 0 : isLow ? 1 : Math.min(base.sortRank, 2.3),
    };
  }

  if (probed.kind === "unlimited") {
    if (isExplicitCc) {
      return {
        ...base,
        ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
        quotaStyle: "unlimited",
        fiveHourPercent: null,
        fiveHourLabel: l("5h ∞", "5h 不限"),
        sevenDayLabel:
          probed.secondaryPercent !== undefined
            ? formatSevenDayWindowLabel(probed.secondaryPercent, language)
            : l("7d ∞", "7天 不限"),
        resetLabel: expirySuffix || base.resetLabel,
        sortRank: Math.min(base.sortRank, 2.5),
      };
    }
    return {
      ...base,
      ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
      quotaStyle: "unlimited",
      fiveHourPercent: null,
      fiveHourLabel: l("Unlimited", "无限额度"),
      sevenDayLabel: formatSecondary(formatPoolMoney(0, currency)),
      resetLabel: expirySuffix || base.resetLabel,
      sortRank: Math.min(base.sortRank, 2.5),
    };
  }

  if (probed.kind === "auth_error") {
    return {
      ...base,
      tone: "cooling",
      statusLabel: l("Invalid", "失效"),
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: l("Invalid key", "Key 失效"),
      sevenDayLabel: isExplicitCc ? formatSevenDayWindowLabel(null, language) : (localSpend ?? base.sevenDayLabel),
      sortRank: 1,
    };
  }

  if (probed.kind === "pay_as_you_go") {
    return {
      ...base,
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: l("Pay-as-you-go", "按量计费"),
      sevenDayLabel: localSpend ?? base.sevenDayLabel,
    };
  }

  return {
    ...base,
    quotaStyle: "muted",
    fiveHourPercent: null,
    fiveHourLabel: isExplicitCc ? "5h —" : "—",
    sevenDayLabel: isExplicitCc ? formatSevenDayWindowLabel(null, language) : (localSpend ?? base.sevenDayLabel),
  };
}

function scoreAccountDisplayName(name: string): number {
  const trimmed = name.trim();
  if (!trimmed) return -1;
  const lower = trimmed.toLowerCase();
  if (
    lower === "default" ||
    lower === "custom" ||
    lower === "custom claude" ||
    lower === "custom codex" ||
    trimmed === "新供应商" ||
    trimmed === "自定义"
  ) {
    return 0;
  }
  if (/^https?:\/\//i.test(trimmed) || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(trimmed)) {
    return 1;
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?$/i.test(trimmed)) {
    return 2;
  }
  return 3;
}

function mergeDuplicateAccountRow(existing: QuotaPoolRow, incoming: QuotaPoolRow): QuotaPoolRow {
  const pickIncomingName = scoreAccountDisplayName(incoming.name) > scoreAccountDisplayName(existing.name);
  const pickIncomingQuota =
    (existing.quotaStyle === "muted" && incoming.quotaStyle !== "muted") ||
    incoming.sortRank < existing.sortRank;
  const base = pickIncomingQuota ? incoming : existing;
  const other = pickIncomingQuota ? existing : incoming;
  // Merged keys of one account may serve different models; keep every model visible.
  const sublabel = [...new Set([base.sublabel, other.sublabel].flatMap((label) => label?.split(" · ") ?? []))].join(" · ");
  return {
    ...base,
    name: pickIncomingName ? incoming.name : existing.name,
    ...(sublabel ? { sublabel } : {}),
    sevenDayLabel: base.sevenDayLabel !== "—" ? base.sevenDayLabel : other.sevenDayLabel,
    lastUsedAt: Math.max(existing.lastUsedAt, incoming.lastUsedAt),
    sortRank: Math.min(existing.sortRank, incoming.sortRank),
  };
}

export function buildQuotaPoolRows(options: {
  quotas: UsageQuotaSnapshot;
  stats?: SessionStats | null;
  sessions?: readonly Pick<SessionSearchResult, "source" | "lastActivityAt">[] | null;
  gatewaySnapshot?: GatewaySnapshot | null;
  savedProviders?: SavedProvider[] | null;
  modelImports?: AgentModelImport[] | null;
  poolQuotas?: PoolAccountQuotaSnapshot | null;
  poolQuotaLoading?: boolean;
  language: LanguageMode;
}): QuotaPoolRow[] {
  const {
    quotas,
    stats,
    sessions,
    gatewaySnapshot,
    savedProviders,
    modelImports,
    poolQuotas,
    poolQuotaLoading = false,
    language,
  } = options;
  const l = (en: string, zh: string) => localize(language, en, zh);
  const rows: QuotaPoolRow[] = [];
  const seenKeys = new Set<string>();
  const rowIndexByAccountKey = new Map<string, number>();
  const probedEntries = poolQuotas?.entries ?? {};

  const statsBySource = new Map<SessionSource, SessionSourceStats>();
  for (const item of stats?.bySource ?? []) {
    statsBySource.set(item.source, item);
  }

  const latestSessionBySource = new Map<SessionSource, number>();
  for (const session of sessions ?? []) {
    const ts = session.lastActivityAt;
    if (Number.isFinite(ts) && ts > (latestSessionBySource.get(session.source) ?? 0)) {
      latestSessionBySource.set(session.source, ts);
    }
  }

  function maxSessionActivity(sources: readonly SessionSource[]): number {
    let maxTs = 0;
    for (const src of sources) {
      const ts = latestSessionBySource.get(src) ?? 0;
      if (ts > maxTs) maxTs = ts;
    }
    return maxTs;
  }

  const hasCustomClaudeCli = (modelImports ?? []).some((imp) => imp.sources.includes("claude-code"));
  const hasCustomCodexCli = (modelImports ?? []).some((imp) => imp.sources.includes("codex"));

  // Count how many imported accounts share each SessionSource so multi-provider config files do not duplicate identical totals.
  const sourceShareCounts = new Map<SessionSource, number>();
  let deepseekDshCount = 0;
  for (const imp of modelImports ?? []) {
    const firstModel = imp.choices[0]?.config.model ?? "";
    const { dotSource } = classifyGroup(`${imp.name} ${firstModel}`);
    if (dotSource === "deepseek" && imp.sources.includes("dsh")) {
      deepseekDshCount += 1;
    }
    const mapped = new Set<SessionSource>();
    for (const src of imp.sources) {
      for (const s of IMPORT_SOURCE_TO_SESSION_SOURCES[src] ?? []) {
        mapped.add(s);
      }
    }
    for (const s of mapped) {
      sourceShareCounts.set(s, (sourceShareCounts.get(s) ?? 0) + 1);
    }
  }

  const gatewayWiredSessionSources: SessionSource[] = [];
  if (gatewaySnapshot?.status.running) {
    for (const agent of gatewaySnapshot.agents ?? []) {
      if (!agent.wired) continue;
      if (agent.agentId === "claude-code") gatewayWiredSessionSources.push("claude-cli");
      else if (agent.agentId === "codex") gatewayWiredSessionSources.push("codex-cli", "codex-app");
      else if (agent.agentId === "deepseek-harness") gatewayWiredSessionSources.push("deepseek-cli");
      else if (agent.agentId === "pi") gatewayWiredSessionSources.push("pi-cli");
      else if (agent.agentId === "opencode") gatewayWiredSessionSources.push("opencode-cli");
    }
  }

  const rowIndexByName = new Map<string, number>();

  function pushOrMergeRow(row: QuotaPoolRow, accountKeyId?: string): void {
    const normalizedName = row.name.trim().toLowerCase();
    if (accountKeyId) {
      const existingIdx = rowIndexByAccountKey.get(accountKeyId);
      if (existingIdx !== undefined) {
        rows[existingIdx] = mergeDuplicateAccountRow(rows[existingIdx]!, row);
        return;
      }
    }
    const existingNameIdx = normalizedName ? rowIndexByName.get(normalizedName) : undefined;
    if (existingNameIdx !== undefined) {
      rows[existingNameIdx] = mergeDuplicateAccountRow(rows[existingNameIdx]!, row);
      if (accountKeyId) rowIndexByAccountKey.set(accountKeyId, existingNameIdx);
      return;
    }
    const idx = rows.length;
    if (accountKeyId) rowIndexByAccountKey.set(accountKeyId, idx);
    if (normalizedName) rowIndexByName.set(normalizedName, idx);
    rows.push(row);
  }

  const allClaudeTs = maxSessionActivity(["claude-cli", "claude-app", "tclaude-cli"]);
  const allCodexTs = maxSessionActivity(["codex-cli", "codex-app", "tcodex-cli"]);
  for (const provider of ["claude-code", "codex"] as const) {
    if (quotas.hiddenProviders?.includes(provider)) continue;
    const card = quotas.providers.find((item) => item.provider === provider);
    if (!card) continue;
    const subLastUsed = provider === "claude-code"
      ? (hasCustomClaudeCli
          ? Math.max(maxSessionActivity(["claude-app"]), card.status === "supported" && allClaudeTs > 0 ? allClaudeTs - 1 : 0)
          : allClaudeTs)
      : (hasCustomCodexCli
          ? Math.max(maxSessionActivity(["codex-app"]), card.status === "supported" && allCodexTs > 0 ? allCodexTs - 1 : 0)
          : allCodexTs);
    const showWhenPending = provider === "claude-code" && !hasCustomClaudeCli && allClaudeTs > 0;
    const built = rowFromSubscriptionCard(card, language, subLastUsed, showWhenPending);
    if (built) {
      pushOrMergeRow(built);
      seenKeys.add(built.name.toLowerCase());
    }
  }

  const gatewayConfig = gatewaySnapshot?.config;
  const primaryId = gatewayConfig?.primary?.providerId ?? null;
  const fallbackIds = new Set((gatewayConfig?.fallbacks ?? []).map((item) => item.providerId));
  const requestCounts = new Map<string, number>();
  const latestGatewayRequestByProvider = new Map<string, number>();
  for (const req of gatewaySnapshot?.requests ?? []) {
    requestCounts.set(req.upstreamProviderName, (requestCounts.get(req.upstreamProviderName) ?? 0) + 1);
    if (req.timestamp > (latestGatewayRequestByProvider.get(req.upstreamProviderName) ?? 0)) {
      latestGatewayRequestByProvider.set(req.upstreamProviderName, req.timestamp);
    }
  }

  for (const provider of gatewayConfig?.providers ?? []) {
    const dedupeKey = `gw:${provider.name.toLowerCase()}::${provider.baseUrl.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const protocolHint = provider.protocol === "anthropic"
      ? "anthropic"
      : provider.protocol === "openai_responses"
        ? "codex"
        : "";
    const { group, dotSource } = classifyGroup(`${provider.name} ${provider.defaultModel} ${protocolHint}`);
    const isPrimary = provider.id === primaryId;
    const isFallback = fallbackIds.has(provider.id);
    const reqCount = requestCounts.get(provider.name) ?? 0;
    const tone: QuotaPoolRowTone = !provider.enabled
      ? "disabled"
      : isPrimary
        ? "active"
        : "standby";
    const statusLabel = !provider.enabled
      ? l("Off", "已停用")
      : isPrimary
        ? l("Primary", "主力")
        : isFallback
          ? l("Fallback", "备援")
          : l("Standby", "待命");

    const rowId = `gateway:${provider.id}`;
    const probed = probedEntries[rowId] ?? probedEntries[dedupeKey];
    const gwSources = isPrimary ? gatewayWiredSessionSources : [];
    const gwLastUsed = !provider.enabled
      ? -1
      : Math.max(
          latestGatewayRequestByProvider.get(provider.name) ?? 0,
          gwSources.length > 0 ? maxSessionActivity(gwSources) : 0,
          probed?.lastActiveAt ?? 0,
        );
    pushOrMergeRow(
      applyProbedQuota(
        {
          id: rowId,
          name: provider.name,
          ...(provider.defaultModel ? { sublabel: provider.defaultModel } : {}),
          group,
          dotSource,
          statusLabel,
          tone,
          sevenDayLabel: reqCount > 0 ? l(`${reqCount} req`, `${reqCount} 请求`) : "—",
          resetLabel: "",
          lastUsedAt: gwLastUsed,
          sortRank: !provider.enabled ? 5 : isPrimary ? 2 : 3,
        },
        probed,
        poolQuotaLoading,
        language,
        (currency) =>
          stats
            ? estimateLocalSpendLabel({
                sessionSources: gwSources,
                sourceShareCounts: new Map(),
                deepseekDshCount: 0,
                isDeepseekFamily: dotSource === "deepseek",
                statsBySource,
                modelHint: provider.defaultModel || provider.name,
                currency,
              })
            : null,
      ),
      probed?.accountKeyId,
    );
  }

  for (const saved of savedProviders ?? []) {
    const baseUrl = saved.config.customBaseUrl ?? "";
    const dedupeKey = `gw:${saved.name.toLowerCase()}::${baseUrl.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const group: QuotaPoolGroup = saved.target === "claude" ? "claude" : "codex";
    const model = saved.config.customModel || "";
    const rowId = `saved:${saved.id}`;
    const probed = probedEntries[rowId] ?? probedEntries[dedupeKey];
    pushOrMergeRow(
      applyProbedQuota(
        {
          id: rowId,
          name: saved.name,
          ...(model ? { sublabel: model } : {}),
          group,
          dotSource: group,
          statusLabel: l("Saved", "备用"),
          tone: "standby",
          sevenDayLabel: "—",
          resetLabel: "",
          lastUsedAt: probed?.lastActiveAt ?? 0,
          sortRank: 4.2,
        },
        probed,
        poolQuotaLoading,
        language,
        () => null,
      ),
      probed?.accountKeyId,
    );
  }

  for (const imp of modelImports ?? []) {
    const firstModel = imp.choices[0]?.config.model ?? "";
    const baseUrl = imp.choices[0]?.config.baseUrl ?? imp.host;
    const dedupeKey = `gw:${imp.name.toLowerCase()}::${baseUrl.toLowerCase()}`;
    const rowId = `import:${imp.id}`;
    const lookupKey = `imp:${imp.name.toLowerCase()}::${imp.host.toLowerCase()}`;
    const probed = probedEntries[rowId] ?? probedEntries[lookupKey] ?? probedEntries[dedupeKey];
    const accountKeyId = probed?.accountKeyId;

    if (!accountKeyId && seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const { group, dotSource } = classifyGroup(`${imp.name} ${firstModel}`);
    const mappedSessionSources = [
      ...new Set(imp.sources.flatMap((src) => IMPORT_SOURCE_TO_SESSION_SOURCES[src] ?? [])),
    ];

    let importLastUsed = probed?.lastActiveAt ?? 0;
    const activeTags = new Set<string>(probed?.activeSources ?? []);
    if (imp.sources.includes("claude-code")) activeTags.add("claude-code");
    if (imp.sources.includes("codex")) activeTags.add("codex");
    for (const tag of activeTags) {
      const tagSources = IMPORT_SOURCE_TO_SESSION_SOURCES[tag as AgentModelImportSource];
      if (tagSources) {
        importLastUsed = Math.max(importLastUsed, maxSessionActivity(tagSources));
      }
    }
    for (const s of mappedSessionSources) {
      const share = sourceShareCounts.get(s) ?? 1;
      const exclusive = share <= 1 || (s === "deepseek-cli" && dotSource === "deepseek" && deepseekDshCount === 1);
      if (exclusive) {
        importLastUsed = Math.max(importLastUsed, latestSessionBySource.get(s) ?? 0);
      }
    }

    pushOrMergeRow(
      applyProbedQuota(
        {
          id: rowId,
          name: imp.name,
          ...(firstModel ? { sublabel: firstModel } : {}),
          group,
          dotSource,
          statusLabel: l("Local", "本机"),
          tone: "standby",
          sevenDayLabel: "—",
          resetLabel: "",
          lastUsedAt: importLastUsed,
          sortRank: 4,
        },
        probed,
        poolQuotaLoading,
        language,
        (currency) =>
          stats
            ? estimateLocalSpendLabel({
                sessionSources: mappedSessionSources,
                sourceShareCounts,
                deepseekDshCount,
                isDeepseekFamily: dotSource === "deepseek",
                statsBySource,
                modelHint: `${imp.name} ${firstModel}`,
                currency,
              })
            : null,
      ),
      accountKeyId,
    );
  }

  return rows.sort((left, right) => {
    if ((left.tone === "disabled") !== (right.tone === "disabled")) {
      return left.tone === "disabled" ? 1 : -1;
    }
    // Keep accounts with known balance/quota/meter ahead of rows without a found balance ("—" / pay-as-you-go).
    const leftHasQuota = left.quotaStyle !== "muted";
    const rightHasQuota = right.quotaStyle !== "muted";
    if (leftHasQuota !== rightHasQuota) {
      return leftHasQuota ? -1 : 1;
    }
    if (right.lastUsedAt !== left.lastUsedAt) {
      return right.lastUsedAt - left.lastUsedAt;
    }
    return left.sortRank - right.sortRank || left.name.localeCompare(right.name);
  });
}
