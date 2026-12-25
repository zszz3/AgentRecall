import { z } from "zod";
import { TeamAssetService, type WorkspaceService } from "@agentrecall/workspace-core";
import { ManagedSkillLibrary } from "../../core/managed-skill-library";
import { getMcpSkill, listMcpSkills, type McpSkillLibraryOptions } from "../../mcp/skill-entry";

const scope = { scope: z.enum(["local", "team"]).default("local"), teamId: z.string().min(1).max(64).optional() };
const resourceType = z.enum(["skill", "document", "instruction"]);
const resourceSearch = z.object({ ...scope, query: z.string().trim().min(1).max(1000), type: resourceType.optional(),
  limit: z.number().int().min(1).max(50).default(20), offset: z.number().int().min(0).max(200000).default(0) }).strict();
const resourceRead = z.object({ ...scope, id: z.string().min(1).max(512), type: resourceType, offset: z.number().int().min(0).max(2000000).default(0),
  maxChars: z.number().int().min(1).max(32000).default(8000) }).strict();
const skillRead = z.object({ managedId: z.string({ error: "managedId is required." }).trim().min(1, "managedId is required.") });
type Resource = { id: string; type: z.infer<typeof resourceType>; title: string; description: string; content: string };

/** A request the caller can correct. The message is safe to return to external clients. */
export class ResourceRequestError extends Error {}

export function bounded<T>(value: T): T {
  if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) throw new ResourceRequestError("结果超过 1 MiB，请缩小读取范围。");
  return value;
}

export async function requireTeam(workspace: WorkspaceService, teamId?: string) {
  if (!teamId) throw new ResourceRequestError("团队搜索需要 teamId；使用 agentrecall team list 查看团队。");
  const { team } = await workspace.teamContext(teamId);
  return { teamId: team.id, repository: team.repository };
}

/** Reads managed Skills and team working copies from local files, with or without a desktop. */
export class ResourceSearchService {
  constructor(private readonly deps: { workspace: WorkspaceService; skills: McpSkillLibraryOptions & { homeDir: string } }) {}

  listSkills() {
    return listMcpSkills(this.deps.skills);
  }

  getSkill(input: unknown) {
    const { managedId } = skillRead.parse(input);
    const skill = getMcpSkill(managedId, this.deps.skills);
    if (!skill) throw new ResourceRequestError(`Skill was not found: ${managedId}`);
    return skill;
  }

  private async resources(args: { scope: "local" | "team"; teamId?: string; type?: Resource["type"] }): Promise<Resource[]> {
    if (args.scope === "local") {
      if (args.teamId) throw new ResourceRequestError("本机资源搜索不能指定 teamId。");
      if (args.type && args.type !== "skill") throw new ResourceRequestError("本机资源目前仅包含托管 Skills；文档与共享指令请指定团队范围。");
      return new ManagedSkillLibrary(this.deps.skills).list().skills.map((skill) => ({
        id: skill.managedId, type: "skill", title: skill.name, description: skill.description, content: skill.markdown,
      }));
    }
    const team = await requireTeam(this.deps.workspace, args.teamId);
    return new TeamAssetService(this.deps.workspace, undefined, team).resourceEntries("");
  }

  async searchResources(input: unknown) {
    const args = resourceSearch.parse(input);
    const terms = args.query.toLocaleLowerCase().split(/\s+/u);
    const matches = (await this.resources(args)).filter(item => (!args.type || item.type === args.type)
      && terms.every(term => `${item.title}\n${item.description}\n${item.content}`.toLocaleLowerCase().includes(term)));
    const items = matches.slice(args.offset, args.offset + args.limit).map(item => {
      const start = Math.max(0, item.content.toLocaleLowerCase().indexOf(terms[0]!) - 60);
      return { id: item.id, type: item.type, title: item.title.slice(0, 300), scope: args.scope, teamId: args.teamId,
        description: item.description.slice(0, 400), snippet: item.content.slice(start, start + 400) };
    });
    return bounded({ items, nextOffset: args.offset + items.length < matches.length ? args.offset + items.length : null });
  }

  async getResource(input: unknown) {
    const args = resourceRead.parse(input);
    const item = (await this.resources(args)).find(item => item.type === args.type && item.id === args.id);
    if (!item) throw new ResourceRequestError("资源不存在，请重新搜索。");
    const content = item.content.slice(args.offset, args.offset + args.maxChars);
    return bounded({ id: item.id, type: item.type, title: item.title, scope: args.scope, teamId: args.teamId, content,
      totalChars: item.content.length, nextOffset: args.offset + content.length < item.content.length ? args.offset + content.length : null });
  }
}
