import { randomBytes, randomUUID } from "node:crypto";
import {
  DEFAULT_GATEWAY_PORT,
  type GatewayAgentId,
  type GatewayConfig,
  type GatewayProviderEntry,
  type GatewayProviderTestResult,
  type GatewayRequestRecord,
  type GatewayRouteTarget,
  type GatewaySaveProviderInput,
  type GatewaySnapshot,
  type GatewayStatus,
  type GatewayWiringActionResult,
} from "../../shared/ipc/model-gateway";
import {
  inspectGatewayAgents,
  restoreAgentFromGateway,
  wireAgentToGateway,
  type GatewayWiringContext,
} from "../../core/gateway-agent-wiring";
import { AgentModelNotReadyError } from "../../core/agent-model-config";
import { resolveAgentModel } from "../../core/agent-model";
import { RELAY_PROTOCOLS, type ScannedAgentModelImports } from "../../core/agent-model-imports";
import { vendorBaseUrl } from "../../core/api-config";
import { buildUpstreamHeaders, buildUpstreamUrl, LocalModelGateway, type GatewayLiveEvent, type ResolvedGatewayRoute } from "../../core/model-gateway";
import type { IslandSignalEvent } from "../../core/island-monitor";
import type { SessionSource } from "../../core/types";

const MAX_REQUEST_LOG = 100;

const PROTOCOL_NAMES: Record<GatewayProviderEntry["protocol"], string> = {
  anthropic: "Anthropic Messages",
  openai_chat: "OpenAI Chat Completions",
  openai_responses: "OpenAI Responses",
};

export interface GatewaySettingsStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface GatewayKeyStore {
  get(providerId: string): Promise<string>;
  set(providerId: string, apiKey: string): Promise<void>;
}

export interface ModelGatewayServiceDependencies {
  homeDir: string;
  userDataPath: string;
  env?: NodeJS.ProcessEnv;
  settings: GatewaySettingsStore;
  keys: GatewayKeyStore;
  scanImports?: () => Promise<ScannedAgentModelImports>;
  onIslandEvent?: (event: IslandSignalEvent) => void;
  onSnapshotChanged?: (snapshot: GatewaySnapshot) => void;
  onSuccessfulRoute?: (route: ResolvedGatewayRoute) => void;
  fetchImpl?: typeof fetch;
  logError?: (message: string) => void;
}

function testFailureMessage(provider: GatewayProviderEntry, status: number, body: string): string {
  let reason = body.trim();
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown } | null;
    const error = parsed?.error;
    const message = typeof error === "string" ? error : error?.message ?? parsed?.message;
    if (typeof message === "string" && message.trim()) reason = message.trim();
  } catch {
    // Not JSON, such as a proxy's HTML page; the text itself is the reason.
  }
  // Vendors also answer 404 for a model they do not have; then the address is right.
  if (status === 404 && !/model/i.test(reason) && !reason.includes(provider.defaultModel)) {
    const expected = vendorBaseUrl(provider.baseUrl, provider.protocol);
    return `这个地址没有 ${PROTOCOL_NAMES[provider.protocol]} 接口（HTTP 404）。请点「编辑」，${
      expected && expected !== provider.baseUrl ? `把接口地址改成 ${expected}` : "检查接口协议和接口地址是否配套"}`;
  }
  return `HTTP ${status}：${(reason || "上游拒绝请求").slice(0, 180)}`;
}

function defaultGatewayConfig(): GatewayConfig {
  return {
    enabled: false,
    port: DEFAULT_GATEWAY_PORT,
    primary: null,
    fallbacks: [],
    agentRecallModel: null,
    agentModels: {},
    providers: [],
  };
}

function sessionSourceForGatewayAgent(agentId: GatewayAgentId | "external"): SessionSource {
  if (agentId === "claude-code") return "claude-cli";
  if (agentId === "codex") return "codex-cli";
  if (agentId === "deepseek-harness") return "deepseek-cli";
  if (agentId === "pi") return "pi-cli";
  if (agentId === "opencode") return "opencode-cli";
  return "claude-cli";
}

export class ModelGatewayService {
  private gateway: LocalModelGateway | null = null;
  private lastError: string | null = null;
  private requests: GatewayRequestRecord[] = [];
  private cachedAgents: GatewaySnapshot["agents"] | null = null;
  private agentsRevision = 0;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private closing = false;
  private cachedToken: string | null = null;

  constructor(private readonly deps: ModelGatewayServiceDependencies) {}

  private invalidateCachedAgents(): void {
    this.agentsRevision += 1;
    this.cachedAgents = null;
  }

  async startIfEnabled(): Promise<GatewaySnapshot> {
    const config = this.readConfig();
    if (config.enabled) {
      await this.startServer(config.port);
    }
    return this.getSnapshot();
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const pending = this.lifecycleQueue.then(() => this.stopServer());
    this.lifecycleQueue = pending.catch(() => undefined);
    await pending;
  }

  async getSnapshot(): Promise<GatewaySnapshot> {
    const revision = this.agentsRevision;
    const config = this.readConfig();
    const status = this.currentStatus(config);
    const agents = await inspectGatewayAgents(this.wiringContext(config, status));
    if (revision === this.agentsRevision) {
      this.cachedAgents = agents;
    }
    return {
      config,
      status,
      agents,
      requests: [...this.requests],
    };
  }

  private async getRequestLogSnapshot(): Promise<GatewaySnapshot> {
    if (!this.cachedAgents) return this.getSnapshot();
    const config = this.readConfig();
    return {
      config,
      status: this.currentStatus(config),
      agents: this.cachedAgents,
      requests: [...this.requests],
    };
  }

  async setEnabled(enabled: boolean, port?: number): Promise<GatewaySnapshot> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      const nextPort = port ?? config.port;
      const portChanged = nextPort !== config.port;
      const wasRunning = this.gateway !== null;

      if (!enabled) {
        await this.stopServer();
        this.writeConfig({ ...config, enabled: false, port: nextPort });
      } else if (!this.gateway || portChanged) {
        await this.stopServer();
        try {
          await this.startServer(nextPort);
        } catch (error) {
          if (portChanged && wasRunning) {
            // Roll back to the previous port and try restoring the running listener.
            const startError = error instanceof Error ? error.message : String(error);
            try {
              await this.startServer(config.port);
              this.lastError = startError;
              this.writeConfig({ ...config, enabled: true, port: config.port });
            } catch {
              this.lastError = startError;
              this.writeConfig({ ...config, enabled: false, port: config.port });
            }
          } else {
            // Do not leave enabled=true persisted when binding the port fails (e.g. EADDRINUSE).
            this.writeConfig({ ...config, enabled: false, port: portChanged ? config.port : nextPort });
          }
          const failedSnap = await this.getSnapshot();
          this.deps.onSnapshotChanged?.(failedSnap);
          throw error;
        }
        this.writeConfig({ ...config, enabled: true, port: nextPort });
      } else {
        this.writeConfig({ ...config, enabled: true, port: nextPort });
      }

      if (enabled && (portChanged || !wasRunning)) {
        await this.resyncWiredAgents();
      }

      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return snapshot;
    });
  }

  async saveProvider(input: GatewaySaveProviderInput): Promise<GatewaySnapshot> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      const id = input.id?.trim() || `gwp-${randomUUID().slice(0, 8)}`;
      const existing = config.providers.find((item) => item.id === id);

      let resolvedKey = input.apiKey?.trim() ?? "";
      let resolvedProtocol = input.protocol;
      let resolvedBaseUrl = input.baseUrl.trim();
      if (input.importId && this.deps.scanImports) {
        const scanned = await this.deps.scanImports();
        const found = scanned.imports.find((item) => item.service.id === input.importId);
        if (!found) throw new Error("所选导入服务已失效，请刷新列表后重试。");
        if (!resolvedKey) resolvedKey = found.apiKey;
        const firstChoice = found.service.choices[0]?.config;
        if (firstChoice && firstChoice.provider !== "custom") {
          const catalogModel = resolveAgentModel(firstChoice);
          const catalogProtocol = RELAY_PROTOCOLS[catalogModel.api as keyof typeof RELAY_PROTOCOLS];
          if (!catalogProtocol) {
            throw new Error("本地网关暂不支持该服务协议（仅支持 Anthropic / OpenAI Chat / OpenAI Responses）。");
          }
          resolvedProtocol = catalogProtocol;
          resolvedBaseUrl = catalogModel.baseUrl;
        }
      }

      resolvedBaseUrl = resolvedBaseUrl
        .replace(/\/+$/, "")
        .replace(/\/(?:chat\/completions|responses|messages)$/i, "")
        .replace(/\/+$/, "");
      if (!URL.canParse(resolvedBaseUrl)) {
        throw new Error("接口地址无效，请输入完整的 http:// 或 https:// 地址。");
      }
      const parsedUrl = new URL(resolvedBaseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        throw new Error("接口地址协议仅支持 http:// 或 https://。");
      }
      if (input.importId && parsedUrl.hostname.toLowerCase() === "api.anthropic.com") {
        resolvedProtocol = "anthropic";
      }

      if (resolvedKey) {
        await this.deps.keys.set(id, resolvedKey);
      }
      const hasApiKey = Boolean(resolvedKey) || Boolean(await this.deps.keys.get(id));
      const models = [...new Set([input.defaultModel, ...(input.models ?? [])].map((m) => m.trim()).filter(Boolean))];
      const entry: GatewayProviderEntry = {
        id,
        name: input.name.trim(),
        protocol: resolvedProtocol,
        baseUrl: resolvedBaseUrl,
        defaultModel: input.defaultModel.trim(),
        models,
        enabled: input.enabled ?? existing?.enabled ?? true,
        hasApiKey,
      };

      const providers = existing
        ? config.providers.map((item) => (item.id === id ? entry : item))
        : [...config.providers, entry];

      const validModelSet = new Set(models);
      const isStaleRef = (target: GatewayRouteTarget | null | undefined): boolean =>
        Boolean(target && target.providerId === entry.id && (!entry.enabled || !validModelSet.has(target.model)));
      const firstEnabled = providers.find((item) => item.enabled) ?? null;

      // Only promote an enabled provider to primary; disabling prunes route refs and promotes the next enabled one.
      let primary = config.primary;
      if (!primary || isStaleRef(primary)) {
        primary = entry.enabled
          ? { providerId: entry.id, model: entry.defaultModel }
          : firstEnabled
            ? { providerId: firstEnabled.id, model: firstEnabled.defaultModel }
            : null;
      }
      const fallbacks = config.fallbacks.filter((target) => !isStaleRef(target));
      const agentRecallModel = isStaleRef(config.agentRecallModel) ? null : (config.agentRecallModel ?? null);
      const agentModels: Partial<Record<GatewayAgentId, GatewayRouteTarget>> = {};
      for (const [agent, target] of Object.entries(config.agentModels)) {
        if (target && !isStaleRef(target)) {
          agentModels[agent as GatewayAgentId] = target;
        }
      }
      this.writeConfig({ ...config, providers, primary, fallbacks, agentRecallModel, agentModels });
      await this.resyncWiredAgents();
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return snapshot;
    });
  }

  async removeProvider(providerId: string): Promise<GatewaySnapshot> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      const providers = config.providers.filter((item) => item.id !== providerId);
      const nextPrimaryProvider = providers.find((item) => item.enabled) ?? null;
      const primary = config.primary?.providerId === providerId
        ? (nextPrimaryProvider ? { providerId: nextPrimaryProvider.id, model: nextPrimaryProvider.defaultModel } : null)
        : config.primary;
      const fallbacks = config.fallbacks.filter((item) => item.providerId !== providerId);
      const agentRecallModel = config.agentRecallModel?.providerId === providerId ? null : (config.agentRecallModel ?? null);
      const agentModels: Partial<Record<GatewayAgentId, GatewayRouteTarget>> = {};
      for (const [agent, target] of Object.entries(config.agentModels)) {
        if (target && target.providerId !== providerId) {
          agentModels[agent as GatewayAgentId] = target;
        }
      }
      this.writeConfig({ ...config, providers, primary, fallbacks, agentRecallModel, agentModels });
      try {
        await this.deps.keys.set(providerId, "");
      } catch {
        // Metadata removal already succeeded; ignore key cleanup failure.
      }
      await this.resyncWiredAgents();
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return snapshot;
    });
  }

  async setRouting(primary: GatewayRouteTarget | null, fallbacks: GatewayRouteTarget[]): Promise<GatewaySnapshot> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      const isAvailable = (target: GatewayRouteTarget | null): target is GatewayRouteTarget => {
        if (!target) return false;
        const provider = config.providers.find((item) => item.id === target.providerId);
        if (!provider || !provider.enabled) return false;
        const models = provider.models.length > 0 ? provider.models : [provider.defaultModel];
        return models.includes(target.model);
      };
      const cleanPrimary = isAvailable(primary) ? primary : null;
      const seen = new Set<string>(cleanPrimary ? [`${cleanPrimary.providerId}::${cleanPrimary.model}`] : []);
      const cleanFallbacks: GatewayRouteTarget[] = [];
      for (const target of fallbacks) {
        if (!isAvailable(target)) continue;
        const key = `${target.providerId}::${target.model}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cleanFallbacks.push(target);
        if (cleanFallbacks.length >= 8) break;
      }
      this.writeConfig({ ...config, primary: cleanPrimary, fallbacks: cleanFallbacks });
      await this.resyncWiredAgents();
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return snapshot;
    });
  }

  async setAgentModel(agentId: GatewayAgentId, target: GatewayRouteTarget | null): Promise<GatewaySnapshot> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      const agentModels = { ...config.agentModels };
      if (target) agentModels[agentId] = target;
      else delete agentModels[agentId];
      this.writeConfig({ ...config, agentModels });
      await this.resyncWiredAgents(agentId);
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return snapshot;
    });
  }

  async setAgentRecallModel(target: GatewayRouteTarget | null): Promise<GatewaySnapshot> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      this.writeConfig({ ...config, agentRecallModel: target });
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return snapshot;
    });
  }

  /**
   * Resolves the upstream route for AgentRecall's own built-in AI features (Memory,
   * AI Summaries, AI Search, Skill discovery) directly from the Gateway's saved providers,
   * even when the local HTTP proxy server is turned off. Rejects with
   * `AgentModelNotReadyError` when the chosen remote provider has no saved key.
   */
  async resolveAgentRecallRoute(): Promise<ResolvedGatewayRoute | null> {
    const config = this.readConfig();
    const enabledProviders = new Map(
      config.providers.filter((item) => item.enabled).map((item) => [item.id, item]),
    );
    const candidates: GatewayRouteTarget[] = [];
    if (config.agentRecallModel) candidates.push(config.agentRecallModel);
    if (config.primary) candidates.push(config.primary);
    for (const provider of config.providers) {
      if (provider.enabled) {
        candidates.push({ providerId: provider.id, model: provider.defaultModel });
      }
    }
    for (const target of candidates) {
      const provider = enabledProviders.get(target.providerId);
      if (!provider) continue;
      const apiKey = await this.deps.keys.get(provider.id);
      // Without a key a remote provider rejects every call; a server on this computer may need none.
      if (!apiKey && !isLoopbackUrl(provider.baseUrl)) {
        throw new AgentModelNotReadyError(`Save the API key of "${provider.name}" in Gateway, then try again.`);
      }
      return {
        providerId: provider.id,
        providerName: provider.name,
        protocol: provider.protocol,
        // The built-in Anthropic client appends `/v1/messages` itself.
        baseUrl: provider.protocol === "anthropic" ? provider.baseUrl.replace(/\/v1$/i, "") : provider.baseUrl,
        apiKey,
        model: target.model || provider.defaultModel,
      };
    }
    return null;
  }

  async testProvider(providerId: string): Promise<GatewayProviderTestResult> {
    const config = this.readConfig();
    const provider = config.providers.find((item) => item.id === providerId);
    if (!provider) {
      return { ok: false, statusCode: null, latencyMs: 0, message: "未找到对应的模型服务。" };
    }
    const apiKey = await this.deps.keys.get(provider.id);
    const url = buildUpstreamUrl(
      provider.baseUrl,
      provider.protocol === "anthropic"
        ? "/messages"
        : provider.protocol === "openai_responses"
          ? "/responses"
          : "/chat/completions",
    );
    const headers = buildUpstreamHeaders({ protocol: provider.protocol, apiKey });
    const payload = provider.protocol === "anthropic"
      ? { model: provider.defaultModel, max_tokens: 16, messages: [{ role: "user", content: "Reply with OK." }] }
      : provider.protocol === "openai_responses"
        ? { model: provider.defaultModel, max_output_tokens: 16, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Reply with OK." }] }] }
        : { model: provider.defaultModel, max_tokens: 16, messages: [{ role: "user", content: "Reply with OK." }] };

    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    timer.unref();
    try {
      const response = await (this.deps.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (response.ok) {
        return {
          ok: true,
          statusCode: response.status,
          latencyMs,
          message: `连接成功（HTTP ${response.status}，${latencyMs}ms）`,
        };
      }
      const rawErr = await response.text().catch(() => "");
      const sanitized = apiKey ? rawErr.split(apiKey).join("[redacted]") : rawErr;
      return {
        ok: false,
        statusCode: response.status,
        latencyMs,
        message: testFailureMessage(provider, response.status, sanitized),
      };
    } catch (error) {
      const latencyMs = Date.now() - started;
      const raw = error instanceof Error ? error.message : String(error);
      const sanitized = apiKey ? raw.split(apiKey).join("[redacted]") : raw;
      return {
        ok: false,
        statusCode: null,
        latencyMs,
        message: `连接失败：${sanitized.slice(0, 180)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async wireAgent(agentId: GatewayAgentId): Promise<GatewayWiringActionResult> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      let config = this.readConfig();
      if (!config.providers.some((item) => item.enabled)) {
        throw new Error("请先添加并启用至少一个上游模型服务，再接入本机 Agent。");
      }
      let autoStarted = false;
      if (!this.gateway) {
        await this.startServer(config.port);
        config = { ...config, enabled: true };
        this.writeConfig(config);
        autoStarted = true;
      }
      const status = this.currentStatus(config);
      let message = await wireAgentToGateway(agentId, this.wiringContext(config, status));
      if (autoStarted) {
        message = `已自动开启本地网关，${message}`;
      }
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return { snapshot, message };
    });
  }

  private async resyncWiredAgents(onlyAgentId?: GatewayAgentId): Promise<void> {
    const config = this.readConfig();
    const status = this.currentStatus(config);
    const ctx = { ...this.wiringContext(config, status), skipBackupCapture: true };
    const agents = await inspectGatewayAgents(ctx);
    for (const agent of agents) {
      if (!agent.wired || agent.wireable === false) continue;
      if (onlyAgentId && agent.agentId !== onlyAgentId) continue;
      try {
        await wireAgentToGateway(agent.agentId, ctx);
      } catch (error) {
        this.deps.logError?.(
          `Failed to resync wired agent ${agent.agentId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async restoreAgent(agentId: GatewayAgentId): Promise<GatewayWiringActionResult> {
    return this.runSerialized(async () => {
      this.invalidateCachedAgents();
      const config = this.readConfig();
      const status = this.currentStatus(config);
      const message = await restoreAgentFromGateway(agentId, this.wiringContext(config, status));
      const snapshot = await this.getSnapshot();
      this.deps.onSnapshotChanged?.(snapshot);
      return { snapshot, message };
    });
  }

  async clearRequests(): Promise<GatewaySnapshot> {
    this.requests = [];
    const snapshot = await this.getSnapshot();
    this.deps.onSnapshotChanged?.(snapshot);
    return snapshot;
  }

  private async startServer(port: number): Promise<void> {
    this.lastError = null;
    const gw = new LocalModelGateway({
      port,
      localToken: this.localToken(),
      resolveRoutes: ({ agentId, requestedModel }) => this.resolveRoutes(agentId, requestedModel),
      listModels: async () => this.listExposedModels(),
      onSuccessfulRoute: this.deps.onSuccessfulRoute,
      onRequestRecord: (record) => {
        this.requests = [record, ...this.requests].slice(0, MAX_REQUEST_LOG);
        if (this.closing) return;
        void this.getRequestLogSnapshot()
          .then((snap) => {
            if (!this.closing) this.deps.onSnapshotChanged?.(snap);
          })
          .catch((error) => {
            this.deps.logError?.(
              `Failed to refresh gateway request log snapshot: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      },
      onLiveEvent: (event) => this.forwardLiveEventToIsland(event),
      onIslandHookEvent: async (payload) => this.forwardExternalHookEvent(payload),
      fetchImpl: this.deps.fetchImpl,
    });
    try {
      await gw.start();
      this.gateway = gw;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.deps.logError?.(`Failed to start local model gateway: ${this.lastError}`);
      throw error;
    }
  }

  private async stopServer(): Promise<void> {
    const gw = this.gateway;
    this.gateway = null;
    this.lastError = null;
    if (gw) await gw.stop();
  }

  private async resolveRoutes(
    agentId: GatewayAgentId | "external",
    requestedModel: string,
  ): Promise<ResolvedGatewayRoute[]> {
    const config = this.readConfig();
    const enabledProviders = new Map(
      config.providers.filter((item) => item.enabled).map((item) => [item.id, item]),
    );
    const orderedTargets: GatewayRouteTarget[] = [];

    // 1. Explicit `providerId/model` syntax in the request overrides defaults.
    if (requestedModel.includes("/")) {
      const slash = requestedModel.indexOf("/");
      const maybeProvider = requestedModel.slice(0, slash);
      const maybeModel = requestedModel.slice(slash + 1);
      if (enabledProviders.has(maybeProvider) && maybeModel) {
        orderedTargets.push({ providerId: maybeProvider, model: maybeModel });
      }
    }

    // 2. Per-agent route override.
    if (agentId !== "external" && config.agentModels[agentId]) {
      orderedTargets.push(config.agentModels[agentId]!);
    }

    // 3. Primary route + configured fallbacks.
    if (config.primary) orderedTargets.push(config.primary);
    orderedTargets.push(...config.fallbacks);

    // 4. Deduplicate and resolve stored keys.
    const seen = new Set<string>();
    const resolved: ResolvedGatewayRoute[] = [];
    for (const target of orderedTargets) {
      const key = `${target.providerId}\n${target.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const provider = enabledProviders.get(target.providerId);
      if (!provider) continue;
      const apiKey = await this.deps.keys.get(provider.id);
      resolved.push({
        providerId: provider.id,
        providerName: provider.name,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        apiKey,
        model: target.model || provider.defaultModel,
      });
    }
    return resolved;
  }

  private listExposedModels(): Array<{ id: string; ownedBy: string }> {
    const config = this.readConfig();
    const models: Array<{ id: string; ownedBy: string }> = [];
    for (const provider of config.providers) {
      if (!provider.enabled) continue;
      for (const model of provider.models.length > 0 ? provider.models : [provider.defaultModel]) {
        models.push({ id: `${provider.id}/${model}`, ownedBy: provider.name });
      }
    }
    return models;
  }

  private forwardLiveEventToIsland(event: GatewayLiveEvent): void {
    if (!this.deps.onIslandEvent) return;
    const source = sessionSourceForGatewayAgent(event.agentId);
    const sessionId = event.sessionId || `gw-${event.agentId}`;
    if (event.phase === "start") {
      this.deps.onIslandEvent({
        source,
        sessionId,
        status: "running",
        signalSource: "gateway",
        model: event.model,
        summary: `网关请求中 · ${event.model}`,
        timestamp: event.timestamp,
      });
    } else if (event.phase === "complete") {
      // Tool calls mean the agent will execute tools and send another step; keep status as running.
      this.deps.onIslandEvent({
        source,
        sessionId,
        status: event.hasToolCall ? "running" : "completed",
        signalSource: "gateway",
        model: event.model,
        summary: event.hasToolCall ? "等待本地工具执行…" : (event.summary || "模型回复完成"),
        tokens: event.tokens ?? null,
        timestamp: event.timestamp,
      });
    } else {
      this.deps.onIslandEvent({
        source,
        sessionId,
        status: "error",
        signalSource: "gateway",
        model: event.model,
        summary: event.summary || "网关上游请求失败",
        timestamp: event.timestamp,
      });
    }
  }

  private forwardExternalHookEvent(payload: unknown): void {
    if (!this.deps.onIslandEvent || !payload || typeof payload !== "object") return;
    const record = payload as Record<string, unknown>;
    const rawStatus = record.status;
    if (rawStatus !== "running" && rawStatus !== "waiting_input" && rawStatus !== "completed" && rawStatus !== "error") {
      throw new Error("Invalid island hook status.");
    }
    const agent = typeof record.agent === "string" ? record.agent : "claude-code";
    const source = sessionSourceForGatewayAgent(
      (agent === "claude-code" || agent === "codex" || agent === "deepseek-harness" || agent === "pi" || agent === "opencode")
        ? agent
        : "external",
    );
    const sessionId = typeof record.sessionId === "string" && record.sessionId.trim()
      ? record.sessionId.trim()
      : `hook-${Date.now()}`;
    this.deps.onIslandEvent({
      source,
      sessionId,
      status: rawStatus,
      signalSource: "hook",
      projectPath: typeof record.projectPath === "string" ? record.projectPath : null,
      title: typeof record.title === "string" ? record.title : null,
      summary: typeof record.summary === "string" ? record.summary : null,
    });
  }

  private currentStatus(config: GatewayConfig): GatewayStatus {
    if (this.gateway) return this.gateway.getStatus(this.lastError);
    return {
      running: false,
      host: "127.0.0.1",
      port: config.port,
      baseUrl: `http://127.0.0.1:${config.port}`,
      localToken: this.localToken(),
      error: this.lastError,
      startedAt: null,
      totalRequests: this.requests.length,
      activeRequests: 0,
    };
  }

  private wiringContext(config: GatewayConfig, status: GatewayStatus): GatewayWiringContext {
    return {
      homeDir: this.deps.homeDir,
      userDataPath: this.deps.userDataPath,
      env: this.deps.env,
      gatewayBaseUrl: status.baseUrl,
      localToken: status.localToken,
      defaultModel: config.primary?.model || config.providers[0]?.defaultModel || "default",
      agentModels: config.agentModels,
    };
  }

  private localToken(): string {
    if (this.cachedToken) return this.cachedToken;
    const stored = this.deps.settings.get("modelGatewayLocalToken");
    if (typeof stored === "string" && stored.trim().length >= 12) {
      this.cachedToken = stored.trim();
      return this.cachedToken;
    }
    const generated = `ar-gw-${randomBytes(12).toString("hex")}`;
    this.deps.settings.set("modelGatewayLocalToken", generated);
    this.cachedToken = generated;
    return generated;
  }

  readConfig(): GatewayConfig {
    const raw = this.deps.settings.get("modelGatewayConfig");
    if (!raw || typeof raw !== "object") return defaultGatewayConfig();
    const record = raw as Partial<GatewayConfig>;
    return {
      enabled: Boolean(record.enabled),
      port: typeof record.port === "number" && record.port >= 1024 && record.port <= 65535
        ? Math.round(record.port)
        : DEFAULT_GATEWAY_PORT,
      primary: record.primary ?? null,
      fallbacks: Array.isArray(record.fallbacks) ? record.fallbacks : [],
      agentRecallModel: record.agentRecallModel ?? null,
      agentModels: record.agentModels && typeof record.agentModels === "object" ? record.agentModels : {},
      providers: Array.isArray(record.providers) ? record.providers : [],
    };
  }

  private writeConfig(config: GatewayConfig): void {
    this.deps.settings.set("modelGatewayConfig", config);
  }

  private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing && this.gateway === null) {
      return Promise.reject(new Error("Model gateway is shutting down."));
    }
    const pending = this.lifecycleQueue.then(operation);
    this.lifecycleQueue = pending.catch(() => undefined);
    return pending;
  }
}

function isLoopbackUrl(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!URL.canParse(trimmed)) return false;
  const host = new URL(trimmed).hostname;
  return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
}
