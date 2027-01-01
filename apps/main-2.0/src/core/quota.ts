import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import type { UsageQuota, UsageQuotaCard, UsageQuotaFailureKind, UsageQuotaSnapshot } from "./types";

const CODEX_USAGE_PRIMARY_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_USAGE_FALLBACK_URL = "https://chatgpt.com/api/codex/usage";
const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
const HTTP_BODY_LIMIT = 64 * 1024;
const ANTIGRAVITY_DIR_NAMES = ["antigravity", "antigravity-ide", "antigravity-cli"] as const;
const ANTIGRAVITY_REQUEST_TIMEOUT_MS = 5_000;
// GetUserStatus also carries the full model catalog, which is far larger than the usage endpoints.
const ANTIGRAVITY_BODY_LIMIT = 2 * 1024 * 1024;

const QUOTA_FIVE_HOUR = "five_hour";
const QUOTA_SEVEN_DAY = "seven_day";
const QUOTA_CODE_REVIEW = "code_review";
const FIVE_HOURS_SECONDS = 5 * 60 * 60;
const SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60;
const CLAUDE_STATUSLINE_SCRIPT_BASENAME = "claude-statusline-snapshot.cjs";
const CLAUDE_STATUSLINE_BIN_NAME = "agent-recall-claude-statusline";

interface QuotaLoadOptions {
  now?: Date;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

export interface UsageQuotaLoadOptions extends QuotaLoadOptions {
  codexFetcher?: CodexUsageFetcher;
  claudeFetcher?: ClaudeOAuthUsageFetcher;
  antigravityFetcher?: AntigravityRpcFetcher;
}

export type CodexUsageFetcher = (accessToken: string, accountId: string) => Promise<CodexUsageResponse>;
export type ClaudeOAuthUsageFetcher = (accessToken: string) => Promise<ClaudeOAuthUsageResponse>;
export type AntigravityRpcFetcher = (hub: AntigravityHub, method: AntigravityRpcMethod) => Promise<unknown>;
export type AntigravityRpcMethod = "RetrieveUserQuotaSummary" | "GetUserStatus";

/** Discovery record the running Antigravity language server writes to `<cli dir>/daemon/hub_<port>.json`. */
export interface AntigravityHub {
  pid: number;
  httpPort: number;
  csrfToken: string;
}

export class AntigravityRpcError extends Error {
  constructor(readonly statusCode: number) {
    super(`Antigravity language server returned HTTP ${statusCode}.`);
  }
}

export interface CodexUsageWindow {
  used_percent?: number;
  percent_left?: number;
  remaining_percent?: number;
  reset_at?: number;
  reset_after_seconds?: number;
  limit_window_seconds?: number;
}

export interface CodexUsageResponse {
  plan_type?: string;
  rate_limit?: {
    primary_window?: CodexUsageWindow | null;
    secondary_window?: CodexUsageWindow | null;
  };
  code_review_rate_limit?: {
    primary_window?: CodexUsageWindow | null;
  };
}

interface CodexAuthFile {
  OPENAI_API_KEY?: string;
  tokens?: {
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
  };
}

interface ClaudeStatuslineFile {
  plan?: string;
  source?: string;
  updated_at?: string;
  quotas?: Record<string, ClaudeStatuslineQuota | undefined>;
  model?: unknown;
  cost?: unknown;
  context_window?: unknown;
  session_id?: string;
  five_hour_used_percent?: number;
  five_hour_remaining_percent?: number;
  five_hour_resets_at?: string;
  seven_day_used_percent?: number;
  seven_day_remaining_percent?: number;
  seven_day_resets_at?: string;
  rate_limits?: {
    five_hour?: ClaudeOnwatchWindow;
    seven_day?: ClaudeOnwatchWindow;
  };
  five_hour?: ClaudeOnwatchWindow;
  seven_day?: ClaudeOnwatchWindow;
  seven_day_opus?: ClaudeOnwatchWindow;
}

interface ClaudeOnwatchWindow {
  utilization?: number;
  used_percent?: number;
  used_percentage?: number;
  remaining_percent?: number;
  remaining_percentage?: number;
  resets_at?: number | string;
}

export interface ClaudeOAuthUsageResponse {
  plan?: string;
  five_hour?: ClaudeOnwatchWindow | null;
  seven_day?: ClaudeOnwatchWindow | null;
  seven_day_opus?: ClaudeOnwatchWindow | null;
  seven_day_sonnet?: ClaudeOnwatchWindow | null;
}

interface ClaudeCredentialsFile {
  claudeAiOauth?: {
    accessToken?: string;
    subscriptionType?: string;
    rateLimitTier?: string;
  };
}

interface ClaudeStatuslineQuota {
  label?: string;
  used_percent?: number;
  used_percentage?: number;
  remaining_percent?: number;
  remaining_percentage?: number;
  resets_at?: string;
  stale?: boolean;
}

export async function loadUsageQuotaSnapshot(options: UsageQuotaLoadOptions = {}): Promise<UsageQuotaSnapshot> {
  const now = options.now ?? new Date();
  const [codex, claudeCode, antigravity] = await Promise.all([
    loadCodexQuotaCard({ ...options, now }),
    resolveClaudeQuotaCard({ ...options, now }),
    loadAntigravityQuotaCard({ ...options, now }),
  ]);
  return { generatedAt: now.toISOString(), providers: [codex, claudeCode, antigravity] };
}

export async function loadCodexQuotaCard(options: UsageQuotaLoadOptions = {}): Promise<UsageQuotaCard> {
  const now = options.now ?? new Date();
  const card = baseQuotaCard("codex", "Codex", "Run `codex login` to show subscription quota.");
  const authPath = await firstExistingFileAsync(codexAuthCandidates(options));
  if (!authPath) return card;

  let auth: CodexAuthFile;
  try {
    auth = JSON.parse(await readFile(authPath, "utf8")) as CodexAuthFile;
  } catch (error) {
    return {
      ...card,
      status: "error",
      source: "auth.json",
      detail: error instanceof SyntaxError ? "auth.json is not valid JSON." : "Could not read auth.json.",
    };
  }

  const accessToken = auth.tokens?.access_token?.trim() ?? "";
  const accountId = auth.tokens?.account_id?.trim() ?? "";
  const apiKey = auth.OPENAI_API_KEY?.trim() ?? "";

  if (!accessToken && apiKey) {
    return {
      ...card,
      status: "unsupported_api_key",
      source: "auth.json",
      detail: "Codex is using an API key, so subscription quota is not available.",
    };
  }
  if (!accessToken) {
    return {
      ...card,
      status: "not_configured",
      source: "auth.json",
      detail: "auth.json exists but has no OAuth access token. Run `codex login` again.",
    };
  }

  const proxyUrl = selectProxyUrl(options.env ?? process.env);
  const fetcher: CodexUsageFetcher = options.codexFetcher ?? ((token, account) => fetchCodexUsageHTTP(token, account, { proxyUrl }));
  try {
    const usage = await fetcher(accessToken, accountId);
    const quotas = codexQuotasFromResponse(usage, now);
    return {
      provider: "codex",
      displayName: "Codex",
      status: "supported",
      source: "chatgpt.com",
      plan: displayPlanName(usage.plan_type),
      quotas,
      detail: quotas.length === 0 ? "Subscription detected, but the quota response did not include limits." : undefined,
    };
  } catch (error) {
    return {
      ...card,
      status: "error",
      source: "auth.json",
      errorKind: classifyCodexQuotaError(error),
      detail: sanitizeCodexError(error),
    };
  }
}

/**
 * Reads the Antigravity subscription limits from the locally running Antigravity language server.
 * The server is an undocumented Connect-RPC endpoint guarded by the CSRF token in its discovery
 * file; using it avoids touching the Google OAuth token Antigravity keeps in the OS keychain.
 */
export async function loadAntigravityQuotaCard(options: UsageQuotaLoadOptions = {}): Promise<UsageQuotaCard> {
  const now = options.now ?? new Date();
  const card = baseQuotaCard("antigravity", "Antigravity", "Open Antigravity once to show subscription quota.");
  const hub = await findAntigravityHub(options);
  if (hub === "absent") return card;
  const notRunning: UsageQuotaCard = {
    ...card,
    status: "error",
    source: "language server",
    errorKind: "transient",
    detail: "Antigravity is not running. Open it to refresh subscription quota.",
  };
  if (hub === "not_running") return notRunning;

  const fetcher = options.antigravityFetcher ?? fetchAntigravityRpc;
  const [summary, status] = await Promise.allSettled([
    fetcher(hub, "RetrieveUserQuotaSummary"),
    fetcher(hub, "GetUserStatus"),
  ]);
  if (summary.status === "rejected") {
    const kind = classifyAntigravityError(summary.reason);
    if (kind === "transient") return notRunning;
    return {
      ...card,
      status: "error",
      source: "language server",
      errorKind: kind,
      detail: kind === "auth"
        ? "Antigravity rejected the quota request. Restart Antigravity, then refresh."
        : "Antigravity returned quota data in an unsupported format.",
    };
  }
  const quotas = antigravityQuotasFromSummary(summary.value, now);
  return {
    provider: "antigravity",
    displayName: "Antigravity",
    status: "supported",
    source: "language server",
    // The plan name only labels the row; a failed status call must not hide quota that already loaded.
    plan: status.status === "fulfilled" ? antigravityPlanName(status.value) : undefined,
    quotas,
    detail: quotas.length === 0 ? "Subscription detected, but the quota response did not include limits." : undefined,
  };
}

async function findAntigravityHub(options: QuotaLoadOptions): Promise<AntigravityHub | "absent" | "not_running"> {
  const home = getHomeDir(options);
  let sawHubFile = false;
  let newest: { hub: AntigravityHub; mtimeMs: number } | null = null;
  for (const dirName of ANTIGRAVITY_DIR_NAMES) {
    const daemonDir = path.join(home, ".gemini", dirName, "daemon");
    let names: string[];
    try {
      names = await readdir(daemonDir);
    } catch {
      // A missing daemon directory means this Antigravity flavor was never started.
      continue;
    }
    for (const name of names) {
      if (!/^hub_\d+\.json$/.test(name)) continue;
      sawHubFile = true;
      const filePath = path.join(daemonDir, name);
      const hub = await readAntigravityHubFile(filePath);
      if (!hub || !isProcessAlive(hub.pid)) continue;
      const fileStat = await stat(filePath).catch(() => null);
      const mtimeMs = fileStat?.mtimeMs ?? 0;
      if (!newest || mtimeMs > newest.mtimeMs) newest = { hub, mtimeMs };
    }
  }
  if (newest) return newest.hub;
  return sawHubFile ? "not_running" : "absent";
}

async function readAntigravityHubFile(filePath: string): Promise<AntigravityHub | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    // The language server rewrites this file on start; a partial or vanished file counts as not running.
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const { pid, httpPort, csrfToken } = raw;
  if (!isFiniteNumber(pid) || !isFiniteNumber(httpPort) || typeof csrfToken !== "string" || !csrfToken) return null;
  return { pid, httpPort, csrfToken };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user; ESRCH means it has exited.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function antigravityQuotasFromSummary(raw: unknown, now: Date): UsageQuota[] {
  const response = isPlainObject(raw) && isPlainObject(raw.response) ? raw.response : null;
  if (!response || !Array.isArray(response.groups)) {
    throw new Error("Antigravity quota summary has no groups.");
  }
  const quotas: UsageQuota[] = [];
  for (const group of response.groups) {
    if (!isPlainObject(group) || !Array.isArray(group.buckets)) continue;
    const groupName = antigravityGroupName(typeof group.displayName === "string" ? group.displayName : "");
    for (const bucket of group.buckets) {
      // A disabled bucket is a limit Antigravity is not currently enforcing for this group.
      if (!isPlainObject(bucket) || bucket.disabled === true) continue;
      const key = bucket.window === "5h" ? QUOTA_FIVE_HOUR : bucket.window === "weekly" ? QUOTA_SEVEN_DAY : null;
      if (!key) continue;
      // Protobuf JSON omits zero values, so a missing fraction means the bucket is exhausted.
      const remainingFraction = isFiniteNumber(bucket.remainingFraction) ? bucket.remainingFraction : 0;
      const resetsAt = typeof bucket.resetTime === "string" ? bucket.resetTime : undefined;
      const quota = quotaFromPair(key, `${groupName} ${quotaLabel(key)}`, undefined, remainingFraction * 100, resetsAt, now);
      if (quota) quotas.push({ ...quota, group: groupName });
    }
  }
  return quotas;
}

function antigravityGroupName(displayName: string): string {
  const name = displayName.trim().replace(/\s+models?$/i, "").replace(/\s+and\s+/gi, "/");
  return name || "Antigravity";
}

function antigravityPlanName(raw: unknown): string | undefined {
  const userStatus = isPlainObject(raw) && isPlainObject(raw.userStatus) ? raw.userStatus : null;
  const tier = userStatus && isPlainObject(userStatus.userTier) ? userStatus.userTier : null;
  return tier && typeof tier.name === "string" && tier.name.trim() ? tier.name.trim() : undefined;
}

function classifyAntigravityError(error: unknown): UsageQuotaFailureKind {
  if (error instanceof AntigravityRpcError) {
    return error.statusCode === 401 || error.statusCode === 403 ? "auth" : "permanent";
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ETIMEDOUT") return "transient";
  return "permanent";
}

function fetchAntigravityRpc(hub: AntigravityHub, method: AntigravityRpcMethod): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // Plain http to loopback: proxy environment variables must not apply to the local server.
    const request = http.request(
      {
        host: "127.0.0.1",
        port: hub.httpPort,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: "POST",
        timeout: ANTIGRAVITY_REQUEST_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "X-Codeium-Csrf-Token": hub.csrfToken,
        },
      },
      (response) => {
        const statusCode = response.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > ANTIGRAVITY_BODY_LIMIT) {
            request.destroy(new Error("Antigravity response is too large."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (statusCode !== 200) {
            reject(new AntigravityRpcError(statusCode));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(Object.assign(new Error("Antigravity timed out."), { code: "ETIMEDOUT" })));
    request.on("error", reject);
    request.end("{}");
  });
}

export function loadClaudeQuotaCard(options: QuotaLoadOptions = {}): UsageQuotaCard {
  const now = options.now ?? new Date();
  const card = baseQuotaCard("claude-code", "Claude Code", "Install a Claude Code statusline bridge that writes ~/.claude/statusline-snapshot.json.");
  const bridgeStatus = ensureClaudeStatuslineBridge(options);
  const statuslinePath = firstExistingFile(claudeStatuslineCandidates(options));
  if (!statuslinePath) {
    return {
      ...card,
      detail:
        bridgeStatus === "installed"
          ? "Claude Code statusline bridge installed. Restart Claude Code, then run one request to generate quota data."
          : bridgeStatus === "conflict"
            ? "Claude Code has a different statusLine configured, so AgentRecall cannot generate quota data automatically."
            : card.detail,
    };
  }

  let raw: ClaudeStatuslineFile;
  try {
    raw = JSON.parse(readFileSync(statuslinePath, "utf8")) as ClaudeStatuslineFile;
  } catch (error) {
    return {
      ...card,
      status: "error",
      source: "statusline",
      detail: error instanceof SyntaxError ? "Statusline file is not valid JSON." : "Could not read statusline file.",
    };
  }

  const quotas = claudeQuotasFromStatusline(raw, now);
  const next: UsageQuotaCard = {
    provider: "claude-code",
    displayName: "Claude Code",
    status: quotas.length > 0 ? "supported" : "not_configured",
    source: raw.source?.trim() || "statusline",
    plan: displayPlanName(raw.plan),
    quotas,
  };

  if (quotas.length === 0) {
    next.status = looksLikeClaudeApiUsage(raw) ? "unsupported_api_key" : "not_configured";
    next.detail = looksLikeClaudeApiUsage(raw)
      ? "Claude statusline has API usage data, but no subscription quota."
      : "Claude statusline file has no quota data.";
  }
  return next;
}

async function loadClaudeQuotaCardAsync(options: QuotaLoadOptions = {}): Promise<UsageQuotaCard> {
  const now = options.now ?? new Date();
  const card = baseQuotaCard("claude-code", "Claude Code", "Install a Claude Code statusline bridge that writes ~/.claude/statusline-snapshot.json.");
  const bridgeStatus = await ensureClaudeStatuslineBridgeAsync(options);
  const statuslinePath = await firstExistingFileAsync(claudeStatuslineCandidates(options));
  if (!statuslinePath) {
    return {
      ...card,
      detail:
        bridgeStatus === "installed"
          ? "Claude Code statusline bridge installed. Restart Claude Code, then run one request to generate quota data."
          : bridgeStatus === "conflict"
            ? "Claude Code has a different statusLine configured, so AgentRecall cannot generate quota data automatically."
            : card.detail,
    };
  }

  let raw: ClaudeStatuslineFile;
  try {
    raw = JSON.parse(await readFile(statuslinePath, "utf8")) as ClaudeStatuslineFile;
  } catch (error) {
    return {
      ...card,
      status: "error",
      source: "statusline",
      detail: error instanceof SyntaxError ? "Statusline file is not valid JSON." : "Could not read statusline file.",
    };
  }

  const quotas = claudeQuotasFromStatusline(raw, now);
  const next: UsageQuotaCard = {
    provider: "claude-code",
    displayName: "Claude Code",
    status: quotas.length > 0 ? "supported" : "not_configured",
    source: raw.source?.trim() || "statusline",
    plan: displayPlanName(raw.plan),
    quotas,
  };

  if (quotas.length === 0) {
    next.status = looksLikeClaudeApiUsage(raw) ? "unsupported_api_key" : "not_configured";
    next.detail = looksLikeClaudeApiUsage(raw)
      ? "Claude statusline has API usage data, but no subscription quota."
      : "Claude statusline file has no quota data.";
  }
  return next;
}

async function resolveClaudeQuotaCard(options: UsageQuotaLoadOptions = {}): Promise<UsageQuotaCard> {
  const now = options.now ?? new Date();
  const statusCard = await loadClaudeQuotaCardAsync({ ...options, now });
  const hasFreshQuotas =
    statusCard.status === "supported" &&
    statusCard.quotas.length > 0 &&
    statusCard.quotas.some((item) => !item.stale);
  if (hasFreshQuotas) return statusCard;

  const oauthCred = await readClaudeOAuthCredentialAsync(options);
  if (!oauthCred) return statusCard;

  const proxyUrl = selectProxyUrl(options.env ?? process.env);
  const fetcher: ClaudeOAuthUsageFetcher =
    options.claudeFetcher ?? ((token) => fetchClaudeOAuthUsageHTTP(token, { proxyUrl }));
  try {
    const usage = await fetcher(oauthCred.accessToken);
    const quotas = claudeQuotasFromStatusline(
      {
        five_hour: usage.five_hour ?? undefined,
        seven_day: (usage.seven_day ?? usage.seven_day_opus ?? usage.seven_day_sonnet) ?? undefined,
      },
      now,
    );
    if (quotas.length === 0) return statusCard;
    return {
      provider: "claude-code",
      displayName: "Claude Code",
      status: "supported",
      source: "api.anthropic.com",
      plan: displayPlanName(usage.plan ?? oauthCred.plan) ?? statusCard.plan,
      quotas,
    };
  } catch {
    // Fall back to local statusline state when the OAuth usage endpoint is unreachable or expired.
    return statusCard;
  }
}

function claudeConfigDir(options: QuotaLoadOptions): string | null {
  const env = options.env ?? process.env;
  const explicit = env.CLAUDE_CONFIG_DIR?.trim();
  if (explicit) return expandHome(explicit, getHomeDir(options));
  const home = getHomeDir(options);
  return home ? path.join(home, ".claude") : null;
}

async function readClaudeOAuthCredentialAsync(options: QuotaLoadOptions): Promise<{ accessToken: string; plan?: string } | null> {
  const claudeDir = claudeConfigDir(options);
  if (!claudeDir) return null;

  for (const filename of [".credentials.json", "credentials.json"]) {
    const credPath = path.join(claudeDir, filename);
    try {
      const parsed = JSON.parse(await readFile(credPath, "utf8")) as ClaudeCredentialsFile;
      const token = parsed?.claudeAiOauth?.accessToken?.trim() ?? "";
      if (token) {
        return {
          accessToken: token,
          plan: parsed?.claudeAiOauth?.subscriptionType?.trim() || undefined,
        };
      }
    } catch {
      // Ignore missing, unreadable, or malformed credential files and try remaining candidates.
    }
  }

  const settingsPath = path.join(claudeDir, "settings.json");
  try {
    const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as unknown;
    if (isPlainObject(parsed) && isPlainObject(parsed.env)) {
      const baseUrl = typeof parsed.env.ANTHROPIC_BASE_URL === "string" ? parsed.env.ANTHROPIC_BASE_URL.trim() : "";
      const isOfficialHost = !baseUrl || /^https:\/\/api\.anthropic\.com\/?$/i.test(baseUrl);
      const authToken = typeof parsed.env.ANTHROPIC_AUTH_TOKEN === "string" ? parsed.env.ANTHROPIC_AUTH_TOKEN.trim() : "";
      if (isOfficialHost && /^sk-ant-oat/i.test(authToken)) {
        return { accessToken: authToken };
      }
    }
  } catch {
    // Ignore missing or malformed settings.json; statusline card reports details separately.
  }
  return null;
}

type ClaudeStatuslineBridgeStatus = "installed" | "already" | "conflict" | "error" | "skipped";

function ensureClaudeStatuslineBridge(options: QuotaLoadOptions): ClaudeStatuslineBridgeStatus {
  const claudeDir = claudeConfigDir(options);
  if (!claudeDir) return "skipped";
  const settingsPath = path.join(claudeDir, "settings.json");
  const command = buildClaudeStatuslineCommand();

  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    try {
      const raw = readFileSync(settingsPath, "utf8");
      if (raw.trim()) {
        const parsed = JSON.parse(raw) as unknown;
        if (!isPlainObject(parsed)) return "error";
        settings = parsed;
      }
    } catch {
      return "error";
    }
  }

  const existing = settings.statusLine;
  if (existing !== undefined && existing !== null) {
    const existingCommand = isPlainObject(existing) && typeof existing.command === "string" ? existing.command : "";
    // If the existing statusLine command is already ours (regardless of path), leave it alone.
    // Changing the path risks breaking the bridge when the resolved path differs between runs.
    if (isOurClaudeStatuslineCommand(existingCommand)) return "already";
    if (existingCommand) return "conflict";
  }

  settings.statusLine = { type: "command", command };
  try {
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeJsonAtomic(settingsPath, settings);
    return "installed";
  } catch {
    return "error";
  }
}

function buildClaudeStatuslineCommand(): string {
  const scriptPath = localClaudeStatuslineScriptPath();
  if (scriptPath) {
    return process.platform === "win32" ? `node "${scriptPath}"` : `"${scriptPath}"`;
  }
  return process.platform === "win32" ? `${CLAUDE_STATUSLINE_BIN_NAME}.cmd` : CLAUDE_STATUSLINE_BIN_NAME;
}

function localClaudeStatuslineScriptPath(): string | null {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../../bin", CLAUDE_STATUSLINE_SCRIPT_BASENAME),
    path.resolve(process.cwd(), "bin", CLAUDE_STATUSLINE_SCRIPT_BASENAME),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function isOurClaudeStatuslineCommand(command: string): boolean {
  return command.includes(CLAUDE_STATUSLINE_SCRIPT_BASENAME) || command.includes(CLAUDE_STATUSLINE_BIN_NAME);
}

async function ensureClaudeStatuslineBridgeAsync(options: QuotaLoadOptions): Promise<ClaudeStatuslineBridgeStatus> {
  const claudeDir = claudeConfigDir(options);
  if (!claudeDir) return "skipped";
  const settingsPath = path.join(claudeDir, "settings.json");
  const command = await buildClaudeStatuslineCommandAsync();

  let settings: Record<string, unknown> = {};
  try {
    const raw = await readFile(settingsPath, "utf8");
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return "error";
      settings = parsed;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return "error";
  }

  const existing = settings.statusLine;
  if (existing !== undefined && existing !== null) {
    const existingCommand = isPlainObject(existing) && typeof existing.command === "string" ? existing.command : "";
    if (isOurClaudeStatuslineCommand(existingCommand)) return "already";
    if (existingCommand) return "conflict";
  }

  settings.statusLine = { type: "command", command };
  try {
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeJsonAtomicAsync(settingsPath, settings);
    return "installed";
  } catch {
    return "error";
  }
}

async function buildClaudeStatuslineCommandAsync(): Promise<string> {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const scriptPath = await firstExistingFileAsync([
    path.resolve(moduleDir, "../../bin", CLAUDE_STATUSLINE_SCRIPT_BASENAME),
    path.resolve(process.cwd(), "bin", CLAUDE_STATUSLINE_SCRIPT_BASENAME),
  ]);
  if (scriptPath) {
    return process.platform === "win32" ? `node "${scriptPath}"` : `"${scriptPath}"`;
  }
  return process.platform === "win32" ? `${CLAUDE_STATUSLINE_BIN_NAME}.cmd` : CLAUDE_STATUSLINE_BIN_NAME;
}

async function writeJsonAtomicAsync(filePath: string, value: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
}

async function firstExistingFileAsync(paths: string[]): Promise<string | null> {
  for (const candidate of paths) {
    if (!candidate) continue;
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Ignore missing or invalid paths from environment overrides.
    }
  }
  return null;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function baseQuotaCard(provider: UsageQuotaCard["provider"], displayName: string, detail: string): UsageQuotaCard {
  return {
    provider,
    displayName,
    status: "not_configured",
    quotas: [],
    detail,
  };
}

function codexAuthCandidates(options: QuotaLoadOptions): string[] {
  const env = options.env ?? process.env;
  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome) return [path.join(codexHome, "auth.json")];
  const home = getHomeDir(options);
  return home ? [path.join(home, ".codex", "auth.json")] : [];
}

function claudeStatuslineCandidates(options: QuotaLoadOptions): string[] {
  const env = options.env ?? process.env;
  const home = getHomeDir(options);
  const claudeDir = claudeConfigDir(options);
  const candidates: string[] = [];
  const explicitPaths = [env.AGENT_RECALL_CLAUDE_STATUSLINE?.trim(), env.KABOO_CLAUDE_STATUSLINE?.trim()];
  for (const explicitPath of explicitPaths) {
    if (explicitPath) candidates.push(expandHome(explicitPath, home));
  }
  if (claudeDir) {
    candidates.push(
      path.join(claudeDir, "statusline-snapshot.json"),
      path.join(claudeDir, "kaboo-statusline.json"),
      path.join(claudeDir, "anthropic-statusline.json"),
      path.join(claudeDir, "ccline", "usage.json"),
      path.join(claudeDir, "usage-cache.json"),
    );
  }
  if (home) {
    candidates.push(
      path.join(home, ".local", "share", "kaboo", "claude_statusline.json"),
      path.join(home, ".onwatch", "data", "anthropic-statusline.json"),
      path.join(home, ".local", "share", "onwatch", "claude_statusline.json"),
    );
  }
  return candidates;
}

function firstExistingFile(paths: string[]): string | null {
  for (const candidate of paths) {
    if (!candidate) continue;
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // Ignore invalid paths from environment overrides.
    }
  }
  return null;
}

function getHomeDir(options: QuotaLoadOptions): string {
  return options.homeDir ?? homedir();
}

function expandHome(value: string, homeDir: string): string {
  if (!value.startsWith("~/")) return value;
  return homeDir ? path.join(homeDir, value.slice(2)) : value;
}

function pickNumber(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined;
}

function codexWindowUsedPercent(window: CodexUsageWindow): number | undefined {
  if (isFiniteNumber(window.used_percent)) return window.used_percent;
  // Some API versions return the remaining percentage instead of the used percentage.
  if (isFiniteNumber(window.percent_left)) return 100 - window.percent_left;
  if (isFiniteNumber(window.remaining_percent)) return 100 - window.remaining_percent;
  return undefined;
}

function codexWindowResetAt(window: CodexUsageWindow, now: Date): number | undefined {
  if (isFiniteNumber(window.reset_at)) return window.reset_at;
  if (isFiniteNumber(window.reset_after_seconds) && window.reset_after_seconds >= 0) {
    return Math.floor(now.getTime() / 1000) + window.reset_after_seconds;
  }
  return undefined;
}

function codexWindowIdentity(
  window: CodexUsageWindow,
  fallback: { key: string; label: string },
): { key: string; label: string } {
  if (window.limit_window_seconds === FIVE_HOURS_SECONDS) return { key: QUOTA_FIVE_HOUR, label: "5h" };
  if (window.limit_window_seconds === SEVEN_DAYS_SECONDS) return { key: QUOTA_SEVEN_DAY, label: "7d" };
  return fallback;
}

function codexQuotasFromResponse(response: CodexUsageResponse, now: Date): UsageQuota[] {
  const quotas: UsageQuota[] = [];
  const primary = response.rate_limit?.primary_window ?? null;
  const secondary = response.rate_limit?.secondary_window ?? null;
  const codeReview = response.code_review_rate_limit?.primary_window ?? null;
  if (primary) {
    const identity = codexWindowIdentity(primary, { key: QUOTA_FIVE_HOUR, label: "5h" });
    quotas.push(quotaFromUsedPercent(identity.key, identity.label, codexWindowUsedPercent(primary), codexWindowResetAt(primary, now), now));
  }
  if (secondary) {
    const identity = codexWindowIdentity(secondary, { key: QUOTA_SEVEN_DAY, label: "7d" });
    quotas.push(quotaFromUsedPercent(identity.key, identity.label, codexWindowUsedPercent(secondary), codexWindowResetAt(secondary, now), now));
  }
  if (codeReview) quotas.push(quotaFromUsedPercent(QUOTA_CODE_REVIEW, "Review", codexWindowUsedPercent(codeReview), codexWindowResetAt(codeReview, now), now));
  return quotas.filter(Boolean);
}

function claudeQuotasFromStatusline(raw: ClaudeStatuslineFile, now: Date): UsageQuota[] {
  const quotas: UsageQuota[] = [];
  const add = (key: string, label: string, used?: number, remaining?: number, resetsAt?: string, stale?: boolean): void => {
    const quota = quotaFromPair(key, label, used, remaining, resetsAt, now, stale);
    if (quota) quotas.push(quota);
  };

  if (raw.quotas && Object.keys(raw.quotas).length > 0) {
    for (const [key, value] of Object.entries(raw.quotas)) {
      if (!value) continue;
      // Some tools write used_percentage / remaining_percentage (with "age" suffix)
      // instead of used_percent / remaining_percent.
      const usedPct = pickNumber(value.used_percent) ?? pickNumber(value.used_percentage);
      const remainingPct = pickNumber(value.remaining_percent) ?? pickNumber(value.remaining_percentage);
      // Leave stale undefined (not false) when the field is absent so normalizeQuota can still
      // auto-detect staleness from resets_at; an explicit `false` would suppress that.
      const staleFlag = value.stale === true ? true : undefined;
      add(key, value.label || quotaLabel(key), usedPct, remainingPct, value.resets_at, staleFlag);
    }
    return quotas;
  }

  const addWindow = (key: string, label: string, win: ClaudeOnwatchWindow | undefined): void => {
    if (!win) return;
    const used =
      pickNumber(win.used_percentage) ??
      pickNumber(win.used_percent) ??
      pickNumber(win.utilization);
    const remaining =
      pickNumber(win.remaining_percentage) ??
      pickNumber(win.remaining_percent);
    const resetsAt =
      typeof win.resets_at === "string" && win.resets_at.trim()
        ? win.resets_at.trim()
        : typeof win.resets_at === "number"
          ? unixSecondsToIso(win.resets_at)
          : undefined;
    add(key, label, used, remaining, resetsAt);
  };

  if (raw.rate_limits) {
    addWindow(QUOTA_FIVE_HOUR, "5h", raw.rate_limits.five_hour);
    addWindow(QUOTA_SEVEN_DAY, "7d", raw.rate_limits.seven_day);
    if (quotas.length > 0) return quotas;
  }

  if (raw.five_hour || raw.seven_day || raw.seven_day_opus) {
    addWindow(QUOTA_FIVE_HOUR, "5h", raw.five_hour);
    addWindow(QUOTA_SEVEN_DAY, "7d", raw.seven_day ?? raw.seven_day_opus);
    if (quotas.length > 0) return quotas;
  }

  add(QUOTA_FIVE_HOUR, "5h", raw.five_hour_used_percent, raw.five_hour_remaining_percent, raw.five_hour_resets_at);
  add(QUOTA_SEVEN_DAY, "7d", raw.seven_day_used_percent, raw.seven_day_remaining_percent, raw.seven_day_resets_at);
  return quotas;
}

function quotaFromUsedPercent(key: string, label: string, usedPercent: number | undefined, resetAtUnix: number | undefined, now: Date): UsageQuota {
  const used = normalizePercent(usedPercent);
  return normalizeQuota({
    key,
    label,
    usedPercent: used,
    remainingPercent: 100 - used,
    resetsAt: unixSecondsToIso(resetAtUnix),
  }, now);
}

function quotaFromPair(
  key: string,
  label: string,
  usedPercent: number | undefined,
  remainingPercent: number | undefined,
  resetsAt: string | undefined,
  now: Date,
  stale?: boolean,
): UsageQuota | null {
  if (!isFiniteNumber(usedPercent) && !isFiniteNumber(remainingPercent)) return null;
  const used = isFiniteNumber(usedPercent) ? normalizePercent(usedPercent) : normalizePercent(100 - Number(remainingPercent));
  const remaining = isFiniteNumber(remainingPercent) ? normalizePercent(remainingPercent) : normalizePercent(100 - used);
  return normalizeQuota({ key, label, usedPercent: used, remainingPercent: remaining, resetsAt, stale }, now);
}

function normalizeQuota(quota: Omit<UsageQuota, "usedDisplay" | "remainingDisplay">, now: Date): UsageQuota {
  const usedPercent = normalizePercent(quota.usedPercent);
  const remainingPercent = normalizePercent(quota.remainingPercent);
  const resetsAt = quota.resetsAt?.trim() || undefined;
  // Round consistently so usedDisplay + remainingDisplay always sums to 100.
  const roundedUsed = Math.round(usedPercent);
  return {
    ...quota,
    usedPercent,
    remainingPercent,
    usedDisplay: `${roundedUsed}%`,
    remainingDisplay: `${100 - roundedUsed}%`,
    resetsAt,
    stale: quota.stale ?? isResetStale(resetsAt, now),
  };
}

function normalizePercent(value: number | undefined): number {
  if (!isFiniteNumber(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function unixSecondsToIso(value: number | undefined): string | undefined {
  if (!isFiniteNumber(value) || value <= 0) return undefined;
  return new Date(value * 1000).toISOString();
}

function isResetStale(resetsAt: string | undefined, now: Date): boolean {
  if (!resetsAt) return false;
  const resetTime = Date.parse(resetsAt);
  return Number.isFinite(resetTime) ? now.getTime() > resetTime + 60_000 : false;
}

function quotaLabel(key: string): string {
  if (key === QUOTA_FIVE_HOUR) return "5h";
  if (key === QUOTA_SEVEN_DAY) return "7d";
  if (key === QUOTA_CODE_REVIEW) return "Review";
  return key;
}

const CODEX_REQUEST_TIMEOUT_MS = 20_000;
const CLAUDE_REQUEST_TIMEOUT_MS = 8_000;

async function fetchClaudeOAuthUsageHTTP(
  accessToken: string,
  options: { proxyUrl?: string } = {},
): Promise<ClaudeOAuthUsageResponse> {
  const target = new URL(CLAUDE_OAUTH_USAGE_URL);
  const host = target.hostname;
  const port = target.port ? Number(target.port) : 443;
  const tunnelSocket = options.proxyUrl
    ? await connectViaProxy(options.proxyUrl, host, port, CLAUDE_REQUEST_TIMEOUT_MS)
    : undefined;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
      "User-Agent": "claude-code/2.0",
    };

    const requestOptions: https.RequestOptions = { method: "GET", headers, timeout: CLAUDE_REQUEST_TIMEOUT_MS };
    if (tunnelSocket) {
      const agent = new https.Agent({ maxSockets: 1 });
      (agent as unknown as { createConnection: () => net.Socket }).createConnection = () =>
        tls.connect({ socket: tunnelSocket, servername: host }) as unknown as net.Socket;
      requestOptions.agent = agent;
    }

    const request = https.request(CLAUDE_OAUTH_USAGE_URL, requestOptions, (response) => {
      const statusCode = response.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;

      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > HTTP_BODY_LIMIT) {
          request.destroy(new Error("Claude OAuth usage response is too large."));
          return;
        }
        chunks.push(chunk);
      });

      response.on("end", () => {
        if (statusCode !== 200) {
          reject(new Error(`Claude OAuth usage returned HTTP ${statusCode}.`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ClaudeOAuthUsageResponse);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });

    request.on("timeout", () => request.destroy(new Error("Claude OAuth usage timed out.")));
    request.on("error", (error) => reject(normalizeNetworkError(error)));
    request.end();
  });
}

// chatgpt.com is unreachable directly on many networks; Node's https does not honor proxy
// env vars, so we resolve one here and tunnel through it via HTTP CONNECT. SOCKS proxies are
// skipped because CONNECT tunneling only works with http(s) proxies.
export function selectProxyUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const candidates = [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy];
  for (const raw of candidates) {
    const value = raw?.trim();
    if (!value) continue;
    if (/^socks/i.test(value)) continue;
    return value;
  }
  return undefined;
}

async function fetchCodexUsageHTTP(accessToken: string, accountId: string, options: { proxyUrl?: string } = {}): Promise<CodexUsageResponse> {
  if (process.platform === "win32") {
    return codexRequestWith404Fallback(
      () => doCodexUsagePowerShellRequest(CODEX_USAGE_PRIMARY_URL, accessToken, accountId),
      () => doCodexUsagePowerShellRequest(CODEX_USAGE_FALLBACK_URL, accessToken, accountId),
    );
  }

  // On macOS/Linux, prefer a Python subprocess: Node's bundled TLS ClientHello fingerprint is
  // silently dropped by chatgpt.com's Cloudflare edge (the connection hangs until timeout),
  // while Python's system-OpenSSL handshake passes through. Falls back to the Node https path
  // only when python3 is not on PATH.
  try {
    return await codexRequestWith404Fallback(
      () => doCodexUsagePythonRequest(CODEX_USAGE_PRIMARY_URL, accessToken, accountId, options.proxyUrl),
      () => doCodexUsagePythonRequest(CODEX_USAGE_FALLBACK_URL, accessToken, accountId, options.proxyUrl),
    );
  } catch (error) {
    if (!isCodexPythonUnavailable(error)) throw error;
    return codexRequestWith404Fallback(
      () => doCodexUsageRequest(CODEX_USAGE_PRIMARY_URL, accessToken, accountId, options.proxyUrl),
      () => doCodexUsageRequest(CODEX_USAGE_FALLBACK_URL, accessToken, accountId, options.proxyUrl),
    );
  }
}

async function codexRequestWith404Fallback(
  primary: () => Promise<CodexUsageResponse>,
  fallback: () => Promise<CodexUsageResponse>,
): Promise<CodexUsageResponse> {
  try {
    return await primary();
  } catch (error) {
    if (error instanceof CodexHttpError && error.statusCode === 404) return fallback();
    throw error;
  }
}

function isCodexPythonUnavailable(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
  if (error instanceof CodexHttpError || !(error instanceof Error)) return false;
  return /xcrun:\s*error:\s*invalid active developer path|No module named ['"]?_ssl|CERTIFICATE_VERIFY_FAILED|python3 is not installed/i.test(
    error.message,
  );
}

function doCodexUsagePowerShellRequest(endpoint: string, accessToken: string, accountId: string): Promise<CodexUsageResponse> {
  const script = `
$ErrorActionPreference = 'Stop'
$headers = @{
  Accept = 'application/json'
  Authorization = 'Bearer ' + $env:AGENT_RECALL_CODEX_ACCESS_TOKEN
  'User-Agent' = 'agent-recall-v2'
}
if ($env:AGENT_RECALL_CODEX_ACCOUNT_ID) {
  $headers['X-Account-Id'] = $env:AGENT_RECALL_CODEX_ACCOUNT_ID
  $headers['ChatClaude-Account-Id'] = $env:AGENT_RECALL_CODEX_ACCOUNT_ID
  $headers['ChatGPT-Account-Id'] = $env:AGENT_RECALL_CODEX_ACCOUNT_ID
}
try {
  $response = Invoke-WebRequest -Uri $env:AGENT_RECALL_CODEX_USAGE_URL -Headers $headers -Method GET -TimeoutSec 15 -UseBasicParsing
  [Console]::Out.Write($response.Content)
} catch {
  $statusCode = $null
  if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
    $statusCode = [int]$_.Exception.Response.StatusCode
  }
  if ($statusCode) {
    [Console]::Error.Write("HTTP $statusCode")
  } else {
    [Console]::Error.Write($_.Exception.Message)
  }
  exit 1
}
`;

  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      {
        timeout: 20_000,
        maxBuffer: HTTP_BODY_LIMIT,
        windowsHide: true,
        env: {
          ...process.env,
          AGENT_RECALL_CODEX_USAGE_URL: endpoint,
          AGENT_RECALL_CODEX_ACCESS_TOKEN: accessToken,
          AGENT_RECALL_CODEX_ACCOUNT_ID: accountId,
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const message = stderr.trim() || error.message;
          const statusCode = Number(message.match(/HTTP\s+(\d+)/)?.[1]);
          if (Number.isFinite(statusCode)) {
            reject(new CodexHttpError(codexHttpStatusMessage(statusCode), statusCode));
            return;
          }
          reject(new Error(message));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as CodexUsageResponse);
        } catch (parseError) {
          reject(parseError instanceof Error ? new Error(`Invalid Codex usage response: ${parseError.message}`) : parseError);
        }
      },
    );
  });
}

export function doCodexUsagePythonRequest(endpoint: string, accessToken: string, accountId: string, proxyUrl?: string): Promise<CodexUsageResponse> {
  // urllib's default opener honors both *_proxy env vars and macOS SystemConfiguration proxies;
  // Node's https honors neither unless wired up by hand. For users whose only proxy is set at the
  // OS level (no env vars), the Node path connects directly to chatgpt.com and times out, while
  // Python transparently routes through the system proxy. An explicit proxyUrl from selectProxyUrl
  // (env-var based) overrides this when present.
  const script = `
import os, ssl, sys, urllib.request, urllib.error

url = os.environ["AGENT_RECALL_CODEX_USAGE_URL"]
token = os.environ["AGENT_RECALL_CODEX_ACCESS_TOKEN"]
account = (os.environ.get("AGENT_RECALL_CODEX_ACCOUNT_ID") or "").strip()
proxy_url = (os.environ.get("AGENT_RECALL_CODEX_PROXY") or "").strip()

def build_ssl_context():
    # python.org macOS installers ship a private OpenSSL without a default CA bundle.
    # Keep strict certificate verification and fall back to certifi or OS root bundles.
    paths = ssl.get_default_verify_paths()
    if (paths.cafile and os.path.isfile(paths.cafile)) or (paths.capath and os.path.isdir(paths.capath)):
        return ssl.create_default_context()
    try:
        import certifi
        ca = certifi.where()
        if ca and os.path.isfile(ca):
            return ssl.create_default_context(cafile=ca)
    except Exception:
        pass
    for candidate in (
        "/etc/ssl/cert.pem",
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/ssl/ca-bundle.pem",
    ):
        if os.path.isfile(candidate):
            return ssl.create_default_context(cafile=candidate)
    return ssl.create_default_context()

headers = {
    "Accept": "application/json",
    "Authorization": "Bearer " + token,
    "User-Agent": "agent-recall-v2",
}
if account:
    headers["X-Account-Id"] = account
    headers["ChatClaude-Account-Id"] = account
    headers["ChatGPT-Account-Id"] = account

https_handler = urllib.request.HTTPSHandler(context=build_ssl_context())
if proxy_url:
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}),
        https_handler,
    )
else:
    # Default handlers install a ProxyHandler that reads macOS SystemConfiguration proxies AND
    # *_proxy env vars — this is exactly what the Node path is missing.
    opener = urllib.request.build_opener(https_handler)
req = urllib.request.Request(url, headers=headers, method="GET")

try:
    resp = opener.open(req, timeout=15)
except urllib.error.HTTPError as exc:
    sys.stderr.write("HTTP {}".format(exc.code))
    sys.exit(1)
except Exception as exc:
    name = type(exc).__name__
    sys.stderr.write(name + (": " + str(exc) if str(exc) else ""))
    sys.exit(1)
else:
    sys.stdout.buffer.write(resp.read())
`;

  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      ["-c", script],
      {
        timeout: CODEX_REQUEST_TIMEOUT_MS,
        maxBuffer: HTTP_BODY_LIMIT,
        env: {
          ...process.env,
          AGENT_RECALL_CODEX_USAGE_URL: endpoint,
          AGENT_RECALL_CODEX_ACCESS_TOKEN: accessToken,
          AGENT_RECALL_CODEX_ACCOUNT_ID: accountId,
          AGENT_RECALL_CODEX_PROXY: proxyUrl ?? "",
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            const err = new Error("python3 is not installed on PATH.");
            (err as NodeJS.ErrnoException).code = "ENOENT";
            reject(err);
            return;
          }
          const message = stderr.trim() || error.message;
          const statusCode = Number(message.match(/HTTP\s+(\d+)/)?.[1]);
          if (Number.isFinite(statusCode)) {
            reject(new CodexHttpError(codexHttpStatusMessage(statusCode), statusCode));
            return;
          }
          reject(new Error(message));
          return;
        }
        try {
          resolve(JSON.parse(stdout) as CodexUsageResponse);
        } catch (parseError) {
          reject(parseError instanceof Error ? new Error(`Invalid Codex usage response: ${parseError.message}`) : parseError);
        }
      },
    );
  });
}

export class CodexHttpError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "CodexHttpError";
  }
}

// Opens an HTTP CONNECT tunnel through an http(s) proxy and resolves the raw tunneled socket.
export function connectViaProxy(proxyUrl: string, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let proxy: URL;
    try {
      proxy = new URL(proxyUrl);
    } catch {
      reject(new Error(`Invalid proxy URL: ${proxyUrl}`));
      return;
    }

    const headers: Record<string, string> = { Host: `${host}:${port}` };
    if (proxy.username || proxy.password) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }

    const request = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT",
      path: `${host}:${port}`,
      headers,
      timeout: timeoutMs,
    });

    request.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new CodexHttpError(`Proxy CONNECT failed: HTTP ${response.statusCode}.`, response.statusCode));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    request.once("timeout", () => request.destroy(new Error("Proxy connection timed out.")));
    request.once("error", (error) => reject(normalizeNetworkError(error)));
    request.end();
  });
}

async function doCodexUsageRequest(endpoint: string, accessToken: string, accountId: string, proxyUrl?: string): Promise<CodexUsageResponse> {
  const target = new URL(endpoint);
  const host = target.hostname;
  const port = target.port ? Number(target.port) : 443;
  const tunnelSocket = proxyUrl ? await connectViaProxy(proxyUrl, host, port, CODEX_REQUEST_TIMEOUT_MS) : undefined;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": "agent-recall-v2",
    };
    if (accountId) {
      headers["X-Account-Id"] = accountId;
      headers["ChatClaude-Account-Id"] = accountId;
      headers["ChatGPT-Account-Id"] = accountId;
    }

    const requestOptions: https.RequestOptions = { method: "GET", headers, timeout: CODEX_REQUEST_TIMEOUT_MS };
    if (tunnelSocket) {
      // Run TLS over the proxy tunnel instead of opening a direct socket. A one-off agent whose
      // createConnection returns the tunneled TLS socket is the reliable way to do this; the bare
      // `createConnection` request option is ignored once an agent (default or `false`) is in play.
      const agent = new https.Agent({ maxSockets: 1 });
      (agent as unknown as { createConnection: () => net.Socket }).createConnection = () =>
        tls.connect({ socket: tunnelSocket, servername: host }) as unknown as net.Socket;
      requestOptions.agent = agent;
    }

    const request = https.request(endpoint, requestOptions, (response) => {
      const statusCode = response.statusCode ?? 0;
      const chunks: Buffer[] = [];
      let size = 0;

      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > HTTP_BODY_LIMIT) {
          request.destroy(new Error("Codex usage response is too large."));
          return;
        }
        chunks.push(chunk);
      });

      response.on("end", () => {
        if (statusCode !== 200) {
          reject(new CodexHttpError(codexHttpStatusMessage(statusCode), statusCode));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as CodexUsageResponse);
        } catch (error) {
          reject(error instanceof Error ? new Error(`Invalid Codex usage response: ${error.message}`) : error);
        }
      });
    });

    request.on("timeout", () => request.destroy(new Error("Codex quota refresh timed out.")));
    request.on("error", (error) => reject(normalizeNetworkError(error)));
    request.end();
  });
}

// ETIMEDOUT surfaces as an AggregateError with an empty message, which left the quota card
// blank. Turn empty/opaque network errors into something the UI can show.
function normalizeNetworkError(error: unknown): Error {
  if (error instanceof CodexHttpError) return error;
  if (!(error instanceof Error)) return new Error(String(error));
  if (error.message.trim()) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ETIMEDOUT") return new Error("Could not reach chatgpt.com (connection timed out). A proxy may be required.");
  if (code === "ECONNREFUSED") return new Error("Connection to chatgpt.com was refused.");
  return new Error(code ? `Network error (${code}) while contacting chatgpt.com.` : "Network error while contacting chatgpt.com.");
}

function codexHttpStatusMessage(statusCode: number): string {
  if (statusCode === 401) return "Unauthorized. Run `codex login` again.";
  if (statusCode === 403) return "Codex quota endpoint returned forbidden.";
  if (statusCode === 404) return "Codex quota endpoint returned 404.";
  if (statusCode === 429) return "Codex quota refresh was rate limited.";
  return `Codex quota endpoint returned HTTP ${statusCode}.`;
}

export function classifyCodexQuotaError(error: unknown): "transient" | "auth" | "rate_limit" | "permanent" {
  if (error instanceof CodexHttpError) {
    if (error.statusCode === 401 || error.statusCode === 403) return "auth";
    if (error.statusCode === 429) return "rate_limit";
    return "permanent";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    /timed?\s*out|timeout|socket hang up|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|Temporary failure/i.test(
      message,
    )
  ) {
    return "transient";
  }
  return "permanent";
}

function sanitizeCodexError(error: unknown): string {
  const kind = classifyCodexQuotaError(error);
  const message = error instanceof Error ? error.message : String(error);
  if (kind === "transient") {
    if (/timed?\s*out|timeout/i.test(message)) return "Codex 额度请求超时，请检查网络后重试。";
    return "暂时无法连接 Codex 额度服务，请稍后重试。";
  }
  if (kind === "auth") return "Codex 登录状态已失效，请重新登录。";
  if (kind === "rate_limit") return "Codex 额度查询过于频繁，请稍后重试。";
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/g, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9._-]+/g, "sk-[redacted]")
    .slice(0, 300);
}

function looksLikeClaudeApiUsage(raw: ClaudeStatuslineFile): boolean {
  return Boolean(raw.model || raw.cost || raw.context_window || raw.session_id?.trim());
}

function displayPlanName(value: string | undefined): string | undefined {
  const key = value?.trim().toLowerCase().replace(/[\s_-]/g, "");
  if (!key) return undefined;
  switch (key) {
    case "plus":
      return "Plus";
    case "pro":
    case "prolite":
      return "Pro";
    case "max":
      return "Max";
    case "team":
      return "Team";
    case "enterprise":
      return "Enterprise";
    case "free":
      return "Free";
    default:
      return undefined;
  }
}
