import { createHmac, randomInt } from "node:crypto";
import { z } from "zod";
import { resolveAgentModel } from "../../core/agent-model";
import { AGENT_MODEL_APIS, type AgentModelConfig } from "../../core/agent-model-config";
import { readRecentRelayUsage, RELAY_PROTOCOLS, scanAgentModelImports } from "../../core/agent-model-imports";
import { diagnosticRelayUrl, relaySender, type AccountGate, type DiagnosticRelay, type DiagnosticSend } from "../../core/diagnostic-relay";
import { FINGERPRINT_REQUESTS, revealsKey, runFingerprint, type FingerprintEndpoint } from "../../core/model-fingerprint";
import type { SummaryEndpoint } from "../../core/session-summarizer";
import {
  diagnosticModel, diagnosticReport, type DiagnosticProgress, type DiagnosticReport, type DiagnosticSnapshot, type DiagnosticTarget,
} from "../../shared/ipc/model-diagnostics";
import type { GatewayConfig, GatewayProviderProtocol } from "../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../shared/ipc/providers";
import { listDiagnosticSubscriptions, readDiagnosticAccountId, type SubscriptionAnswer, type SubscriptionRun } from "./diagnostic-subscriptions";
import { hashAccountKey } from "./pool-quota-collector";
import type { QuotaService } from "./quota-service";

const WEEK = 7 * 86400000;
const activitySchema = z.array(z.object({
  account: z.string().regex(/^[a-f0-9]{64}$/), model: diagnosticModel, lastUsedAt: z.number().int().positive(),
})).max(512);
const historySchema = z.array(diagnosticReport).max(128);
const PROTOCOLS: Record<GatewayProviderProtocol, FingerprintEndpoint["protocol"]> = {
  openai_chat: "openai", openai_responses: "responses", anthropic: "anthropic",
};
const cliRequest = z.object({ model: z.string(), messages: z.array(z.object({ content: z.string() })).min(1) });

interface DiagnosticDependencies {
  home: string;
  env: NodeJS.ProcessEnv;
  salt: string;
  storage: { get(key: string): unknown; set(key: string, value: unknown): void };
  gateway: () => GatewayConfig;
  gatewayKey: (id: string) => Promise<string>;
  saved: () => Promise<SavedProvider[]>;
  balances: () => ReturnType<QuotaService["currentBalances"]>;
}

interface Channel {
  account: string;
  target: DiagnosticTarget;
  endpoint: FingerprintEndpoint;
  send: (signal: AbortSignal, gate: AccountGate) => DiagnosticSend;
}

/** Local proxies count as their own channel: the user sees what they use, and the result reflects the proxy's current routing. */
function testableRelay(relay: DiagnosticRelay): boolean {
  if (!relay.apiKey || relay.apiKey.startsWith("ar-gw-") || !URL.canParse(relay.baseUrl)) return false;
  const url = new URL(relay.baseUrl);
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}

/**
 * Presents a subscription CLI as a Chat Completions endpoint to ccfingerprint. The CLI returns text without usage
 * data, and its failures carry no HTTP status, so they are reported as a bad gateway.
 */
function cliSender(run: SubscriptionRun, signal: AbortSignal): DiagnosticSend {
  return async (_url, init) => {
    const stop = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
    stop.throwIfAborted();
    const { model, messages } = cliRequest.parse(JSON.parse(String(init.body)));
    let answer: SubscriptionAnswer;
    try {
      answer = await run(model, messages.map((message) => message.content).join("\n\n"), stop);
    } catch (error) {
      if (stop.aborted) throw error;
      return new Response(null, { status: 502 });
    }
    return Response.json({
      model: answer.model ?? null,
      choices: [{ message: { content: answer.text }, finish_reason: answer.truncated ? "length" : "stop" }],
    });
  };
}

function modelRelay(config: AgentModelConfig, apiKey: string) {
  const { api, baseUrl, id } = resolveAgentModel(config);
  const supported = AGENT_MODEL_APIS.find((kind) => kind === api);
  return supported ? { protocol: RELAY_PROTOCOLS[supported], apiKey, model: id, baseUrl } : null;
}

export class ModelDiagnosticsService {
  private active: { controller: AbortController; task: Promise<DiagnosticReport[]> } | null = null;

  constructor(private readonly deps: DiagnosticDependencies) {}

  private fingerprint(...parts: string[]) {
    return createHmac("sha256", this.deps.salt).update(JSON.stringify(parts)).digest("hex");
  }

  private relayId(relay: DiagnosticRelay) {
    return this.fingerprint(relay.protocol, relay.baseUrl.trim().replace(/\/+$/, ""), relay.apiKey.trim());
  }

  private activity() {
    const now = Date.now();
    return activitySchema.parse(this.deps.storage.get("activity") ?? [])
      .filter(({ lastUsedAt }) => lastUsedAt >= now - WEEK && lastUsedAt <= now);
  }

  private record(account: string, model: string) {
    if (!diagnosticModel.safeParse(model).success) return;
    try {
      const rest = this.activity().filter((entry) => entry.account !== account || entry.model !== model);
      this.deps.storage.set("activity", [{ account, model, lastUsedAt: Date.now() }, ...rest.slice(0, 511)]);
    } catch {
      console.error("Could not save local model activity. Check model diagnostics storage.");
    }
  }

  recordRelay(route: DiagnosticRelay & { model: string }) {
    if (testableRelay(route) && !revealsKey(route.model, route.apiKey)) this.record(this.relayId(route), route.model);
  }

  recordAgentModel(config: AgentModelConfig, apiKey: string) {
    const relay = modelRelay(config, apiKey);
    if (relay) this.recordRelay(relay);
  }

  async trackSummary(endpoint: SummaryEndpoint) {
    const { apiFormat, model, apiKey, baseUrl } = endpoint;
    if (apiFormat !== "codex_exec" && apiFormat !== "claude_exec") {
      return async () => this.recordRelay({ protocol: apiFormat, model, apiKey, baseUrl });
    }
    const source = apiFormat === "codex_exec" ? "codex" : "claude";
    if (endpoint.env || endpoint.command !== source || (source === "codex" && !endpoint.modelArg)) return undefined;
    const identify = () => readDiagnosticAccountId(source, this.deps.home, this.deps.env, endpoint.cwd ?? process.cwd()).catch(() => {
      console.warn("Unable to verify local subscription identity for model diagnostics.");
      return null;
    });
    const account = await identify();
    let used = source === "codex" ? endpoint.modelArg : undefined;
    if (source === "claude") endpoint.onClaudeModel = (actual) => { used = actual; };
    return async () => {
      if (account && used && account === await identify()) this.record(this.fingerprint(source, account), used);
    };
  }

  private history() {
    return historySchema.parse(this.deps.storage.get("reports") ?? []);
  }

  private async channels(): Promise<Map<string, Channel>> {
    const { home, env, salt } = this.deps;
    const since = Date.now() - WEEK;
    const activity = this.activity();
    const [recent, subscriptions] = await Promise.all([
      readRecentRelayUsage(home, since), listDiagnosticSubscriptions(home, env),
    ]);
    const { pool, usage } = this.deps.balances();
    const unavailable = new Set(Object.values(pool?.entries ?? {}).filter((entry) =>
      entry.kind === "auth_error" || (entry.remaining ?? 1) <= 0 || (entry.remainingPercent ?? 1) <= 0
      || (entry.secondaryPercent ?? 1) <= 0 || (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now()),
    ).map((entry) => entry.accountKeyId));
    const result = new Map<string, Channel>();
    const add = (account: string, source: DiagnosticTarget["source"], name: string, model: string, lastUsedAt: number, connection: Pick<Channel, "endpoint" | "send">) => {
      if (!diagnosticModel.safeParse(model).success || lastUsedAt < since || lastUsedAt > Date.now()) return;
      const id = this.fingerprint(account, model);
      const existing = result.get(id);
      if (existing) {
        existing.target.lastUsedAt = Math.max(existing.target.lastUsedAt, lastUsedAt);
        return;
      }
      result.set(id, { account, target: { id, source, name, model, lastUsedAt }, ...connection });
    };
    const byAccount = new Map<string, Map<string, number>>();
    const group = (account: string, model: string, time: number) => {
      const models = byAccount.get(account) ?? new Map<string, number>();
      models.set(model, Math.max(models.get(model) ?? 0, time));
      byAccount.set(account, models);
    };
    for (const item of activity) group(item.account, item.model, item.lastUsedAt);
    for (const item of recent) group(this.relayId(item), item.model, item.lastUsedAt);
    const addRelay = (relay: DiagnosticRelay, source: DiagnosticTarget["source"], label: string) => {
      if (!testableRelay(relay) || unavailable.has(hashAccountKey(salt, relay.apiKey))) return;
      const account = this.relayId(relay);
      const name = label.trim() && !revealsKey(label, relay.apiKey) && !/https?:\/\/|sk-|ar-gw-/i.test(label)
        ? label.trim().slice(0, 128) : "API";
      const connection = {
        endpoint: { protocol: PROTOCOLS[relay.protocol], url: diagnosticRelayUrl(relay), apiKey: relay.apiKey, metered: true },
        send: relaySender,
      };
      for (const [model, lastUsedAt] of byAccount.get(account) ?? []) {
        if (!revealsKey(model, relay.apiKey)) add(account, source, name, model, lastUsedAt, connection);
      }
      byAccount.delete(account);
    };
    for (const subscription of subscriptions) {
      const { source, accountId, run } = subscription;
      const connection = {
        endpoint: { protocol: "openai" as const, url: `cli:${source}/chat/completions`, apiKey: "", metered: false },
        send: (signal: AbortSignal) => cliSender(run, signal),
      };
      const account = this.fingerprint(source, accountId);
      const recorded = byAccount.get(account);
      byAccount.delete(account);
      const quota = usage?.providers.find((card) => card.provider === (source === "claude" ? "claude-code" : "codex"));
      if (quota?.quotas.some((item) => !item.stale && item.remainingPercent <= 0 && (!item.resetsAt || Date.parse(item.resetsAt) > Date.now()))) continue;
      const name = source === "codex" ? "Codex" : "Claude Code";
      for (const [model, time] of recorded ?? []) add(account, source, name, model, time, connection);
      for (const item of subscription.usage) add(account, source, name, item.model, item.lastUsedAt, connection);
    }
    if (byAccount.size) {
      for (const provider of this.deps.gateway().providers) {
        if (!provider.enabled) continue;
        addRelay({ ...provider, apiKey: await this.deps.gatewayKey(provider.id) }, "gateway", provider.name);
      }
      for (const { name, config } of await this.deps.saved()) {
        if (config.activeProvider !== "custom" || config.customApiFormat === "gemini_native") continue;
        addRelay({ baseUrl: config.customBaseUrl, apiKey: config.customApiKey, protocol: config.customApiFormat }, "saved", name);
      }
      for (const relay of recent) addRelay(relay, "import", relay.name);
    }
    if (byAccount.size && activity.length) {
      const scanned = await scanAgentModelImports(home, env);
      for (const { service, apiKey } of scanned.imports) {
        for (const { config } of service.choices) {
          const relay = modelRelay(config, apiKey);
          if (relay) addRelay(relay, "import", service.name);
        }
      }
    }
    return result;
  }

  async snapshot(): Promise<DiagnosticSnapshot> {
    const channels = await this.channels();
    return {
      targets: [...channels.values()].map(({ target }) => target).sort((left, right) => right.lastUsedAt - left.lastUsedAt),
      history: this.history(),
      requestsPerTarget: FINGERPRINT_REQUESTS,
    };
  }

  async cancel() {
    const active = this.active;
    if (!active) return;
    active.controller.abort();
    await active.task;
  }

  async run(ids: string[], progress: (event: DiagnosticProgress) => void): Promise<DiagnosticReport[]> {
    if (this.active) throw new Error("Model diagnostics already running.");
    const controller = new AbortController();
    const task = this.runBatch(ids, controller.signal, progress);
    this.active = { controller, task };
    try {
      return await task;
    } finally {
      this.active = null;
    }
  }

  private async runBatch(ids: string[], signal: AbortSignal, progress: (event: DiagnosticProgress) => void) {
    const channels = await this.channels();
    if (ids.some((id) => !channels.has(id))) throw new Error("Model selection changed. Refresh before testing.");
    const seed = randomInt(1, 2 ** 31 - 1);
    const reports: DiagnosticReport[] = [];
    const total = ids.length * FINGERPRINT_REQUESTS;
    const gates = new Map<string, AccountGate>();
    for (const [index, id] of ids.entries()) {
      if (signal.aborted) return reports;
      const channel = (index ? await this.channels() : channels).get(id);
      if (!channel) throw new Error("Model selection changed. Refresh before testing.");
      const { target, endpoint, send, account } = channel;
      const gate = gates.get(account) ?? {};
      gates.set(account, gate);
      const offset = index * FINGERPRINT_REQUESTS;
      progress({ targetId: target.id, completed: offset, total, phase: "identity" });
      const result = await runFingerprint(endpoint, target.model, seed, send(signal, gate), signal, (phase, done) => {
        if (!signal.aborted) progress({ targetId: target.id, completed: offset + done, total, phase });
      });
      if (!result) return reports;
      const report = diagnosticReport.parse({ ...result, target, finishedAt: Date.now() });
      this.deps.storage.set("reports", [report, ...this.history().slice(0, 127)]);
      reports.unshift(report);
    }
    return reports;
  }
}
