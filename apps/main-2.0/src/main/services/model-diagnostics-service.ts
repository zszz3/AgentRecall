import { createHmac, randomInt } from "node:crypto";
import { z } from "zod";
import { resolveAgentModel } from "../../core/agent-model";
import { AGENT_MODEL_APIS, type AgentModelConfig } from "../../core/agent-model-config";
import { readPiDesktopRelayUsage, readRecentRelayUsage, RELAY_PROTOCOLS, scanAgentModelImports, type KeylessRelayUsage } from "../../core/agent-model-imports";
import { diagnosticRelayUrl, relaySender, type AccountGate, type DiagnosticRelay, type DiagnosticSend } from "../../core/diagnostic-relay";
import { FINGERPRINT_REQUESTS, revealsKey, runFingerprint, type FingerprintEndpoint } from "../../core/model-fingerprint";
import type { SummaryEndpoint } from "../../core/session-summarizer";
import {
  diagnosticModel, diagnosticReport, type DiagnosticProgress, type DiagnosticReport, type DiagnosticSnapshot, type DiagnosticTarget,
  type UntestableChannel,
} from "../../shared/ipc/model-diagnostics";
import type { GatewayConfig, GatewayProviderProtocol } from "../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../shared/ipc/providers";
import {
  antigravityRunner, listDiagnosticSubscriptions, readDiagnosticAccountId, UnsupportedModelError, type SubscriptionAnswer, type SubscriptionRun,
} from "./diagnostic-subscriptions";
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
  /** Models Antigravity's indexed sessions called since then, most recently used first. */
  antigravityModels: (since: number) => Promise<Array<{ model: string; lastUsedAt: number }>>;
}

interface KnownRelay extends DiagnosticRelay {
  source: DiagnosticTarget["source"];
  name: string;
  keyFrom: NonNullable<DiagnosticTarget["keyFrom"]>;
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
 * The relay whose key opens the channel an agent used without showing its own. The address and the API must match; where
 * several keys or several of the agent's channels share them, only an equal name tells which key belongs to which channel.
 */
function relayFor(channel: KeylessRelayUsage, channels: readonly KeylessRelayUsage[], relays: readonly KnownRelay[]): KnownRelay | null {
  const endpoint = ({ protocol, baseUrl }: Pick<KeylessRelayUsage, "protocol" | "baseUrl">) => JSON.stringify([protocol, baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "")]);
  const isAlone = channels.filter((other) => endpoint(other) === endpoint(channel)).length === 1;
  const matches = relays.filter((relay) => endpoint(relay) === endpoint(channel));
  const only = (candidates: KnownRelay[]) => (new Set(candidates.map((relay) => relay.apiKey)).size === 1 ? candidates[0]! : null);
  return (isAlone ? only(matches) : null) ?? only(matches.filter((relay) => relay.name.trim().toLowerCase() === channel.name.trim().toLowerCase()));
}

/**
 * Presents a subscription CLI as a Chat Completions endpoint to ccfingerprint. The CLI returns text without usage
 * data, and its failures carry no HTTP status, so they are reported as a bad gateway.
 */
function cliSender(run: SubscriptionRun, signal: AbortSignal): DiagnosticSend {
  let isUnsupported = false;
  return async (_url, init) => {
    if (isUnsupported) return new Response(null, { status: 404 });
    const stop = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
    stop.throwIfAborted();
    const { model, messages } = cliRequest.parse(JSON.parse(String(init.body)));
    let answer: SubscriptionAnswer;
    try {
      answer = await run(model, messages.map((message) => message.content).join("\n\n"), stop);
    } catch (error) {
      if (stop.aborted) throw error;
      isUnsupported ||= error instanceof UnsupportedModelError;
      return new Response(null, { status: isUnsupported ? 404 : 502 });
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

  private async channels(): Promise<{ channels: Map<string, Channel>; untestable: UntestableChannel[] }> {
    const { home, env, salt } = this.deps;
    const since = Date.now() - WEEK;
    const activity = this.activity();
    const [recent, keyless, subscriptions, antigravityModels] = await Promise.all([
      readRecentRelayUsage(home, since, env), readPiDesktopRelayUsage(home, env, since), listDiagnosticSubscriptions(home, env), this.deps.antigravityModels(since),
    ]);
    const { pool, usage } = this.deps.balances();
    const unavailable = new Set(Object.values(pool?.entries ?? {}).filter((entry) =>
      entry.kind === "auth_error" || (entry.remaining ?? 1) <= 0 || (entry.remainingPercent ?? 1) <= 0
      || (entry.secondaryPercent ?? 1) <= 0 || (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now()),
    ).map((entry) => entry.accountKeyId));
    const channels = new Map<string, Channel>();
    const untestable: UntestableChannel[] = [];
    const add = (account: string, target: Omit<DiagnosticTarget, "id">, connection: Pick<Channel, "endpoint" | "send">) => {
      const { model, lastUsedAt } = target;
      if (!diagnosticModel.safeParse(model).success || lastUsedAt < since || lastUsedAt > Date.now()) return;
      const id = this.fingerprint(account, model);
      const existing = channels.get(id);
      if (existing) existing.target.lastUsedAt = Math.max(existing.target.lastUsedAt, lastUsedAt);
      else channels.set(id, { account, target: { id, ...target }, ...connection });
    };
    const byAccount = new Map<string, Map<string, { time: number; keyFrom?: KnownRelay["keyFrom"] }>>();
    const group = (account: string, model: string, time: number, keyFrom?: KnownRelay["keyFrom"]) => {
      const models = byAccount.get(account) ?? new Map<string, { time: number; keyFrom?: KnownRelay["keyFrom"] }>();
      const known = models.get(model);
      models.set(model, { time: Math.max(known?.time ?? 0, time), keyFrom: keyFrom ?? known?.keyFrom });
      byAccount.set(account, models);
    };
    for (const item of activity) group(item.account, item.model, item.lastUsedAt);
    for (const item of recent) group(this.relayId(item), item.model, item.lastUsedAt);
    const cliConnection = (source: string, run: SubscriptionRun) => ({
      endpoint: { protocol: "openai" as const, url: `cli:${source}/chat/completions`, apiKey: "", metered: false },
      send: (signal: AbortSignal) => cliSender(run, signal),
    });
    for (const { source, accountId, run, usage: used } of subscriptions) {
      const account = this.fingerprint(source, accountId);
      const recorded = byAccount.get(account);
      byAccount.delete(account);
      const quota = usage?.providers.find((card) => card.provider === (source === "claude" ? "claude-code" : "codex"));
      if (quota?.quotas.some((item) => !item.stale && item.remainingPercent <= 0 && (!item.resetsAt || Date.parse(item.resetsAt) > Date.now()))) continue;
      const name = source === "codex" ? "Codex" : "Claude Code";
      for (const { model, lastUsedAt } of [...[...recorded ?? []].map(([model, { time }]) => ({ model, lastUsedAt: time })), ...used]) {
        add(account, { source, name, model, lastUsedAt }, cliConnection(source, run));
      }
    }
    if (antigravityModels.length > 0) {
      const run = antigravityRunner(home, env);
      if (!run) untestable.push({ name: "Antigravity", models: antigravityModels.map(({ model }) => model), reason: "cli" });
      else for (const used of antigravityModels) add(this.fingerprint("antigravity"), { source: "antigravity", name: "Antigravity", ...used }, cliConnection("antigravity", run));
    }

    const relays: KnownRelay[] = [];
    if (byAccount.size > 0 || keyless.length > 0) {
      for (const { id, enabled, name, baseUrl, protocol } of this.deps.gateway().providers) {
        if (enabled) relays.push({ baseUrl, protocol, apiKey: await this.deps.gatewayKey(id), source: "gateway", name, keyFrom: ["gateway"] });
      }
      for (const { name, config } of await this.deps.saved()) {
        if (config.activeProvider !== "custom" || config.customApiFormat === "gemini_native") continue;
        relays.push({ baseUrl: config.customBaseUrl, apiKey: config.customApiKey, protocol: config.customApiFormat, source: "saved", name, keyFrom: ["saved"] });
      }
    }
    if (activity.length > 0 || keyless.length > 0) {
      for (const { service, apiKey } of (await scanAgentModelImports(home, env)).imports) {
        for (const { config } of service.choices) {
          const relay = modelRelay(config, apiKey);
          if (relay) relays.push({ ...relay, source: "import", name: service.name, keyFrom: service.sources });
        }
      }
    }
    const testable = relays.filter(testableRelay);
    for (const channel of keyless) {
      const relay = relayFor(channel, keyless, testable);
      if (relay) for (const { model, lastUsedAt } of channel.models) group(this.relayId(relay), model, lastUsedAt, relay.keyFrom);
      else untestable.push({ name: channel.name || "PI-Desktop", models: channel.models.map(({ model }) => model), reason: "key" });
    }
    // Usage read from a log keeps the name the log's agent gives the relay, unless this app has its own.
    const ownFirst = [...testable.filter((relay) => relay.source !== "import"), ...recent.filter(testableRelay).map((relay) => ({ ...relay, source: "import" as const })), ...testable.filter((relay) => relay.source === "import")];
    for (const relay of ownFirst) {
      if (unavailable.has(hashAccountKey(salt, relay.apiKey))) continue;
      const account = this.relayId(relay);
      const name = relay.name.trim() && !revealsKey(relay.name, relay.apiKey) && !/https?:\/\/|sk-|ar-gw-/i.test(relay.name)
        ? relay.name.trim().slice(0, 128) : "API";
      const connection = {
        endpoint: { protocol: PROTOCOLS[relay.protocol], url: diagnosticRelayUrl(relay), apiKey: relay.apiKey, metered: true },
        send: relaySender,
      };
      for (const [model, { time, keyFrom }] of byAccount.get(account) ?? []) {
        if (!revealsKey(model, relay.apiKey)) add(account, { source: relay.source, name, model, lastUsedAt: time, ...(keyFrom ? { keyFrom } : {}) }, connection);
      }
      byAccount.delete(account);
    }
    return { channels, untestable };
  }

  async snapshot(): Promise<DiagnosticSnapshot> {
    const { channels, untestable } = await this.channels();
    return {
      targets: [...channels.values()].map(({ target }) => target).sort((left, right) => right.lastUsedAt - left.lastUsedAt),
      untestable,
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
    const { channels } = await this.channels();
    if (ids.some((id) => !channels.has(id))) throw new Error("Model selection changed. Refresh before testing.");
    // Snapshot the validated channels once so mid-batch config/quota changes do not abort later models.
    const snapshot = ids.map((id) => channels.get(id)!);
    const seed = randomInt(1, 2 ** 31 - 1);
    const reports: DiagnosticReport[] = [];
    const total = snapshot.length * FINGERPRINT_REQUESTS;
    const gates = new Map<string, AccountGate>();
    for (const [index, channel] of snapshot.entries()) {
      if (signal.aborted) return reports;
      const { target, endpoint, send, account } = channel;
      const gate = gates.get(account) ?? {};
      gates.set(account, gate);
      const offset = index * FINGERPRINT_REQUESTS;
      progress({ targetId: target.id, completed: offset, total, phase: "identity" });
      let report: DiagnosticReport;
      try {
        const result = await runFingerprint(endpoint, target.model, seed, send(signal, gate), signal, (phase, done) => {
          if (!signal.aborted) progress({ targetId: target.id, completed: offset + done, total, phase });
        });
        if (!result) return reports;
        report = diagnosticReport.parse({ ...result, target, finishedAt: Date.now() });
      } catch (error) {
        if (signal.aborted) return reports;
        const raw = error instanceof Error ? error.message : String(error);
        const sanitized = (endpoint.apiKey ? raw.replaceAll(endpoint.apiKey, "[redacted]") : raw)
          .replace(/https?:\/\/\S+/giu, "[url]")
          .trim()
          .slice(0, 600) || "Request failed";
        report = diagnosticReport.parse({
          target,
          seed,
          dataset: "unknown",
          finishedAt: Date.now(),
          requests: FINGERPRINT_REQUESTS,
          failed: FINGERPRINT_REQUESTS,
          error: "request",
          identity: null,
          ability: {
            level: "questionable",
            inconclusive: true,
            score: null,
            easy: null,
            medium: null,
            hard: null,
            context: null,
            flags: [{ strong: false, note: false, message: sanitized }],
          },
        });
      }
      this.deps.storage.set("reports", [report, ...this.history().slice(0, 127)]);
      reports.unshift(report);
    }
    return reports;
  }
}
