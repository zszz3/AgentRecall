import type {
  McpHttpHubStatus,
  McpSecretDeleteRequest,
  McpSecretSetRequest,
  McpServerDefinition,
} from "../../automation/contracts";
import type { ManagedMcp } from "../../automation/engine/main/mcp-builtin-server";
import {
  discoverMcpTools,
  findMissingHostEnvVars,
  invokeMcpTool,
  McpConnectionPool,
  type McpClientConnectOptions,
} from "../../automation/engine/main/mcp-client";
import type { McpRegistryRepository } from "../../core/storage/repositories";
import type {
  McpExternalClientConnections,
  McpExternalClientUpdate,
  McpGatewayCallRequest,
  McpGatewayGetRequest,
  McpGatewaySearchRequest,
  McpGatewaySearchResult,
  McpGatewayToolDetail,
  McpServerDefinition as SharedMcpServerDefinition,
  McpToolDefinition,
} from "../../automation/engine/shared/mcp/types";
import type { McpCredentialService } from "./mcp-credential-service";
import type { McpOAuthService } from "./mcp-oauth-service";

export interface McpDirectHubTool {
  exposedName: string;
  sourceId: string;
  sourceName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly?: boolean;
}

export interface McpGatewayScopeOptions {
  allowedServerIds?: readonly string[];
  /** Calling client label recorded in MCP call logs (e.g. "claude", "cursor", "http-hub", "stdio-gateway"). */
}


interface McpAutomationModuleDependencies {
  registry: Pick<McpRegistryRepository, "list" | "upsert" | "recordTest" | "delete">;
  builtins?: ManagedMcp[];
  discoverTools?: typeof discoverMcpTools;
  invokeTool?: typeof invokeMcpTool;
  pool?: McpConnectionPool;
  credentials?: McpCredentialService;
  oauth?: McpOAuthService;
  hubStatus?: () => McpHttpHubStatus | undefined;
  clients?: {
    snapshot(): McpExternalClientConnections;
    setEnabled(request: McpExternalClientUpdate): McpExternalClientConnections;
  };
}

export class McpAutomationModule {
  private readonly discoverTools: typeof discoverMcpTools;
  private readonly invokeToolOverride?: typeof invokeMcpTool;
  private readonly pool: McpConnectionPool;
  private readonly toolsChangedListeners = new Set<() => void>();

  constructor(private readonly dependencies: McpAutomationModuleDependencies) {
    this.discoverTools = dependencies.discoverTools ?? discoverMcpTools;
    this.invokeToolOverride = dependencies.invokeTool;
    this.pool = dependencies.pool ?? new McpConnectionPool();
  }

  onToolsChanged(listener: () => void): () => void {
    this.toolsChangedListeners.add(listener);
    return () => this.toolsChangedListeners.delete(listener);
  }

  list(): Promise<McpServerDefinition[]> {
    return this.listWithBuiltin();
  }

  private async listRawServers(): Promise<SharedMcpServerDefinition[]> {
    const servers = await this.dependencies.registry.list();
    const builtins = await Promise.all(
      (this.dependencies.builtins ?? []).map((builtin) => builtin.resolve()),
    );
    return [...builtins, ...servers.filter((server) => !builtins.some((builtin) => builtin.id === server.id))];
  }

  private async listWithBuiltin(): Promise<McpServerDefinition[]> {
    const merged = await this.listRawServers();
    return merged.map((server) => this.withRuntimeState(server));
  }

  private withRuntimeState(server: McpServerDefinition): McpServerDefinition {
    if (!server) return server;
    const runtimeState = this.pool.getRuntimeState(server.id);
    const secretSummary = this.buildSecretSummary(server);
    if (runtimeState.state === "idle" && !secretSummary) return server;
    return {
      ...server,
      ...(runtimeState.state !== "idle" ? { runtimeState } : {}),
      ...(secretSummary ? { secretSummary } : {}),
    };
  }

  private buildSecretSummary(server: McpServerDefinition) {
    if (server.managed) return undefined;
    const stored = this.dependencies.credentials?.listSecretKeys(server.id);
    const oauth = this.dependencies.credentials?.getOAuthStatus(server.id) ?? { status: "none" as const };
    const missingHostEnvVars = findMissingHostEnvVars(server, stored);
    if (!stored && missingHostEnvVars.length === 0 && oauth.status === "none") return undefined;
    return {
      envKeys: stored?.envKeys ?? [],
      headerKeys: stored?.headerKeys ?? [],
      ...(missingHostEnvVars.length > 0 ? { missingHostEnvVars } : {}),
      oauth,
    };
  }

  private buildConnectOptions(
    server: SharedMcpServerDefinition,
    builtin?: ManagedMcp,
  ): Record<string, string> | McpClientConnectOptions | undefined {
    const literalEnv = builtin?.testEnv();
    if (literalEnv) return literalEnv;
    const storedSecrets = this.dependencies.credentials?.resolveSecrets(server.id);
    const hasStored = Boolean(
      storedSecrets
      && (Object.keys(storedSecrets.env).length > 0 || Object.keys(storedSecrets.headers).length > 0),
    );
    const oauthStatus = server.transport === "http"
      ? this.dependencies.credentials?.getOAuthStatus(server.id)
      : undefined;
    const authProvider = server.transport === "http" && oauthStatus?.status === "authorized" && this.dependencies.oauth
      ? this.dependencies.oauth.createRuntimeProvider(server.id)
      : undefined;
    if (!hasStored && !authProvider) return undefined;
    return {
      ...(hasStored ? { storedSecrets } : {}),
      ...(authProvider ? { authProvider, authRevision: String(oauthStatus?.updatedAt ?? 1) } : {}),
    };
  }

  private matchingBuiltin(serverId: string): ManagedMcp | undefined {
    return this.dependencies.builtins?.find((builtin) => builtin.isBuiltinId(serverId));
  }

  async save(server: McpServerDefinition): Promise<McpServerDefinition> {
    const builtin = this.matchingBuiltin(server.id);
    if (builtin) {
      const saved = await builtin.saveDraft(server);
      if (!saved.enabled) await this.pool.evict(saved.id);
      this.emitToolsChanged();
      return this.withRuntimeState(saved);
    }
    const existing = (await this.dependencies.registry.list()).find((item) => item.id === server.id);
    const saved = await this.dependencies.registry.upsert(server);
    const connectionChanged = !existing || connectionSignature(existing) !== connectionSignature(saved);
    if (!saved.enabled || connectionChanged) {
      await this.pool.evict(saved.id);
    }
    let result = saved;
    if (connectionChanged) {
      try {
        const connectOptions = this.buildConnectOptions(saved);
        const tools = connectOptions
          ? await this.discoverTools(saved, connectOptions)
          : await this.discoverTools(saved);
        result = await this.dependencies.registry.recordTest(saved, tools);
      } catch (error) {
        result = await this.dependencies.registry.recordTest(
          saved,
          existing?.tools ?? saved.tools,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    this.emitToolsChanged();
    return this.withRuntimeState(result);
  }

  async test(server: McpServerDefinition): Promise<McpServerDefinition> {
    const builtin = this.matchingBuiltin(server.id);
    // Test against the fixed launch config for a built-in server, never
    // against client-supplied connection fields.
    const target = builtin ? await builtin.resolve() : server;
    const connectOptions = this.buildConnectOptions(target, builtin);
    const record = builtin
      ? (tools: McpToolDefinition[], error?: string) => builtin.recordTest(server, tools, error)
      : (tools: McpToolDefinition[], error?: string) => this.dependencies.registry.recordTest(target, tools, error);
    try {
      const tested = await record(await this.discoverTools(target, connectOptions));
      this.emitToolsChanged();
      return this.withRuntimeState(tested);
    } catch (error) {
      await this.pool.evict(target.id);
      const tested = await record(target.tools, error instanceof Error ? error.message : String(error));
      this.emitToolsChanged();
      return this.withRuntimeState(tested);
    }
  }

  async restart(serverId: string): Promise<McpServerDefinition> {
    await this.pool.evict(serverId);
    const server = (await this.listWithBuiltin()).find((item) => item.id === serverId);
    if (!server) {
      throw new Error(`MCP server was not found: ${serverId}`);
    }
    return this.test(server);
  }

  async setSecret(request: McpSecretSetRequest): Promise<McpServerDefinition> {
    if (!this.dependencies.credentials) {
      throw new Error("MCP encrypted secret storage is unavailable.");
    }
    if (this.matchingBuiltin(request.serverId)) {
      throw new Error("Built-in MCP servers do not accept custom secrets.");
    }
    const existing = (await this.dependencies.registry.list()).find((item) => item.id === request.serverId);
    if (!existing) throw new Error(`MCP server was not found: ${request.serverId}`);
    this.dependencies.credentials.setSecret(request.serverId, request.kind, request.key, request.value);
    await this.pool.evict(request.serverId);
    this.emitToolsChanged();
    return this.withRuntimeState(existing);
  }

  async deleteSecret(request: McpSecretDeleteRequest): Promise<McpServerDefinition> {
    if (!this.dependencies.credentials) {
      throw new Error("MCP encrypted secret storage is unavailable.");
    }
    const existing = (await this.dependencies.registry.list()).find((item) => item.id === request.serverId);
    if (!existing) throw new Error(`MCP server was not found: ${request.serverId}`);
    this.dependencies.credentials.deleteSecret(request.serverId, request.kind, request.key);
    await this.pool.evict(request.serverId);
    this.emitToolsChanged();
    return this.withRuntimeState(existing);
  }

  async authorizeOAuth(serverId: string): Promise<McpServerDefinition> {
    if (!this.dependencies.oauth) {
      throw new Error("MCP OAuth authorization is unavailable.");
    }
    const existing = (await this.dependencies.registry.list()).find((item) => item.id === serverId);
    if (!existing) throw new Error(`MCP server was not found: ${serverId}`);
    if (existing.transport !== "http" || !existing.url?.trim()) {
      throw new Error("OAuth authorization is only supported for HTTP MCP servers with a configured URL.");
    }
    await this.dependencies.oauth.authorizeServer(serverId, existing.url);
    await this.pool.evict(serverId);
    return this.test(existing);
  }

  async revokeOAuth(serverId: string): Promise<McpServerDefinition> {
    if (!this.dependencies.oauth) {
      throw new Error("MCP OAuth authorization is unavailable.");
    }
    const existing = (await this.dependencies.registry.list()).find((item) => item.id === serverId);
    if (!existing) throw new Error(`MCP server was not found: ${serverId}`);
    this.dependencies.oauth.revokeServer(serverId);
    await this.pool.evict(serverId);
    this.emitToolsChanged();
    return this.withRuntimeState(existing);
  }

  async delete(serverId: string): Promise<boolean> {
    if (this.matchingBuiltin(serverId)) {
      throw new Error("The built-in MCP server cannot be deleted. Disable it instead.");
    }
    await this.pool.evict(serverId);
    this.dependencies.oauth?.revokeServer(serverId);
    this.dependencies.credentials?.deleteAllForServer(serverId);
    const deleted = await this.dependencies.registry.delete(serverId);
    if (!deleted) return false;

    this.emitToolsChanged();
    return true;
  }

  async close(): Promise<void> {
    this.toolsChangedListeners.clear();
    this.dependencies.oauth?.shutdown();
    await this.pool.closeAll();
  }

  clientConnections(): McpExternalClientConnections {
    const base = this.dependencies.clients?.snapshot() ?? { clients: [] };
    const hub = this.dependencies.hubStatus?.();
    return hub ? { ...base, hub } : base;
  }

  setClientConnection(request: McpExternalClientUpdate): McpExternalClientConnections {
    if (!this.dependencies.clients) throw new Error("MCP client connection management is unavailable.");
    const next = this.dependencies.clients.setEnabled(request);
    if (request.allowedServerIds !== undefined) {
      this.emitToolsChanged();
    }
    const hub = this.dependencies.hubStatus?.();
    return hub ? { ...next, hub } : next;
  }

  async searchGatewayTools(
    request: McpGatewaySearchRequest,
    scope?: McpGatewayScopeOptions,
  ): Promise<McpGatewaySearchResult> {
    const entries = await this.gatewayEntries(scope);
    const scoped = request.sourceId
      ? entries.filter((entry) => entry.server.id === request.sourceId)
      : entries;
    const query = request.query?.trim();
    const filtered = query ? rankGatewayToolsByQuery(scoped, query) : scoped;
    const offset = parseCursor(request.cursor);
    const limit = Math.max(1, Math.min(50, Math.floor(request.limit ?? 20)));
    const page = filtered.slice(offset, offset + limit);
    return {
      items: page.map(({ server, tool }) => ({
        toolRef: toolRefFor(server.id, tool.name),
        sourceId: server.id,
        sourceName: server.name,
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
      })),
      ...(offset + page.length < filtered.length ? { nextCursor: String(offset + page.length) } : {}),
    };
  }

  async getGatewayTool(
    request: McpGatewayGetRequest,
    scope?: McpGatewayScopeOptions,
  ): Promise<McpGatewayToolDetail> {
    const entry = (await this.gatewayEntries(scope)).find(
      ({ server, tool }) => toolRefFor(server.id, tool.name) === request.toolRef,
    );
    if (!entry) throw new Error(`MCP tool is unavailable or disabled: ${request.toolRef}`);
    return {
      toolRef: request.toolRef,
      sourceId: entry.server.id,
      sourceName: entry.server.name,
      name: entry.tool.name,
      ...(entry.tool.description ? { description: entry.tool.description } : {}),
      inputSchema: entry.tool.inputSchema,
    };
  }

  async callGatewayTool(
    request: McpGatewayCallRequest,
    scope?: McpGatewayScopeOptions,
  ): Promise<unknown> {
    const entry = (await this.gatewayEntries(scope)).find(
      ({ server, tool }) => toolRefFor(server.id, tool.name) === request.toolRef,
    );
    if (!entry) throw new Error(`MCP tool is unavailable or disabled: ${request.toolRef}`);
    return this.invokeServerTool(entry.server, entry.tool.name, request.arguments ?? {});
  }

  async listDirectHubTools(scope?: McpGatewayScopeOptions): Promise<McpDirectHubTool[]> {
    const directEntries = await this.directHubEntries(scope);
    return directEntries.map(toDirectHubTool);
  }

  async listHubToolCatalog(scope?: McpGatewayScopeOptions): Promise<{
    enabledBuiltins: Set<string>;
    directTools: McpDirectHubTool[];
  }> {
    const servers = await this.listRawServers();
    const allowed = scope?.allowedServerIds ? new Set(scope.allowedServerIds) : null;
    const enabledBuiltins = new Set<string>();
    const checkBuiltin = (sourceId: string, toolNames: readonly string[]): boolean => {
      if (allowed && !allowed.has(sourceId)) return false;
      const source = servers.find((server) => server.id === sourceId);
      if (!source?.enabled) return false;
      return toolNames.every((toolName) => !source.disabledTools?.includes(toolName));
    };
    if (checkBuiltin("agent-recall-session-search", ["search_sessions"])) enabledBuiltins.add("search_sessions");
    if (checkBuiltin("agent-recall-session-search", ["get_session"])) enabledBuiltins.add("get_session");
    if (checkBuiltin("agent-recall-skills", ["list_skills"])) enabledBuiltins.add("list_skills");
    if (checkBuiltin("agent-recall-skills", ["get_skill"])) enabledBuiltins.add("get_skill");
    if (checkBuiltin("agent-recall-skills", ["list_skills", "search_resources"])) enabledBuiltins.add("search_resources");
    if (checkBuiltin("agent-recall-skills", ["get_skill", "get_resource"])) enabledBuiltins.add("get_resource");

    const directTools = this.computeDirectHubEntries(servers, scope).map(toDirectHubTool);
    return { enabledBuiltins, directTools };
  }

  async callDirectHubTool(
    exposedName: string,
    args: Record<string, unknown>,
    scope?: McpGatewayScopeOptions,
  ): Promise<unknown> {
    const match = (await this.directHubEntries(scope)).find((entry) => entry.exposedName === exposedName);
    if (!match) throw new Error(`MCP direct tool is unavailable or disabled: ${exposedName}`);
    return this.invokeServerTool(match.server, match.tool.name, args);
  }

  async assertGatewayDirectToolEnabled(
    sourceId: string,
    toolName: string,
    scope?: McpGatewayScopeOptions,
  ): Promise<void> {
    if (scope?.allowedServerIds && !scope.allowedServerIds.includes(sourceId)) {
      throw new Error(`MCP tool is unavailable or disabled: ${toolRefFor(sourceId, toolName)}`);
    }
    const source = (await this.listRawServers()).find((server) => server.id === sourceId);
    if (!source?.enabled || source.disabledTools?.includes(toolName)) {
      throw new Error(`MCP tool is unavailable or disabled: ${toolRefFor(sourceId, toolName)}`);
    }
  }

  async isGatewayDirectToolEnabled(
    sourceId: string,
    toolName: string,
    scope?: McpGatewayScopeOptions,
  ): Promise<boolean> {
    try {
      if (sourceId === "agent-recall-skills" && toolName === "search_resources") {
        await this.assertGatewayDirectToolEnabled(sourceId, "list_skills", scope);
      } else if (sourceId === "agent-recall-skills" && toolName === "get_resource") {
        await this.assertGatewayDirectToolEnabled(sourceId, "get_skill", scope);
      }
      await this.assertGatewayDirectToolEnabled(sourceId, toolName, scope);
      return true;
    } catch {
      return false;
    }
  }

  private invokeServerTool(server: SharedMcpServerDefinition, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const connectOptions = this.buildConnectOptions(server, this.matchingBuiltin(server.id));
    return this.invokeToolOverride
      ? this.invokeToolOverride(server, toolName, args, connectOptions)
      : this.pool.invokeTool(server, toolName, args, connectOptions);
  }

  private emitToolsChanged(): void {
    for (const listener of this.toolsChangedListeners) {
      try {
        listener();
      } catch {
        // Notification listeners are best-effort; registry updates still succeed.
      }
    }
  }

  private async gatewayEntries(
    scope?: McpGatewayScopeOptions,
  ): Promise<Array<{ server: SharedMcpServerDefinition; tool: McpToolDefinition }>> {
    const allowed = scope?.allowedServerIds ? new Set(scope.allowedServerIds) : null;
    const servers = await this.listRawServers();
    return servers.flatMap((server) => {
      if (!server.enabled) return [];
      if (allowed && !allowed.has(server.id)) return [];
      if (server.exposureMode === "direct") return [];
      const disabled = new Set(server.disabledTools ?? []);
      return server.tools
        .filter((tool) => !disabled.has(tool.name) && !isDirectGatewayTool(server.id, tool.name))
        .map((tool) => ({ server, tool }));
    });
  }

  private async directHubEntries(
    scope?: McpGatewayScopeOptions,
  ): Promise<Array<{ exposedName: string; server: SharedMcpServerDefinition; tool: McpToolDefinition }>> {
    return this.computeDirectHubEntries(await this.listRawServers(), scope);
  }

  private computeDirectHubEntries(
    servers: SharedMcpServerDefinition[],
    scope?: McpGatewayScopeOptions,
  ): Array<{ exposedName: string; server: SharedMcpServerDefinition; tool: McpToolDefinition }> {
    const allowed = scope?.allowedServerIds ? new Set(scope.allowedServerIds) : null;
    const usedSlugs = new Set<string>();
    const results: Array<{ exposedName: string; server: SharedMcpServerDefinition; tool: McpToolDefinition }> = [];

    // Assign slugs across all enabled direct servers before applying per-client filtering so tool
    // names remain stable for a server regardless of which subset a client allows.
    for (const server of servers) {
      if (!server.enabled || server.managed || server.exposureMode !== "direct") continue;
      const slug = uniqueServerSlug(server, usedSlugs);
      if (allowed && !allowed.has(server.id)) continue;
      const disabled = new Set(server.disabledTools ?? []);
      const usedToolNames = new Set<string>();
      for (const tool of server.tools) {
        if (disabled.has(tool.name)) continue;
        const safeTool = uniqueToolIdentifier(tool.name, usedToolNames);
        results.push({
          exposedName: `${slug}__${safeTool}`,
          server,
          tool,
        });
      }
    }
    return results;
  }
}

function toDirectHubTool(entry: {
  exposedName: string;
  server: SharedMcpServerDefinition;
  tool: McpToolDefinition;
}): McpDirectHubTool {
  return {
    exposedName: entry.exposedName,
    sourceId: entry.server.id,
    sourceName: entry.server.name,
    toolName: entry.tool.name,
    description: entry.tool.description ? `[${entry.server.name}] ${entry.tool.description}` : `[${entry.server.name}] ${entry.tool.name}`,
    inputSchema: entry.tool.inputSchema,
    ...(entry.tool.readOnly ? { readOnly: true } : {}),
  };
}

function uniqueToolIdentifier(name: string, used: Set<string>): string {
  const base = sanitizeIdentifier(name, "tool");
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function sanitizeIdentifier(value: string, fallback: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return normalized || fallback;
}

function uniqueServerSlug(server: SharedMcpServerDefinition, used: Set<string>): string {
  const base = sanitizeIdentifier(server.name || server.id, sanitizeIdentifier(server.id, "mcp")).slice(0, 32);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function rankGatewayToolsByQuery(
  entries: Array<{ server: SharedMcpServerDefinition; tool: McpToolDefinition }>,
  rawQuery: string,
): Array<{ server: SharedMcpServerDefinition; tool: McpToolDefinition }> {
  const normalizedQuery = rawQuery.toLowerCase();
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return entries;

  const scored: Array<{
    entry: { server: SharedMcpServerDefinition; tool: McpToolDefinition };
    score: number;
    index: number;
  }> = [];

  for (const [index, entry] of entries.entries()) {
    const toolName = entry.tool.name.toLowerCase();
    const toolSegments = toolName.split(/[_\-./]+/).filter(Boolean);
    const sourceName = entry.server.name.toLowerCase();
    const sourceId = entry.server.id.toLowerCase();
    const description = (entry.tool.description ?? "").toLowerCase();

    let score = 0;
    let matchedAll = true;
    for (const token of tokens) {
      let tokenScore = 0;
      if (toolName === token) tokenScore = Math.max(tokenScore, 40);
      else if (toolSegments.some((segment) => segment === token)) tokenScore = Math.max(tokenScore, 30);
      else if (toolSegments.some((segment) => segment.startsWith(token))) tokenScore = Math.max(tokenScore, 24);
      else if (toolName.includes(token)) tokenScore = Math.max(tokenScore, 20);

      if (sourceName.includes(token) || sourceId.includes(token)) {
        tokenScore = Math.max(tokenScore, 10);
      }
      if (description.includes(token)) {
        tokenScore = Math.max(tokenScore, 5);
      }

      if (tokenScore === 0) {
        matchedAll = false;
        break;
      }
      score += tokenScore;
    }

    if (!matchedAll) continue;
    if (toolName === normalizedQuery) score += 100;
    else if (toolName.startsWith(normalizedQuery)) score += 60;
    else if (toolName.includes(normalizedQuery)) score += 40;
    scored.push({ entry, score, index });
  }

  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return scored.map((item) => item.entry);
}

function isDirectGatewayTool(serverId: string, toolName: string): boolean {
  return (serverId === "agent-recall-session-search" && (toolName === "search_sessions" || toolName === "get_session"))
    || (serverId === "agent-recall-skills" && (
      toolName === "list_skills"
      || toolName === "get_skill"
      || toolName === "search_resources"
      || toolName === "get_resource"
    ));
}

function toolRefFor(serverId: string, toolName: string): string {
  return `${encodeURIComponent(serverId)}/${encodeURIComponent(toolName)}`;
}

function parseCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const value = Number(cursor);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("MCP tool cursor is invalid.");
  return value;
}

function connectionSignature(server: McpServerDefinition): string {
  return JSON.stringify({
    transport: server.transport,
    command: server.command ?? "",
    args: server.args,
    url: server.url ?? "",
    env: sortedRecord(server.env),
    headers: sortedRecord(server.headers ?? {}),
  });
}

function sortedRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)));
}
