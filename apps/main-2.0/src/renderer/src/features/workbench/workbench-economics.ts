import type { AgentModelImport, AgentModelImportSource } from "../../../../core/agent-model-config";
import { canonicalModelName, lookupModelPrice } from "../../../../core/model-pricing";
import type {
  SessionPeriodModelStats,
  SessionPeriodProjectStats,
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
    previousCostUsd = typeof prev.estimatedCostUsd === "number" && Number.isFinite(prev.estimatedCostUsd)
      ? Math.max(0, prev.estimatedCostUsd)
      : prev.totalTokens === 0
        ? 0
        : null;
  }
  return { costUsd, cacheSavedUsd, previousCostUsd };
}

/**
 * Calibrates per-day token cost estimates against the period's model-attributed cost so daily
 * spend reflects the user's actual model mix (e.g. Opus vs DeepSeek) while keeping each day's
 * exact fresh-input, output, and cache-read proportions.
 */
export function computeDailyCostMultiplier(stats: SessionStats, periodCostUsd: number): number {
  if (stats.total.totalTokens <= 0 || periodCostUsd <= 0) return 1;
  const baseline = estimateSummaryEconomics(stats.total).costUsd;
  if (baseline <= 0.01) return 1;
  return Math.min(20, Math.max(0.02, periodCostUsd / baseline));
}

export function estimateCalibratedUsageCostUsd(
  usage: Pick<TokenUsage, "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningOutputTokens">,
  multiplier = 1,
): number {
  return estimateSummaryEconomics(usage).costUsd * (Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1);
}

export function sumDailyTokenUsage(
  days: readonly Pick<TokenUsage, "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationInputTokens" | "reasoningOutputTokens" | "totalTokens">[],
): TokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let reasoningOutputTokens = 0;
  let totalTokens = 0;
  for (const day of days) {
    inputTokens += Math.max(0, day.inputTokens);
    outputTokens += Math.max(0, day.outputTokens);
    cachedInputTokens += Math.max(0, day.cachedInputTokens);
    cacheCreationInputTokens += Math.max(0, day.cacheCreationInputTokens ?? 0);
    reasoningOutputTokens += Math.max(0, day.reasoningOutputTokens ?? 0);
    totalTokens += Math.max(0, day.totalTokens);
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    ...(cacheCreationInputTokens > 0 ? { cacheCreationInputTokens } : {}),
    reasoningOutputTokens,
    totalTokens,
  };
}

export type WorkbenchPrimaryMetric = "cost" | "tokens";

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
  rawCostSharePercent: number;
  tokenSharePercent: number;
  rawTokenSharePercent: number;
  cacheHitPercent: number | null;
  isUnpriced: boolean;
  gatewayP50TtftMs: number | null;
}

type SpendUsage = Pick<SessionPeriodModelStats, "estimatedCostUsd" | "totalTokens" | "inputTokens" | "cachedInputTokens" | "cacheCreationInputTokens">;

export function formatSharePercent(rawPercent: number): string {
  if (!Number.isFinite(rawPercent) || rawPercent <= 0) return "0.0%";
  if (rawPercent < 0.1) return "<0.1%";
  return `${(Math.round(rawPercent * 10) / 10).toFixed(1)}%`;
}

/** Share of spend (0 when nothing is priced — never substitutes token share), token share, and prompt cache hit rate. */
function withSpendShare<T extends SpendUsage>(items: readonly T[]): Array<T & {
  costSharePercent: number;
  rawCostSharePercent: number;
  tokenSharePercent: number;
  rawTokenSharePercent: number;
  cacheHitPercent: number | null;
}> {
  const totalCost = items.reduce((sum, item) => sum + Math.max(0, item.estimatedCostUsd), 0);
  const totalTokens = items.reduce((sum, item) => sum + Math.max(0, item.totalTokens), 0);
  return items.map((item) => {
    const rawTokenSharePercent = totalTokens > 0
      ? (Math.max(0, item.totalTokens) / totalTokens) * 100
      : 0;
    const rawCostSharePercent = totalCost > 0
      ? (Math.max(0, item.estimatedCostUsd) / totalCost) * 100
      : 0;
    const promptTokens = Math.max(0, item.inputTokens + item.cachedInputTokens + (item.cacheCreationInputTokens ?? 0));
    return {
      ...item,
      costSharePercent: Math.round(rawCostSharePercent * 10) / 10,
      rawCostSharePercent,
      tokenSharePercent: Math.round(rawTokenSharePercent * 10) / 10,
      rawTokenSharePercent,
      cacheHitPercent: promptTokens > 0 ? Math.round((Math.max(0, item.cachedInputTokens) / promptTokens) * 100) : null,
    };
  });
}

export function buildWorkbenchModelSpendRows(
  byModel: readonly SessionPeriodModelStats[] = [],
  gatewaySnapshot?: GatewaySnapshot | null,
  sortBy: WorkbenchPrimaryMetric = "cost",
): WorkbenchModelSpendRow[] {
  const gatewayByModel = new Map<string, number[]>();
  for (const req of gatewaySnapshot?.requests ?? []) {
    if (req.statusCode >= 400) continue;
    const model = canonicalModelName(req.upstreamModel) ?? canonicalModelName(req.requestedModel);
    if (!model) continue;
    if (typeof req.ttftMs !== "number" || !Number.isFinite(req.ttftMs) || req.ttftMs < 0) continue;
    const ttfts = gatewayByModel.get(model) ?? [];
    ttfts.push(req.ttftMs);
    gatewayByModel.set(model, ttfts);
  }

  return withSpendShare(byModel)
    .sort((left, right) =>
      sortBy === "tokens"
        ? right.totalTokens - left.totalTokens
          || right.estimatedCostUsd - left.estimatedCostUsd
          || left.model.localeCompare(right.model)
        : right.estimatedCostUsd - left.estimatedCostUsd
          || right.totalTokens - left.totalTokens
          || left.model.localeCompare(right.model),
    )
    .map((item) => {
      const ttfts = gatewayByModel.get(item.model);
      let gatewayP50TtftMs: number | null = null;
      if (ttfts && ttfts.length > 0) {
        const sorted = [...ttfts].sort((a, b) => a - b);
        gatewayP50TtftMs = Math.round(sorted[Math.max(0, Math.ceil(sorted.length * 0.5) - 1)]!);
      }
      const isUnpriced = item.estimatedCostUsd <= 0 && item.totalTokens > 0 && lookupModelPrice(item.model) === null;
      return { ...item, isUnpriced, tone: classifyModelSpendTone(item.model), gatewayP50TtftMs };
    });
}

/** Projects by spend (or tokens), named by their folder and, where that is not unique, by the one above it too. */
export function buildWorkbenchProjectSpendRows(
  byProject: readonly SessionPeriodProjectStats[] = [],
  sortBy: WorkbenchPrimaryMetric = "cost",
) {
  const name = (path: string, depth: number) => path.split(/[\\/]/u).filter(Boolean).slice(-depth).join("/") || path;
  const uses = new Map<string, number>();
  for (const { projectPath } of byProject) uses.set(name(projectPath, 1), (uses.get(name(projectPath, 1)) ?? 0) + 1);
  const rows = withSpendShare(byProject).map((item) => ({
    ...item,
    isUnpriced: item.estimatedCostUsd <= 0 && item.totalTokens > 0,
    label: name(item.projectPath, uses.get(name(item.projectPath, 1))! > 1 ? 2 : 1),
  }));
  if (sortBy === "tokens") {
    return rows.sort((left, right) =>
      right.totalTokens - left.totalTokens
      || right.estimatedCostUsd - left.estimatedCostUsd
      || left.label.localeCompare(right.label),
    );
  }
  return rows;
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  if (amount < 100) return `$${amount.toFixed(2)}`;
  if (amount < 1_000) return `$${Math.round(amount).toLocaleString()}`;
  return `$${(amount / 1_000).toFixed(1)}k`;
}

/** Formats USD with two fixed decimal places so tabular spend columns stay vertically aligned. */
export function formatUsdExact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Collapse to top 5 + summary row only when at least 8 rows exist (<=7 stay fully inline). */
export function shouldCollapseWorkbenchRows(totalCount: number, inlineLimit = 7): boolean {
  return totalCount > inlineLimit;
}

export function stripModelProviderPrefix(raw: string): string {
  return canonicalModelName(raw) ?? raw.trim();
}

const USD_TO_CNY = 7.25;

const IMPORT_SOURCE_TO_SESSION_SOURCES: Partial<Record<AgentModelImportSource, SessionSource[]>> = {
  "claude-code": ["claude-cli", "claude-app", "tclaude-cli"],
  codex: ["codex-cli", "codex-app", "tcodex-cli"],
  dsh: ["deepseek-cli"],
  zcode: ["zcode-cli"],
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

export type QuotaPoolRowTone = "active" | "low" | "cooling" | "standby" | "disabled";
export type QuotaPoolIssueKind = "auth_error" | "needs_refresh" | "depleted" | "low";
export type QuotaPoolValueStyle = "meter" | "balance" | "unlimited" | "muted";

export interface QuotaPoolRow {
  id: string;
  name: string;
  sublabel?: string;
  paceHint?: string;
  dotSource: "antigravity" | "claude" | "codex" | "deepseek" | "zcode" | "other";
  statusLabel: string;
  tone: QuotaPoolRowTone;
  issueKind?: QuotaPoolIssueKind;
  isPendingOrClosed?: boolean;
  quotaStyle: QuotaPoolValueStyle;
  fiveHourPercent: number | null;
  fiveHourTone?: QuotaPoolRowTone;
  fiveHourLabel: string;
  sevenDayLabel: string;
  sevenDayTone?: QuotaPoolRowTone;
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

function classifyDotSource(text: string): QuotaPoolRow["dotSource"] {
  const lower = text.toLowerCase();
  if (lower.includes("deepseek") || lower.includes("dsh")) {
    return "deepseek";
  }
  if (lower.includes("antigravity") || lower.includes("gemini")) {
    return "antigravity";
  }
  if (lower.includes("zcode")) {
    return "zcode";
  }
  if (
    lower.includes("openrouter") ||
    lower.includes("qwen") ||
    lower.includes("kimi") ||
    lower.includes("moonshot") ||
    lower.includes("glm")
  ) {
    return "other";
  }
  if (lower.includes("claude") || lower.includes("anthropic")) {
    return "claude";
  }
  if (lower.includes("codex") || lower.includes("openai") || lower.includes("gpt")) {
    return "codex";
  }
  return "other";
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

function formatWeeklyWindowLabel(
  percent: number | null | undefined,
  language: LanguageMode,
): string {
  const prefix = localize(language, "Wk", "周");
  if (percent === null || percent === undefined || !Number.isFinite(percent)) {
    return `${prefix} —`;
  }
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  return `${prefix} ${clamped}%`;
}

/** One subscription row; Antigravity yields one per model group because each group has its own limits. */
interface SubscriptionRowSpec {
  id: string;
  name: string;
  dotSource: QuotaPoolRow["dotSource"];
  quotas: UsageQuotaCard["quotas"];
}

function windowTone(percent: number): QuotaPoolRowTone {
  return percent <= 0 ? "cooling" : percent <= 25 ? "low" : "active";
}

const SEVEN_DAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function evaluateWeeklyPace(
  remainingPercent: number | null,
  resetsAt: string | undefined,
  language: LanguageMode,
  nowMs = Date.now(),
): { aheadOfPace: boolean; hint: string } | null {
  if (remainingPercent === null || remainingPercent <= 0 || !resetsAt) return null;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const remainingMs = resetMs - nowMs;
  if (remainingMs <= 0 || remainingMs >= SEVEN_DAY_WINDOW_MS) return null;
  const elapsedPct = ((SEVEN_DAY_WINDOW_MS - remainingMs) / SEVEN_DAY_WINDOW_MS) * 100;
  if (elapsedPct < 5) return null;
  const usedPct = 100 - remainingPercent;
  const deltaPct = Math.round(usedPct - elapsedPct);
  const roundedElapsed = Math.round(elapsedPct);
  const roundedUsed = Math.round(usedPct);
  if (deltaPct >= 18 && remainingPercent <= 55) {
    return {
      aheadOfPace: true,
      hint: localize(
        language,
        `Weekly usage ahead of pace (+${deltaPct}%: ${roundedUsed}% used at ${roundedElapsed}% of week)`,
        `周配额消耗超速（周期已过 ${roundedElapsed}%，已耗 ${roundedUsed}%，超速 +${deltaPct}%）`,
      ),
    };
  }
  if (deltaPct <= -10) {
    return {
      aheadOfPace: false,
      hint: localize(
        language,
        `Weekly quota in reserve (${remainingPercent}% left at ${roundedElapsed}% of week)`,
        `周配额富余（周期已过 ${roundedElapsed}%，仍余 ${remainingPercent}%）`,
      ),
    };
  }
  return {
    aheadOfPace: false,
    hint: localize(
      language,
      `Weekly pace steady (${remainingPercent}% left at ${roundedElapsed}% of week)`,
      `周配额配速平稳（周期已过 ${roundedElapsed}%，余 ${remainingPercent}%）`,
    ),
  };
}

function resolveBindingResetIso(
  fiveHourResetsAt: string | undefined,
  sevenDayResetsAt: string | undefined,
  fiveHourPct: number | null,
  sevenDayPct: number | null,
): { resetsAt: string | undefined; weeklyBlocked: boolean } {
  const weeklyExhausted = sevenDayPct !== null && sevenDayPct <= 0;
  const fiveHourExhausted = fiveHourPct !== null && fiveHourPct <= 0;
  if (weeklyExhausted && !fiveHourExhausted) {
    return { resetsAt: sevenDayResetsAt, weeklyBlocked: true };
  }
  if (weeklyExhausted && fiveHourExhausted) {
    const t5 = fiveHourResetsAt ? Date.parse(fiveHourResetsAt) : NaN;
    const t7 = sevenDayResetsAt ? Date.parse(sevenDayResetsAt) : NaN;
    if (Number.isFinite(t5) && Number.isFinite(t7)) {
      return { resetsAt: t7 >= t5 ? sevenDayResetsAt : fiveHourResetsAt, weeklyBlocked: t7 >= t5 };
    }
    return { resetsAt: sevenDayResetsAt ?? fiveHourResetsAt, weeklyBlocked: Boolean(sevenDayResetsAt) };
  }
  return { resetsAt: fiveHourResetsAt ?? sevenDayResetsAt, weeklyBlocked: false };
}

function subscriptionRowSpecs(card: UsageQuotaCard): SubscriptionRowSpec[] {
  const planSuffix = card.plan ? ` (${card.plan})` : "";
  if (card.provider === "claude-code") {
    return [{ id: "quota:claude-code", name: `Claude Code${planSuffix}`, dotSource: "claude", quotas: card.quotas }];
  }
  if (card.provider === "codex") {
    return [{ id: "quota:codex", name: `Codex${planSuffix}`, dotSource: "codex", quotas: card.quotas }];
  }
  // Only the Gemini group is shown; the Claude/GPT group duplicates the Claude Code subscription row.
  const gemini = card.quotas.filter((quota) => quota.group === "Gemini");
  return [{
    id: "quota:antigravity",
    name: gemini.length > 0 ? "Antigravity · Gemini" : `Antigravity${planSuffix}`,
    dotSource: "antigravity",
    quotas: gemini,
  }];
}

function rowFromSubscriptionCard(
  card: UsageQuotaCard,
  spec: SubscriptionRowSpec,
  language: LanguageMode,
  lastUsedAt: number,
  showWhenPending = false,
): QuotaPoolRow | null {
  if (card.status === "unsupported_api_key") return null;
  if (card.status === "not_configured" && !showWhenPending) return null;
  const l = (en: string, zh: string) => localize(language, en, zh);
  const fiveHour = spec.quotas.find((item) => item.key === "five_hour") ?? null;
  const sevenDay = spec.quotas.find((item) => item.key === "seven_day") ?? null;
  const dotSource = spec.dotSource;
  const baseName = spec.name;

  if (card.status !== "supported" || (!fiveHour && !sevenDay)) {
    const notRunning = card.provider === "antigravity" && card.errorKind === "transient";
    const errorDetail = !notRunning && card.status === "error" ? card.detail?.trim() : undefined;
    return {
      id: spec.id,
      name: baseName,
      sublabel: notRunning ? l("Open Antigravity to refresh", "打开 Antigravity 后刷新") : l("5h / Wk", "5h · 周"),
      ...(errorDetail ? { paceHint: errorDetail } : {}),
      dotSource,
      statusLabel: notRunning ? l("Closed", "未运行") : l("Check", "待刷新"),
      tone: notRunning ? "standby" : card.status === "error" ? "low" : "standby",
      isPendingOrClosed: true,
      ...(card.status === "error" && !notRunning ? { issueKind: "needs_refresh" as const } : {}),
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: notRunning ? "5h —" : card.status === "error" ? l("5h auth", "5h 需刷新") : "5h —",
      sevenDayLabel: formatWeeklyWindowLabel(null, language),
      resetLabel: "—",
      lastUsedAt,
      sortRank: card.status === "error" ? 2 : 4,
    };
  }

  const pct = fiveHour ? Math.max(0, Math.min(100, Math.round(fiveHour.remainingPercent))) : null;
  const pct7 = sevenDay ? Math.max(0, Math.min(100, Math.round(sevenDay.remainingPercent))) : null;
  // The tighter window decides usability: a full 5h window does not help once the weekly one is spent.
  const effectivePct = Math.min(pct ?? 100, pct7 ?? 100);
  const tone = windowTone(effectivePct);
  const statusLabel = tone === "cooling"
    ? l("Cooling", "冷却")
    : tone === "low"
      ? l("Low", "低余量")
      : l("Active", "活跃");

  const bindingReset = resolveBindingResetIso(fiveHour?.resetsAt, sevenDay?.resetsAt, pct, pct7);
  const pace = evaluateWeeklyPace(pct7, sevenDay?.resetsAt, language);
  const resetText = fiveHour?.stale
    ? l("Expired", "已过期")
    : formatShortQuotaReset(bindingReset.resetsAt, language);
  const baseSublabel = resetText && resetText !== "—"
    ? (fiveHour?.stale
        ? resetText
        : bindingReset.weeklyBlocked
          ? l(`Wk cap · ${resetText}`, `周限封顶 · ${resetText}重置`)
          : l(`Resets ${resetText}`, `${resetText}重置`))
    : bindingReset.weeklyBlocked
      ? l("Weekly cap reached", "周限已满")
      : l("5h / Wk", "5h · 周");
  const sublabel = pace?.aheadOfPace ? `${baseSublabel} · ${l("Wk fast", "周超速")}` : baseSublabel;
  const rawSevenDayTone = pct7 !== null ? windowTone(pct7) : undefined;
  const sevenDayTone =
    pace?.aheadOfPace && rawSevenDayTone === "active" ? "low" : rawSevenDayTone;

  return {
    id: spec.id,
    name: baseName,
    sublabel,
    ...(pace ? { paceHint: pace.hint } : {}),
    dotSource,
    statusLabel,
    tone,
    ...(tone === "cooling" ? { issueKind: "depleted" as const } : tone === "low" ? { issueKind: "low" as const } : {}),
    quotaStyle: pct !== null ? "meter" : "muted",
    fiveHourPercent: pct,
    fiveHourTone: pct !== null ? windowTone(pct) : "standby",
    fiveHourLabel: pct !== null ? `5h ${pct}%` : "5h —",
    sevenDayLabel: formatWeeklyWindowLabel(pct7, language),
    ...(sevenDayTone ? { sevenDayTone } : {}),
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
        sevenDayLabel: formatWeeklyWindowLabel(null, language),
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
      return formatWeeklyWindowLabel(probed.secondaryPercent, language);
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
      pct <= 0 || (!isFiveHourWindow && !isSevenDayOnlyWindow && probed.remaining !== undefined && probed.remaining <= 0);
    const isLow = !isDepleted && pct <= 25;
    const tone: QuotaPoolRowTone = isDepleted ? "cooling" : isLow ? "low" : base.tone === "standby" ? "active" : base.tone;
    const statusLabel = isDepleted
      ? l("Empty", "耗尽")
      : isLow
        ? l("Low", "低余量")
        : base.statusLabel;

    if (isSevenDayOnlyWindow) {
      const pct7 = Math.max(0, Math.min(100, Math.round(probed.secondaryPercent ?? pct)));
      return {
        ...base,
        ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
        tone,
        issueKind: isDepleted ? "depleted" : isLow ? "low" : undefined,
        statusLabel,
        quotaStyle: "balance",
        fiveHourPercent: null,
        fiveHourTone: "standby",
        fiveHourLabel: l("5h ∞", "5h 不限"),
        sevenDayLabel: formatWeeklyWindowLabel(pct7, language),
        sevenDayTone: windowTone(pct7),
        resetLabel: expirySuffix || base.resetLabel,
        sortRank: isDepleted ? 0 : isLow ? 1 : Math.min(base.sortRank, 2.2),
      };
    }

    if (isFiveHourWindow) {
      const pct7 =
        probed.secondaryPercent === undefined
          ? null
          : Math.max(0, Math.min(100, Math.round(probed.secondaryPercent)));
      const effectivePct = Math.min(pct, pct7 ?? 100);
      const effectiveDepleted = effectivePct <= 0;
      const effectiveLow = !effectiveDepleted && effectivePct <= 25;
      const effectiveTone: QuotaPoolRowTone = effectiveDepleted
        ? "cooling"
        : effectiveLow
          ? "low"
          : base.tone === "standby"
            ? "active"
            : base.tone;
      const effectiveStatus = effectiveDepleted
        ? l("Empty", "耗尽")
        : effectiveLow
          ? l("Low", "低余量")
          : base.statusLabel;
      return {
        ...base,
        ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
        tone: effectiveTone,
        issueKind: effectiveDepleted ? "depleted" : effectiveLow ? "low" : undefined,
        statusLabel: effectiveStatus,
        quotaStyle: "meter",
        fiveHourPercent: pct,
        fiveHourTone: windowTone(pct),
        fiveHourLabel: `5h ${pct}%`,
        sevenDayLabel: formatWeeklyWindowLabel(pct7, language),
        ...(pct7 !== null ? { sevenDayTone: windowTone(pct7) } : {}),
        resetLabel: expirySuffix || base.resetLabel,
        sortRank: effectiveDepleted ? 0 : effectiveLow ? 1 : Math.min(base.sortRank, 2.2),
      };
    }

    const remText = probed.remaining !== undefined ? formatPoolMoney(probed.remaining, currency) : `${pct}%`;
    return {
      ...base,
      ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
      tone,
      issueKind: isDepleted ? "depleted" : isLow ? "low" : undefined,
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
      issueKind: isDepleted ? "depleted" : isLow ? "low" : undefined,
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
      const pct7 =
        probed.secondaryPercent === undefined
          ? null
          : Math.max(0, Math.min(100, Math.round(probed.secondaryPercent)));
      return {
        ...base,
        ...(mergedSublabel ? { sublabel: mergedSublabel } : {}),
        quotaStyle: "unlimited",
        fiveHourPercent: null,
        fiveHourLabel: l("5h ∞", "5h 不限"),
        sevenDayLabel: pct7 !== null ? formatWeeklyWindowLabel(pct7, language) : l("Wk ∞", "周 不限"),
        ...(pct7 !== null ? { sevenDayTone: windowTone(pct7) } : {}),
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
      issueKind: "auth_error",
      statusLabel: l("Invalid", "失效"),
      quotaStyle: "muted",
      fiveHourPercent: null,
      fiveHourLabel: l("Invalid key", "Key 失效"),
      sevenDayLabel: isExplicitCc ? formatWeeklyWindowLabel(null, language) : (localSpend ?? base.sevenDayLabel),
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
    sevenDayLabel: isExplicitCc ? formatWeeklyWindowLabel(null, language) : (localSpend ?? base.sevenDayLabel),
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
  const useBaseSecondary = base.sevenDayLabel !== "—";
  const sevenDayTone = useBaseSecondary ? base.sevenDayTone : other.sevenDayTone;
  return {
    ...base,
    name: pickIncomingName ? incoming.name : existing.name,
    ...(sublabel ? { sublabel } : {}),
    sevenDayLabel: useBaseSecondary ? base.sevenDayLabel : other.sevenDayLabel,
    ...(sevenDayTone ? { sevenDayTone } : {}),
    ...(base.issueKind ? { issueKind: base.issueKind } : { issueKind: undefined }),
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
    const dotSource = classifyDotSource(`${imp.name} ${firstModel}`);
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

  const rowIndexByName = new Map<string, number[]>();
  const rowAccountKeys: Array<string | undefined> = [];

  function pushOrMergeRow(row: QuotaPoolRow, accountKeyId?: string): void {
    const normalizedName = row.name.trim().toLowerCase();
    if (accountKeyId) {
      const existingIdx = rowIndexByAccountKey.get(accountKeyId);
      if (existingIdx !== undefined) {
        rows[existingIdx] = mergeDuplicateAccountRow(rows[existingIdx]!, row);
        return;
      }
    }
    // Only merge by display name when neither row carries a conflicting account key fingerprint.
    const candidates = normalizedName ? (rowIndexByName.get(normalizedName) ?? []) : [];
    const compatibleIdx = candidates.find((candidateIdx) => {
      const candidateKey = rowAccountKeys[candidateIdx];
      return !(accountKeyId && candidateKey && accountKeyId !== candidateKey);
    });
    if (compatibleIdx !== undefined) {
      rows[compatibleIdx] = mergeDuplicateAccountRow(rows[compatibleIdx]!, row);
      if (accountKeyId) {
        rowAccountKeys[compatibleIdx] = accountKeyId;
        rowIndexByAccountKey.set(accountKeyId, compatibleIdx);
      }
      return;
    }
    const idx = rows.length;
    rowAccountKeys.push(accountKeyId);
    if (accountKeyId) rowIndexByAccountKey.set(accountKeyId, idx);
    if (normalizedName) {
      rowIndexByName.set(normalizedName, [...candidates, idx]);
    }
    rows.push(row);
  }

  const allClaudeTs = maxSessionActivity(["claude-cli", "claude-app", "tclaude-cli"]);
  const allCodexTs = maxSessionActivity(["codex-cli", "codex-app", "tcodex-cli"]);
  for (const provider of ["claude-code", "codex", "antigravity"] as const) {
    const card = quotas.providers.find((item) => item.provider === provider);
    if (!card) continue;
    const subLastUsed = provider === "claude-code"
      ? (hasCustomClaudeCli
          ? Math.max(maxSessionActivity(["claude-app"]), card.status === "supported" && allClaudeTs > 0 ? allClaudeTs - 1 : 0)
          : allClaudeTs)
      : provider === "codex"
        ? (hasCustomCodexCli
            ? Math.max(maxSessionActivity(["codex-app"]), card.status === "supported" && allCodexTs > 0 ? allCodexTs - 1 : 0)
            : allCodexTs)
        : maxSessionActivity(["antigravity", "antigravity-cli"]);
    const showWhenPending = provider === "claude-code" && !hasCustomClaudeCli && allClaudeTs > 0;
    for (const spec of subscriptionRowSpecs(card)) {
      const built = rowFromSubscriptionCard(card, spec, language, subLastUsed, showWhenPending);
      if (built) {
        pushOrMergeRow(built);
        seenKeys.add(built.name.toLowerCase());
      }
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
    const rowId = `gateway:${provider.id}`;
    const baseDedupeKey = `gw:${provider.name.toLowerCase()}::${provider.baseUrl.toLowerCase()}`;
    const probed = probedEntries[rowId] ?? probedEntries[baseDedupeKey];
    const accountKeyId = probed?.accountKeyId;
    const dedupeKey = accountKeyId ? `key:${accountKeyId}` : baseDedupeKey;
    if (!accountKeyId && seenKeys.has(baseDedupeKey)) continue;
    seenKeys.add(dedupeKey);
    const protocolHint = provider.protocol === "anthropic"
      ? "anthropic"
      : provider.protocol === "openai_responses"
        ? "codex"
        : "";
    const dotSource = classifyDotSource(`${provider.name} ${provider.defaultModel} ${protocolHint}`);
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
      accountKeyId,
    );
  }

  for (const saved of savedProviders ?? []) {
    const baseUrl = saved.config.customBaseUrl ?? "";
    const rowId = `saved:${saved.id}`;
    const baseDedupeKey = `gw:${saved.name.toLowerCase()}::${baseUrl.toLowerCase()}`;
    const probed = probedEntries[rowId] ?? probedEntries[baseDedupeKey];
    const accountKeyId = probed?.accountKeyId;
    if (!accountKeyId && seenKeys.has(baseDedupeKey)) continue;
    seenKeys.add(accountKeyId ? `key:${accountKeyId}` : baseDedupeKey);
    const dotSource: QuotaPoolRow["dotSource"] = saved.target === "claude" ? "claude" : "codex";
    const model = saved.config.customModel || "";
    pushOrMergeRow(
      applyProbedQuota(
        {
          id: rowId,
          name: saved.name,
          ...(model ? { sublabel: model } : {}),
          dotSource,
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
      accountKeyId,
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

    const dotSource = classifyDotSource(`${imp.name} ${firstModel}`);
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
