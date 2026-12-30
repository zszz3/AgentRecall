import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { findAgentMcpServers, readAgentMcpConnection, type AgentMcpCatalog, type AgentMcpConnection, type AgentMcpInput, type AgentMcpRef } from "../../core/agent-mcp-servers";
import { setAgentMcpEnabled } from "../../core/agent-mcp-switch";
import { summarizeMcpCalls, type McpCallRecord, type McpServerUsage } from "../../core/mcp-usage";
import type { AgentMcpTool, AgentMcpTools } from "../../shared/ipc/agent-mcp";

export interface AgentMcpCatalogDependencies {
  home: string;
  env: Record<string, string | undefined>;
  /** Folders of local projects that have Sessions. */
  localProjects(): Promise<string[]>;
  /** Opens the file in its default app; resolves to an error message, empty on success. */
  openPath(file: string): Promise<string>;
  revealPath(file: string): void;
}

export interface AgentMcpServiceDependencies extends AgentMcpCatalogDependencies {
  listCalls(since: number, servers: readonly string[]): Promise<McpCallRecord[]>;
  /** Remembers what each server can do, so that it is started only once. */
  toolCacheFile: string;
  readTools(connection: AgentMcpConnection): Promise<AgentMcpTool[]>;
}

/**
 * Lists the MCP servers configured in the agents on this machine, asks them what they can do and
 * turns them on or off. The renderer names a server by where it is declared; anything that is not
 * declared there is refused, and only listed configuration files can be opened.
 */
export class AgentMcpCatalogService {
  private listed = new Set<string>();
  private readonly asking = new Map<string, Promise<AgentMcpTools>>();
  private cacheWrite: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: AgentMcpServiceDependencies) {}

  async list(): Promise<AgentMcpCatalog> {
    const catalog = await findAgentMcpServers(await this.input());
    this.listed = new Set([
      ...catalog.servers.flatMap((server) => server.locations.map((location) => location.file)),
      ...catalog.problems.map((problem) => problem.file),
    ]);
    return catalog;
  }

  /** What the servers were used for in the last `days` days, from the indexed Sessions. */
  async usage(days: number): Promise<McpServerUsage[]> {
    const { servers } = await this.list();
    return summarizeMcpCalls(await this.dependencies.listCalls(Date.now() - days * 86_400_000, servers.map(({ name }) => name)));
  }

  /**
   * What a server can do. The answer is remembered. A server that was never asked is started only
   * when its agent starts it in every session anyway: one that is off, or that comes with a project
   * folder and may be someone else's code, waits for `ask`. `ask` also replaces a remembered answer.
   */
  async tools(ref: AgentMcpRef, ask: boolean): Promise<AgentMcpTools | null> {
    const found = await readAgentMcpConnection(await this.input(), ref);
    if (!found) throw this.goneError(ref);
    const key = createHash("sha256").update(found.key).digest("hex");
    const known = (await this.readCache())[key];
    if (!ask && (known || found.location.disabled || found.location.scope === "project")) return known ?? null;
    let request = this.asking.get(key);
    if (!request) {
      request = this.ask(key, found.connection).finally(() => this.asking.delete(key));
      this.asking.set(key, request);
    }
    return request;
  }

  async setEnabled(ref: AgentMcpRef, enabled: boolean): Promise<AgentMcpCatalog> {
    await setAgentMcpEnabled(await this.input(), ref, enabled);
    return this.list();
  }

  async open(file: string): Promise<void> {
    await this.ensureListed(file);
    const error = await this.dependencies.openPath(file);
    if (error) throw new Error(`Could not open ${path.basename(file)}: ${error}`);
  }

  async reveal(file: string): Promise<void> {
    await this.ensureListed(file);
    this.dependencies.revealPath(file);
  }

  private async input(): Promise<AgentMcpInput> {
    const { home, env, localProjects } = this.dependencies;
    return { home, env, projects: await localProjects() };
  }

  private goneError(ref: AgentMcpRef): Error {
    return new Error(`${ref.name} is not in ${path.basename(ref.file)} any more. Refresh the list and try again.`);
  }

  private async ask(key: string, connection: AgentMcpConnection): Promise<AgentMcpTools> {
    const answer = { tools: await this.dependencies.readTools(connection), readAt: Date.now() };
    const write = this.cacheWrite.then(async () => {
      const { toolCacheFile } = this.dependencies;
      const temporary = `${toolCacheFile}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, JSON.stringify({ ...await this.readCache(), [key]: answer }));
      await fs.rename(temporary, toolCacheFile);
    });
    // One failed write must not stop the later ones.
    this.cacheWrite = write.catch(() => undefined);
    await write;
    return answer;
  }

  private async readCache(): Promise<Record<string, AgentMcpTools>> {
    try {
      return JSON.parse(await fs.readFile(this.dependencies.toolCacheFile, "utf8")) as Record<string, AgentMcpTools>;
    } catch {
      // Missing before the first answer; a broken file only means that the servers are asked again.
      return {};
    }
  }

  /** The page may ask long after it listed the servers, so look once more before refusing. */
  private async ensureListed(file: string): Promise<void> {
    if (this.listed.has(file)) return;
    await this.list();
    if (!this.listed.has(file)) throw new Error(`${path.basename(file)} is not one of the MCP configuration files any more. Refresh the list and try again.`);
  }
}
