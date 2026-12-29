import { expect, it } from "vitest";
import type { ManagedSkill } from "../../../../core/managed-skill-library";
import type { InstalledSkill, SkillCopy } from "../../../../core/skill-manager";
import type { SkillTrigger } from "../../../../core/session-store";
import { agentsWithSkill, buildSkillEntries, groupSkillsByProject, skillInstallChoices } from "./skill-entries";

function skill(name: string, source: InstalledSkill["source"], rootPath: string): InstalledSkill {
  const directoryPath = `${rootPath}${rootPath.includes("\\") ? "\\" : "/"}${name}`;
  return { id: `${source}:${name}`, name, description: "", agent: "codex", source, path: `${directoryPath}/SKILL.md`, directoryPath, rootPath, markdown: "", mtimeMs: 1 };
}
const copy = (source: SkillCopy["source"], path = `/${source}/x`): SkillCopy => ({ name: "x", folder: "x", source, path });
const trigger = (name: string): SkillTrigger => ({
  skill: name, source: "codex-cli", occurredAt: 1, sessionKey: "s", sessionTitle: "S", projectPath: "/p", turnId: "t", turnIndex: 0, spanId: "a", prompt: null,
});

it("merges the library copy, agent copies and uses of a Skill whichever of its names they go by", () => {
  const library = { ...skill("Lark Doc", "agent-recall-v2", "/library"), managedId: "lark-doc" } as ManagedSkill;
  const entries = buildSkillEntries({
    library: [library],
    local: [skill("lark_doc", "codex-user", "/home/.codex/skills"), skill("alpha", "claude-user", "/home/.claude/skills"), skill("lark-doc", "claude-project", "/work/app/.claude/skills")],
    copies: [{ name: "lark-doc", folder: "lark-doc", source: "claude-user", path: "/home/.claude/skills/lark-doc" }, copy("zcode-user")],
    cloud: [], triggers: [trigger("lark-doc"), trigger("LARK-DOC"), trigger("removed-skill")],
  });

  expect(entries.map(({ name, triggers, copies, projects }) => [name, triggers.length, copies.length, projects.length])).toEqual([["Lark Doc", 2, 1, 1], ["alpha", 0, 0, 0]]);
  expect(entries[0]!.home).toEqual({ kind: "library", skill: library });
});

it("names projects by the shortest path that tells them apart, on every platform", () => {
  const entries = buildSkillEntries({ library: [], copies: [], cloud: [], triggers: [], local: [
    skill("root", "codex-project", "C:\\.codex\\skills"),
    skill("c-web", "claude-project", "C:\\work\\web\\.claude\\skills"),
    skill("d-web", "claude-project", "D:\\work\\web\\.claude\\skills"),
    skill("unc", "claude-project", "\\\\server\\share\\team\\portal\\.claude\\skills"),
    skill("a", "codex-project", "/home/me/app/.agents/skills"),
    skill("b", "claude-project", "/home/me/app/.claude/skills"),
  ] });

  expect(groupSkillsByProject(entries).map(({ name, path, entries: items }) => [name, path, items.map((item) => item.name)])).toEqual([
    ["app", "/home/me/app", ["a", "b"]],
    ["C:", "C:\\", ["root"]],
    ["C:/work/web", "C:\\work\\web", ["c-web"]],
    ["D:/work/web", "D:\\work\\web", ["d-web"]],
    ["portal", "\\\\server\\share\\team\\portal", ["unc"]],
  ]);
});

it("tells which agents take a copy and offers only folders that would not give an agent a second one", () => {
  const agents = ["codex", "claude", "antigravity", "deepseek", "pi-desktop"] as const;
  const shared = copy("codex-shared");
  expect(agentsWithSkill([shared], agents)).toEqual([
    { agent: "codex", copy: shared }, { agent: "antigravity", copy: shared }, { agent: "deepseek", copy: shared }, { agent: "pi-desktop", copy: shared },
  ]);
  expect(skillInstallChoices([shared], agents)).toEqual([{ target: "claude", agents: ["claude"] }]);

  const file = copy("codex-shared", "/home/.agents/skills/x.md");
  expect(agentsWithSkill([file], agents).map(({ agent }) => agent)).toEqual(["deepseek", "pi-desktop"]);
  expect(skillInstallChoices([file], agents).map(({ target }) => target)).toEqual(["codex", "claude", "antigravity"]);
  expect(skillInstallChoices([], agents)[0]).toEqual({ target: "codex-shared", agents: ["codex", "antigravity", "deepseek", "pi-desktop"] });
});
