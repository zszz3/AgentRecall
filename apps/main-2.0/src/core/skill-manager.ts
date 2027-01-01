import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { skillSyncFilesFromMetadata, type RemoteSkill, type SkillSyncFile } from "./skill-sync";

import {
  AGENT_SKILL_REGISTRY,
  type SkillAgent,
  type SkillPortableScope,
  type SkillSource,
} from "./agent-skill-registry";
import { agentSkillDir } from "./agent-skill-paths";

export type { SkillAgent, SkillInstallTarget, SkillPortableScope, SkillSource } from "./agent-skill-registry";

export interface InstalledSkill {
  id: string;
  name: string;
  description: string;
  agent: SkillAgent;
  source: SkillSource;
  path: string;
  directoryPath: string;
  rootPath: string;
  markdown: string;
  mtimeMs: number;
}

/** One place a Skill is in. `skills` keeps a single copy per name, so this is what tells which agents have it. */
export interface SkillCopy {
  name: string;
  folder: string;
  source: SkillSource;
  path: string;
}

export interface SkillRootStatus {
  agent: SkillAgent;
  source: SkillSource;
  path: string;
  exists: boolean;
  skillCount: number;
}

export interface InstalledSkillsSnapshot {
  skills: InstalledSkill[];
  copies: SkillCopy[];
  /** Agents that are on this machine. */
  agents: SkillAgent[];
  roots: SkillRootStatus[];
  scannedAt: number;
}

export interface SkillManagerOptions {
  homeDir?: string;
  codexHome?: string;
  managedRoot?: string;
  managedOnly?: boolean;
  localAgentRootsOnly?: boolean;
  projectDirs?: string[];
  claudePluginsDir?: string;
}

export interface SkillProjectSource {
  path: string;
  environmentId: string;
}

export interface DeleteInstalledSkillResult {
  deletedPath: string;
  skillName: string;
  retainedBackupPaths: string[];
}

export interface InstallRemoteSkillOptions {
  homeDir?: string;
  codexHome?: string;
  managedRoot?: string;
}

export interface InstallRemoteSkillResult {
  installedPath: string;
  directoryPath: string;
  overwritten: boolean;
}

export interface PortableSkillLocation {
  scope: SkillPortableScope;
  relativePath: string;
  identity: string;
}

interface SkillRootConfig {
  agent: SkillAgent;
  source: SkillSource;
  path: string;
}

const MANAGED_SKILL_BACKUP_DIRECTORY_PATTERN =
  /^\..+\.agent-recall-backup-(?:[1-9][0-9]*-)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function listInstalledSkills(options: SkillManagerOptions = {}): InstalledSkillsSnapshot {
  const homeDir = options.homeDir || os.homedir();
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(homeDir, ".codex");
  const projectDirs = dedupePaths(options.projectDirs ?? [process.cwd()]);
  const defaultRoots: SkillRootConfig[] = [
    ...AGENT_SKILL_REGISTRY
      .flatMap((entry) => {
        const roots: SkillRootConfig[] = [];
        if (!entry.hasUserSource || !entry.skillDir) return roots;
        const dir = agentSkillDir(entry.id, homeDir);
        if (!dir) return roots;
        if (entry.id === "codex") {
          roots.push({ agent: "codex", source: "codex-user", path: path.join(codexHome, "skills") });
          roots.push({ agent: "codex", source: "codex-system", path: path.join(codexHome, "skills", ".system") });
          roots.push({ agent: "codex", source: "codex-shared", path: path.join(homeDir, ".agents", "skills") });
        } else {
          roots.push({ agent: entry.id, source: `${entry.id}-user` as SkillSource, path: dir });
        }
        if (entry.hasProjectSource && !options.localAgentRootsOnly) {
          roots.push(...projectDirs.map((projectDir): SkillRootConfig => ({
            agent: entry.id,
            source: `${entry.id}-project` as SkillSource,
            path: path.join(projectDir, entry.skillDir!),
          })));
        }
        return roots;
      }),
  ];
  const roots: SkillRootConfig[] = [
    ...(options.managedRoot
      ? [{ agent: "codex" as const, source: "agent-recall-v2" as const, path: options.managedRoot }]
      : []),
    ...(options.managedOnly ? [] : defaultRoots),
  ];

  const skills: InstalledSkill[] = [];
  const rootStatuses: SkillRootStatus[] = [];
  for (const root of roots) {
    const rootSkills = readSkillsFromRoot(root);
    rootStatuses.push({
      agent: root.agent,
      source: root.source,
      path: root.path,
      exists: fs.existsSync(root.path),
      skillCount: rootSkills.length,
    });
    skills.push(...rootSkills);
  }

  if (!options.managedOnly && !options.localAgentRootsOnly) {
    const pluginsDir = options.claudePluginsDir || path.join(homeDir, ".claude", "plugins");
    const pluginRoots = collectClaudePluginRoots(pluginsDir);
    const pluginSkills: InstalledSkill[] = [];
    for (const root of pluginRoots) {
      pluginSkills.push(...readSkillsFromRoot(root));
    }
    rootStatuses.push({
      agent: "claude",
      source: "claude-plugin",
      path: pluginsDir,
      exists: fs.existsSync(pluginsDir),
      skillCount: dedupeSkills(pluginSkills).length,
    });
    skills.push(...pluginSkills);
  }

  return {
    copies: skills.map(({ name, source, directoryPath }) => ({
      name, folder: path.basename(directoryPath, ".md"), source, path: directoryPath,
    })),
    agents: AGENT_SKILL_REGISTRY
      .filter(({ id, detectDir }) => detectDir && fs.existsSync(id === "codex" ? codexHome : path.join(homeDir, detectDir)))
      .map(({ id }) => id),
    skills: dedupeSkills(skills).sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source) || a.path.localeCompare(b.path)),
    roots: rootStatuses,
    scannedAt: Date.now(),
  };
}

export function portableScopeForSkillSource(source: SkillSource): SkillPortableScope | null {
  if (source === "agent-recall-v2") return "agent-recall-v2";
  if (source === "codex-shared") return "shared";
  for (const entry of AGENT_SKILL_REGISTRY) {
    if (entry.portableScope && source === `${entry.id}-user`) return entry.portableScope;
  }
  return null;
}

export function isSyncableSkill(skill: Pick<InstalledSkill, "source">): boolean {
  return portableScopeForSkillSource(skill.source) !== null;
}

export function portableSkillLocation(skill: Pick<InstalledSkill, "source" | "rootPath" | "directoryPath">): PortableSkillLocation | null {
  const scope = portableScopeForSkillSource(skill.source);
  if (!scope) return null;
  const relativePath = normalizePortableRelativePath(path.relative(skill.rootPath, skill.directoryPath));
  if (!relativePath) return null;
  return { scope, relativePath, identity: `${scope}/${relativePath}` };
}

export function skillProjectDirsFromIndexedProjects(projects: SkillProjectSource[], fallbackDirs: string[] = [process.cwd()], homeDir = os.homedir()): string[] {
  const localProjectDirs = projects
    .filter((project) => project.environmentId === "local")
    .map((project) => project.path)
    .filter((projectPath) => projectPath.trim() !== "" && isCandidateProjectDir(projectPath, homeDir));
  return dedupePaths([
    ...fallbackDirs,
    ...localProjectDirs,
    ...discoverAncestorSkillProjectDirs(localProjectDirs),
    ...discoverNestedSkillProjectDirs(localProjectDirs),
  ]);
}

function isCandidateProjectDir(projectDir: string, homeDir: string): boolean {
  const normalized = normalizePathKey(projectDir);
  const normalizedHome = normalizePathKey(homeDir);
  if (normalized === normalizedHome) return false;
  const reservedDirs = [
    ".codex",
    ".agents",
    ...AGENT_SKILL_REGISTRY.flatMap((entry) => (entry.skillDir ? [entry.skillDir.split("/")[0]] : [])),
  ];
  return !reservedDirs.some((dirName) => normalized === path.join(normalizedHome, dirName) || normalized.startsWith(`${path.join(normalizedHome, dirName)}${path.sep}`));
}

export function deleteInstalledSkill(skillPath: string, options: SkillManagerOptions = {}): DeleteInstalledSkillResult {
  const normalizedSkillPath = normalizePathKey(skillPath);
  const skill = listInstalledSkills(options).skills.find((item) => normalizePathKey(item.path) === normalizedSkillPath);
  if (!skill) throw new Error("Skill is no longer installed or is outside managed roots.");
  if (skill.source === "codex-system") throw new Error("Codex system skills cannot be deleted from this app.");
  if (skill.source === "claude-plugin") throw new Error("Claude plugin skills cannot be deleted from this app.");

  const directoryPath = normalizePathKey(skill.directoryPath);
  const rootPath = normalizePathKey(skill.rootPath);
  const relativeToRoot = path.relative(rootPath, directoryPath);
  if (!relativeToRoot || relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
    throw new Error("Refusing to delete an unsafe skill directory.");
  }

  fs.rmSync(directoryPath, { recursive: true, force: false });
  return { deletedPath: directoryPath, skillName: skill.name, retainedBackupPaths: [] };
}

export function installRemoteSkillLocally(remoteSkill: RemoteSkill, options: InstallRemoteSkillOptions = {}): InstallRemoteSkillResult {
  const homeDir = options.homeDir || os.homedir();
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(homeDir, ".codex");
  const scope = remoteSkill.portableScope ?? portableScopeForSkillSource(remoteSkill.source);
  if (!scope) throw new Error("This remote Skill is managed by a project or plugin and cannot be installed automatically.");
  const rootPath = skillRootForPortableScope(scope, { homeDir, codexHome, managedRoot: options.managedRoot });
  const relativePath = normalizePortableRelativePath(remoteSkill.relativePath || legacyRemoteSkillRelativePath(remoteSkill));
  if (!relativePath) throw new Error("This legacy remote Skill has no safe portable install location.");
  const directoryPath = path.resolve(rootPath, ...relativePath.split("/"));
  const installedPath = path.join(directoryPath, "SKILL.md");
  const rootKey = normalizePathKey(rootPath);
  const directoryKey = normalizePathKey(directoryPath);
  if (!directoryKey.startsWith(`${rootKey}${path.sep}`)) throw new Error("Refusing to install skill outside the managed root.");

  ensurePortableInstallTarget(rootPath, directoryPath);
  const overwritten = fs.existsSync(installedPath);
  const parentPath = path.dirname(directoryPath);
  const token = `${process.pid}-${randomUUID()}`;
  const stagingPath = path.join(parentPath, `.${path.basename(directoryPath)}.agent-recall-staging-${token}`);
  const backupPath = path.join(parentPath, `.${path.basename(directoryPath)}.agent-recall-backup-${token}`);
  fs.mkdirSync(parentPath, { recursive: true });
  fs.rmSync(stagingPath, { recursive: true, force: true });
  fs.mkdirSync(stagingPath, { recursive: true });
  let movedExisting = false;
  try {
    for (const file of skillSyncFilesFromMetadata(remoteSkill.metadata)) {
      writeBundledSkillFile(stagingPath, file);
    }
    fs.writeFileSync(path.join(stagingPath, "SKILL.md"), remoteSkill.markdown, "utf8");
    if (fs.existsSync(directoryPath)) {
      fs.renameSync(directoryPath, backupPath);
      movedExisting = true;
    }
    fs.renameSync(stagingPath, directoryPath);
    if (movedExisting) fs.rmSync(backupPath, { recursive: true, force: true });
  } catch (error) {
    fs.rmSync(stagingPath, { recursive: true, force: true });
    if (movedExisting && !fs.existsSync(directoryPath) && fs.existsSync(backupPath)) fs.renameSync(backupPath, directoryPath);
    throw error;
  }
  return { installedPath, directoryPath, overwritten };
}

function skillRootForPortableScope(
  scope: SkillPortableScope,
  options: { homeDir: string; codexHome: string; managedRoot?: string },
): string {
  if (scope === "agent-recall-v2") {
    if (!options.managedRoot) throw new Error("AgentRecall managed Skill root is required.");
    return options.managedRoot;
  }
  if (scope === "shared") return path.join(options.homeDir, ".agents", "skills");
  for (const entry of AGENT_SKILL_REGISTRY) {
    if (entry.portableScope === scope && entry.skillDir) {
      return entry.id === "codex"
        ? path.join(options.codexHome, "skills")
        : path.join(options.homeDir, entry.skillDir);
    }
  }
  return path.join(options.homeDir, ".agents", "skills");
}

function legacyRemoteSkillRelativePath(remoteSkill: RemoteSkill): string {
  const normalizedPath = remoteSkill.uploadedFromPath.replace(/\\/g, "/");
  const segments = normalizedPath.split("/").filter(Boolean);
  if (segments.at(-1)?.toLowerCase() === "skill.md") segments.pop();
  return segments.at(-1) || safeSkillDirectoryName(remoteSkill.name);
}

function normalizePortableRelativePath(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized.includes("\0")) return "";
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return "";
  return segments.join("/");
}

function writeBundledSkillFile(directoryPath: string, file: SkillSyncFile): void {
  const targetPath = safeBundledSkillFilePath(directoryPath, file.relativePath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, Buffer.from(file.contentBase64, "base64"));
  if (file.mode !== undefined) {
    try {
      fs.chmodSync(targetPath, file.mode);
    } catch {
      // Best effort only; Windows and some mounted filesystems may ignore POSIX modes.
    }
  }
}

function safeBundledSkillFilePath(directoryPath: string, relativePath: string): string {
  const normalizedRelative = relativePath.replace(/\\/g, "/");
  if (!normalizedRelative || normalizedRelative.startsWith("/") || normalizedRelative.includes("\0")) {
    throw new Error("Refusing to install unsafe bundled skill file.");
  }
  const targetPath = path.resolve(directoryPath, ...normalizedRelative.split("/"));
  const directoryKey = normalizePathKey(directoryPath);
  if (targetPath !== directoryKey && !targetPath.startsWith(`${directoryKey}${path.sep}`)) {
    throw new Error("Refusing to install bundled skill file outside the skill directory.");
  }
  if (targetPath === directoryKey) throw new Error("Refusing to install bundled skill file over the skill directory.");
  return targetPath;
}

function collectClaudePluginRoots(pluginsDir: string): SkillRootConfig[] {
  const roots: SkillRootConfig[] = [];
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(pluginsDir, "installed_plugins.json"), "utf8");
  } catch {
    return collectClaudeMarketplacePluginRoots(pluginsDir);
  }

  let parsed: { plugins?: Record<string, Array<{ installPath?: string }>> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return collectClaudeMarketplacePluginRoots(pluginsDir);
  }

  const plugins = parsed.plugins;
  if (!plugins || typeof plugins !== "object") return collectClaudeMarketplacePluginRoots(pluginsDir);

  for (const installs of Object.values(plugins)) {
    if (!Array.isArray(installs)) continue;
    for (const install of installs) {
      const installPath = install?.installPath;
      if (typeof installPath !== "string" || !installPath) continue;
      roots.push({ agent: "claude", source: "claude-plugin", path: path.join(installPath, "skills") });
    }
  }
  roots.push(...collectClaudeMarketplacePluginRoots(pluginsDir));
  return dedupeRootConfigs(roots);
}

function collectClaudeMarketplacePluginRoots(pluginsDir: string): SkillRootConfig[] {
  const marketplacesDir = path.join(pluginsDir, "marketplaces");
  let marketplaces: fs.Dirent[];
  try {
    marketplaces = fs.readdirSync(marketplacesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const roots: SkillRootConfig[] = [];
  for (const marketplace of marketplaces) {
    if (!marketplace.isDirectory()) continue;
    const marketplaceDir = path.join(marketplacesDir, marketplace.name);
    for (const collectionName of ["plugins", "external_plugins"]) {
      roots.push(...collectClaudePluginCollectionRoots(path.join(marketplaceDir, collectionName)));
    }
  }
  return dedupeRootConfigs(roots);
}

function collectClaudePluginCollectionRoots(collectionDir: string): SkillRootConfig[] {
  let pluginEntries: fs.Dirent[];
  try {
    pluginEntries = fs.readdirSync(collectionDir, { withFileTypes: true });
  } catch {
    return [];
  }

  return pluginEntries
    .filter((entry) => entry.isDirectory())
    .map((entry): SkillRootConfig => ({ agent: "claude", source: "claude-plugin", path: path.join(collectionDir, entry.name, "skills") }));
}

function readSkillsFromRoot(root: SkillRootConfig): InstalledSkill[] {
  const skills: InstalledSkill[] = [];
  const visit = (directoryPath: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directoryPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (root.source === "codex-shared" && directoryPath === root.path && entry.isFile() && entry.name.endsWith(".md")) {
        // PI-Desktop and DeepSeek Harness also take a Skill that is one file in the shared folder.
        const file = path.join(directoryPath, entry.name);
        const skill = readSkillFile(file, path.basename(file, ".md"), root);
        if (skill?.description) skills.push({ ...skill, directoryPath: file });
        continue;
      }
      // A link is followed to a Skill but not searched: it may lead back up the tree.
      const isLink = entry.isSymbolicLink();
      if (!entry.isDirectory() && !isLink) continue;
      if (directoryPath === root.path && entry.name === ".system") continue;
      if (isManagedSkillBackupDirectoryName(entry.name)) continue;
      const childPath = path.join(directoryPath, entry.name);
      const skill = readSkillFile(path.join(childPath, "SKILL.md"), entry.name, root);
      if (skill) skills.push(skill);
      else if (!isLink) visit(childPath);
    }
  };
  visit(root.path);
  return skills;
}

function isManagedSkillBackupDirectoryName(name: string): boolean {
  return MANAGED_SKILL_BACKUP_DIRECTORY_PATTERN.test(name);
}

function ensurePortableInstallTarget(rootPath: string, directoryPath: string): void {
  fs.mkdirSync(rootPath, { recursive: true });
  const realRoot = fs.realpathSync(rootPath);
  let existingAncestor = directoryPath;
  while (!fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) throw new Error("Refusing to install skill outside the managed root.");
    existingAncestor = parent;
  }
  const realAncestor = fs.realpathSync(existingAncestor);
  const relative = path.relative(realRoot, realAncestor);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Refusing to install skill through a symlink outside the managed root.");
  }
}

function readSkillFile(skillPath: string, fallbackName: string, root: SkillRootConfig): InstalledSkill | null {
  let markdown: string;
  let stat: fs.Stats;
  try {
    markdown = fs.readFileSync(skillPath, "utf8");
    stat = fs.statSync(skillPath);
  } catch {
    return null;
  }

  const metadata = parseFrontmatter(markdown);
  return {
    id: `${root.source}:${normalizePathKey(skillPath)}`,
    name: metadata.name || fallbackName,
    description: metadata.description,
    agent: root.agent,
    source: root.source,
    path: skillPath,
    directoryPath: path.dirname(skillPath),
    rootPath: root.path,
    markdown,
    mtimeMs: stat.mtimeMs,
  };
}

function parseFrontmatter(markdown: string): { name: string; description: string } {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { name: "", description: "" };

  const lines = match[1].split(/\r?\n/);
  let name = "";
  let description = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    // Top-level keys only. A nested mapping under any other frontmatter key can
    // carry its own `name`, and that one belongs to the nested value rather than
    // to the skill — reading it here renamed the skill after its own metadata.
    if (/^\s/.test(line)) continue;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const rawValue = line.slice(separator + 1).trim();
    let value: string;
    const blockMatch = rawValue.match(/^([>|])([+-]?)(\d*)\s*(?:#.*)?$/);
    if (blockMatch) {
      const blockLines: string[] = [];
      while (index + 1 < lines.length) {
        const nextLine = lines[index + 1]!;
        if (nextLine.trim() === "" || /^\s/.test(nextLine)) {
          blockLines.push(nextLine);
          index += 1;
        } else {
          break;
        }
      }
      value = parseYamlBlockScalar(blockLines, blockMatch[1] === ">");
    } else {
      value = stripYamlScalar(rawValue);
    }
    if (key === "name") name = value;
    else if (key === "description") description = value;
  }

  return { name, description };
}

function parseYamlBlockScalar(lines: string[], folded: boolean): string {
  const nonEmptyIndents = lines
    .filter((line) => line.trim() !== "")
    .map((line) => line.match(/^ */)?.[0].length ?? 0);
  if (nonEmptyIndents.length === 0) return "";
  const indent = Math.min(...nonEmptyIndents);
  const stripped = lines.map((line) => (line.length >= indent ? line.slice(indent) : ""));
  if (!folded) return stripped.join("\n").trim();

  const paragraphs: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length > 0) {
      paragraphs.push(current.join(" "));
      current = [];
    }
  };
  for (const line of stripped) {
    if (line.trim() === "") {
      flush();
    } else if (/^\s/.test(line)) {
      flush();
      paragraphs.push(line.trimEnd());
    } else {
      current.push(line.trim());
    }
  }
  flush();
  return paragraphs.join("\n\n").trim();
}

function stripYamlScalar(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function dedupeSkills(skills: InstalledSkill[]): InstalledSkill[] {
  const byName = new Map<string, InstalledSkill>();
  for (const skill of skills) {
    const existing = byName.get(skill.name);
    if (!existing || skillSourcePriority(skill.source) < skillSourcePriority(existing.source)) {
      byName.set(skill.name, skill);
    }
  }
  return [...byName.values()];
}

// Prefer the most "authoritative" copy of a same-named skill: user-level
// sources win over shared, which win over project/plugin copies.
function skillSourcePriority(source: SkillSource): number {
  if (source === "agent-recall-v2") return 0;
  if (source.endsWith("-user")) return 1;
  if (source === "codex-shared" || source === "codex-system") return 2;
  return 3;
}

function dedupeRootConfigs(roots: SkillRootConfig[]): SkillRootConfig[] {
  const byPath = new Map<string, SkillRootConfig>();
  for (const root of roots) {
    byPath.set(normalizePathKey(root.path), root);
  }
  return [...byPath.values()];
}

function discoverNestedSkillProjectDirs(projectDirs: string[]): string[] {
  const discovered: string[] = [];
  for (const projectDir of projectDirs) {
    discovered.push(...walkForNestedSkillProjectDirs(projectDir, 3));
  }
  return discovered;
}

function discoverAncestorSkillProjectDirs(projectDirs: string[]): string[] {
  const discovered: string[] = [];
  const homeDir = normalizePathKey(os.homedir());
  for (const projectDir of projectDirs) {
    let current = path.dirname(normalizePathKey(projectDir));
    while (current && current !== path.dirname(current)) {
      if (current === homeDir) break;
      if (hasProjectSkillRoot(current)) discovered.push(current);
      current = path.dirname(current);
    }
  }
  return discovered;
}

function walkForNestedSkillProjectDirs(rootDir: string, maxDepth: number): string[] {
  const result: string[] = [];
  const rootKey = normalizePathKey(rootDir);
  const visit = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    if (normalizePathKey(dir) !== rootKey && hasProjectSkillRoot(dir)) result.push(dir);

    for (const entry of entries) {
      if (!entry.isDirectory() || shouldSkipProjectSkillSearchDir(entry.name)) continue;
      visit(path.join(dir, entry.name), depth + 1);
    }
  };

  visit(rootDir, 0);
  return result;
}

function hasProjectSkillRoot(projectDir: string): boolean {
  const dirs = new Set([
    ...AGENT_SKILL_REGISTRY.flatMap((entry) => (entry.hasProjectSource && entry.skillDir ? [entry.skillDir.split("/")[0]] : [])),
    ".agents",
  ]);
  return [...dirs].some((agentDir) => fs.existsSync(path.join(projectDir, agentDir, "skills")));
}

function shouldSkipProjectSkillSearchDir(name: string): boolean {
  return name.startsWith(".") || name === "node_modules" || name === "vendor" || name === "out" || name === "dist" || name === "build";
}

function safeSkillDirectoryName(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return normalized || "skill";
}

function dedupePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of paths) {
    const normalized = normalizePathKey(item);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(item);
  }
  return result;
}

function normalizePathKey(filePath: string): string {
  return path.resolve(filePath);
}
