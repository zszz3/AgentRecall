import { z } from "zod";
import type { WorkspaceService } from "@agentrecall/workspace-core";
import { bounded, requireTeam } from "./resource-search-service";
import type { TeamWorkspaceService } from "./team-workspace-service";
import type { TeamRequest } from "../../shared/ipc/team-workspace";
import { parseReadRequest } from "../../core/session-read-request";

const scope = { scope: z.enum(["local", "team"]).default("local"), teamId: z.string().min(1).max(64).optional() };
const query = z.string().trim().min(1).max(1000);
const paging = { limit: z.number().int().min(1).max(50).default(20), offset: z.number().int().min(0).max(200000).default(0) };
const sessionSearch = z.object({ ...scope, query: query.default(""), limit: paging.limit,
  page: z.number().int().min(1).max(4000).default(1), source: z.string().max(100).optional(), project: z.string().max(32768).optional(),
  includeTools: z.boolean().default(false) }).strict();
const sessionRead = z.object({ sessionKey: z.string().min(1).max(4096), offset: paging.offset,
  indexVersion: z.string().min(1).max(128).optional(),
  maxMessages: z.number().int().min(1).max(200).default(40), record: z.number().int().min(0).max(127).default(0),
  turnId: z.string().min(1).max(1024).optional(), turnIndex: z.number().int().min(0).max(200000).optional() }).strict();
const reference = z.tuple([z.string().min(1).max(64), z.string().max(2048), z.number().int().safe().refine(id => id !== 0), z.string().regex(/^[a-f0-9]{64}$/)]);
interface Dependencies {
  workspace: WorkspaceService;
  team: () => TeamWorkspaceService;
  localSearch: (value: unknown) => Promise<unknown>;
  localRead: (value: unknown) => Promise<unknown>;
}

/** Routes Session queries to the local search backend or the team snapshots owned by the desktop. */
export class KnowledgeSearchService {
  constructor(private readonly deps: Dependencies) {}

  private async request(request: TeamRequest) {
    const reply = await this.deps.team().request(-1, request);
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.data;
  }

  async searchSessions(input: unknown): Promise<unknown> {
    const args = sessionSearch.parse(input);
    if (args.scope === "local") {
      if (args.teamId || args.page !== 1 || args.includeTools) throw new Error("本机会话搜索不支持 teamId、page 或 includeTools。");
      return bounded(await this.deps.localSearch({ query: args.query, source: args.source, project: args.project, limit: args.limit }));
    }
    if (input && typeof input === "object" && "limit" in input && args.limit !== 50) throw new Error("团队会话每页固定 50 项，请使用 page 翻页。");
    if (args.source || args.project) throw new Error("团队会话搜索使用 teamId，不支持 source 或 project 筛选。");
    const team = await requireTeam(this.deps.workspace, args.teamId);
    const result = await this.request({ action: "session-list", scope: team, query: args.query, page: args.page, mode: "turns", includeTools: args.includeTools });
    if (result.kind !== "session-list") throw new Error("团队会话搜索返回了错误的结果类型。");
    // Team list pages contain 50 shares. Keep its page boundary to avoid skipping results.
    return bounded({ page: result.value.page, hasMore: result.value.hasMore, pageSize: 50, items: result.value.items.map(item => ({
      sessionKey: `shared:${Buffer.from(JSON.stringify([team.teamId, team.repository, item.id, item.digest])).toString("base64url")}`,
      title: item.title, source: item.source, author: item.author, timestamp: item.createdAt, match: item.match,
    })) });
  }

  async getSession(input: unknown): Promise<unknown> {
    const args = parseReadRequest(sessionRead, input);
    if (!args.sessionKey.startsWith("shared:")) {
      if (args.turnId || args.record) throw new Error("record 和 turnId 仅用于团队会话。");
      return bounded(await this.deps.localRead({ sessionKey: args.sessionKey, offset: args.offset, maxMessages: args.maxMessages,
        ...(args.indexVersion === undefined ? {} : { indexVersion: args.indexVersion }),
        ...(args.turnIndex === undefined ? {} : { turnIndex: args.turnIndex }) }));
    }
    if (args.indexVersion !== undefined) throw new Error("indexVersion 仅适用于本机会话。");
    if (args.turnIndex !== undefined) throw new Error("团队会话请使用 turnId 读取命中的轮次。");
    const [teamId, repository, id, digest] = reference.parse(JSON.parse(Buffer.from(args.sessionKey.slice(7), "base64url").toString("utf8")));
    const team = await requireTeam(this.deps.workspace, teamId);
    if (team.repository !== repository) throw new Error("团队仓库已改变，请重新搜索。");
    const result = await this.request(args.turnId
      ? { action: "session-turn", scope: team, id, digest, record: args.record, turnId: args.turnId }
      : { action: "session-turns", scope: team, id, digest, record: args.record, offset: args.offset });
    if (result.kind !== "session-turn" && result.kind !== "session-turns") throw new Error("团队会话读取返回了错误的结果类型。");
    return bounded(result.value);
  }
}
