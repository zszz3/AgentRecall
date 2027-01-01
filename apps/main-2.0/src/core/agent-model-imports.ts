import { createHash, randomBytes } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import type { GatewayProviderProtocol } from "../shared/ipc/model-gateway";
import { catalogProviderAt, catalogProviderOrigin, listAgentModelProviders, resolveAgentModel } from "./agent-model";
import {
  AGENT_MODEL_APIS,
  AGENT_MODEL_CUSTOM_PROVIDER,
  AGENT_MODEL_IMPORT_SOURCES,
  defaultAgentModelConfig,
  sameAgentModelEndpoint,
  type AgentModelApi,
  type AgentModelConfig,
  type AgentModelImport,
  type AgentModelImportSource,
  type AgentModelImports,
} from "./agent-model-config";
import { loadClaudeApiConfigDefaults } from "./claude-profile";
import { loadCodexConfigSnapshot, resolveCodexProviderCredential } from "./codex-profile";
import { DEEPSEEK_HARNESS_LOG_NAMES, decompressDeepSeekZstdFrame, scanDeepSeekZstdFrames } from "./deepseek-harness";
import type { CcSwitchUsageAuth } from "./pool-account-quota";
import { resolvePiDesktopDataDir } from "./session-loaders/pi-desktop";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

/**
 * Finds the model services other local agents are set up with, so one can
 * become the AgentRecall model without typing its key again. Reading never
 * writes, never runs a credential command and never decrypts a store, so
 * services that sign in, use a key command or speak another API format are
 * left out, and so are services that need request headers or query
 * parameters the AgentRecall model does not send.
 */

export interface ScannedAgentModelImport {
  service: AgentModelImport;
  apiKey: string;
  origin?: string;
  rawBaseUrls?: string[];
  ccSwitchUsage?: CcSwitchUsageAuth;
  localLastUsedAt?: number;
  activeSources?: string[];
}

export interface ScannedAgentModelImports {
  imports: ScannedAgentModelImport[];
  problems: AgentModelImports["problems"];
}

/** One service as one agent declares it. A listed provider without models stands for its first catalog model. */
interface DeclaredService {
  source: AgentModelImportSource;
  name: string;
  apiKey: string;
  provider: string;
  api: AgentModelApi;
  baseUrl: string;
  models: string[];
  ccSwitchUsage?: CcSwitchUsageAuth;
  lastUsedAt?: number;
  activeSourceTag?: string;
}

interface ScanContext {
  home: string;
  env: NodeJS.ProcessEnv;
  problem(message: string): void;
}

const READERS: Record<AgentModelImportSource, (context: ScanContext) => Promise<DeclaredService[]>> = {
  zcode: readZcode,
  dsh: readDeepSeekHarness,
  codex: readCodex,
  "claude-code": readClaudeCode,
  "cc-switch": readCcSwitch,
  pi: readPi,
  opencode: readOpenCode,
};

/**
 * OpenCode's provider ids (models.dev's) whose address is the listed
 * provider's. OpenCode keeps only a key per id, so an id whose listed
 * namesake serves another region or plan would send the key elsewhere.
 */
const OPENCODE_PROVIDERS: Record<string, string> = {
  anthropic: "anthropic",
  deepseek: "deepseek",
  "fireworks-ai": "fireworks",
  google: "google",
  groq: "groq",
  mistral: "mistral",
  moonshotai: "moonshotai",
  "moonshotai-cn": "moonshotai-cn",
  nvidia: "nvidia",
  openai: "openai",
  opencode: "opencode",
  "opencode-go": "opencode-go",
  openrouter: "openrouter",
  togetherai: "together",
  xai: "xai",
};

/** Local gateways (magpie and AgentRecall's own gateway) use gateway-scoped keys that must never be imported back as upstreams; magpie's traffic is attributed to the relays its own log names instead. */
const LOCAL_GATEWAY_ORIGINS = new Set([
  "http://127.0.0.1:3425",
  "http://localhost:3425",
  "http://127.0.0.1:4325",
  "http://localhost:4325",
]);

const API_NAMES: Record<AgentModelApi, string> = {
  "openai-completions": "Chat Completions",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic Messages",
};

const ZCODE_APIS: Record<string, AgentModelApi> = {
  "anthropic-messages": "anthropic-messages",
  "openai-chat-completions": "openai-completions",
  "openai-responses": "openai-responses",
};

/** Changes on every start, so an import id is never a lasting fingerprint of its key. */
const ID_SALT = randomBytes(16);

const zcodeLastUsedCache = new Map<string, { signature: string; lastUsed: Map<string, number> }>();
const ccSwitchRowsCache = new Map<
  string,
  { signature: string; hasIsCurrent: boolean; rows: Array<Record<string, unknown>> }
>();

export async function scanAgentModelImports(home: string, env: NodeJS.ProcessEnv): Promise<ScannedAgentModelImports> {
  const problems: AgentModelImports["problems"] = [];
  const declared = await Promise.all(AGENT_MODEL_IMPORT_SOURCES.map(async (source) => {
    const problem = (message: string) => { problems.push({ source, message }); };
    try {
      return await READERS[source]({ home, env, problem });
    } catch (error) {
      // One agent's unreadable settings must not hide the services found in the others; the user sees the reason.
      problem(error instanceof Error ? error.message : String(error));
      return [];
    }
  }));
  problems.sort((left, right) => AGENT_MODEL_IMPORT_SOURCES.indexOf(left.source) - AGENT_MODEL_IMPORT_SOURCES.indexOf(right.source));
  return { imports: mergeServices(declared.flat()), problems };
}

/** Coalesces concurrent import scans and reuses results within `ttlMs` unless `force` is true. */
export function createCachedAgentModelImportsScanner(
  home: () => string,
  env: NodeJS.ProcessEnv = process.env,
  ttlMs = 15_000,
): (force?: boolean) => Promise<Awaited<ReturnType<typeof scanAgentModelImports>>> {
  let cached: { scannedAt: number; result: Awaited<ReturnType<typeof scanAgentModelImports>> } | null = null;
  let inflight: Promise<Awaited<ReturnType<typeof scanAgentModelImports>>> | null = null;
  return (force = false) => {
    const now = Date.now();
    if (!force && cached && now - cached.scannedAt < ttlMs) return Promise.resolve(cached.result);
    if (!force && inflight) return inflight;
    const request = scanAgentModelImports(home(), env)
      .then((result) => {
        cached = { scannedAt: Date.now(), result };
        return result;
      })
      .finally(() => {
        if (inflight === request) inflight = null;
      });
    inflight = request;
    return request;
  };
}

interface RelayUsage {
  name: string;
  apiKey: string;
  baseUrl: string;
  protocol: GatewayProviderProtocol;
  model: string;
  lastUsedAt: number;
}

export const RELAY_PROTOCOLS: Record<AgentModelApi, GatewayProviderProtocol> = {
  "anthropic-messages": "anthropic",
  "openai-completions": "openai_chat",
  "openai-responses": "openai_responses",
};

function relayUsage(service: Pick<DeclaredService, "name" | "apiKey" | "baseUrl" | "api">, model: string, lastUsedAt: number): RelayUsage | null {
  const { apiKey, name } = service;
  const baseUrl = service.baseUrl.replace(/\/+$/, "");
  const origin = httpOrigin(baseUrl);
  if (!model || !origin || LOCAL_GATEWAY_ORIGINS.has(origin) || !literalKey(apiKey) || apiKey.startsWith("ar-gw-") || apiKey === "PROXY_MANAGED") return null;
  const url = new URL(baseUrl);
  if (url.username || url.password || url.search || url.hash) return null;
  return { name, apiKey, baseUrl, protocol: RELAY_PROTOCOLS[service.api], model, lastUsedAt };
}

export async function readRecentRelayUsage(home: string, since: number, env: NodeJS.ProcessEnv = {}): Promise<RelayUsage[]> {
  const now = Date.now();
  const usage = await Promise.all([
    readCcSwitchRelayUsage(home, since, now), readZcodeRelayUsage(home, since, now), readMagpieRelayUsage(home, since, now),
    readDeepSeekHarnessRelayUsage(home, env, since, now),
  ]);
  return usage.flat().sort((first, second) => second.lastUsedAt - first.lastUsedAt);
}

/** Every reply names its provider and model, so it counts for the service that provider is set up with now. */
async function readDeepSeekHarnessRelayUsage(home: string, env: NodeJS.ProcessEnv, since: number, now: number): Promise<RelayUsage[]> {
  const services = new Map<string, DeclaredService | null>();
  for (const { providerId, ...service } of await readDeepSeekHarnessProviders(home, env)) {
    const known = services.get(providerId);
    const isSame = !known || (known.apiKey === service.apiKey && known.provider === service.provider && known.api === service.api && known.baseUrl === service.baseUrl);
    // Profiles that set one provider up differently leave open which of them served a reply.
    if (known !== null) services.set(providerId, isSame ? service : null);
  }
  if (services.size === 0) return [];
  const latest = new Map<string, { providerId: string; model: string; lastUsedAt: number }>();
  const sessions = path.join(env.DSH_HOME?.trim() || path.join(home, ".dsh"), "sessions");
  for (const project of await listDirectories(sessions)) {
    for (const session of await listDirectories(path.join(sessions, project))) {
      const log = await latestDeepSeekHarnessLog(path.join(sessions, project, session), since);
      if (!log) continue;
      for (const frame of scanDeepSeekZstdFrames(log).reverse()) {
        let earliest = Infinity;
        for (const line of decompressDeepSeekZstdFrame(log, frame).split("\n")) {
          if (!line.includes('"assistant/message"')) continue;
          const event = record(JSON.parse(line));
          const lastUsedAt = Number(event.time);
          earliest = Math.min(earliest, lastUsedAt);
          const { provider, model } = record(record(record(event.data).message).source);
          if (event.type !== "assistant/message" || !(lastUsedAt >= since && lastUsedAt <= now) || !str(provider) || !str(model)) continue;
          const key = JSON.stringify([provider, model]);
          if (lastUsedAt > (latest.get(key)?.lastUsedAt ?? 0)) latest.set(key, { providerId: str(provider), model: str(model), lastUsedAt });
        }
        // Frames are appended in order, so earlier ones are older still.
        if (earliest < since) break;
      }
    }
  }
  return [...latest.values()].flatMap(({ providerId, model, lastUsedAt }) => {
    const service = services.get(providerId);
    if (!service) return [];
    const { api, baseUrl } = resolveAgentModel({ provider: service.provider, model, api: service.api, baseUrl: service.baseUrl });
    const supported = AGENT_MODEL_APIS.find((item) => item === api);
    return (supported && relayUsage({ name: service.name, apiKey: service.apiKey, api: supported, baseUrl }, model, lastUsedAt)) ?? [];
  });
}

/** The current log of a session, unless nothing was added to it since then. */
async function latestDeepSeekHarnessLog(directory: string, since: number): Promise<Buffer | null> {
  for (const name of DEEPSEEK_HARNESS_LOG_NAMES) {
    const file = path.join(directory, name);
    const time = await modifiedTime(file);
    if (time !== null) return time >= since ? readFile(file) : null;
  }
  return null;
}

/** A channel another agent used whose key it keeps encrypted. */
export interface KeylessRelayUsage {
  name: string;
  /** Null when the channel does not speak an API that takes a key. */
  protocol: GatewayProviderProtocol | null;
  baseUrl: string;
  /** Most recently used first. */
  models: Array<{ model: string; lastUsedAt: number }>;
}

const PI_DESKTOP_PROTOCOLS: Record<string, GatewayProviderProtocol> = {
  anthropic_messages: "anthropic", chat_completions: "openai_chat", responses: "openai_responses",
};

/** Reads which of its channels answered PI-Desktop. The keys stay where they are: they are encrypted, and this app never decrypts a store. */
export async function readPiDesktopRelayUsage(home: string, env: NodeJS.ProcessEnv, since: number): Promise<KeylessRelayUsage[]> {
  const file = path.join(resolvePiDesktopDataDir(home, env), "pi.sqlite");
  if (await modifiedTime(file) === null) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const providers = columnsOf(db, "providers");
    const turns = columnsOf(db, "turns");
    if (!["id", "name", "api_style", "base_url", "enabled"].every((column) => providers.has(column)) ||
        !["usage_json", "started_at"].every((column) => turns.has(column))) return [];
    // A turn lists its requests in `operations`; one with a single request is that request itself.
    const rows = db.prepare(`
      with recent as (select usage_json as usage, started_at from turns where started_at between ? and ? and json_valid(usage_json))
      select p.id, p.name, p.api_style, p.base_url, call.value ->> '$.modelId' as model, max(recent.started_at) as last_used
      from recent
      join json_each(case when json_type(usage, '$.operations') = 'array' then usage -> '$.operations' else json_array(json(usage)) end) call
      join providers p on p.id = call.value ->> '$.providerId'
      where p.enabled <> 0 and call.value ->> '$.outputTokens' > 0 and trim(coalesce(call.value ->> '$.modelId', '')) <> ''
      group by p.id, model order by last_used desc
    `).all(since, Date.now());
    const channels = new Map<string, KeylessRelayUsage>();
    for (const row of rows) {
      const channel = channels.get(str(row.id)) ?? {
        name: str(row.name), protocol: PI_DESKTOP_PROTOCOLS[str(row.api_style)] ?? null, baseUrl: str(row.base_url).replace(/\/+$/, ""), models: [],
      };
      channel.models.push({ model: str(row.model), lastUsedAt: Number(row.last_used) });
      channels.set(str(row.id), channel);
    }
    return [...channels.values()];
  } finally {
    db.close();
  }
}

function columnsOf(db: DatabaseSyncType, table: "providers" | "proxy_request_logs" | "model_usage" | "message" | "turns"): Set<string> {
  return new Set(db.prepare(`pragma table_info(${table})`).all().map((column) => str(column.name)));
}

async function readCcSwitchRelayUsage(home: string, since: number, now: number): Promise<RelayUsage[]> {
  const file = path.join(home, ".cc-switch", "cc-switch.db");
  if (await modifiedTime(file) === null) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const providers = columnsOf(db, "providers");
    const logs = columnsOf(db, "proxy_request_logs");
    if (!["id", "app_type", "name", "settings_config"].every((column) => providers.has(column)) ||
        !["provider_id", "app_type", "model", "created_at", "status_code", "error_message"].every((column) => logs.has(column))) return [];
    const optional = ["updated_at", "created_at", "enabled"].filter((column) => providers.has(column));
    const rows = db.prepare(`
      select p.app_type, p.name, p.settings_config, recent.model, recent.last_used
             ${optional.map((column) => `, p.${column}`).join("")}
      from providers p join (
        select provider_id, app_type, model, max(created_at) as last_used
        from proxy_request_logs
        where status_code between 200 and 299 and coalesce(error_message, '') = ''
          and trim(provider_id) <> '' and trim(app_type) <> '' and created_at between ? and ?
        group by provider_id, app_type, model
      ) recent on p.id = recent.provider_id and p.app_type = recent.app_type
    `).iterate(Math.ceil(since / 1000), Math.floor(now / 1000));
    const usage: RelayUsage[] = [];
    for (const row of rows) {
      const lastUsedAt = normalizeEpochMs(row.last_used);
      if (row.enabled === 0 || lastUsedAt < Math.max(normalizeEpochMs(row.updated_at), normalizeEpochMs(row.created_at))) continue;
      const service = readCcSwitchRow(row);
      if (!service) continue;
      const entry = relayUsage(service, str(row.model), lastUsedAt);
      if (entry) usage.push(entry);
    }
    return usage;
  } finally {
    db.close();
  }
}

async function readZcodeRelayUsage(home: string, since: number, now: number): Promise<RelayUsage[]> {
  const file = path.join(home, ".zcode", "cli", "db", "db.sqlite");
  if (await modifiedTime(file) === null) return [];
  const configTime = await modifiedTime(path.join(home, ".zcode", "v2", "provider_config.json"));
  if (configTime === null) return [];
  const services = new Map((await readZcodeProviders(home)).map((service) => [service.providerId, service]));
  if (!services.size) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const columns = columnsOf(db, "model_usage");
    const provider = columns.has("provider_id") ? "provider_id" : "provider";
    const model = columns.has("model_id") ? "model_id" : "model";
    if (![provider, model, "completed_at", "status", "query_source"].every((column) => columns.has(column))) return [];
    const rows = db.prepare(`
      select ${provider} as provider_id, ${model} as model_id, max(completed_at) as last_used
      from model_usage where status = 'completed' and query_source <> 'session_title'
        and trim(${provider}) <> '' and completed_at between ? and ?
      group by ${provider}, ${model}
    `).iterate(Math.max(since, configTime), now);
    const usage: RelayUsage[] = [];
    for (const row of rows) {
      const service = services.get(str(row.provider_id));
      const modelId = str(row.model_id);
      if (!service?.models.includes(modelId)) continue;
      const entry = relayUsage(service, modelId, normalizeEpochMs(row.last_used));
      if (entry) usage.push(entry);
    }
    return usage;
  } finally {
    db.close();
  }
}

const MAGPIE_APIS: Record<string, AgentModelApi> = { chat: "openai-completions", anthropic: "anthropic-messages", responses: "openai-responses" };

/**
 * magpie logs every routed call with the relay it reached and the first 10 hex digits of the SHA-256 of that relay's key,
 * so a call counts for the relay only while the configured key is still the one that served it.
 */
async function readMagpieRelayUsage(home: string, since: number, now: number): Promise<RelayUsage[]> {
  const root = path.join(home, ".config", "magpie");
  const providersText = await readOptionalText(path.join(root, "providers.json"));
  if (providersText === null) return [];
  const providers = new Map(list(record(parse("JSON", providersText, "magpie providers.json")).providers)
    .map(record).filter((provider) => provider.off !== true).map((provider) => [str(provider.id), provider]));
  let log: string;
  try {
    const file = await open(path.join(root, "usage.jsonl"), "r");
    try {
      // The log only grows; a week of calls sits well inside its last 16 MiB.
      const { size } = await file.stat();
      const length = Math.min(size, 16 * 1024 * 1024);
      const buffer = Buffer.alloc(length);
      await file.read(buffer, 0, length, size - length);
      log = buffer.toString("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const latest = new Map<string, { service: Pick<DeclaredService, "name" | "apiKey" | "baseUrl" | "api">; model: string; lastUsedAt: number }>();
  const lines = log.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    let entry: Record<string, unknown>;
    try {
      entry = record(JSON.parse(lines[index]));
    } catch {
      // The tail cut and a line magpie is still writing are partial; neither is a finished call.
      continue;
    }
    const lastUsedAt = Date.parse(str(entry.t));
    if (lastUsedAt < since) break;
    const status = Number(entry.status);
    const model = str(entry.model);
    const provider = providers.get(str(entry.provider));
    if (!provider || !model || !(lastUsedAt <= now) || !(status >= 200 && status < 300)) continue;
    const id = `${str(provider.id)}\n${model}`;
    if (latest.has(id)) continue;
    const apiKey = literalKey(str(provider.key));
    const api = MAGPIE_APIS[str(provider.baseAPI)];
    if (!api || !apiKey || createHash("sha256").update(apiKey).digest("hex").slice(0, 10) !== str(entry.providerKeyId)) continue;
    latest.set(id, { service: { name: str(provider.name) || str(provider.id), apiKey, api, baseUrl: str(provider[str(provider.baseAPI)]) }, model, lastUsedAt });
  }
  return [...latest.values()].flatMap(({ service, model, lastUsedAt }) => relayUsage(service, model, lastUsedAt) ?? []);
}

async function readZcode({ home, problem }: ScanContext): Promise<DeclaredService[]> {
  const services = await readZcodeProviders(home, problem);
  if (!services.length) return [];
  const providerLastUsed = await readZcodeProviderLastUsed(home);
  return services.map(({ providerId, templateId, ...service }) => {
    const lastUsedAt = providerLastUsed.get(providerId) ?? (templateId ? providerLastUsed.get(templateId) : undefined);
    return { ...service, ...(lastUsedAt ? { lastUsedAt } : {}) };
  });
}

async function readZcodeProviders(home: string, problem?: ScanContext["problem"]) {
  const root = path.join(home, ".zcode", "v2");
  const text = await readOptionalText(path.join(root, "provider_config.json"));
  if (text === null) return [];
  const config = record(record(parse("JSON", text, "ZCode provider_config.json")).config);
  const modelRules = record(config.modelConfigRules);
  const disabledModels = new Set(
    [...list(modelRules.providerModelRules), ...list(modelRules.manualProviderModelRules)]
      .map(record)
      .filter((rule) => record(rule.config).enabled === false)
      .map((rule) => `${str(rule.providerId)}\n${str(rule.modelId)}`),
  );
  let templates: Map<string, Record<string, unknown>> | undefined;
  const services: Array<DeclaredService & { providerId: string; templateId: string }> = [];
  for (const rule of list(record(config.providerConfigRules).providerRules).map(record)) {
    const settings = record(rule.config);
    const access = record(settings.access);
    const apiKey = str(access.apiKey);
    // A Zhipu account signs in instead of keeping a key.
    if (rule.enabled === false || !apiKey || access.type === "zhipu-account") continue;
    const providerId = str(rule.providerId);
    const templateId = str(rule.templateId);
    let template: Record<string, unknown> = {};
    if (templateId) {
      templates ??= await readZcodeTemplates(root);
      template = templates.get(templateId) ?? {};
    }
    const templateNames = record(template.templateNameMap);
    const name = str(rule.providerName) || str(templateNames["en-US"]) || str(templateNames["zh-CN"]) || providerId;
    const templateSettings = record(template.config);
    if (templateId && !settings.api && !templateSettings.api) {
      problem?.(`The built-in settings of "${name}" were not found, so it was not imported.`);
      continue;
    }
    const endpoint = { ...record(templateSettings.api), ...record(settings.api) };
    const api = ZCODE_APIS[str(endpoint.type)];
    if (!api) continue;
    if (Object.keys(record(endpoint.headers)).length > 0) {
      problem?.(`"${name}" needs custom request headers, which AgentRecall does not send, so it was not imported.`);
      continue;
    }
    const ordered = list(settings.modelOrder).map(str);
    const models = (ordered.length > 0 ? ordered : [...list(settings.personalModelIds), ...list(templateSettings.builtinModelIds)].map(str))
      .filter((model) => model && !disabledModels.has(`${providerId}\n${model}`));
    const baseUrl = str(endpoint.baseUrl).replace(/\/+$/, "");
    services.push({
      source: "zcode",
      providerId,
      templateId,
      name,
      apiKey,
      provider: AGENT_MODEL_CUSTOM_PROVIDER,
      api,
      // ZCode adds a missing `/v1` before `/messages`, while pi-ai's Anthropic client always appends `/v1/messages`.
      baseUrl: api === "anthropic-messages" ? baseUrl.replace(/\/v1$/i, "") : baseUrl,
      models: unique(models),
    });
  }
  return services;
}

function normalizeEpochMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? Math.round(raw * 1_000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 10_000_000_000 ? Math.round(num * 1_000) : Math.round(num);
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

async function readZcodeProviderLastUsed(home: string): Promise<Map<string, number>> {
  const dbPath = path.join(home, ".zcode", "cli", "db", "db.sqlite");
  const signature = await fileSignature(dbPath);
  if (signature === null) {
    zcodeLastUsedCache.delete(dbPath);
    return new Map();
  }
  const cached = zcodeLastUsedCache.get(dbPath);
  if (cached?.signature === signature) return cached.lastUsed;

  const result = new Map<string, number>();
  let db: DatabaseSyncType | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = new Set(
      (db.prepare("select name from sqlite_master where type in ('table', 'view')").all() as Array<Record<string, unknown>>).map((r) => str(r.name)),
    );
    if (tables.has("model_usage")) {
      const cols = columnsOf(db, "model_usage");
      const providerCol = cols.has("provider_id") ? "provider_id" : cols.has("provider") ? "provider" : "";
      const timeExpr = cols.has("completed_at") && cols.has("started_at")
        ? "coalesce(completed_at, started_at)"
        : cols.has("completed_at")
          ? "completed_at"
          : cols.has("started_at")
            ? "started_at"
            : "";
      if (providerCol && timeExpr) {
        const rows = db.prepare(`select ${providerCol} as pid, max(${timeExpr}) as ts from model_usage group by ${providerCol}`).all() as Array<Record<string, unknown>>;
        for (const row of rows) {
          const pid = str(row.pid);
          const ts = normalizeEpochMs(row.ts);
          if (pid && ts > (result.get(pid) ?? 0)) result.set(pid, ts);
        }
      }
    }
    if (tables.has("message")) {
      const cols = columnsOf(db, "message");
      if (cols.has("time_created") && cols.has("data")) {
        const rows = db.prepare("select time_created, data from message order by time_created desc limit 400").all() as Array<Record<string, unknown>>;
        for (const row of rows) {
          const ts = normalizeEpochMs(row.time_created);
          if (ts <= 0) continue;
          let payload: Record<string, unknown>;
          try {
            payload = record(JSON.parse(str(row.data)));
          } catch {
            continue;
          }
          const pid = str(payload.providerID) || str(payload.providerId) || str(record(payload.model).providerID);
          if (pid && ts > (result.get(pid) ?? 0)) result.set(pid, ts);
        }
      }
    }
  } catch {
    // Optional telemetry hint; never fail provider scanning when ZCode's CLI DB is busy or absent.
  } finally {
    db?.close();
  }
  zcodeLastUsedCache.set(dbPath, { signature, lastUsed: result });
  return result;
}

/** ZCode caches its built-in provider templates per app version; the newest file belongs to the running version. */
async function readZcodeTemplates(root: string): Promise<Map<string, Record<string, unknown>>> {
  const cache = path.join(root, "runtime", "provider");
  let newest: { file: string; modified: number } | null = null;
  for (const platform of await listDirectories(cache)) {
    for (const version of await listDirectories(path.join(cache, platform))) {
      for (const endpoint of await listDirectories(path.join(cache, platform, version))) {
        const file = path.join(cache, platform, version, endpoint, "zcode-builtin.json");
        const modified = await modifiedTime(file);
        if (modified !== null && (!newest || modified > newest.modified)) newest = { file, modified };
      }
    }
  }
  if (!newest) return new Map();
  const text = await readOptionalText(newest.file);
  const templates = list(record(record(record(parse("JSON", text ?? "{}", "ZCode zcode-builtin.json")).config).providerConfigRules).templateRules);
  return new Map(templates.map(record).map((template) => [str(template.templateId), template]));
}

/** Names a key reference the way DeepSeek Harness does when a provider declares none. */
function deepSeekHarnessKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
}

async function readDeepSeekHarness({ home, env }: ScanContext): Promise<DeclaredService[]> {
  return (await readDeepSeekHarnessProviders(home, env)).map(({ providerId: _providerId, ...service }) => service);
}

/** Services by the provider id that the harness writes into its session logs. */
async function readDeepSeekHarnessProviders(home: string, env: NodeJS.ProcessEnv): Promise<Array<DeclaredService & { providerId: string }>> {
  const root = env.DSH_HOME?.trim() || path.join(home, ".dsh");
  const profiles: Record<string, unknown>[][] = [];
  for (const profile of await listDirectories(path.join(root, "profiles"))) {
    const text = await readOptionalText(path.join(root, "profiles", profile, "cordis.patch.yml"));
    if (text === null) continue;
    profiles.push(list(parse("YAML", text, `DeepSeek Harness profiles/${profile}/cordis.patch.yml`)).map(record));
  }
  if (profiles.length === 0) return [];
  const credentials = await readOptionalText(path.join(root, ".credentials.yaml"));
  const refs = record(record(credentials === null ? {} : parse("YAML", credentials, "DeepSeek Harness .credentials.yaml")).refs);
  // DeepSeek Harness reads its own credential file first, then the environment.
  const keyOf = (name: string) => str(refs[name]) || str(env[name]);
  const services: Array<DeclaredService & { providerId: string }> = [];

  for (const entries of profiles) {
    // Every profile includes the DeepSeek API-key plugin; a patch that does not mention it keeps its default settings.
    const deepseek = entries.filter((entry) => entry.id === "llm-deepseek");
    const deepseekSettings: Record<string, unknown>[] = deepseek.length > 0
      ? deepseek.filter((entry) => entry.disabled !== true).map((entry) => record(entry.config))
      : [{}];
    for (const settings of deepseekSettings) {
      const apiKey = keyOf(str(settings.apiKeyEnv) || "DEEPSEEK_API_KEY");
      const baseUrl = str(settings.baseURL);
      if (!apiKey) continue;
      services.push({
        providerId: "deepseek-official",
        source: "dsh",
        name: "DeepSeek",
        apiKey,
        provider: baseUrl ? AGENT_MODEL_CUSTOM_PROVIDER : "deepseek",
        api: "openai-completions",
        baseUrl,
        models: modelIds(settings.models),
      });
    }

    for (const entry of entries.filter((item) => item.id === "llm-pi-ai" && item.disabled !== true)) {
      for (const [id, value] of Object.entries(record(record(entry.config).providers))) {
        const provider = record(value);
        const apiKey = keyOf(str(provider.apiKeyEnv) || deepSeekHarnessKeyRef(id));
        if (!apiKey) continue;
        const name = str(provider.displayName) || id;
        const baseUrl = str(provider.baseURL);
        const api = AGENT_MODEL_APIS.find((item) => item === provider.api);
        if (!baseUrl && catalogProviderOrigin(id)) {
          services.push({ providerId: id, source: "dsh", name, apiKey, provider: id, api: defaultAgentModelConfig.api, baseUrl: "", models: modelIds(provider.models) });
        } else if (baseUrl && api) {
          services.push({ providerId: id, source: "dsh", name, apiKey, provider: AGENT_MODEL_CUSTOM_PROVIDER, api, baseUrl, models: modelIds(provider.models) });
        }
      }
    }
  }
  return services;
}

async function readCodex({ home, env, problem }: ScanContext): Promise<DeclaredService[]> {
  const codexHome = env.CODEX_HOME?.trim() || path.join(home, ".codex");
  const snapshot = await loadCodexConfigSnapshot(codexHome);
  const model = snapshot.activeModel;
  if (!model) return [];
  const configMtime = (await modifiedTime(snapshot.configPath)) ?? undefined;
  const provider = snapshot.activeProvider;
  if (!provider) {
    // The official route has no provider section; an API-key login keeps its key in auth.json.
    if (snapshot.activeProviderId !== "openai") return [];
    const auth = await readOptionalText(path.join(codexHome, "auth.json"));
    const apiKey = str(env.OPENAI_API_KEY) || str(record(auth === null ? {} : parse("JSON", auth, "Codex auth.json")).OPENAI_API_KEY);
    return apiKey
      ? [{
          source: "codex",
          name: "OpenAI",
          apiKey,
          provider: "openai",
          api: defaultAgentModelConfig.api,
          baseUrl: "",
          models: [model],
          activeSourceTag: "codex",
          ...(configMtime ? { lastUsedAt: configMtime } : {}),
        }]
      : [];
  }
  if (!provider.baseUrl) return [];
  const name = provider.name || provider.id;
  const config = record(parse("TOML", await readOptionalText(snapshot.configPath) ?? "", "Codex config.toml"));
  if (codexNeedsMoreThanAKey(record(record(config.model_providers)[provider.id]))) {
    problem(extraRequestPartsProblem(name));
    return [];
  }
  const { apiKey } = await resolveCodexProviderCredential({
    codexHome,
    providerId: provider.id,
    baseUrl: provider.baseUrl,
    executeCredentialHelper: false,
    preferConfiguredHelper: true,
  });
  if (!apiKey) return [];
  return [{
    source: "codex",
    name,
    apiKey,
    provider: AGENT_MODEL_CUSTOM_PROVIDER,
    // Codex speaks the Responses API unless a provider asks for Chat Completions.
    api: provider.wireApi === "chat" ? "openai-completions" : "openai-responses",
    baseUrl: provider.baseUrl,
    models: [model],
    activeSourceTag: "codex",
    ...(configMtime ? { lastUsedAt: configMtime } : {}),
  }];
}

async function readClaudeCode({ home, env }: ScanContext): Promise<DeclaredService[]> {
  const claudeHome = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const route = await loadClaudeApiConfigDefaults(claudeHome, env);
  // Without a key in its settings Claude Code signs in or runs a key helper, which AgentRecall never does.
  const apiKey = route.customApiKey?.trim() ?? "";
  if (route.activeProvider !== "custom" || !apiKey) return [];
  const models = unique([route.customModel, route.customOpusModel, route.customSonnetModel, route.customHaikuModel].map(str));
  const baseUrl = route.customBaseUrl?.trim() ?? "";
  const settingsMtime = (await modifiedTime(path.join(claudeHome, "settings.json"))) ?? undefined;
  const activity = {
    activeSourceTag: "claude-code",
    ...(settingsMtime ? { lastUsedAt: settingsMtime } : {}),
  };
  // Claude Code always speaks Anthropic Messages, whichever preset AgentRecall matched to its URL.
  return [baseUrl
    ? { source: "claude-code", name: route.customProviderName || baseUrl, apiKey, provider: AGENT_MODEL_CUSTOM_PROVIDER, api: "anthropic-messages", baseUrl, models, ...activity }
    : { source: "claude-code", name: "Anthropic", apiKey, provider: "anthropic", api: defaultAgentModelConfig.api, baseUrl: "", models, ...activity }];
}

/** A Codex `[model_providers.*]` section whose requests carry headers or query parameters beyond the key. */
function codexNeedsMoreThanAKey(settings: Record<string, unknown>): boolean {
  const headers = [...Object.keys(record(settings.http_headers)), ...Object.keys(record(settings.env_http_headers))]
    .filter((header) => header.toLowerCase() !== "authorization");
  return headers.length > 0 || Object.keys(record(settings.query_params)).length > 0;
}

function extraRequestPartsProblem(name: string): string {
  return `"${name}" needs custom request headers or query parameters, which AgentRecall does not send, so it was not imported.`;
}

async function readCcSwitch({ home, problem }: ScanContext): Promise<DeclaredService[]> {
  const file = path.join(home, ".cc-switch", "cc-switch.db");
  const signature = await fileSignature(file);
  if (signature === null) {
    ccSwitchRowsCache.delete(file);
    return [];
  }
  let rows: Array<Record<string, unknown>>;
  let hasIsCurrent = false;
  const cached = ccSwitchRowsCache.get(file);
  if (cached?.signature === signature) {
    rows = cached.rows;
    hasIsCurrent = cached.hasIsCurrent;
  } else {
    let db: DatabaseSyncType | undefined;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const colNames = columnsOf(db, "providers");
      hasIsCurrent = colNames.has("is_current");
      const selectCols = ["app_type", "name", "settings_config"];
      for (const extra of ["meta", "is_current", "enabled", "updated_at", "created_at"]) {
        if (colNames.has(extra)) selectCols.push(extra);
      }
      const sql = `select ${selectCols.join(", ")} from providers order by app_type, coalesce(sort_index, 0), created_at`;
      rows = db.prepare(sql).all();
      ccSwitchRowsCache.set(file, { signature, hasIsCurrent, rows });
    } catch (error) {
      throw new Error(`Could not read CC Switch cc-switch.db: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      db?.close();
    }
  }
  const services: DeclaredService[] = [];
  for (const row of rows) {
    if (row.enabled === 0 || row.enabled === false || str(row.enabled) === "0") continue;
    const service = readCcSwitchRow(row, problem);
    const appType = str(row.app_type);
    if (service) {
      const ccSwitchUsage = parseCcSwitchUsageMeta(str(row.meta));
      const isActive = hasIsCurrent
        ? row.is_current === 1 || row.is_current === true || str(row.is_current) === "1"
        : str(row.name) === "default";
      const activeSourceTag = isActive
        ? appType === "claude" || appType === "claude-desktop"
          ? "claude-code"
          : appType === "codex"
            ? "codex"
            : appType === "opencode"
              ? "opencode"
              : appType === "pi"
                ? "pi"
                : undefined
        : undefined;
      const rowTs = isActive ? normalizeEpochMs(row.updated_at ?? row.created_at) : 0;
      services.push({
        ...service,
        ...(ccSwitchUsage ? { ccSwitchUsage } : {}),
        ...(activeSourceTag ? { activeSourceTag } : {}),
        ...(rowTs > 0 ? { lastUsedAt: rowTs } : {}),
      });
    }
  }
  return services;
}

function parseCcSwitchUsageMeta(rawMeta: string): CcSwitchUsageAuth | undefined {
  if (!rawMeta) return undefined;
  try {
    const meta = record(JSON.parse(rawMeta));
    const script = record(meta.usage_script);
    if (script.enabled === false) return undefined;
    const accessToken = str(script.accessToken) || str(script.apiKey);
    const userId = str(script.userId) || (typeof script.userId === "number" ? String(script.userId) : "");
    const baseUrl = str(script.baseUrl);
    const code = str(script.code);
    const urlMatch = code.match(/url\s*:\s*["'`]([^"'`]+)["'`]/) ?? code.match(/fetch\(\s*["'`]([^"'`]+)["'`]/);
    const customUrlTemplate = urlMatch?.[1]?.trim() ?? "";
    if (!customUrlTemplate && !(accessToken && userId) && !(baseUrl && accessToken) && !baseUrl) return undefined;
    const unit: "USD" | "CNY" = code.includes('"CNY"') || code.includes("'CNY'") || code.includes("¥") ? "CNY" : "USD";
    return {
      ...(accessToken ? { accessToken } : {}),
      ...(userId ? { userId } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(customUrlTemplate ? { customUrlTemplate } : {}),
      unit,
    };
  } catch {
    return undefined;
  }
}

/** One CC Switch provider; its settings are the configuration CC Switch writes into that app. */
function readCcSwitchRow(row: Record<string, unknown>, problem?: ScanContext["problem"]): DeclaredService | null {
  const rowName = str(row.name);
  let settings: Record<string, unknown>;
  try {
    settings = record(JSON.parse(str(row.settings_config)));
  } catch {
    // CC Switch cannot apply such a row either; the other rows are still usable.
    problem?.(`The CC Switch settings of "${rowName}" are not valid JSON.`);
    return null;
  }
  // CC Switch names the live configuration it took over "default", which says nothing about the service.
  const name = rowName === "default" ? "" : rowName;
  const env = record(settings.env);
  switch (str(row.app_type)) {
    case "claude":
    case "claude-desktop": {
      const apiKey = str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY);
      if (!apiKey) return null;
      const models = ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"].map((variable) => str(env[variable]));
      const baseUrl = str(env.ANTHROPIC_BASE_URL);
      return baseUrl
        ? customService("cc-switch", name, apiKey, "anthropic-messages", baseUrl, models)
        : listedService("cc-switch", name, apiKey, "anthropic", models);
    }
    case "codex": {
      let config: Record<string, unknown>;
      try {
        config = record(parseToml(str(settings.config)));
      } catch {
        problem?.(`The CC Switch settings of "${rowName}" are not valid TOML.`);
        return null;
      }
      const provider = record(record(config.model_providers)[str(config.model_provider)]);
      const apiKey = str(record(settings.auth).OPENAI_API_KEY) || str(provider.experimental_bearer_token);
      if (!apiKey) return null;
      if (codexNeedsMoreThanAKey(provider)) {
        problem?.(extraRequestPartsProblem(rowName));
        return null;
      }
      const baseUrl = str(provider.base_url);
      const models = [str(config.model)];
      return baseUrl
        ? customService("cc-switch", name, apiKey, provider.wire_api === "chat" ? "openai-completions" : "openai-responses", baseUrl, models)
        : listedService("cc-switch", name, apiKey, "openai", models);
    }
    case "gemini": {
      const apiKey = str(env.GEMINI_API_KEY) || str(env.GOOGLE_API_KEY);
      // A relay named by GOOGLE_GEMINI_BASE_URL speaks the Gemini API, which a custom endpoint here does not.
      if (!apiKey || str(env.GOOGLE_GEMINI_BASE_URL)) return null;
      return listedService("cc-switch", name, apiKey, "google", [str(env.GEMINI_MODEL)]);
    }
    default: {
      // OpenCode, OpenClaw, Pi and Hermes rows: an address and a key, the API named by an `api`, `npm` or `type` field.
      const options = record(settings.options);
      const baseUrl = firstText(settings.baseUrl, settings.baseURL, settings.base_url, options.baseURL, options.baseUrl, options.base_url);
      const apiKey = literalKey(firstText(settings.apiKey, settings.api_key, options.apiKey, options.api_key));
      if (!baseUrl || !apiKey) return null;
      const kind = firstText(settings.api, settings.npm, settings.type).toLowerCase();
      const api: AgentModelApi = kind.includes("anthropic") ? "anthropic-messages" : kind.includes("responses") ? "openai-responses" : "openai-completions";
      const models = Array.isArray(settings.models)
        ? list(settings.models).map((model) => (typeof model === "string" ? model : str(record(model).id)))
        : Object.keys(record(settings.models));
      // The AI SDK's Anthropic provider takes a base URL ending in `/v1`; pi-ai adds it itself.
      const anthropicBase = api === "anthropic-messages" && str(settings.npm) ? baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "") : baseUrl;
      return customService("cc-switch", name, apiKey, api, anthropicBase, models);
    }
  }
}

/**
 * Pi keeps providers in `models.json` and keys in `auth.json`. A key is a
 * literal, the name of an environment variable, or a `!command` Pi runs,
 * which AgentRecall never does.
 */
async function readPi({ home, env, problem }: ScanContext): Promise<DeclaredService[]> {
  const directory = env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent");
  const modelsText = await readOptionalText(path.join(directory, "models.json"));
  const authText = await readOptionalText(path.join(directory, "auth.json"));
  if (modelsText === null && authText === null) return [];
  const providers = record(record(modelsText === null ? {} : parse("JSON", modelsText, "Pi models.json")).providers);
  const auth = record(authText === null ? {} : parse("JSON", authText, "Pi auth.json"));
  const keyOf = (value: string) => {
    if (!value || value.startsWith("!")) return "";
    if (env[value]?.trim()) return env[value]!.trim();
    return /^[A-Z][A-Z0-9_]*$/.test(value) ? "" : value;
  };
  const savedKey = (id: string) => {
    const entry = record(auth[id]);
    return entry.type === "api_key" ? keyOf(str(entry.key)) : "";
  };
  const services: DeclaredService[] = [];
  for (const [id, value] of Object.entries(providers)) {
    const provider = record(value);
    const apiKey = savedKey(id) || keyOf(str(provider.apiKey));
    if (!apiKey) continue;
    const name = str(provider.name) || id;
    const baseUrl = str(provider.baseUrl);
    const api = AGENT_MODEL_APIS.find((item) => item === provider.api);
    const models = modelIds(provider.models);
    if (Object.keys(record(provider.headers)).length > 0) {
      problem(`"${name}" needs custom request headers, which AgentRecall does not send, so it was not imported.`);
    } else if (!baseUrl && catalogProviderOrigin(id)) {
      services.push(listedService("pi", str(provider.name), apiKey, id, models));
    } else if (baseUrl && api) {
      services.push(customService("pi", name, apiKey, api, baseUrl, models));
    }
  }
  for (const id of Object.keys(auth)) {
    const apiKey = savedKey(id);
    if (!(id in providers) && apiKey && catalogProviderOrigin(id)) services.push(listedService("pi", "", apiKey, id, []));
  }
  return services;
}

/** OpenCode keeps keys from `opencode auth login` in its data folder, on Windows too, without the addresses they belong to. */
async function readOpenCode({ home, env }: ScanContext): Promise<DeclaredService[]> {
  const dataHome = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  const text = await readOptionalText(path.join(dataHome, "opencode", "auth.json"));
  if (text === null) return [];
  const services: DeclaredService[] = [];
  for (const [id, value] of Object.entries(record(parse("JSON", text, "OpenCode auth.json")))) {
    const entry = record(value);
    const provider = OPENCODE_PROVIDERS[id];
    const apiKey = entry.type === "api" ? str(entry.key) : "";
    if (provider && apiKey) services.push(listedService("opencode", "", apiKey, provider, []));
  }
  return services;
}

/** A listed provider's service; without a name of its own it takes the provider's. */
function listedService(source: AgentModelImportSource, name: string, apiKey: string, provider: string, models: string[]): DeclaredService {
  const listedName = listAgentModelProviders().find((item) => item.id === provider)?.name ?? provider;
  return { source, name: name || listedName, apiKey, provider, api: defaultAgentModelConfig.api, baseUrl: "", models: unique(models.map((model) => model.trim())) };
}

/** A custom endpoint's service; without a name of its own it takes the endpoint's host. */
function customService(source: AgentModelImportSource, name: string, apiKey: string, api: AgentModelApi, baseUrl: string, models: string[]): DeclaredService {
  const host = URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;
  return { source, name: name || host, apiKey, provider: AGENT_MODEL_CUSTOM_PROVIDER, api, baseUrl, models: unique(models.map((model) => model.trim())) };
}

/** A key written as a reference (`{env:NAME}`, `${NAME}`, `!command`) is resolved by its app at run time, never here. */
function literalKey(value: string): string {
  return /^(?:\{env:|\$\{|!)/.test(value) ? "" : value;
}

function firstText(...values: unknown[]): string {
  return values.map(str).find(Boolean) ?? "";
}

/**
 * Groups declared services by host and key, because the same key on the same
 * host is one service however many agents use it. Within a service each
 * endpoint and model appears once, and a model a listed provider serves
 * replaces the same model behind a custom endpoint, since the listed one
 * knows its limits.
 */
function mergeServices(declared: DeclaredService[]): ScannedAgentModelImport[] {
  const accounts = new Map<string, {
    apiKey: string;
    origin: string;
    host: string;
    name: string;
    sources: AgentModelImportSource[];
    configs: AgentModelConfig[];
    rawBaseUrls: string[];
    ccSwitchUsage?: CcSwitchUsageAuth;
    localLastUsedAt: number;
    activeSources: string[];
  }>();
  for (const service of declared) {
    const offered = configsOf(service);
    if (!offered) continue;
    const key = `${offered.origin}\n${service.apiKey}`;
    const account = accounts.get(key) ?? {
      apiKey: service.apiKey,
      origin: offered.origin,
      host: new URL(offered.origin).host,
      name: service.name,
      sources: [],
      configs: [],
      rawBaseUrls: [],
      localLastUsedAt: 0,
      activeSources: [],
    };
    if (service.ccSwitchUsage && !account.ccSwitchUsage) account.ccSwitchUsage = service.ccSwitchUsage;
    if (service.baseUrl && !account.rawBaseUrls.includes(service.baseUrl)) account.rawBaseUrls.push(service.baseUrl);
    if (service.lastUsedAt && service.lastUsedAt > account.localLastUsedAt) account.localLastUsedAt = service.lastUsedAt;
    if (service.activeSourceTag && !account.activeSources.includes(service.activeSourceTag)) {
      account.activeSources.push(service.activeSourceTag);
    }
    accounts.set(key, account);
    if (!account.sources.includes(service.source)) account.sources.push(service.source);
    for (const config of offered.configs) {
      if (!account.configs.some((known) => sameAgentModelEndpoint(known, config) && known.model === config.model)) account.configs.push(config);
    }
  }
  return [...accounts.entries()]
    .map(([key, account]) => {
      const listedModels = new Set(account.configs.filter((config) => config.provider !== AGENT_MODEL_CUSTOM_PROVIDER).map((config) => config.model));
      const configs = account.configs.filter((config) => config.provider !== AGENT_MODEL_CUSTOM_PROVIDER || !listedModels.has(config.model));
      return {
        apiKey: account.apiKey,
        origin: account.origin,
        rawBaseUrls: account.rawBaseUrls,
        ...(account.ccSwitchUsage ? { ccSwitchUsage: account.ccSwitchUsage } : {}),
        ...(account.localLastUsedAt > 0 ? { localLastUsedAt: account.localLastUsedAt } : {}),
        ...(account.activeSources.length > 0 ? { activeSources: account.activeSources } : {}),
        service: {
          id: createHash("sha256").update(ID_SALT).update(key).digest("hex").slice(0, 16),
          name: account.name,
          host: account.host,
          sources: account.sources,
          choices: configs.map((config) => ({ config, label: choiceLabel(config, configs) })),
        },
      };
    })
    .sort((left, right) => left.service.name.localeCompare(right.service.name) || left.service.host.localeCompare(right.service.host));
}

/** The choices one declared service offers; a model a listed provider serves at the same endpoint moves to that provider. */
function configsOf(service: DeclaredService): { origin: string; configs: AgentModelConfig[] } | null {
  if (!literalKey(service.apiKey) || service.apiKey === "PROXY_MANAGED" || service.apiKey.startsWith("ar-gw-")) return null;
  const listed = (provider: string, model: string): AgentModelConfig => ({ ...defaultAgentModelConfig, provider, model });
  if (service.provider !== AGENT_MODEL_CUSTOM_PROVIDER) {
    const origin = catalogProviderOrigin(service.provider);
    const models = service.models.length > 0
      ? service.models
      : listAgentModelProviders().find((provider) => provider.id === service.provider)?.models.slice(0, 1).map((model) => model.id) ?? [];
    return origin ? { origin, configs: models.map((model) => listed(service.provider, model)) } : null;
  }
  const baseUrl = service.baseUrl.trim().replace(/\/+$/, "");
  const origin = httpOrigin(baseUrl);
  if (!origin || LOCAL_GATEWAY_ORIGINS.has(origin) || isLoopbackHostname(new URL(origin).hostname)) return null;
  return {
    origin,
    configs: service.models.map((model) => {
      const provider = catalogProviderAt(service.api, baseUrl, model);
      return provider ? listed(provider, model) : { provider: AGENT_MODEL_CUSTOM_PROVIDER, model, baseUrl, api: service.api };
    }),
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function choiceLabel(config: AgentModelConfig, all: AgentModelConfig[]): string {
  const twins = all.filter((other) => other.model === config.model);
  if (twins.length === 1) return config.model;
  const variant = (item: AgentModelConfig) => (item.provider === AGENT_MODEL_CUSTOM_PROVIDER ? API_NAMES[item.api] : item.provider);
  const label = `${config.model} · ${variant(config)}`;
  if (twins.filter((other) => variant(other) === variant(config)).length === 1 || !config.baseUrl) return label;
  return `${label} · ${new URL(config.baseUrl).pathname}`;
}

function modelIds(value: unknown): string[] {
  return unique(list(value).map((model) => str(record(model).id)));
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function httpOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const PARSERS = {
  JSON: (text: string): unknown => JSON.parse(text),
  // Profiles carry `!!js` expressions that only DeepSeek Harness evaluates; they read as strings here.
  YAML: (text: string): unknown => parseYaml(text, { logLevel: "error" }),
  TOML: (text: string): unknown => parseToml(text),
};

function parse(format: keyof typeof PARSERS, text: string, name: string): unknown {
  try {
    return PARSERS[format](text);
  } catch {
    throw new Error(`${name} is not valid ${format}.`);
  }
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Null when the file does not exist: the agent is not installed or never saved this setting. */
async function readOptionalText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (missing(error)) return null;
    throw new Error(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function listDirectories(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

async function modifiedTime(file: string): Promise<number | null> {
  try {
    return (await stat(file)).mtimeMs;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function fileSignature(file: string): Promise<string | null> {
  try {
    const info = await stat(file);
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
