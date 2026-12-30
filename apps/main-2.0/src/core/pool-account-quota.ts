import type { PoolAccountQuotaEntry, PoolAccountQuotaSnapshot } from "../shared/ipc/quota";

export interface CcSwitchUsageAuth {
  accessToken?: string;
  userId?: string;
  baseUrl?: string;
  customUrlTemplate?: string;
  unit?: "USD" | "CNY";
}

export interface PoolQuotaProbeTarget {
  key: string;
  lookupKey?: string;
  accountKeyId?: string;
  name: string;
  provider?: string;
  baseUrl: string;
  extraBaseUrls?: string[];
  apiKey: string;
  ccSwitchUsage?: CcSwitchUsageAuth;
  localLastUsedAt?: number;
  activeSources?: string[];
}

export interface PoolQuotaProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  concurrency?: number;
  now?: () => number;
  force?: boolean;
  previousSnapshot?: PoolAccountQuotaSnapshot | null;
  onProgress?: (snapshot: PoolAccountQuotaSnapshot) => void;
}

type BareQuotaResult = Omit<PoolAccountQuotaEntry, "key" | "lookupKey" | "accountKeyId">;

const DEFAULT_TIMEOUT_MS = 4_500;
const DEFAULT_CONCURRENCY = 8;
const NEW_API_QUOTA_PER_UNIT = 500_000;
const UNLIMITED_USD_THRESHOLD = 10_000_000;
const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";

/** Official chat hosts that bill per token on a web console without a public Bearer-key balance endpoint. */
const PAY_AS_YOU_GO_HOSTS = new Set([
  "api.anthropic.com",
  "api.openai.com",
  "generativelanguage.googleapis.com",
  "api.groq.com",
  "api.mistral.ai",
  "api.x.ai",
  "api.together.xyz",
  "api.fireworks.ai",
  "integrate.api.nvidia.com",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const cleaned = value.trim().replace(/^[$¥￥,\s]+/, "").replace(/,/g, "");
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sanitizeMessage(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9._-]+/g, "sk-[redacted]")
    .slice(0, 160);
}

function extractOrigin(baseUrl: string, provider?: string): string | null {
  const trimmed = baseUrl.trim();
  if (trimmed && URL.canParse(trimmed)) {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  }
  const p = (provider ?? "").trim().toLowerCase();
  if (p === "deepseek") return "https://api.deepseek.com";
  if (p === "openrouter") return "https://openrouter.ai";
  if (p === "moonshotai" || p === "moonshotai-cn" || p === "kimi") return "https://api.moonshot.cn";
  if (p === "siliconflow") return "https://api.siliconflow.cn";
  if (p === "stepfun") return "https://api.stepfun.com";
  if (p === "novita") return "https://api.novita.ai";
  if (p === "anthropic") return "https://api.anthropic.com";
  if (p === "openai") return "https://api.openai.com";
  if (p === "google" || p === "gemini") return "https://generativelanguage.googleapis.com";
  return null;
}

function normalizeCurrency(unit: unknown, fallback: "USD" | "CNY" = "USD"): "USD" | "CNY" {
  const s = typeof unit === "string" ? unit.trim().toUpperCase() : "";
  if (s === "CNY" || s === "RMB" || s === "¥" || s === "￥") return "CNY";
  if (s === "USD" || s === "$") return "USD";
  return fallback;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string },
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "cc-switch/1.0 AgentRecall/2.0",
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    if (!text.trim()) {
      return { status: response.status, ok: response.ok, body: null };
    }
    const trimmed = text.trimStart();
    if (contentType.includes("text/html") || trimmed.startsWith("<!DOCTYPE") || trimmed.startsWith("<html")) {
      return { status: response.status, ok: false, body: null };
    }
    try {
      return { status: response.status, ok: response.ok, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, ok: false, body: null };
    }
  } finally {
    clearTimeout(timer);
  }
}

function formatDateIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseFlexibleTimestampIso(
  raw: unknown,
  nowMs: number,
  relativeSeconds?: unknown,
): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw >= 10_000_000_000 ? raw : raw * 1_000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric >= 10_000_000_000 ? numeric : numeric * 1_000;
      return new Date(ms).toISOString();
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return new Date(parsed).toISOString();
    }
  }
  const rel = asNumber(relativeSeconds);
  if (rel !== undefined && rel >= 0) {
    return new Date(nowMs + rel * 1_000).toISOString();
  }
  return undefined;
}

function windowRemainingPercent(win: Record<string, unknown> | null): number | undefined {
  if (!win) return undefined;
  const used =
    asNumber(win.used_percent) ??
    asNumber(win.used_percentage) ??
    asNumber(win.utilization);
  if (used !== undefined) {
    return Math.max(0, Math.min(100, Math.round(100 - used)));
  }
  const rem =
    asNumber(win.remaining_percent) ??
    asNumber(win.remaining_percentage) ??
    asNumber(win.percent_left);
  if (rem !== undefined) {
    return Math.max(0, Math.min(100, Math.round(rem)));
  }
  const limit = asNumber(win.limit);
  if (limit !== undefined && limit > 0) {
    const winUsed = asNumber(win.used) ?? 0;
    const winRem = asNumber(win.remaining) ?? Math.max(0, limit - winUsed);
    return Math.max(0, Math.min(100, Math.round((Math.max(0, winRem) / limit) * 100)));
  }
  return undefined;
}

function normalizeWindowKind(raw: string | undefined): "5h" | "7d" | "daily" | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "5h" || key === "5hwindow" || key === "fivehour" || key === "300m") return "5h";
  if (key === "7d" || key === "7dwindow" || key === "sevenday" || key === "weekly" || key === "1w") return "7d";
  if (key === "1d" || key === "24h" || key === "daily") return "daily";
  return undefined;
}

function parseAnthropicOAuthWindows(
  root: Record<string, unknown>,
  nowMs: number,
): { windowLabel: "5h" | "7d"; remainingPercent: number; secondaryPercent?: number; expiresAt?: string } | null {
  const data = asRecord(root.data);
  const containers = [
    root,
    data,
    asRecord(root.rate_limits),
    asRecord(data?.rate_limits),
    asRecord(root.oauth_usage),
    asRecord(data?.oauth_usage),
    asRecord(root.claude_usage),
    asRecord(data?.claude_usage),
  ].filter((item): item is Record<string, unknown> => item !== null);

  for (const container of containers) {
    const fiveHourWin =
      asRecord(container.five_hour) ??
      asRecord(container.fiveHour) ??
      asRecord(container.sessionWindow) ??
      asRecord(container.window_5h);
    const sevenDayWin =
      asRecord(container.seven_day) ??
      asRecord(container.sevenDay) ??
      asRecord(container.seven_day_opus) ??
      asRecord(container.seven_day_sonnet) ??
      asRecord(container.weeklyWindow) ??
      asRecord(container.window_7d);
    const fiveHourPct = windowRemainingPercent(fiveHourWin);
    const sevenDayPct = windowRemainingPercent(sevenDayWin);
    if (fiveHourPct === undefined && sevenDayPct === undefined) continue;

    const expiresAt = parseFlexibleTimestampIso(
      fiveHourWin?.resets_at ??
        fiveHourWin?.reset_at ??
        sevenDayWin?.resets_at ??
        sevenDayWin?.reset_at,
      nowMs,
      fiveHourWin?.reset_after_seconds ?? sevenDayWin?.reset_after_seconds,
    );
    if (fiveHourPct !== undefined) {
      return {
        windowLabel: "5h",
        remainingPercent: fiveHourPct,
        ...(sevenDayPct !== undefined ? { secondaryPercent: sevenDayPct } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      };
    }
    return {
      windowLabel: "7d",
      remainingPercent: sevenDayPct!,
      secondaryPercent: sevenDayPct!,
      ...(expiresAt ? { expiresAt } : {}),
    };
  }
  return null;
}

function startOfLocalDayMs(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function parseSub2ApiUsageActivity(
  root: Record<string, unknown>,
  nowMs: number,
): { periodUsedCost?: number; lastActiveAt?: number } {
  const data = asRecord(root.data) ?? root;
  const usageObj = asRecord(root.usage) ?? asRecord(data.usage);
  const todayObj = asRecord(usageObj?.today);
  const totalObj = asRecord(usageObj?.total);

  const todayRequests = asNumber(todayObj?.requests) ?? 0;
  const todayTokens = asNumber(todayObj?.total_tokens) ?? 0;
  const todayCost = asNumber(todayObj?.actual_cost) ?? asNumber(todayObj?.cost);
  const totalRequests = asNumber(totalObj?.requests) ?? 0;
  const totalTokens = asNumber(totalObj?.total_tokens) ?? 0;
  const totalCost = asNumber(totalObj?.actual_cost) ?? asNumber(totalObj?.cost);
  const rpm = asNumber(usageObj?.rpm) ?? 0;
  const tpm = asNumber(usageObj?.tpm) ?? 0;

  const dailyList = Array.isArray(root.daily_usage)
    ? root.daily_usage
    : Array.isArray(data.daily_usage)
      ? data.daily_usage
      : null;

  let sevenDayCost: number | undefined;
  let latestDailyMs = 0;
  if (dailyList && dailyList.length > 0) {
    let sum = 0;
    let hasNumericCost = false;
    for (const rawItem of dailyList) {
      const point = asRecord(rawItem);
      if (!point) continue;
      const pointCost = asNumber(point.actual_cost) ?? asNumber(point.cost);
      if (pointCost !== undefined) {
        sum += Math.max(0, pointCost);
        hasNumericCost = true;
      }
      const pointReq = asNumber(point.requests) ?? 0;
      const pointTok = asNumber(point.total_tokens) ?? 0;
      if (pointReq > 0 || pointTok > 0 || (pointCost ?? 0) > 0) {
        const dateStr = asString(point.date);
        const parsedDate = dateStr ? Date.parse(dateStr) : Number.NaN;
        if (Number.isFinite(parsedDate) && parsedDate > latestDailyMs) {
          latestDailyMs = Math.min(nowMs, parsedDate);
        }
      }
    }
    if (hasNumericCost) {
      sevenDayCost = sum;
    }
  }

  let lastActiveAt: number | undefined;
  if (rpm > 0 || tpm > 0) {
    lastActiveAt = nowMs;
  } else if (todayRequests > 0 || todayTokens > 0 || (todayCost ?? 0) > 0) {
    lastActiveAt = Math.max(startOfLocalDayMs(nowMs), latestDailyMs);
  } else if (latestDailyMs > 0) {
    lastActiveAt = latestDailyMs;
  } else if (totalRequests > 0 || totalTokens > 0 || (totalCost ?? 0) > 0) {
    lastActiveAt = 1_000;
  }

  const periodUsedCost =
    sevenDayCost !== undefined
      ? sevenDayCost
      : todayCost !== undefined && todayCost > 0
        ? todayCost
        : totalCost;

  return {
    ...(periodUsedCost !== undefined ? { periodUsedCost } : {}),
    ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
  };
}

/** Parses generic Sub2API / CC-Switch / relay usage JSON payloads. */
function parseFlexibleUsagePayload(
  rawBody: unknown,
  defaultCurrency: "USD" | "CNY" = "USD",
  nowMs: number = Date.now(),
): BareQuotaResult | null {
  const root = asRecord(rawBody);
  if (!root) return null;
  if (root.error || root.isValid === false || root.code === false || root.success === false) {
    return null;
  }

  const { periodUsedCost, lastActiveAt } = parseSub2ApiUsageActivity(root, nowMs);
  const activityFields = lastActiveAt !== undefined ? { lastActiveAt } : {};

  const data = asRecord(root.data) ?? root;
  const plan = asString(data.planName ?? root.planName ?? root.plan_type ?? root.plan ?? data.group);
  const rateLimit = asRecord(root.rate_limit) ?? asRecord(data.rate_limit);
  const primaryWin = asRecord(rateLimit?.primary_window);
  const secondaryWin = asRecord(rateLimit?.secondary_window);
  const secondaryRemPct = windowRemainingPercent(secondaryWin);

  // 1a. Sub2API / Codex-compatible `rate_limit.primary_window` + `secondary_window` (5h & 7d)
  // Evaluated before `sub2api.wallet_balance_usd` / `quota` so CC & Codex subscription pools keep their 5h/7d windows.
  if (primaryWin) {
    const remPct = windowRemainingPercent(primaryWin);
    if (remPct !== undefined) {
      const expiresAt = parseFlexibleTimestampIso(
        primaryWin.reset_at ?? secondaryWin?.reset_at,
        nowMs,
        primaryWin.reset_after_seconds ?? secondaryWin?.reset_after_seconds,
      );
      const isSevenDayOnly = asNumber(primaryWin.limit_window_seconds) === SEVEN_DAYS_SECONDS && !secondaryWin;
      return {
        kind: "quota",
        windowLabel: isSevenDayOnly ? "7d" : "5h",
        remainingPercent: remPct,
        ...(isSevenDayOnly
          ? { secondaryPercent: remPct }
          : secondaryRemPct !== undefined
            ? { secondaryPercent: secondaryRemPct }
            : {}),
        ...(periodUsedCost !== undefined ? { used: periodUsedCost } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(plan ? { plan } : {}),
        ...activityFields,
      };
    }
  }

  // 1b. Anthropic OAuth & CC relay `five_hour` + `seven_day` windows (`utilization` / `used_percent` / `used_percentage`)
  const oauthWindows = parseAnthropicOAuthWindows(root, nowMs);
  if (oauthWindows) {
    return {
      kind: "quota",
      windowLabel: oauthWindows.windowLabel,
      remainingPercent: oauthWindows.remainingPercent,
      ...(oauthWindows.secondaryPercent !== undefined ? { secondaryPercent: oauthWindows.secondaryPercent } : {}),
      ...(periodUsedCost !== undefined ? { used: periodUsedCost } : {}),
      ...(oauthWindows.expiresAt ? { expiresAt: oauthWindows.expiresAt } : {}),
      ...(plan ? { plan } : {}),
      ...activityFields,
    };
  }

  // 1c. Sub2API `rate_limits` array (`[{ window: "5h" | "1d" | "7d", limit, used, remaining, reset_at }]`)
  const rawRateLimits = Array.isArray(root.rate_limits)
    ? root.rate_limits
    : Array.isArray(data.rate_limits)
      ? data.rate_limits
      : null;
  const rateLimitsArray = rawRateLimits
    ? rawRateLimits.map(asRecord).filter((item): item is Record<string, unknown> => item !== null)
    : null;
  const sevenDayArrayEntry = rateLimitsArray?.find(
    (entry) => normalizeWindowKind(asString(entry.window)) === "7d" && windowRemainingPercent(entry) !== undefined,
  );
  const sevenDayArrayPct = sevenDayArrayEntry ? windowRemainingPercent(sevenDayArrayEntry) : undefined;
  const fiveHourArrayEntry = rateLimitsArray?.find(
    (entry) => normalizeWindowKind(asString(entry.window)) === "5h" && windowRemainingPercent(entry) !== undefined,
  );
  if (fiveHourArrayEntry) {
    const remPct = windowRemainingPercent(fiveHourArrayEntry)!;
    const limit = asNumber(fiveHourArrayEntry.limit);
    const winUsed = asNumber(fiveHourArrayEntry.used) ?? 0;
    const winRem =
      asNumber(fiveHourArrayEntry.remaining) ?? (limit !== undefined ? Math.max(0, limit - winUsed) : undefined);
    const currency = normalizeCurrency(root.unit ?? data.unit, defaultCurrency);
    const expiresAt = parseFlexibleTimestampIso(fiveHourArrayEntry.reset_at ?? root.expires_at, nowMs);
    return {
      kind: "quota",
      ...(limit !== undefined && winRem !== undefined
        ? {
            currency,
            remaining: Math.max(0, winRem),
            used: Math.max(0, periodUsedCost ?? winUsed),
            total: limit,
          }
        : periodUsedCost !== undefined
          ? { used: periodUsedCost }
          : {}),
      remainingPercent: remPct,
      ...(sevenDayArrayPct !== undefined ? { secondaryPercent: sevenDayArrayPct } : {}),
      windowLabel: "5h",
      ...(expiresAt ? { expiresAt } : {}),
      ...(plan ? { plan } : {}),
      ...(lastActiveAt !== undefined
        ? { lastActiveAt }
        : winUsed > 0
          ? { lastActiveAt: startOfLocalDayMs(nowMs) }
          : {}),
    };
  }

  // 2. Sub2API nested `sub2api` object (`/backend-api/wham/usage` or `/v1/usage`)
  const sub2api = asRecord(root.sub2api) ?? asRecord(data.sub2api);
  if (sub2api) {
    const fiveHourLimit = asNumber(sub2api.five_hour_limit_usd) ?? asNumber(sub2api.window_cost_limit);
    const fiveHourUsed = asNumber(sub2api.five_hour_used_usd) ?? asNumber(sub2api.window_used_usd) ?? 0;
    const weeklyLimit = asNumber(sub2api.weekly_limit_usd) ?? asNumber(sub2api.weekly_cost_limit);
    const weeklyUsed = asNumber(sub2api.weekly_used_usd) ?? 0;
    const sub2WeeklyPct =
      secondaryRemPct ??
      (weeklyLimit !== undefined && weeklyLimit > 0
        ? Math.max(0, Math.min(100, Math.round(((weeklyLimit - weeklyUsed) / weeklyLimit) * 100)))
        : undefined);
    if (fiveHourLimit !== undefined && fiveHourLimit > 0) {
      const rem = Math.max(0, fiveHourLimit - fiveHourUsed);
      const expiresAt = parseFlexibleTimestampIso(sub2api.window_reset_at ?? sub2api.reset_at, nowMs);
      return {
        kind: "quota",
        currency: "USD",
        remaining: rem,
        used: periodUsedCost ?? fiveHourUsed,
        total: fiveHourLimit,
        remainingPercent: Math.max(0, Math.min(100, Math.round((rem / fiveHourLimit) * 100))),
        ...(sub2WeeklyPct !== undefined ? { secondaryPercent: sub2WeeklyPct } : {}),
        windowLabel: "5h",
        ...(expiresAt ? { expiresAt } : {}),
        ...(lastActiveAt !== undefined ? { lastActiveAt } : fiveHourUsed > 0 ? { lastActiveAt: startOfLocalDayMs(nowMs) } : {}),
      };
    }

    const dailyLimit = asNumber(sub2api.daily_limit_usd);
    const dailyUsed = asNumber(sub2api.daily_used_usd) ?? 0;
    const dailyRem =
      asNumber(sub2api.daily_remaining_usd) ??
      (dailyLimit !== undefined ? Math.max(0, dailyLimit - dailyUsed) : undefined);
    const walletBal = asNumber(sub2api.wallet_balance_usd);
    const expiresAt = parseFlexibleTimestampIso(
      sub2api.reset_at ?? primaryWin?.reset_at,
      nowMs,
      primaryWin?.reset_after_seconds,
    );
    const effectiveLastActive =
      lastActiveAt ?? (dailyUsed > 0 ? startOfLocalDayMs(nowMs) : undefined);

    if (dailyLimit !== undefined && dailyLimit > 0 && dailyRem !== undefined) {
      return {
        kind: "quota",
        currency: "USD",
        remaining: dailyRem,
        used: periodUsedCost ?? dailyUsed,
        total: dailyLimit,
        remainingPercent: Math.max(0, Math.min(100, Math.round((dailyRem / dailyLimit) * 100))),
        ...(sub2WeeklyPct !== undefined ? { secondaryPercent: sub2WeeklyPct } : {}),
        windowLabel: "daily",
        ...(expiresAt ? { expiresAt } : {}),
        ...(effectiveLastActive !== undefined ? { lastActiveAt: effectiveLastActive } : {}),
      };
    }
    if (walletBal !== undefined) {
      return {
        kind: "balance",
        currency: "USD",
        remaining: Math.max(0, walletBal),
        ...(periodUsedCost !== undefined
          ? { used: periodUsedCost }
          : dailyUsed > 0
            ? { used: dailyUsed }
            : {}),
        ...(sub2WeeklyPct !== undefined ? { secondaryPercent: sub2WeeklyPct } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(effectiveLastActive !== undefined ? { lastActiveAt: effectiveLastActive } : {}),
      };
    }
  }

  // 2c. Sub2API `quota` object (`{ limit, used, remaining, unit: "USD" }`)
  const quotaObj = asRecord(root.quota) ?? asRecord(data.quota);
  if (quotaObj) {
    const limit = asNumber(quotaObj.limit);
    const qUsed = asNumber(quotaObj.used) ?? 0;
    const qRem = asNumber(quotaObj.remaining) ?? (limit !== undefined ? Math.max(0, limit - qUsed) : undefined);
    if (limit !== undefined && limit > 0 && qRem !== undefined) {
      const currency = normalizeCurrency(quotaObj.unit ?? root.unit, defaultCurrency);
      const expiresAt = parseFlexibleTimestampIso(root.expires_at ?? root.reset_at, nowMs);
      const effectiveUsed = periodUsedCost ?? qUsed;
      return {
        kind: "quota",
        currency,
        remaining: Math.max(0, qRem),
        used: Math.max(0, effectiveUsed),
        total: limit,
        remainingPercent: Math.max(0, Math.min(100, Math.round((Math.max(0, qRem) / limit) * 100))),
        ...(sevenDayArrayPct !== undefined ? { secondaryPercent: sevenDayArrayPct } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(lastActiveAt !== undefined
          ? { lastActiveAt }
          : qUsed > 0
            ? { lastActiveAt: 1_000 }
            : {}),
      };
    }
  }

  if (rateLimitsArray && rateLimitsArray.length > 0) {
    const orderedWindows: Array<"5h" | "daily" | "7d"> = ["5h", "daily", "7d"];
    const primaryEntry =
      orderedWindows
        .map((w) =>
          rateLimitsArray.find(
            (entry) => normalizeWindowKind(asString(entry.window)) === w && windowRemainingPercent(entry) !== undefined,
          ),
        )
        .find((entry): entry is Record<string, unknown> => entry !== undefined) ??
      rateLimitsArray.find((entry) => windowRemainingPercent(entry) !== undefined);
    if (primaryEntry) {
      const remPct = windowRemainingPercent(primaryEntry)!;
      const limit = asNumber(primaryEntry.limit);
      const winUsed = asNumber(primaryEntry.used) ?? 0;
      const winRem =
        asNumber(primaryEntry.remaining) ?? (limit !== undefined ? Math.max(0, limit - winUsed) : undefined);
      const normalizedWin = normalizeWindowKind(asString(primaryEntry.window)) ?? asString(primaryEntry.window);
      const currency = normalizeCurrency(root.unit, defaultCurrency);
      const expiresAt = parseFlexibleTimestampIso(primaryEntry.reset_at ?? root.expires_at, nowMs);
      const showSecondary7d = normalizedWin !== "7d" && sevenDayArrayPct !== undefined;
      return {
        kind: "quota",
        ...(limit !== undefined && winRem !== undefined
          ? {
              currency,
              remaining: Math.max(0, winRem),
              used: Math.max(0, periodUsedCost ?? winUsed),
              total: limit,
            }
          : {}),
        remainingPercent: remPct,
        ...(normalizedWin === "7d"
          ? { secondaryPercent: remPct }
          : showSecondary7d
            ? { secondaryPercent: sevenDayArrayPct }
            : {}),
        ...(normalizedWin ? { windowLabel: normalizedWin } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(lastActiveAt !== undefined
          ? { lastActiveAt }
          : winUsed > 0
            ? { lastActiveAt: startOfLocalDayMs(nowMs) }
            : {}),
      };
    }
  }

  const currency = normalizeCurrency(data.unit ?? root.unit ?? data.currency ?? root.currency, defaultCurrency);
  const topExpiresAt = parseFlexibleTimestampIso(
    data.expiresAt ?? data.expires_at ?? data.resetAt ?? data.reset_at ?? root.expiresAt ?? root.reset_at,
    nowMs,
  );

  // 3. Sub2API `subscription` object (`five_hour_limit_usd`, `daily_limit_usd`, `weekly_limit_usd`, `monthly_limit_usd`)
  const sub = asRecord(root.subscription) ?? asRecord(data.subscription);
  if (sub) {
    const fhLim = asNumber(sub.five_hour_limit_usd) ?? asNumber(sub.window_cost_limit) ?? asNumber(sub.window_5h_limit_usd);
    const fhUsed = asNumber(sub.five_hour_usage_usd) ?? asNumber(sub.window_usage_usd) ?? asNumber(sub.window_5h_usage_usd) ?? 0;
    const dLim = asNumber(sub.daily_limit_usd);
    const dUsed = asNumber(sub.daily_usage_usd) ?? 0;
    const wLim = asNumber(sub.weekly_limit_usd);
    const wUsed = asNumber(sub.weekly_usage_usd) ?? 0;
    const mLim = asNumber(sub.monthly_limit_usd);
    const mUsed = asNumber(sub.monthly_usage_usd) ?? 0;
    const weeklyPct =
      wLim && wLim > 0 ? Math.max(0, Math.min(100, Math.round(((wLim - wUsed) / wLim) * 100))) : undefined;
    const expiresAt =
      parseFlexibleTimestampIso(sub.reset_at ?? sub.expires_at ?? sub.next_reset_at, nowMs) ?? topExpiresAt;
    const subLastActive =
      lastActiveAt ??
      (fhUsed > 0 || dUsed > 0
        ? startOfLocalDayMs(nowMs)
        : wUsed > 0
          ? nowMs - 3 * 86_400_000
          : mUsed > 0
            ? 1_000
            : undefined);

    if (fhLim && fhLim > 0) {
      const rem = Math.max(0, fhLim - fhUsed);
      return {
        kind: "quota",
        currency: "USD",
        remaining: rem,
        used: periodUsedCost ?? (wUsed > 0 ? wUsed : fhUsed),
        total: fhLim,
        remainingPercent: Math.max(0, Math.min(100, Math.round((rem / fhLim) * 100))),
        ...(weeklyPct !== undefined ? { secondaryPercent: weeklyPct } : {}),
        windowLabel: "5h",
        ...(plan ? { plan } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(subLastActive !== undefined ? { lastActiveAt: subLastActive } : {}),
      };
    }

    if (dLim && dLim > 0) {
      const rem = Math.max(0, dLim - dUsed);
      return {
        kind: "quota",
        currency: "USD",
        remaining: rem,
        used: periodUsedCost ?? (wUsed > 0 ? wUsed : dUsed),
        total: dLim,
        remainingPercent: Math.max(0, Math.min(100, Math.round((rem / dLim) * 100))),
        ...(weeklyPct !== undefined ? { secondaryPercent: weeklyPct } : {}),
        windowLabel: "daily",
        ...(plan ? { plan } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(subLastActive !== undefined ? { lastActiveAt: subLastActive } : {}),
      };
    }
    if (wLim && wLim > 0) {
      const rem = Math.max(0, wLim - wUsed);
      const remPct = Math.max(0, Math.min(100, Math.round((rem / wLim) * 100)));
      return {
        kind: "quota",
        currency: "USD",
        remaining: rem,
        used: wUsed > 0 ? wUsed : (periodUsedCost ?? 0),
        total: wLim,
        remainingPercent: remPct,
        secondaryPercent: remPct,
        windowLabel: "7d",
        ...(plan ? { plan } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(subLastActive !== undefined ? { lastActiveAt: subLastActive } : {}),
      };
    }
    if (mLim && mLim > 0) {
      const rem = Math.max(0, mLim - mUsed);
      return {
        kind: "quota",
        currency: "USD",
        remaining: rem,
        used: periodUsedCost ?? mUsed,
        total: mLim,
        remainingPercent: Math.max(0, Math.min(100, Math.round((rem / mLim) * 100))),
        ...(weeklyPct !== undefined ? { secondaryPercent: weeklyPct } : {}),
        ...(plan ? { plan } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(subLastActive !== undefined ? { lastActiveAt: subLastActive } : {}),
      };
    }
    return {
      kind: "unlimited",
      currency: "USD",
      ...(periodUsedCost !== undefined ? { used: periodUsedCost } : {}),
      ...(plan ? { plan } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(subLastActive !== undefined ? { lastActiveAt: subLastActive } : {}),
    };
  }

  // 4. Direct CC-Switch / Sub2API `/v1/usage` top-level or `data` fields
  // NewAPI `/api/user/self` style `quota` + `used_quota` (in 500,000 points/$1)
  const rawQuotaPoints = asNumber(data.quota);
  const rawUsedPoints = asNumber(data.used_quota);
  if (rawQuotaPoints !== undefined && (rawUsedPoints !== undefined || data.group !== undefined)) {
    const ratio = rawQuotaPoints >= 10_000 || (rawUsedPoints ?? 0) >= 10_000 ? NEW_API_QUOTA_PER_UNIT : 1;
    const remaining = Math.max(0, rawQuotaPoints / ratio);
    const used = Math.max(0, (rawUsedPoints ?? 0) / ratio);
    const total = remaining + used;
    return {
      kind: total > 0 && used > 0 ? "quota" : "balance",
      currency,
      remaining,
      ...(used > 0 ? { used } : {}),
      ...(total > 0 && used > 0 ? { total, remainingPercent: Math.round((remaining / total) * 100) } : {}),
      ...(topExpiresAt ? { expiresAt: topExpiresAt } : {}),
      ...(plan ? { plan } : {}),
      ...(lastActiveAt !== undefined ? { lastActiveAt } : used > 0 ? { lastActiveAt: 1_000 } : {}),
    };
  }

  const remaining =
    asNumber(data.remaining) ??
    asNumber(data.balance) ??
    asNumber(data.available_balance) ??
    asNumber(data.remaining_balance) ??
    asNumber(data.wallet_balance) ??
    asNumber(data.credit_balance);
  const used =
    asNumber(data.used) ??
    asNumber(data.total_used) ??
    asNumber(data.used_balance) ??
    asNumber(data.usage) ??
    periodUsedCost;
  const total =
    asNumber(data.total) ??
    asNumber(data.limit) ??
    asNumber(data.total_limit) ??
    asNumber(data.credit_limit);

  // Sub2API `calculateSubscriptionRemaining` returns `-1` when no subscription cap is configured.
  if (remaining === -1 || (asString(root.mode) === "unrestricted" && root.isValid === true && remaining === undefined)) {
    return {
      kind: "unlimited",
      currency,
      ...(used !== undefined ? { used: Math.max(0, used) } : {}),
      ...(topExpiresAt ? { expiresAt: topExpiresAt } : {}),
      ...(plan ? { plan } : {}),
      ...activityFields,
    };
  }

  if (remaining !== undefined) {
    if (String(data.unit ?? root.unit ?? "").trim() === "%") {
      const pct = Math.max(0, Math.min(100, Math.round(remaining)));
      return {
        kind: "quota",
        remainingPercent: pct,
        ...(used !== undefined ? { used: Math.max(0, used) } : {}),
        ...(plan ? { plan } : {}),
        ...activityFields,
      };
    }
    const effectiveTotal =
      total !== undefined && total > 0
        ? total
        : asNumber(data.used) !== undefined && (asNumber(data.used) ?? 0) > 0
          ? remaining + (asNumber(data.used) ?? 0)
          : undefined;
    return {
      kind: effectiveTotal ? "quota" : "balance",
      currency,
      remaining: Math.max(0, remaining),
      ...(used !== undefined ? { used: Math.max(0, used) } : {}),
      ...(effectiveTotal
        ? {
            total: effectiveTotal,
            remainingPercent: Math.max(0, Math.min(100, Math.round((Math.max(0, remaining) / effectiveTotal) * 100))),
          }
        : {}),
      ...(topExpiresAt ? { expiresAt: topExpiresAt } : {}),
      ...(plan ? { plan } : {}),
      ...(lastActiveAt !== undefined
        ? { lastActiveAt }
        : used !== undefined && used > 0
          ? { lastActiveAt: 1_000 }
          : {}),
    };
  }

  return null;
}

async function probeCcSwitchUsage(
  target: PoolQuotaProbeTarget,
  defaultOrigin: string | null,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<BareQuotaResult | null> {
  const usage = target.ccSwitchUsage;
  if (!usage) return null;
  const base = (usage.baseUrl ? usage.baseUrl.trim().replace(/\/+$/, "") : "") || target.baseUrl.trim().replace(/\/+$/, "") || defaultOrigin || "";
  const origin = (base ? extractOrigin(base) : null) ?? defaultOrigin;
  const currency = usage.unit ?? "USD";

  // 1. Explicit NewAPI `/api/user/self` credentials
  if (usage.accessToken && usage.userId && origin) {
    const res = await fetchJson(
      fetchImpl,
      `${origin}/api/user/self`,
      {
        headers: {
          Authorization: `Bearer ${usage.accessToken}`,
          "New-Api-User": usage.userId,
          "Veloera-User": usage.userId,
          "Rix-Api-User": usage.userId,
        },
      },
      timeoutMs,
    ).catch(() => null);
    if (res?.ok) {
      const parsed = parseFlexibleUsagePayload(res.body, currency);
      if (parsed) return parsed;
    }
  }

  // 2. Custom URL template in CC-Switch `usage_script` (`{{baseUrl}}/v1/usage` or `${baseUrl}/v1/usage`)
  if (usage.customUrlTemplate && base) {
    const encodedApiKey = encodeURIComponent(target.apiKey.trim());
    const encodedAccessToken = encodeURIComponent(usage.accessToken ?? target.apiKey.trim());
    const encodedUserId = encodeURIComponent(usage.userId ?? "");
    const resolvedUrl = usage.customUrlTemplate
      .replace(/(?:\{\{|\$\{)\s*baseUrl\s*(?:\}\}|\})/g, base)
      .replace(/(?:\{\{|\$\{)\s*apiKey\s*(?:\}\}|\})/g, encodedApiKey)
      .replace(/(?:\{\{|\$\{)\s*accessToken\s*(?:\}\}|\})/g, encodedAccessToken)
      .replace(/(?:\{\{|\$\{)\s*userId\s*(?:\}\}|\})/g, encodedUserId);
    if (URL.canParse(resolvedUrl)) {
      const bearer = usage.accessToken || target.apiKey.trim();
      const headers: Record<string, string> = {
        "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
      };
      if (bearer) {
        headers.Authorization = `Bearer ${bearer}`;
        headers["x-api-key"] = bearer;
      }
      if (usage.userId) headers["New-Api-User"] = usage.userId;
      const res = await fetchJson(fetchImpl, resolvedUrl, { headers }, timeoutMs).catch(() => null);
      if (res?.ok) {
        const parsed = parseFlexibleUsagePayload(res.body, currency);
        if (parsed) return parsed;
      }
    }
  }

  // 3. Explicit `usage.baseUrl` configured in CC-Switch `usage_script` without a `userId` (e.g. Sub2API / OAuth dashboard host)
  if (usage.baseUrl && origin) {
    const bearer = (usage.accessToken || target.apiKey).trim();
    if (bearer) {
      const sub2 = await probeSub2Api(origin, usage.baseUrl, bearer, fetchImpl, timeoutMs, Date.now());
      if (sub2 && sub2.kind !== "auth_error") return sub2;
    }
  }

  return null;
}

async function probeKnownOfficialProvider(
  origin: string,
  host: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<BareQuotaResult | null> {
  const headers = { Authorization: `Bearer ${apiKey}` };

  if (host === "api.deepseek.com") {
    const res = await fetchJson(fetchImpl, `${origin}/user/balance`, { headers }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${res.status}` };
    }
    const root = asRecord(res.body);
    const infos = Array.isArray(root?.balance_infos) ? root.balance_infos : [];
    const preferred = infos
      .map(asRecord)
      .filter((item): item is Record<string, unknown> => item !== null)
      .sort((a, b) => (asNumber(b.total_balance) ?? 0) - (asNumber(a.total_balance) ?? 0))[0];
    if (!res.ok || !preferred) return null;
    const remaining = asNumber(preferred.total_balance) ?? 0;
    const toppedUp = asNumber(preferred.topped_up_balance);
    const granted = asNumber(preferred.granted_balance);
    const currency = asString(preferred.currency) === "USD" ? "USD" : "CNY";
    return {
      kind: "balance",
      currency,
      remaining,
      ...(granted !== undefined && granted > 0
        ? { secondaryAmount: granted, secondaryKind: "granted" }
        : toppedUp !== undefined && toppedUp > 0
          ? { secondaryAmount: toppedUp, secondaryKind: "topped_up" }
          : {}),
    };
  }

  if (host === "openrouter.ai") {
    const res = await fetchJson(fetchImpl, `${origin}/api/v1/credits`, { headers }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${res.status}` };
    }
    const data = asRecord(asRecord(res.body)?.data) ?? asRecord(res.body);
    const total = asNumber(data?.total_credits);
    const used = asNumber(data?.total_usage) ?? 0;
    if (!res.ok || total === undefined) return null;
    const remaining = Math.max(0, total - used);
    return {
      kind: total > 0 ? "quota" : "balance",
      currency: "USD",
      remaining,
      used,
      ...(total > 0 ? { total, remainingPercent: Math.round((remaining / total) * 100) } : {}),
    };
  }

  if (host === "api.siliconflow.cn" || host === "api.siliconflow.com") {
    const res = await fetchJson(fetchImpl, `${origin}/v1/user/info`, { headers }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${res.status}` };
    }
    const data = asRecord(asRecord(res.body)?.data) ?? asRecord(res.body);
    const remaining = asNumber(data?.totalBalance) ?? asNumber(data?.balance);
    if (!res.ok || remaining === undefined) return null;
    return {
      kind: "balance",
      currency: host.endsWith(".com") ? "USD" : "CNY",
      remaining,
    };
  }

  if (host === "api.moonshot.cn" || host === "api.moonshot.ai") {
    const res = await fetchJson(fetchImpl, `${origin}/v1/users/me/balance`, { headers }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${res.status}` };
    }
    const data = asRecord(asRecord(res.body)?.data) ?? asRecord(res.body);
    const remaining = asNumber(data?.available_balance);
    if (!res.ok || remaining === undefined) return null;
    return {
      kind: "balance",
      currency: host.endsWith(".ai") ? "USD" : "CNY",
      remaining,
    };
  }

  if (host === "api.stepfun.com" || host === "api.stepfun.ai") {
    const res = await fetchJson(fetchImpl, `${origin}/v1/accounts`, { headers }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${res.status}` };
    }
    const root = asRecord(res.body);
    const remaining = asNumber(root?.balance);
    if (!res.ok || remaining === undefined) return null;
    return { kind: "balance", currency: "CNY", remaining };
  }

  if (host === "api.novita.ai") {
    const res = await fetchJson(fetchImpl, `${origin}/v3/user/balance`, { headers }, timeoutMs);
    if (res.status === 401 || res.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${res.status}` };
    }
    const root = asRecord(res.body);
    const raw = asNumber(root?.availableBalance);
    if (!res.ok || raw === undefined) return null;
    return { kind: "balance", currency: "USD", remaining: raw / 10_000 };
  }

  return null;
}

/** Probes Wei-Shaw `claude-relay-service` (CRS, commonly deployed on `:3000` or `/api`). */
async function probeClaudeRelayService(
  origin: string,
  rawBaseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<BareQuotaResult | null> {
  const jsonHeaders = { "Content-Type": "application/json" };
  const strippedBase = rawBaseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:v1|api|claude|openai)(?:\/v1)?$/i, "");
  const crsRoots = [origin];
  if (strippedBase && strippedBase.startsWith(origin) && strippedBase !== origin) {
    crsRoots.push(strippedBase);
  }

  let keyData: Record<string, unknown> | null = null;
  let apiId: string | undefined;
  let activeRoot = origin;
  for (const rootUrl of crsRoots) {
    const keyRes = await fetchJson(
      fetchImpl,
      `${rootUrl}/apiStats/api/get-key-id`,
      { method: "POST", headers: jsonHeaders, body: JSON.stringify({ apiKey }) },
      timeoutMs,
    ).catch(() => null);
    const candidateData = asRecord(asRecord(keyRes?.body)?.data);
    const candidateId = asString(candidateData?.id);
    if (keyRes?.ok && candidateId) {
      keyData = candidateData;
      apiId = candidateId;
      activeRoot = rootUrl;
      break;
    }
  }
  if (!apiId) return null;

  const statsRes = await fetchJson(
    fetchImpl,
    `${activeRoot}/apiStats/api/user-stats`,
    { method: "POST", headers: jsonHeaders, body: JSON.stringify({ apiId }) },
    timeoutMs,
  ).catch(() => null);
  const statsRoot = asRecord(statsRes?.body);
  const data = asRecord(statsRoot?.data);
  if (!statsRes?.ok || !data) return null;

  const limits = asRecord(data.limits);
  const usageTotal = asRecord(asRecord(data.usage)?.total);
  const dailyLimit = asNumber(limits?.dailyCostLimit) ?? asNumber(data.dailyCostLimit) ?? 0;
  const currentDaily = asNumber(limits?.currentDailyCost) ?? asNumber(data.todayCost) ?? 0;
  const totalLimit = asNumber(limits?.totalCostLimit) ?? asNumber(data.totalCostLimit) ?? 0;
  const totalCost = asNumber(usageTotal?.cost) ?? asNumber(limits?.currentTotalCost) ?? asNumber(data.totalCost) ?? 0;
  const weeklyLimit =
    asNumber(limits?.weeklyOpusCostLimit) ??
    asNumber(limits?.weeklyCostLimit) ??
    asNumber(data.weeklyCostLimit) ??
    0;
  const currentWeekly =
    asNumber(limits?.currentWeeklyOpusCost) ??
    asNumber(limits?.currentWeeklyCost) ??
    asNumber(data.weeklyCost) ??
    0;
  const weeklyPct =
    weeklyLimit > 0
      ? Math.max(0, Math.min(100, Math.round(((weeklyLimit - currentWeekly) / weeklyLimit) * 100)))
      : undefined;

  const windowMinutes = asNumber(limits?.rateLimitWindow) ?? 0;
  const explicitFiveHourCostLimit = asNumber(limits?.fiveHourCostLimit);
  const windowCostLimit =
    explicitFiveHourCostLimit ??
    asNumber(limits?.windowCostLimit) ??
    asNumber(limits?.rateLimitCost) ??
    0;
  const currentWindowCost =
    asNumber(limits?.fiveHourCost) ??
    asNumber(limits?.currentWindowCost) ??
    0;
  const windowReqLimit = asNumber(limits?.rateLimitRequests) ?? 0;
  const currentWindowReq = asNumber(limits?.currentWindowRequests) ?? 0;
  const windowTokLimit = asNumber(limits?.tokenLimit) ?? 0;
  const currentWindowTok = asNumber(limits?.currentWindowTokens) ?? 0;
  const isFiveHourSlidingWindow =
    explicitFiveHourCostLimit !== undefined ||
    windowMinutes >= 60 ||
    (windowCostLimit > 0 && windowMinutes === 0);

  const expiresAtStr = asString(data.expiresAt);
  const expiresAt =
    expiresAtStr && Number.isFinite(Date.parse(expiresAtStr))
      ? new Date(Date.parse(expiresAtStr)).toISOString()
      : undefined;
  const windowResetIso = parseFlexibleTimestampIso(
    limits?.windowEndTime ?? limits?.windowResetAt,
    nowMs,
    limits?.windowRemainingSeconds,
  );
  const explicitLastUsedIso = parseFlexibleTimestampIso(data.lastUsedAt ?? keyData?.lastUsedAt, nowMs);
  const lastActiveAt = explicitLastUsedIso
    ? Date.parse(explicitLastUsedIso)
    : currentWindowCost > 0 || currentDaily > 0
      ? startOfLocalDayMs(nowMs)
      : currentWeekly > 0
        ? nowMs - 3 * 86_400_000
        : totalCost > 0
          ? 1_000
          : undefined;
  const activityFields = lastActiveAt !== undefined ? { lastActiveAt } : {};

  // 1. Direct OAuth 5h / 7d windows when exposed by CRS
  const oauthWindows =
    parseAnthropicOAuthWindows(data, nowMs) ??
    (limits ? parseAnthropicOAuthWindows(limits, nowMs) : null);
  if (oauthWindows) {
    return {
      kind: "quota",
      windowLabel: oauthWindows.windowLabel,
      remainingPercent: oauthWindows.remainingPercent,
      ...(oauthWindows.secondaryPercent !== undefined
        ? { secondaryPercent: oauthWindows.secondaryPercent }
        : weeklyPct !== undefined
          ? { secondaryPercent: weeklyPct }
          : {}),
      ...(totalCost > 0 ? { used: Math.max(0, currentDaily > 0 ? currentDaily : totalCost) } : {}),
      ...(oauthWindows.expiresAt ?? windowResetIso ?? expiresAt
        ? { expiresAt: oauthWindows.expiresAt ?? windowResetIso ?? expiresAt }
        : {}),
      ...activityFields,
    };
  }

  // 2. CRS 5-hour sliding window (`rateLimitWindow: 300` minutes = 5h, with cost / request / token cap)
  if (isFiveHourSlidingWindow && (windowCostLimit > 0 || windowReqLimit > 0 || windowTokLimit > 0)) {
    let fiveHourPct: number;
    let remainingUsd: number | undefined;
    let totalUsd: number | undefined;
    if (windowCostLimit > 0) {
      remainingUsd = Math.max(0, windowCostLimit - currentWindowCost);
      totalUsd = windowCostLimit;
      fiveHourPct = Math.max(0, Math.min(100, Math.round((remainingUsd / windowCostLimit) * 100)));
    } else if (windowTokLimit > 0) {
      fiveHourPct = Math.max(0, Math.min(100, Math.round(((windowTokLimit - currentWindowTok) / windowTokLimit) * 100)));
    } else {
      fiveHourPct = Math.max(0, Math.min(100, Math.round(((windowReqLimit - currentWindowReq) / windowReqLimit) * 100)));
    }
    return {
      kind: "quota",
      currency: "USD",
      ...(remainingUsd !== undefined && totalUsd !== undefined
        ? { remaining: remainingUsd, total: totalUsd, used: Math.max(0, currentWindowCost) }
        : {}),
      remainingPercent: fiveHourPct,
      ...(weeklyPct !== undefined ? { secondaryPercent: weeklyPct } : {}),
      windowLabel: "5h",
      ...(windowResetIso ?? expiresAt ? { expiresAt: windowResetIso ?? expiresAt } : {}),
      ...activityFields,
    };
  }

  if (dailyLimit > 0) {
    const remaining = Math.max(0, dailyLimit - currentDaily);
    // Daily limits reset at next midnight when no explicit expiresAt is returned.
    const nextMidnight = new Date(nowMs);
    nextMidnight.setHours(24, 0, 0, 0);
    return {
      kind: "quota",
      currency: "USD",
      remaining,
      used: Math.max(0, currentDaily),
      total: dailyLimit,
      remainingPercent: Math.max(0, Math.min(100, Math.round((remaining / dailyLimit) * 100))),
      ...(weeklyPct !== undefined
        ? { secondaryPercent: weeklyPct }
        : totalCost > 0
          ? { secondaryAmount: totalCost, secondaryKind: "total_used" }
          : {}),
      windowLabel: "daily",
      expiresAt: expiresAt ?? nextMidnight.toISOString(),
      ...activityFields,
    };
  }

  if (weeklyLimit > 0) {
    const remaining = Math.max(0, weeklyLimit - currentWeekly);
    const remPct = Math.max(0, Math.min(100, Math.round((remaining / weeklyLimit) * 100)));
    return {
      kind: "quota",
      currency: "USD",
      remaining,
      used: Math.max(0, currentWeekly),
      total: weeklyLimit,
      remainingPercent: remPct,
      secondaryPercent: remPct,
      windowLabel: "7d",
      ...(expiresAt ? { expiresAt } : {}),
      ...activityFields,
    };
  }

  if (totalLimit > 0) {
    const remaining = Math.max(0, totalLimit - totalCost);
    return {
      kind: "quota",
      currency: "USD",
      remaining,
      used: Math.max(0, totalCost),
      total: totalLimit,
      remainingPercent: Math.max(0, Math.min(100, Math.round((remaining / totalLimit) * 100))),
      ...(expiresAt ? { expiresAt } : {}),
      ...activityFields,
    };
  }

  return {
    kind: "unlimited",
    currency: "USD",
    used: Math.max(0, currentDaily > 0 ? currentDaily : totalCost),
    ...(expiresAt ? { expiresAt } : {}),
    ...activityFields,
  };
}

const SUB2API_AUTH_ERROR_CODES = new Set(["INVALID_API_KEY", "API_KEY_DISABLED", "USER_INACTIVE"]);

function sub2ApiResultScore(result: BareQuotaResult): number {
  const hasFiveHourOrSevenDay =
    result.windowLabel === "5h" ||
    result.windowLabel === "7d" ||
    (result.secondaryPercent !== undefined && result.windowLabel !== "daily");
  if (result.kind === "quota" && hasFiveHourOrSevenDay) {
    return result.windowLabel === "5h" && result.secondaryPercent !== undefined ? 12 : 10;
  }
  return resultPriority(result);
}

/** Probes Sub2API & CC/Codex subscription relays (`/v1/usage?days=7`, `/antigravity/v1/usage?days=7`, `/backend-api/wham/usage`, `/api/oauth/usage`). */
async function probeSub2Api(
  origin: string,
  rawBaseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<BareQuotaResult | null> {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "x-api-key": apiKey,
    "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
  };
  const trimmedBase = rawBaseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  const candidateUrls = new Set<string>([
    `${origin}/v1/usage?days=7`,
    `${origin}/antigravity/v1/usage?days=7`,
    `${origin}/backend-api/wham/usage`,
    `${origin}/api/oauth/usage`,
  ]);
  if (trimmedBase && trimmedBase.startsWith(origin) && trimmedBase !== origin) {
    candidateUrls.add(`${trimmedBase}/v1/usage?days=7`);
    candidateUrls.add(`${trimmedBase}/usage`);
    candidateUrls.add(`${trimmedBase}/api/oauth/usage`);
  }

  const responses = await Promise.all(
    [...candidateUrls].map((url) => fetchJson(fetchImpl, url, { headers }, timeoutMs).catch(() => null)),
  );
  let bestParsed: BareQuotaResult | null = null;
  let fallbackLastActiveAt = 0;
  let fallbackUsed: number | undefined;
  let fallbackPlan: string | undefined;
  let explicitAuthError: BareQuotaResult | null = null;

  for (const res of responses) {
    if (!res || !res.body) continue;
    if (res.ok) {
      const parsed = parseFlexibleUsagePayload(res.body, "USD", nowMs);
      if (!parsed) continue;
      if (parsed.lastActiveAt && parsed.lastActiveAt > fallbackLastActiveAt) {
        fallbackLastActiveAt = parsed.lastActiveAt;
      }
      if (parsed.used !== undefined && fallbackUsed === undefined) {
        fallbackUsed = parsed.used;
      }
      if (parsed.plan && !fallbackPlan) {
        fallbackPlan = parsed.plan;
      }
      if (!bestParsed || sub2ApiResultScore(parsed) > sub2ApiResultScore(bestParsed)) {
        bestParsed = parsed;
      }
    } else if (res.status === 401 || res.status === 403) {
      const errRoot = asRecord(res.body);
      const errCode = asString(errRoot?.code) ?? asString(asRecord(errRoot?.error)?.code);
      if (errCode && SUB2API_AUTH_ERROR_CODES.has(errCode)) {
        explicitAuthError = { kind: "auth_error", detail: errCode };
      }
    }
  }

  if (bestParsed) {
    return {
      ...bestParsed,
      ...(bestParsed.lastActiveAt === undefined && fallbackLastActiveAt > 0
        ? { lastActiveAt: fallbackLastActiveAt }
        : {}),
      ...(bestParsed.used === undefined && fallbackUsed !== undefined ? { used: fallbackUsed } : {}),
      ...(!bestParsed.plan && fallbackPlan ? { plan: fallbackPlan } : {}),
    };
  }
  return explicitAuthError;
}

async function probeRelayTokenQuota(
  origin: string,
  rawBaseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<BareQuotaResult> {
  const headers = { Authorization: `Bearer ${apiKey}` };

  // Run Sub2API, Claude-Relay-Service (`:3000` / `apiStats`), NewAPI (`/api/usage/token` without trailing slash),
  // and OpenAI-compatible billing (`/v1/dashboard/billing/subscription`) concurrently for low latency!
  const [sub2Result, crsResult, tokenUsageRes, subRes] = await Promise.all([
    probeSub2Api(origin, rawBaseUrl, apiKey, fetchImpl, timeoutMs, nowMs),
    probeClaudeRelayService(origin, rawBaseUrl, apiKey, fetchImpl, timeoutMs, nowMs),
    fetchJson(fetchImpl, `${origin}/api/usage/token`, { headers }, timeoutMs).catch(() => null),
    fetchJson(fetchImpl, `${origin}/v1/dashboard/billing/subscription`, { headers }, timeoutMs).catch(() => null),
  ]);

  if (crsResult) return crsResult;
  if (sub2Result && sub2Result.kind !== "auth_error") return sub2Result;

  const subBody = subRes?.ok ? asRecord(subRes.body) : null;
  const hardLimitUsd = asNumber(subBody?.hard_limit_usd) ?? asNumber(subBody?.system_hard_limit_usd);
  const accessUntilSec = asNumber(subBody?.access_until);

  const tokenRoot = tokenUsageRes?.ok ? asRecord(tokenUsageRes.body) : null;
  const tokenData = asRecord(tokenRoot?.data) ?? (tokenRoot?.object === "token_usage" ? tokenRoot : null);
  if (
    tokenData &&
    (tokenData.unlimited_quota !== undefined ||
      tokenData.total_available !== undefined ||
      tokenData.total_granted !== undefined)
  ) {
    const unlimited = tokenData.unlimited_quota === true;
    const rawGranted = asNumber(tokenData.total_granted) ?? 0;
    const rawUsed = asNumber(tokenData.total_used) ?? 0;
    const rawAvailable = asNumber(tokenData.total_available) ?? Math.max(0, rawGranted - rawUsed);
    const expiresSec = asNumber(tokenData.expires_at);
    const expiresAt = expiresSec && expiresSec > 0 ? new Date(expiresSec * 1000).toISOString() : undefined;

    if (unlimited) {
      // `unlimited_quota` only lifts the key's own cap; some NewAPI relays also report the account wallet that still pays.
      const walletPoints = asNumber(tokenData.user_balance);
      const walletDisplay = asNumber(tokenData.user_balance_display);
      const wallet = walletDisplay ?? (walletPoints !== undefined ? walletPoints / NEW_API_QUOTA_PER_UNIT : undefined);
      if (wallet !== undefined) {
        // `*_display` amounts are in the relay's own currency, raw points are always USD.
        const inDisplayCurrency = walletDisplay !== undefined;
        const usedDisplay = inDisplayCurrency ? asNumber(tokenData.total_used_display) : rawUsed / NEW_API_QUOTA_PER_UNIT;
        return {
          kind: "balance",
          currency: inDisplayCurrency && /^(?:[\u00a5\uffe5]|CNY|RMB)$/i.test(asString(tokenData.currency) ?? "") ? "CNY" : "USD",
          remaining: wallet,
          ...(usedDisplay !== undefined ? { used: usedDisplay } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        };
      }
      const usedUsd = rawUsed >= 1_000 ? rawUsed / NEW_API_QUOTA_PER_UNIT : rawUsed;
      if (hardLimitUsd !== undefined && hardLimitUsd > 0 && hardLimitUsd < UNLIMITED_USD_THRESHOLD) {
        return {
          kind: "balance",
          currency: "USD",
          remaining: hardLimitUsd,
          used: usedUsd,
          ...(expiresAt ? { expiresAt } : {}),
        };
      }
      return {
        kind: "unlimited",
        currency: "USD",
        used: usedUsd,
        ...(expiresAt ? { expiresAt } : {}),
      };
    }

    const ratio =
      hardLimitUsd !== undefined && hardLimitUsd > 0 && hardLimitUsd < UNLIMITED_USD_THRESHOLD && rawGranted > 0
        ? rawGranted / hardLimitUsd
        : rawGranted >= 10_000 || rawAvailable >= 10_000 || rawUsed >= 10_000
          ? NEW_API_QUOTA_PER_UNIT
          : 1;

    const total = rawGranted / ratio;
    const remaining = Math.max(0, rawAvailable / ratio);
    const used = Math.max(0, rawUsed / ratio);
    const remainingPercent = total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : 0;

    return {
      kind: total > 0 ? "quota" : "balance",
      currency: "USD",
      remaining,
      used,
      ...(total > 0 ? { total, remainingPercent } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  // Standard OneAPI / VoAPI OpenAI-compatible billing subscription + usage
  if (hardLimitUsd !== undefined && hardLimitUsd > 0) {
    const startDate = formatDateIso(nowMs - 90 * 86_400_000);
    const endDate = formatDateIso(nowMs + 86_400_000);
    const usageRes = await fetchJson(
      fetchImpl,
      `${origin}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
      { headers },
      timeoutMs,
    ).catch(() => null);
    const usageBody = usageRes?.ok ? asRecord(usageRes.body) : null;
    const totalUsageCents = asNumber(usageBody?.total_usage) ?? 0;
    const used = Math.max(0, totalUsageCents / 100);
    const expiresAt = accessUntilSec && accessUntilSec > 0 ? new Date(accessUntilSec * 1000).toISOString() : undefined;

    if (hardLimitUsd >= UNLIMITED_USD_THRESHOLD) {
      return {
        kind: "unlimited",
        currency: "USD",
        used,
        ...(expiresAt ? { expiresAt } : {}),
      };
    }

    const total = hardLimitUsd;
    const remaining = Math.max(0, total - used);
    const remainingPercent = total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : 0;
    return {
      kind: "quota",
      currency: "USD",
      remaining,
      used,
      total,
      remainingPercent,
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  // Legacy credit_grants endpoint (`/dashboard/billing/credit_grants`)
  const grantsRes = await fetchJson(fetchImpl, `${origin}/dashboard/billing/credit_grants`, { headers }, timeoutMs).catch(() => null);
  const grantsBody = grantsRes?.ok ? asRecord(grantsRes.body) : null;
  const grantTotal = asNumber(grantsBody?.total_granted);
  const grantAvailable = asNumber(grantsBody?.total_available);
  const grantUsed = asNumber(grantsBody?.total_used) ?? 0;
  if (grantAvailable !== undefined) {
    const total = grantTotal ?? grantAvailable + grantUsed;
    return {
      kind: total > 0 ? "quota" : "balance",
      currency: "USD",
      remaining: Math.max(0, grantAvailable),
      used: Math.max(0, grantUsed),
      ...(total > 0 ? { total, remainingPercent: Math.round((Math.max(0, grantAvailable) / total) * 100) } : {}),
    };
  }

  if (sub2Result) return sub2Result;
  return { kind: "unsupported" };
}

/**
 * Identifies an account wallet by origin, currency and exact remaining balance. Token-scoped quotas and empty
 * wallets are excluded because identical values there are common across unrelated accounts.
 */
function sharedWalletSignature(target: PoolQuotaProbeTarget, result: BareQuotaResult): string | null {
  if (result.kind !== "balance" || !result.remaining) return null;
  const origin = extractOrigin(target.baseUrl, target.provider);
  if (!origin) return null;
  return [origin.toLowerCase(), result.currency ?? "", result.remaining].join("\0");
}

function resultPriority(result: BareQuotaResult): number {
  switch (result.kind) {
    case "quota":
      return 5;
    case "balance":
      return 4;
    case "unlimited":
      return 3;
    case "auth_error":
      return 2;
    case "pay_as_you_go":
      return 1;
    case "unsupported":
      return 0;
  }
}

interface CodingPlanWindow {
  label: string;
  remainingPercent: number;
  resetsAt?: string;
}

interface CodingPlanUsage {
  plan?: string;
  windows: CodingPlanWindow[];
}

const ZHIPU_PLAN_HOSTS = new Set(["open.bigmodel.cn", "api.z.ai"]);
const KIMI_CODE_HOSTS = new Set(["api.kimi.com", "api.kimi.ai"]);
const MINIMAX_PLAN_HOSTS = new Set(["api.minimaxi.com", "api.minimax.cn", "api.minimax.io"]);

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Zhipu GLM / Z.ai coding plan: `data.limits[]` with used `percentage`; unit 6 is the weekly window, TIME_LIMIT rows are tool-call caps. */
function parseZhipuCodingPlan(body: unknown): CodingPlanUsage | null {
  const data = asRecord(asRecord(body)?.data);
  if (!data || !Array.isArray(data.limits)) return null;
  const windows: CodingPlanWindow[] = [];
  for (const raw of data.limits) {
    const item = asRecord(raw);
    const used = asNumber(item?.percentage);
    if (!item || used === undefined || asString(item.type)?.toUpperCase() === "TIME_LIMIT") continue;
    const resetMs = asNumber(item.nextResetTime);
    windows.push({
      label: asNumber(item.unit) === 6 ? "7d" : `${Math.max(1, asNumber(item.number) ?? 5)}h`,
      remainingPercent: clampPercent(100 - used),
      ...(resetMs && resetMs > 0 ? { resetsAt: new Date(resetMs).toISOString() } : {}),
    });
  }
  return windows.length > 0 ? { plan: asString(data.level), windows } : null;
}

/** Kimi Code `/usages`: the first `limits[].detail` is the rolling 5h window, `usage` the weekly one. */
function parseKimiCodePlan(body: unknown): CodingPlanUsage | null {
  const root = asRecord(body);
  const windows: CodingPlanWindow[] = [];
  const push = (label: string, win: Record<string, unknown> | null) => {
    const remainingPercent = windowRemainingPercent(win);
    if (!win || remainingPercent === undefined) return;
    const resetsAt = asString(win.resetTime);
    windows.push({ label, remainingPercent, ...(resetsAt ? { resetsAt } : {}) });
  };
  if (Array.isArray(root?.limits) && root.limits.length > 0) {
    const first = asRecord(root.limits[0]);
    push("5h", asRecord(first?.detail) ?? first);
  }
  push("7d", asRecord(root?.usage));
  return windows.length > 0 ? { windows } : null;
}

/**
 * MiniMax token plan `/v1/token_plan/remains`. Despite their names, the `*_usage_count` fields carry the
 * REMAINING request count, and `remains_time` is milliseconds until the window resets.
 */
function parseMiniMaxCodingPlan(body: unknown, nowMs: number): CodingPlanUsage | null {
  const list = asRecord(body)?.model_remains;
  const first = Array.isArray(list) ? asRecord(list[0]) : null;
  if (!first) return null;
  const windows: CodingPlanWindow[] = [];
  const push = (label: string, total: unknown, remaining: unknown, resetInMs: unknown) => {
    const totalCount = asNumber(total);
    const remainingCount = asNumber(remaining);
    if (!totalCount || totalCount <= 0 || remainingCount === undefined) return;
    const resetIn = asNumber(resetInMs);
    windows.push({
      label,
      remainingPercent: clampPercent((remainingCount / totalCount) * 100),
      ...(resetIn && resetIn > 0 ? { resetsAt: new Date(nowMs + resetIn).toISOString() } : {}),
    });
  };
  push("5h", first.current_interval_total_count, first.current_interval_usage_count, first.remains_time);
  push("7d", first.current_weekly_total_count, first.current_weekly_usage_count, first.weekly_remains_time);
  return windows.length > 0 ? { windows } : null;
}

/**
 * Coding-plan subscriptions (Zhipu GLM / Z.ai, Kimi Code, MiniMax) expose rolling request windows instead of
 * a wallet. Returns null for other hosts, or when the plan endpoint does not answer with a plan, so the caller
 * continues with the official-balance and relay probes.
 */
async function probeCodingPlanQuota(
  origin: string,
  candidateBaseUrl: string,
  host: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<BareQuotaResult | null> {
  let request: { url: string; headers: Record<string, string>; parse(body: unknown): CodingPlanUsage | null };
  if (ZHIPU_PLAN_HOSTS.has(host)) {
    request = { url: `${origin}/api/monitor/usage/quota/limit`, headers: { Authorization: apiKey }, parse: parseZhipuCodingPlan };
  } else if (KIMI_CODE_HOSTS.has(host) && new URL(candidateBaseUrl).pathname.includes("/coding")) {
    request = { url: `${candidateBaseUrl.replace(/\/+$/, "")}/usages`, headers: { Authorization: `Bearer ${apiKey}` }, parse: parseKimiCodePlan };
  } else if (MINIMAX_PLAN_HOSTS.has(host)) {
    request = {
      url: `${origin}/v1/token_plan/remains`,
      headers: { Authorization: `Bearer ${apiKey}` },
      parse: (body) => parseMiniMaxCodingPlan(body, nowMs),
    };
  } else {
    return null;
  }
  const res = await fetchJson(fetchImpl, request.url, { headers: request.headers }, timeoutMs);
  if (res.status === 401 || res.status === 403) return { kind: "auth_error", detail: `HTTP ${res.status}` };
  const usage = res.ok ? request.parse(res.body) : null;
  if (!usage) return null;
  const primary = usage.windows.find((win) => win.label !== "7d") ?? usage.windows[0];
  const weekly = usage.windows.find((win) => win.label === "7d");
  return {
    kind: "quota",
    windowLabel: primary.label,
    remainingPercent: primary.remainingPercent,
    ...(weekly && weekly !== primary ? { secondaryPercent: weekly.remainingPercent } : {}),
    ...(primary.resetsAt ? { expiresAt: primary.resetsAt } : {}),
    ...(usage.plan ? { plan: usage.plan } : {}),
  };
}

async function probeSingleCandidateUrl(
  target: PoolQuotaProbeTarget,
  candidateBaseUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<BareQuotaResult> {
  const origin = extractOrigin(candidateBaseUrl, target.provider);
  const ccResult = await probeCcSwitchUsage(target, origin, fetchImpl, timeoutMs);
  if (ccResult) return ccResult;

  const apiKey = target.apiKey.trim();
  if (!origin || !apiKey) {
    return { kind: "unsupported" };
  }

  const host = new URL(origin).hostname.toLowerCase();
  if (host === "api.anthropic.com" && /^sk-ant-oat/i.test(apiKey)) {
    const oauthRes = await fetchJson(
      fetchImpl,
      "https://api.anthropic.com/api/oauth/usage",
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
        },
      },
      timeoutMs,
    ).catch(() => null);
    if (oauthRes?.status === 401 || oauthRes?.status === 403) {
      return { kind: "auth_error", detail: `HTTP ${oauthRes.status}` };
    }
    if (oauthRes?.ok) {
      const parsed = parseFlexibleUsagePayload(oauthRes.body, "USD", nowMs);
      if (parsed) return parsed;
    }
  }
  if (PAY_AS_YOU_GO_HOSTS.has(host)) {
    return { kind: "pay_as_you_go" };
  }

  try {
    const codingPlan = await probeCodingPlanQuota(origin, candidateBaseUrl, host, apiKey, fetchImpl, timeoutMs, nowMs);
    if (codingPlan) return codingPlan;
    const official = await probeKnownOfficialProvider(origin, host, apiKey, fetchImpl, timeoutMs);
    if (official) return official;
    return await probeRelayTokenQuota(origin, candidateBaseUrl, apiKey, fetchImpl, timeoutMs, nowMs);
  } catch (error) {
    return {
      kind: "unsupported",
      detail: sanitizeMessage(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function probeSingleTarget(
  target: PoolQuotaProbeTarget,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<BareQuotaResult> {
  const candidates = [target.baseUrl, ...(target.extraBaseUrls ?? [])].filter((item, idx, arr) => arr.indexOf(item) === idx);
  if (candidates.length === 0) candidates.push("");
  let best: BareQuotaResult = { kind: "unsupported" };
  for (const baseUrl of candidates) {
    const current = await probeSingleCandidateUrl(target, baseUrl, fetchImpl, timeoutMs, nowMs);
    if (resultPriority(current) > resultPriority(best)) {
      best = current;
    }
    if (resultPriority(best) >= 4) break;
  }
  return best;
}

export async function probePoolAccountQuotas(
  targets: PoolQuotaProbeTarget[],
  options: PoolQuotaProbeOptions = {},
): Promise<PoolAccountQuotaSnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const nowMs = (options.now ?? Date.now)();

  const dedupedByFingerprint = new Map<string, Promise<BareQuotaResult>>();
  const resolvedResults: Array<{ target: PoolQuotaProbeTarget; result: BareQuotaResult } | undefined> = new Array(targets.length);
  const previousEntries = options.previousSnapshot?.entries ?? {};

  function buildSnapshot(): PoolAccountQuotaSnapshot {
    // Relays such as NewAPI report the owning account's wallet for every token but usage per token, and an API key
    // alone cannot identify that account. Different keys on the same origin reporting an identical non-zero wallet
    // are therefore treated as one account: they share the first key's id and the sum of their token usage.
    const canonicalKeyByWallet = new Map<string, string>();
    const canonicalKeyById = new Map<string, string>();
    const sharedWalletUsed = new Map<string, number>();
    const walletKeysCounted = new Set<string>();
    for (const item of resolvedResults) {
      const keyId = item?.target.accountKeyId;
      if (!item || !keyId || walletKeysCounted.has(keyId)) continue;
      const signature = sharedWalletSignature(item.target, item.result);
      if (!signature) continue;
      walletKeysCounted.add(keyId);
      const canonical = canonicalKeyByWallet.get(signature) ?? keyId;
      if (canonical === keyId) canonicalKeyByWallet.set(signature, keyId);
      else canonicalKeyById.set(keyId, canonical);
      sharedWalletUsed.set(canonical, (sharedWalletUsed.get(canonical) ?? 0) + (item.result.used ?? 0));
    }
    const accountKeyOf = (target: PoolQuotaProbeTarget): string | undefined =>
      target.accountKeyId ? (canonicalKeyById.get(target.accountKeyId) ?? target.accountKeyId) : undefined;

    const bestByAccountKey = new Map<string, BareQuotaResult>();
    const maxLocalUsedByKey = new Map<string, number>();
    const activeSourcesByKey = new Map<string, Set<string>>();
    for (const t of targets) {
      const keyId = accountKeyOf(t);
      if (!keyId) continue;
      if (t.localLastUsedAt && t.localLastUsedAt > (maxLocalUsedByKey.get(keyId) ?? 0)) {
        maxLocalUsedByKey.set(keyId, t.localLastUsedAt);
      }
      if (t.activeSources && t.activeSources.length > 0) {
        const set = activeSourcesByKey.get(keyId) ?? new Set<string>();
        for (const s of t.activeSources) set.add(s);
        activeSourcesByKey.set(keyId, set);
      }
    }
    for (const item of resolvedResults) {
      if (!item) continue;
      const keyId = accountKeyOf(item.target);
      if (!keyId) continue;
      const existing = bestByAccountKey.get(keyId);
      if (!existing || resultPriority(item.result) > resultPriority(existing)) {
        bestByAccountKey.set(keyId, item.result);
      }
    }
    for (const [keyId, used] of sharedWalletUsed) {
      const best = bestByAccountKey.get(keyId);
      if (best?.kind === "balance") bestByAccountKey.set(keyId, { ...best, used });
    }

    const entries: Record<string, PoolAccountQuotaEntry> = {};
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      if (!target) continue;
      const item = resolvedResults[i];
      const cachedPrev = previousEntries[target.key] ?? (target.lookupKey ? previousEntries[target.lookupKey] : undefined);
      const accountKeyId = accountKeyOf(target);
      const winning = item
        ? ((accountKeyId ? bestByAccountKey.get(accountKeyId) : undefined) ?? item.result)
        : cachedPrev
          ? {
              kind: cachedPrev.kind,
              ...(cachedPrev.currency ? { currency: cachedPrev.currency } : {}),
              ...(cachedPrev.remaining !== undefined ? { remaining: cachedPrev.remaining } : {}),
              ...(cachedPrev.used !== undefined ? { used: cachedPrev.used } : {}),
              ...(cachedPrev.total !== undefined ? { total: cachedPrev.total } : {}),
              ...(cachedPrev.remainingPercent !== undefined ? { remainingPercent: cachedPrev.remainingPercent } : {}),
              ...(cachedPrev.secondaryPercent !== undefined ? { secondaryPercent: cachedPrev.secondaryPercent } : {}),
              ...(cachedPrev.secondaryAmount !== undefined ? { secondaryAmount: cachedPrev.secondaryAmount } : {}),
              ...(cachedPrev.secondaryKind ? { secondaryKind: cachedPrev.secondaryKind } : {}),
              ...(cachedPrev.expiresAt ? { expiresAt: cachedPrev.expiresAt } : {}),
              ...(cachedPrev.plan ? { plan: cachedPrev.plan } : {}),
              ...(cachedPrev.windowLabel ? { windowLabel: cachedPrev.windowLabel } : {}),
              ...(cachedPrev.lastActiveAt !== undefined ? { lastActiveAt: cachedPrev.lastActiveAt } : {}),
            }
          : null;
      if (!winning) continue;
      const sharedLocalUsed = accountKeyId ? (maxLocalUsedByKey.get(accountKeyId) ?? 0) : 0;
      const mergedLastActiveAt = Math.max(winning.lastActiveAt ?? 0, target.localLastUsedAt ?? 0, sharedLocalUsed);
      const mergedActiveSources = accountKeyId
        ? [...(activeSourcesByKey.get(accountKeyId) ?? [])]
        : (target.activeSources ?? []);
      const entry: PoolAccountQuotaEntry = {
        key: target.key,
        ...(target.lookupKey ? { lookupKey: target.lookupKey } : {}),
        ...(accountKeyId ? { accountKeyId } : {}),
        ...winning,
        ...(mergedLastActiveAt > 0 ? { lastActiveAt: mergedLastActiveAt } : {}),
        ...(mergedActiveSources.length > 0 ? { activeSources: mergedActiveSources } : {}),
      };
      entries[target.key] = entry;
      if (target.lookupKey && !entries[target.lookupKey]) {
        entries[target.lookupKey] = entry;
      }
    }
    return {
      generatedAt: new Date(nowMs).toISOString(),
      entries,
    };
  }

  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < targets.length) {
      const index = cursor++;
      const target = targets[index];
      if (!target) continue;

      // During automatic background refresh (`!force`), skip static pay-as-you-go hosts; re-probe `"unsupported"` so transient timeouts self-heal.
      const prev = previousEntries[target.key] ?? (target.lookupKey ? previousEntries[target.lookupKey] : undefined);
      if (!options.force && prev && prev.kind === "pay_as_you_go") {
        resolvedResults[index] = { target, result: { kind: prev.kind } };
        continue;
      }

      const origin = extractOrigin(target.baseUrl, target.provider) ?? "";
      const ccKey = target.ccSwitchUsage
        ? `${target.ccSwitchUsage.userId ?? ""}:${target.ccSwitchUsage.accessToken ?? ""}:${target.ccSwitchUsage.customUrlTemplate ?? ""}`
        : "";
      const fingerprint = `${origin}\0${target.apiKey.trim()}\0${ccKey}`;

      let pending = dedupedByFingerprint.get(fingerprint);
      if (!pending) {
        pending = probeSingleTarget(target, fetchImpl, timeoutMs, nowMs);
        dedupedByFingerprint.set(fingerprint, pending);
      }
      const result = await pending;
      resolvedResults[index] = { target, result };
      options.onProgress?.(buildSnapshot());
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, () => worker());
  await Promise.all(workers);

  return buildSnapshot();
}
