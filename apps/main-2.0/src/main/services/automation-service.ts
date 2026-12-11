import { AgentHub } from "../../automation/engine/main/hub/agent-hub";
import type { AgentHubPersistedStore } from "../../automation/engine/main/hub/persisted/persisted-store";
import { SqliteAppStore } from "../../automation/engine/main/hub/persisted/sqlite-store";
import {
  startCodexChatRouter,
  setCodexChatRouterBaseUrl,
  type CodexChatRouterServer,
} from "../../automation/engine/main/bridges/codex-chat-router";
import {
  startMcpBridge,
  type McpBridgeServer,
  type McpBridgeGateway,
} from "../../automation/engine/main/bridges/mcp-bridge";
import { SqliteMcpRegistryStore } from "../../automation/engine/main/sqlite-mcp-registry-store";
import type {
  BuiltinSessionSearchServer,
  BuiltinSkillMcpServer,
  ManagedMcp,
} from "../../automation/engine/main/mcp-builtin-server";
import type { AutomationHealth } from "../../shared/ipc/automation";
import { resolveAutomationPaths, type AutomationPaths } from "./automation-paths";
import type { SqliteDatabase } from "../../core/sqlite/database";
import { SqliteRuntimeInvocationRepository } from "../../core/sqlite/runtime-invocation-repository";
import type { McpRegistryRepository } from "../../core/storage/repositories";
import { McpAutomationModule, type McpGatewayScopeOptions } from "./mcp-automation-module";
import type { McpCredentialService } from "./mcp-credential-service";
import type { McpOAuthService } from "./mcp-oauth-service";
import {
  DEFAULT_MCP_HUB_PORT,
  startMcpHttpHub,
  type McpHttpHubServer,
} from "./mcp-http-hub";
import type {
  McpExternalClientConnections,
  McpExternalClientId,
  McpExternalClientUpdate,
  McpGatewayCallRequest,
  McpGatewayGetRequest,
  McpGatewaySearchRequest,
  McpHttpHubStatus,
} from "../../automation/engine/shared/mcp/types";

export interface AutomationServiceOptions {
  database: SqliteDatabase;
  userDataPath: string;
  homePath: string;
  appDataPath: string;
  mcpHub?: {
    enabled?: boolean;
    port?: number;
    token: string;
  };
  mcpCredentials?: McpCredentialService;
  mcpOAuth?: McpOAuthService;
  mcpClients?: {
    snapshot(): McpExternalClientConnections;
    setEnabled(request: McpExternalClientUpdate): McpExternalClientConnections;
    allowedServerIds?(clientId: McpExternalClientId): readonly string[] | undefined;
  };
  gatewayDirect?: Pick<McpBridgeGateway, "listSkills" | "getSkill" | "searchSessions" | "getSession" | "searchResources" | "getResource">;
  builtinSessionSearch?: BuiltinSessionSearchServer;
  builtinSkills?: BuiltinSkillMcpServer;
}

interface AutomationServiceDependencies {
  hub?: AgentHub;
  registry?: McpRegistryRepository;
  startBridge?: typeof startMcpBridge;
  startHttpHub?: typeof startMcpHttpHub;
  startRouter?: typeof startCodexChatRouter;
  setRouterBaseUrl?: typeof setCodexChatRouterBaseUrl;
}

export class NativeAutomationService {
  readonly paths: AutomationPaths;
  readonly mcp: McpAutomationModule;
  private readonly hubInstance: AgentHub;
  private readonly runtimeInvocations: SqliteRuntimeInvocationRepository;
  private readonly appStore: AgentHubPersistedStore;
  private readonly registryInstance: McpRegistryRepository;
  private readonly startBridgeService: typeof startMcpBridge;
  private readonly startHttpHubService: typeof startMcpHttpHub;
  private readonly startRouterService: typeof startCodexChatRouter;
  private readonly setRouterBaseUrl: typeof setCodexChatRouterBaseUrl;
  private unsubscribeMcpTools: (() => void) | undefined;
  private bridge: McpBridgeServer | undefined;
  private mcpHttpHub: McpHttpHubServer | undefined;
  private mcpHttpHubError: string | undefined;
  private router: CodexChatRouterServer | undefined;
  private initializePromise: Promise<void> | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private shutdownRequested = false;
  private healthState: AutomationHealth = { state: "idle" };

  constructor(
    private readonly options: AutomationServiceOptions,
    dependencies: AutomationServiceDependencies = {},
  ) {
    this.paths = resolveAutomationPaths(options.userDataPath);
    this.runtimeInvocations = new SqliteRuntimeInvocationRepository(options.database);
    this.hubInstance = dependencies.hub ?? new AgentHub(
      {},
      undefined,
      undefined,
      undefined,
      this.runtimeInvocations,
    );
    this.appStore = new SqliteAppStore(options.database, this.paths.fileStoragePath);
    this.registryInstance = dependencies.registry ?? new SqliteMcpRegistryStore(options.database);
    this.startBridgeService = dependencies.startBridge ?? startMcpBridge;
    this.startHttpHubService = dependencies.startHttpHub ?? startMcpHttpHub;
    this.startRouterService = dependencies.startRouter ?? startCodexChatRouter;
    this.setRouterBaseUrl = dependencies.setRouterBaseUrl ?? setCodexChatRouterBaseUrl;
    this.mcp = new McpAutomationModule({
      registry: this.registryInstance,
      runtime: this.hubInstance,
      hubStatus: () => this.mcpHubStatus(),
      ...(options.mcpCredentials ? { credentials: options.mcpCredentials } : {}),
      ...(options.mcpOAuth ? { oauth: options.mcpOAuth } : {}),
      ...(options.mcpClients ? { clients: options.mcpClients } : {}),
      builtins: [options.builtinSessionSearch, options.builtinSkills]
        .filter((item): item is NonNullable<typeof item> => Boolean(item)) as ManagedMcp[],
    });
  }

  initialize(): Promise<void> {
    if (this.shutdownRequested) {
      return Promise.reject(new Error("AgentRecall automation has stopped."));
    }
    if (this.initializePromise) return this.initializePromise;
    this.healthState = { state: "initializing" };
    this.initializePromise = this.initializeInternal().then(
      () => {
        if (!this.shutdownRequested) this.healthState = { state: "ready" };
      },
      (error) => {
        if (!this.shutdownRequested) {
          this.healthState = {
            state: "error",
            error: error instanceof Error ? error.message : String(error),
          };
        }
        throw error;
      },
    );
    return this.initializePromise;
  }

  private async initializeInternal(): Promise<void> {
    await this.hubInstance.loadModelChannels(this.paths.channelsPath);
    await this.hubInstance.loadPersistedState(this.appStore);
    this.hubInstance.setMcpServers(await this.registryInstance.list());
    await this.runtimeInvocations.recoverPending(Date.now());
    this.router = await this.startRouterService({ channels: () => this.hubInstance.snapshot().channels });
    this.setRouterBaseUrl(this.router.baseUrl);
    this.bridge = await this.startBridgeService({
      discoveryPath: this.paths.discoveryPath,
      gateway: {
        searchTools: (body) => this.mcp.searchGatewayTools(gatewaySearchRequest(body)),
        getTool: (body) => this.mcp.getGatewayTool(gatewayGetRequest(body)),
        callTool: (body) => this.mcp.callGatewayTool(gatewayCallRequest(body), { clientLabel: "stdio-gateway" }),
        ...this.buildGatewayDirectHandlers("stdio-gateway"),
      },
    });
    if (this.options.mcpHub && this.options.mcpHub.enabled !== false) {
      try {
        this.mcpHttpHubError = undefined;
        this.mcpHttpHub = await this.startHttpHubService({
          port: this.options.mcpHub.port ?? DEFAULT_MCP_HUB_PORT,
          token: this.options.mcpHub.token,
          resolveAllowedServerIds: (clientId) => this.options.mcpClients?.allowedServerIds?.(clientId),
          gateway: {
            listDirectTools: (scope) => this.mcp.listDirectHubTools(scope),
            listHubToolCatalog: (scope) => this.mcp.listHubToolCatalog(scope),
            callDirectTool: (name, args, scope) => this.mcp.callDirectHubTool(name, args, scope),
            searchTools: (body, scope) => this.mcp.searchGatewayTools(gatewaySearchRequest(body), scope),
            getTool: (body, scope) => this.mcp.getGatewayTool(gatewayGetRequest(body), scope),
            callTool: (body, scope) => this.mcp.callGatewayTool(gatewayCallRequest(body), scope),
            ...this.buildGatewayDirectHandlers("http-hub"),
            isDirectBuiltinEnabled: (sourceId, toolName, scope) =>
              this.mcp.isGatewayDirectToolEnabled(sourceId, toolName, scope),
          },
        });
        this.unsubscribeMcpTools = this.mcp.onToolsChanged(() => {
          this.mcpHttpHub?.notifyToolsChanged();
        });
      } catch (error) {
        // Port contention on the optional Streamable HTTP Hub should not block desktop startup.
        this.mcpHttpHubError = error instanceof Error ? error.message : String(error);
      }
    }
    await this.hubInstance.initialize();
  }

  private buildGatewayDirectHandlers(defaultClientLabel: string) {
    const trace = (
      sourceId: "agent-recall-skills" | "agent-recall-session-search",
      sourceName: string,
      toolName: string,
      body: unknown,
      scope: McpGatewayScopeOptions | undefined,
      execute: () => Promise<unknown>,
    ): Promise<unknown> => this.mcp.traceBuiltinToolCall(
      {
        sourceId,
        sourceName,
        toolName,
        args: body,
        clientLabel: scope?.clientLabel ?? defaultClientLabel,
      },
      execute,
    );
    return {
      listSkills: (body: unknown, scope?: McpGatewayScopeOptions) =>
        trace("agent-recall-skills", "AgentRecall Skills", "list_skills", body, scope, async () => {
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-skills", "list_skills", scope);
          return this.options.gatewayDirect?.listSkills(body) ?? { ok: false, error: "Skill Gateway is unavailable." };
        }),
      getSkill: (body: unknown, scope?: McpGatewayScopeOptions) =>
        trace("agent-recall-skills", "AgentRecall Skills", "get_skill", body, scope, async () => {
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-skills", "get_skill", scope);
          return this.options.gatewayDirect?.getSkill(body) ?? { ok: false, error: "Skill Gateway is unavailable." };
        }),
      searchResources: (body: unknown, scope?: McpGatewayScopeOptions) =>
        trace("agent-recall-skills", "AgentRecall Skills", "search_resources", body, scope, async () => {
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-skills", "list_skills", scope);
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-skills", "search_resources", scope);
          if (!this.options.gatewayDirect) throw new Error("Resource search is unavailable.");
          return this.options.gatewayDirect.searchResources(body);
        }),
      getResource: (body: unknown, scope?: McpGatewayScopeOptions) =>
        trace("agent-recall-skills", "AgentRecall Skills", "get_resource", body, scope, async () => {
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-skills", "get_skill", scope);
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-skills", "get_resource", scope);
          if (!this.options.gatewayDirect) throw new Error("Resource reading is unavailable.");
          return this.options.gatewayDirect.getResource(body);
        }),
      searchSessions: (body: unknown, scope?: McpGatewayScopeOptions) =>
        trace("agent-recall-session-search", "AgentRecall Session Search", "search_sessions", body, scope, async () => {
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-session-search", "search_sessions", scope);
          return this.options.gatewayDirect?.searchSessions(body) ?? { ok: false, error: "Session Gateway is unavailable." };
        }),
      getSession: (body: unknown, scope?: McpGatewayScopeOptions) =>
        trace("agent-recall-session-search", "AgentRecall Session Search", "get_session", body, scope, async () => {
          await this.mcp.assertGatewayDirectToolEnabled("agent-recall-session-search", "get_session", scope);
          return this.options.gatewayDirect?.getSession(body) ?? { ok: false, error: "Session Gateway is unavailable." };
        }),
    };
  }

  private mcpHubStatus(): McpHttpHubStatus | undefined {
    if (this.mcpHttpHub) return this.mcpHttpHub.getStatus();
    if (!this.options.mcpHub) return undefined;
    const port = this.options.mcpHub.port ?? DEFAULT_MCP_HUB_PORT;
    return {
      running: false,
      url: `http://127.0.0.1:${port}/mcp`,
      port,
      activeSessions: 0,
      ...(this.mcpHttpHubError ? { error: this.mcpHttpHubError } : {}),
    };
  }

  async requireReady(): Promise<void> {
    await this.initialize();
    if (this.shutdownRequested) throw new Error("AgentRecall automation has stopped.");
    if (this.healthState.state === "error") {
      throw new Error(this.healthState.error ?? "AgentRecall automation failed to initialize.");
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownRequested = true;
    this.shutdownPromise = this.shutdownInternal();
    return this.shutdownPromise;
  }

  private async shutdownInternal(): Promise<void> {
    await this.initializePromise?.catch(() => undefined);
    await this.hubInstance.shutdown();
    this.unsubscribeMcpTools?.();
    this.unsubscribeMcpTools = undefined;
    await this.mcpHttpHub?.stop();
    await this.mcp.close();
    await this.bridge?.stop();
    await this.router?.stop();
    this.registryInstance.close();
    this.healthState = { state: "stopped" };
  }
}

function gatewayRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Gateway arguments must be an object.");
  return value as Record<string, unknown>;
}

function gatewaySearchRequest(value: unknown): McpGatewaySearchRequest {
  const record = gatewayRecord(value);
  const request: McpGatewaySearchRequest = {};
  if (typeof record.query === "string" && record.query.trim()) request.query = record.query.trim().slice(0, 200);
  if (typeof record.sourceId === "string" && record.sourceId.trim()) request.sourceId = record.sourceId.trim();
  if (typeof record.limit === "number" && Number.isFinite(record.limit)) request.limit = record.limit;
  if (typeof record.cursor === "string" && record.cursor.trim()) request.cursor = record.cursor.trim();
  return request;
}

function gatewayGetRequest(value: unknown): McpGatewayGetRequest {
  const record = gatewayRecord(value);
  if (typeof record.toolRef !== "string" || !record.toolRef.trim()) throw new Error("toolRef is required.");
  return { toolRef: record.toolRef.trim() };
}

function gatewayCallRequest(value: unknown): McpGatewayCallRequest {
  const record = gatewayRecord(value);
  const request: McpGatewayCallRequest = gatewayGetRequest(record);
  if (record.arguments !== undefined) request.arguments = gatewayRecord(record.arguments);
  return request;
}
