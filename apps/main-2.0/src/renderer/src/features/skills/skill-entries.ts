import { AGENT_SKILL_REGISTRY, installTargetForSkillSource, type SkillAgent, type SkillInstallTarget } from "../../../../core/agent-skill-registry";
import type { ManagedSkill } from "../../../../core/managed-skill-library";
import type { InstalledSkill, SkillCopy } from "../../../../core/skill-manager";
import type { RemoteSkillGroup } from "../../../../core/skill-sync";
import type { SkillTrigger } from "../../../../core/session-store";
import { skillSourceLabel } from "../../skill-manager";

export type SkillPlace =
  | { kind: "library"; skill: ManagedSkill }
  | { kind: "agent"; skill: InstalledSkill }
  | { kind: "cloud"; group: RemoteSkillGroup };

export interface SkillProject {
  key: string;
  name: string;
  path: string;
  /** The folder of the agent the project keeps it for, such as `.claude`. */
  folder: string;
  skill: InstalledSkill;
}

/** Everything known about one Skill, however many places it is in. */
export interface SkillEntry {
  key: string;
  name: string;
  description: string;
  /** The copy to show; null when only projects have one. */
  home: SkillPlace | null;
  copies: SkillCopy[];
  projects: SkillProject[];
  triggers: SkillTrigger[];
}

export interface SkillProjectGroup {
  key: string;
  name: string;
  path: string;
  entries: SkillEntry[];
}

const PROJECT_SKILL_DIR_SUFFIXES = [
  ...new Set([
    ".agents/skills",
    ...AGENT_SKILL_REGISTRY.flatMap((entry) => (entry.skillDir ? [entry.skillDir] : [])),
  ]),
].sort((left, right) => right.length - left.length);

function normalizeSkillKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-");
}

function folderBasename(directoryPath: string): string {
  return directoryPath.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function normalizeProjectKey(projectPath: string): string {
  const normalized = projectPath.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  // Preserve case on case-sensitive POSIX filesystems; fold case only on Windows drive/UNC paths.
  return /^[a-zA-Z]:(?:\/|$)|^\/\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function normalizeExtractedProjectPath(rawProjectPath: string, sourcePath: string): string {
  if (/^[a-zA-Z]:$/.test(rawProjectPath)) {
    return `${rawProjectPath}${sourcePath.includes("\\") ? "\\" : "/"}`;
  }
  return rawProjectPath || "/";
}

function projectOfSkill(skill: InstalledSkill): SkillProject | null {
  if (!skill.source.endsWith("-project")) return null;
  const trimmed = skill.rootPath.replace(/[\\/]+$/, "");
  const slashPath = trimmed.replace(/\\/g, "/");
  const lowerSlashPath = slashPath.toLowerCase();

  for (const suffix of PROJECT_SKILL_DIR_SUFFIXES) {
    const normalizedSuffix = `/${suffix.toLowerCase()}`;
    if (lowerSlashPath.endsWith(normalizedSuffix)) {
      const rawProjectPath = trimmed.slice(0, trimmed.length - normalizedSuffix.length);
      const projectPath = normalizeExtractedProjectPath(rawProjectPath, trimmed);
      const agentFolder = suffix.slice(0, -"/skills".length);
      const projectName = projectPath === "/" ? "/" : (projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath);
      return {
        key: normalizeProjectKey(projectPath), name: projectName, path: projectPath, folder: agentFolder, skill,
      };
    }
  }

  const match = trimmed.match(/^(.*)[\\/](\.[^\\/]+)[\\/]skills$/i);
  if (match && match[2]) {
    const projectPath = normalizeExtractedProjectPath(match[1] ?? "", trimmed);
    const agentFolder = match[2];
    const projectName = projectPath === "/" ? "/" : (projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? projectPath);
    return {
      key: normalizeProjectKey(projectPath), name: projectName, path: projectPath, folder: agentFolder, skill,
    };
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const projectName = parts.at(-2) ?? parts.at(-1) ?? trimmed;
  return {
    key: normalizeProjectKey(trimmed), name: projectName, path: trimmed, folder: skillSourceLabel(skill.source), skill,
  };
}

function disambiguateProjectDisplayNames(
  groups: ReadonlyArray<{ key: string; name: string; path: string }>,
): Map<string, string> {
  const depthByKey = new Map<string, number>();
  const segmentsByKey = new Map<string, string[]>();
  for (const group of groups) {
    depthByKey.set(group.key, 1);
    segmentsByKey.set(group.key, group.path.split(/[\\/]/).filter(Boolean));
  }

  const labelFor = (group: { key: string; name: string }): string => {
    const segments = segmentsByKey.get(group.key) ?? [];
    if (segments.length === 0) return group.name;
    const depth = depthByKey.get(group.key) ?? 1;
    return segments.slice(-depth).join("/");
  };

  let changed = true;
  while (changed) {
    changed = false;
    const collisions = new Map<string, Array<{ key: string; name: string }>>();
    for (const group of groups) {
      const label = labelFor(group);
      const list = collisions.get(label) ?? [];
      list.push(group);
      collisions.set(label, list);
    }
    for (const collided of collisions.values()) {
      if (collided.length <= 1) continue;
      for (const group of collided) {
        const segments = segmentsByKey.get(group.key) ?? [];
        const currentDepth = depthByKey.get(group.key) ?? 1;
        if (currentDepth < segments.length) {
          depthByKey.set(group.key, currentDepth + 1);
          changed = true;
        }
      }
    }
  }

  const result = new Map<string, string>();
  for (const group of groups) {
    result.set(group.key, labelFor(group));
  }
  return result;
}

function placePriority(place: SkillPlace): number {
  if (place.kind === "library") return 0;
  if (place.kind === "cloud") return 3;
  return place.skill.source.endsWith("-user") || place.skill.source === "codex-shared" ? 1 : 2;
}

/** Merges the copies and uses of each Skill; a Skill goes by its name, its folder and its library id. */
export function buildSkillEntries({ library, local, copies, cloud, triggers }: {
  library: readonly ManagedSkill[];
  local: readonly InstalledSkill[];
  copies: readonly SkillCopy[];
  cloud: readonly RemoteSkillGroup[];
  triggers: readonly SkillTrigger[];
}): SkillEntry[] {
  const byAlias = new Map<string, SkillEntry>();
  const entries: SkillEntry[] = [];
  const entryFor = (names: string[], description: string): SkillEntry => {
    const aliases = names.map(normalizeSkillKey).filter(Boolean);
    let entry = aliases.map((alias) => byAlias.get(alias)).find(Boolean);
    if (!entry) {
      entry = { key: aliases[0] ?? names[0]!, name: names[0]!, description, home: null, copies: [], projects: [], triggers: [] };
      entries.push(entry);
    }
    if (!entry.description) entry.description = description;
    for (const alias of aliases) if (!byAlias.has(alias)) byAlias.set(alias, entry);
    return entry;
  };
  const place = (names: string[], description: string, next: SkillPlace): void => {
    const entry = entryFor(names, description);
    if (entry.home && placePriority(entry.home) <= placePriority(next)) return;
    Object.assign(entry, { home: next, name: names[0], description: description || entry.description });
  };

  for (const skill of library) place([skill.name, skill.managedId, folderBasename(skill.directoryPath)], skill.description, { kind: "library", skill });
  for (const skill of local) {
    const names = [skill.name, folderBasename(skill.directoryPath)];
    const project = projectOfSkill(skill);
    if (!project) place(names, skill.description, { kind: "agent", skill });
    else {
      const { projects } = entryFor(names, skill.description);
      if (!projects.some((item) => item.skill.path === skill.path)) projects.push(project);
    }
  }
  for (const group of cloud) place([group.name], group.description, { kind: "cloud", group });
  for (const copy of copies) entryFor([copy.name, copy.folder], "").copies.push(copy);
  for (const trigger of triggers) byAlias.get(normalizeSkillKey(trigger.skill))?.triggers.push(trigger);
  return entries
    .filter((entry) => entry.home || entry.projects.length > 0)
    .sort((left, right) => right.triggers.length - left.triggers.length || left.name.localeCompare(right.name));
}

export function groupSkillsByProject(entries: readonly SkillEntry[]): SkillProjectGroup[] {
  const groups = new Map<string, SkillProjectGroup>();
  for (const entry of entries) {
    for (const { key, name, path } of entry.projects) {
      const group = groups.get(key) ?? { key, name, path, entries: [] };
      if (!group.entries.includes(entry)) group.entries.push(entry);
      groups.set(key, group);
    }
  }
  const names = disambiguateProjectDisplayNames([...groups.values()]);
  return [...groups.values()]
    .map((group) => ({ ...group, name: names.get(group.key) ?? group.name }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export interface SkillAgentCopy { agent: SkillAgent; copy: SkillCopy }

/** Agents on this machine that have the Skill, each with the copy it takes. */
export function agentsWithSkill(copies: readonly SkillCopy[], agents: readonly SkillAgent[]): SkillAgentCopy[] {
  return AGENT_SKILL_REGISTRY.filter(({ id }) => agents.includes(id)).flatMap(({ id, sharedSkills }) => {
    const copy = copies.find(({ source }) => source === `${id}-user` || source === `${id}-system` || source === `${id}-plugin`)
      ?? copies.find(({ source, path }) => source === "codex-shared" && sharedSkills !== "none" && (sharedSkills === "folders-and-files" || !path.endsWith(".md")));
    return copy ? [{ agent: id, copy }] : [];
  });
}

/** Folders the Skill can still go to, with the agents each one serves; a folder that would give an agent a second copy is left out. */
export function skillInstallChoices(copies: readonly SkillCopy[], agents: readonly SkillAgent[]): Array<{ target: SkillInstallTarget; agents: SkillAgent[] }> {
  const have = new Set(agentsWithSkill(copies, agents).map(({ agent }) => agent));
  const shared = AGENT_SKILL_REGISTRY.filter(({ id, sharedSkills }) => agents.includes(id) && sharedSkills !== "none").map(({ id }) => id);
  return [
    { target: "codex-shared" as const, agents: shared },
    ...AGENT_SKILL_REGISTRY.flatMap(({ id, installTarget }) => installTarget && agents.includes(id) ? [{ target: installTarget, agents: [id] }] : []),
  ].filter((choice) => choice.agents.length > 0 && !choice.agents.some((agent) => have.has(agent)));
}

/** The folder a copy is in, when AgentRecall can add Skills to it and take them out again. */
export function targetOfCopy(copy: SkillCopy): SkillInstallTarget | null {
  return installTargetForSkillSource(copy.source);
}
