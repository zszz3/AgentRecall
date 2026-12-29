import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  listInstalledSkills,
  type DeleteInstalledSkillResult,
  type InstalledSkill,
  type InstalledSkillsSnapshot,
  type SkillSource,
} from "./skill-manager";
import {
  AGENT_SKILL_REGISTRY,
  SKILL_INSTALL_TARGETS,
  installTargetForSkillSource,
  type SkillInstallTarget,
} from "./agent-skill-registry";
import { agentInstallTargetDir, isAgentTargetDetected } from "./agent-skill-paths";
import { isSkillCategoryId, type SkillCategoryId } from "./skill-categories";

export type { SkillInstallTarget } from "./agent-skill-registry";
export type ManagedSkillOriginKind = "local" | "skills-sh" | "remote" | "builtin";
export type ManagedSkillTargetState = "installed" | "not-installed" | "conflict";

export interface ManagedSkillOrigin {
  kind: ManagedSkillOriginKind;
  label: string;
  source?: string;
  url?: string;
  sourcePath?: string;
}

export interface ManagedSkillInstallation {
  target: SkillInstallTarget;
  path: string;
  state: ManagedSkillTargetState;
  /** Whether the owning coding agent directory exists on this machine; omitted in legacy mocks. */
  detected?: boolean;
}

export interface SkillPackageFileEntry {
  path: string;
  bytes: number;
}

export interface SkillPackageFileContent {
  path: string;
  content: string;
  encoding: "utf8" | "binary";
  bytes: number;
  truncated: boolean;
}

export interface ManagedSkill extends InstalledSkill {
  source: "agent-recall-v2";
  managedId: string;
  origin: ManagedSkillOrigin;
  categoryId: SkillCategoryId | null;
  installations: ManagedSkillInstallation[];
}

export interface ManagedSkillTargetUpdateResult extends ManagedSkill {
  retainedBackupPaths: string[];
}

export interface ManagedSkillsSnapshot extends Omit<InstalledSkillsSnapshot, "skills"> {
  skills: ManagedSkill[];
}

export interface ManagedSkillFile {
  relativePath: string;
  contents: string | Buffer;
  mode?: number;
}

export interface ManagedSkillFileImport {
  suggestedId: string;
  origin: ManagedSkillOrigin;
  files: ManagedSkillFile[];
}

export interface ManagedSkillImportResult {
  status: "imported" | "existing" | "updated";
  managedId: string;
  skill: ManagedSkill;
}

interface ManagedSkillMetadata {
  schemaVersion: 1;
  managedId: string;
  importedAt: string;
  origin: ManagedSkillOrigin;
  categoryId: SkillCategoryId | null;
  bundledContentHash?: string;
}

interface DisabledBuiltinSkillsState {
  schemaVersion: 1;
  skillIds: string[];
}

export interface AgentRecallBuiltinSkillDefinition {
  /** Directory name under assets/bundled-skills/. */
  id: string;
  /** Managed library directory name after import. */
  installId: string;
  sourceUrl: string;
  categoryId: SkillCategoryId;
}

// Directory hash of the AIHOT 1.4.1 package bundled before baseline tracking (ca971ca578e2).
const LEGACY_AIHOT_BUNDLED_CONTENT_HASH = "423155999e01f8d2ac5e47750d855e7cb73ad63b1ab5f9bde68886ef6f0fc6eb";

export const AGENT_RECALL_BUILTIN_SKILLS: AgentRecallBuiltinSkillDefinition[] = [
  {
    id: "one-bite-teaching",
    installId: "one-bite-teaching",
    sourceUrl: "https://github.com/zszz3/AgentRecall/tree/main/apps/main-2.0/assets/bundled-skills/one-bite-teaching",
    categoryId: "explore",
  },
  {
    id: "aihot",
    installId: "aihot",
    sourceUrl: "https://github.com/KKKKhazix/khazix-skills/tree/main/aihot",
    categoryId: "explore",
  },
  {
    id: "resume-optimization",
    installId: "resume-optimization",
    sourceUrl: "https://github.com/melodic-software/claude-code-plugins/tree/main/plugins/soft-skills/skills/resume-optimization",
    categoryId: "writing",
  },
  {
    id: "brainstorming",
    installId: "brainstorming",
    sourceUrl: "https://github.com/obra/superpowers/tree/main/skills/brainstorming",
    categoryId: "explore",
  },
  {
    id: "rewrite-technical-tutorial",
    installId: "rewrite-technical-tutorial",
    sourceUrl: "https://github.com/zszz3/AgentRecall/tree/main/apps/main-2.0/assets/bundled-skills/rewrite-technical-tutorial",
    categoryId: "writing",
  },
  {
    id: "feishu-tech-diagram",
    installId: "feishu-tech-diagram",
    sourceUrl: "https://github.com/zszz3/AgentRecall/tree/main/apps/main-2.0/assets/bundled-skills/feishu-tech-diagram",
    categoryId: "writing",
  },
  {
    id: "dsh-code-review",
    installId: "dsh-code-review",
    sourceUrl: "https://github.com/deepseek-ai/deepseek-harness/tree/master/.agents/skills/dsh-code-review",
    categoryId: "coding",
  },
  {
    id: "dsh-find-simplifications",
    installId: "dsh-find-simplifications",
    sourceUrl: "https://github.com/deepseek-ai/deepseek-harness/tree/master/.agents/skills/dsh-find-simplifications",
    categoryId: "coding",
  },
  {
    id: "dsh-prose-standard",
    installId: "dsh-prose-standard",
    sourceUrl: "https://github.com/deepseek-ai/deepseek-harness/tree/master/.agents/skills/dsh-prose-standard",
    categoryId: "writing",
  },
  {
    id: "dsh-trim-cot-leakage",
    installId: "dsh-trim-cot-leakage",
    sourceUrl: "https://github.com/deepseek-ai/deepseek-harness/tree/master/.agents/skills/dsh-trim-cot-leakage",
    categoryId: "writing",
  },
  {
    id: "grill-me",
    installId: "grill-me",
    sourceUrl: "https://github.com/mattpocock/skills/tree/main/skills/grill-me",
    categoryId: "productivity",
  },
  {
    id: "systematic-debugging",
    installId: "systematic-debugging",
    sourceUrl: "https://github.com/obra/superpowers/tree/main/skills/systematic-debugging",
    categoryId: "coding",
  },
  {
    id: "test-driven-development",
    installId: "test-driven-development",
    sourceUrl: "https://github.com/obra/superpowers/tree/main/skills/test-driven-development",
    categoryId: "coding",
  },
  {
    id: "verification-before-completion",
    installId: "verification-before-completion",
    sourceUrl: "https://github.com/obra/superpowers/tree/main/skills/verification-before-completion",
    categoryId: "coding",
  },
];

export interface ManagedSkillLibraryOptions {
  libraryRoot: string;
  homeDir: string;
  codexHome?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
}

const INSTALL_TARGETS: SkillInstallTarget[] = [...SKILL_INSTALL_TARGETS];

export class ManagedSkillLibrary {
  private readonly libraryRoot: string;
  private readonly homeDir: string;
  private readonly codexHome: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  constructor(options: ManagedSkillLibraryOptions) {
    this.libraryRoot = path.resolve(options.libraryRoot);
    this.homeDir = path.resolve(options.homeDir);
    this.codexHome = path.resolve(options.codexHome || path.join(this.homeDir, ".codex"));
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
  }

  list(): ManagedSkillsSnapshot {
    const scanned = listInstalledSkills({
      homeDir: this.homeDir,
      codexHome: this.codexHome,
      managedRoot: this.libraryRoot,
      managedOnly: true,
    });
    const skills = scanned.skills
      .filter((skill) => path.dirname(skill.directoryPath) === this.libraryRoot)
      .map((skill): ManagedSkill => {
        const managedId = path.basename(skill.directoryPath);
        const metadata = this.readMetadata(managedId);
        return {
          ...skill,
          source: "agent-recall-v2",
          managedId,
          origin: metadata?.origin ?? { kind: "local", label: "AgentRecall" },
          categoryId: metadata?.categoryId ?? null,
          installations: INSTALL_TARGETS.map((target) => this.inspectInstallation(managedId, target)),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name) || left.managedId.localeCompare(right.managedId));
    return {
      ...scanned,
      skills,
      roots: scanned.roots.map((root) => ({ ...root, skillCount: skills.length })),
    };
  }

  listImportCandidates(projectDirs: string[]): InstalledSkillsSnapshot {
    const snapshot = listInstalledSkills({
      homeDir: this.homeDir,
      codexHome: this.codexHome,
      projectDirs: [],
      localAgentRootsOnly: true,
    });
    const projectSkills = this.listShallowProjectSkills(projectDirs);
    const seenPaths = new Set<string>();
    const seenRealDirs = new Set<string>();
    const combined: InstalledSkill[] = [];
    for (const skill of [...snapshot.skills, ...projectSkills]) {
      if (this.pointsIntoManagedLibrary(skill.directoryPath)) continue;
      const pathKey = comparablePath(skill.path, this.platform);
      const realDirKey = comparablePath(safeRealpath(skill.directoryPath), this.platform);
      if (seenPaths.has(pathKey) || seenRealDirs.has(realDirKey)) continue;
      seenPaths.add(pathKey);
      seenRealDirs.add(realDirKey);
      combined.push(skill);
    }
    return {
      ...snapshot,
      skills: combined,
    };
  }

  /** Fast shallow scan of direct project skill folders without deep recursive walks. */
  private listShallowProjectSkills(projectDirs: string[]): InstalledSkill[] {
    if (!projectDirs.length) return [];
    const results: InstalledSkill[] = [];
    const seenDirs = new Set<string>();
    for (const projectDir of projectDirs) {
      const normalizedProject = comparablePath(projectDir, this.platform);
      if (seenDirs.has(normalizedProject) || normalizedProject === comparablePath(this.homeDir, this.platform)) continue;
      seenDirs.add(normalizedProject);
      const hasAnyRoot = AGENT_SKILL_REGISTRY.some((entry) =>
        entry.hasProjectSource && entry.skillDir && fs.existsSync(path.join(projectDir, entry.skillDir)),
      ) || fs.existsSync(path.join(projectDir, ".agents", "skills"));
      if (!hasAnyRoot) continue;
      const scanned = listInstalledSkills({
        homeDir: this.homeDir,
        codexHome: this.codexHome,
        projectDirs: [projectDir],
      });
      for (const skill of scanned.skills) {
        if (skill.source.endsWith("-project")) results.push(skill);
      }
      // Also surface project-level .agents/skills (universal convention used by Codex, agy, Cursor, DSH).
      const sharedProjectRoot = path.join(projectDir, ".agents", "skills");
      if (fs.existsSync(sharedProjectRoot)) {
        const sharedScanned = listInstalledSkills({
          homeDir: this.homeDir,
          codexHome: this.codexHome,
          managedRoot: sharedProjectRoot,
          managedOnly: true,
        });
        for (const skill of sharedScanned.skills) {
          results.push({
            ...skill,
            id: `codex-project:${skill.path}`,
            agent: "codex",
            source: "codex-project",
          });
        }
      }
    }
    return results;
  }

  importLocalSkill(skillPath: string, projectDirs: string[] = []): ManagedSkillImportResult {
    const normalizedSkillPath = path.resolve(skillPath);
    const sourceSkill = this.listImportCandidates(projectDirs).skills.find(
      (candidate) => path.resolve(candidate.path) === normalizedSkillPath,
    );
    if (!sourceSkill) throw new Error("The selected path is not an available local Skill.");
    const origin: ManagedSkillOrigin = {
      kind: "local",
      label: localSkillSourceLabel(sourceSkill.source),
      sourcePath: sourceSkill.directoryPath,
    };
    if (sourceSkill.path === sourceSkill.directoryPath) {
      return this.importFiles({
        suggestedId: path.basename(sourceSkill.path, ".md"), origin, files: [{ relativePath: "SKILL.md", contents: sourceSkill.markdown }],
      });
    }
    const managedId = safeManagedSkillId(path.basename(sourceSkill.directoryPath));
    return this.importDirectory(managedId, safeRealpath(sourceSkill.directoryPath), origin);
  }

  /**
   * Auto-adopts an unmanaged local Skill into the managed library and, when it lives at a
   * user-level agent target with identical content, smoothly links its original path to the
   * managed copy (avoiding false conflict errors) while optionally toggling `toggleTarget`.
   */
  adoptLocalSkill(
    skillPath: string,
    toggleTarget?: SkillInstallTarget,
    projectDirs: string[] = [],
  ): ManagedSkillTargetUpdateResult {
    const normalizedSkillPath = path.resolve(skillPath);
    const sourceSkill = this.listImportCandidates(projectDirs).skills.find(
      (candidate) => path.resolve(candidate.path) === normalizedSkillPath,
    );
    if (!sourceSkill) throw new Error("The selected path is not an available local Skill.");
    const imported = this.importLocalSkill(skillPath, projectDirs);
    const managed = imported.skill;
    const ownTarget = installTargetForSkillSource(sourceSkill.source);
    const matchesOwnTargetPath = ownTarget !== null
      && comparablePath(this.installTargetPath(managed.managedId, ownTarget), this.platform)
        === comparablePath(sourceSkill.directoryPath, this.platform);
    // A link leads to a folder the user keeps elsewhere; replacing it would cut that connection.
    const canLinkOriginal = matchesOwnTargetPath
      && fs.lstatSync(sourceSkill.directoryPath, { throwIfNoEntry: false })?.isDirectory()
      && directoryContentHash(sourceSkill.directoryPath) === directoryContentHash(managed.directoryPath);

    const nextTargets = new Set<SkillInstallTarget>(
      managed.installations.filter((item) => item.state === "installed").map((item) => item.target),
    );
    const forceTargets = new Set<SkillInstallTarget>();

    if (ownTarget && canLinkOriginal) {
      if (toggleTarget === ownTarget) {
        // User clicked the active pill on an unmanaged Skill to disable it from that agent:
        // first link it cleanly so we own the symlink, or remove the duplicate copy only via explicit force;
        // safely link then unlink so the backup semantics stay consistent.
        this.updateTargets(managed.managedId, [...nextTargets, ownTarget], [ownTarget]);
        nextTargets.delete(ownTarget);
        return this.updateTargets(managed.managedId, [...nextTargets], []);
      }
      nextTargets.add(ownTarget);
      forceTargets.add(ownTarget);
    }

    if (toggleTarget && toggleTarget !== ownTarget) {
      if (nextTargets.has(toggleTarget)) nextTargets.delete(toggleTarget);
      else nextTargets.add(toggleTarget);
    }

    return this.updateTargets(managed.managedId, [...nextTargets], [...forceTargets]);
  }

  /** Imports a user-selected directory containing SKILL.md into the managed Skill library. */
  importExternalDirectory(directoryPath: string): ManagedSkillImportResult {
    const resolvedDir = path.resolve(directoryPath);
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new Error("The selected folder is not a valid directory.");
    }
    const skillFile = path.join(resolvedDir, "SKILL.md");
    if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) {
      throw new Error("The selected folder does not contain a SKILL.md file.");
    }
    const managedId = safeManagedSkillId(path.basename(resolvedDir));
    return this.importDirectory(managedId, resolvedDir, {
      kind: "local",
      label: "Local folder",
      sourcePath: resolvedDir,
    });
  }

  listPackageFiles(directoryPath: string): SkillPackageFileEntry[] {
    const root = path.resolve(directoryPath);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];
    const entries: SkillPackageFileEntry[] = [];
    const visit = (current: string): void => {
      if (entries.length >= 128) return;
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of dirents.sort((left, right) => left.name.localeCompare(right.name))) {
        if (entries.length >= 128) break;
        if (dirent.name === ".git" || dirent.name === "node_modules" || dirent.name === ".agent-recall-skill.json") continue;
        const full = path.join(current, dirent.name);
        if (dirent.isDirectory()) {
          visit(full);
        } else if (dirent.isFile()) {
          const relative = path.relative(root, full).split(path.sep).join("/");
          const bytes = fs.statSync(full).size;
          entries.push({ path: relative, bytes });
        }
      }
    };
    visit(root);
    return entries.sort((left, right) => {
      if (left.path.toLowerCase() === "skill.md") return -1;
      if (right.path.toLowerCase() === "skill.md") return 1;
      return left.path.localeCompare(right.path);
    });
  }

  readPackageFile(directoryPath: string, relativePath: string): SkillPackageFileContent {
    const root = fs.realpathSync(path.resolve(directoryPath));
    const safeRelative = safeRelativeSkillPath(relativePath);
    const full = path.resolve(root, ...safeRelative.split("/"));
    const real = fs.realpathSync(full);
    const check = path.relative(root, real);
    if (!check || check.startsWith("..") || path.isAbsolute(check)) {
      throw new Error("Unsafe Skill file path.");
    }
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error("Requested Skill path is not a file.");
    const maxBytes = 256 * 1024;
    const raw = fs.readFileSync(real);
    const slice = raw.length > maxBytes ? raw.subarray(0, maxBytes) : raw;
    const isBinary = slice.includes(0);
    if (isBinary) {
      return { path: safeRelative, content: "", encoding: "binary", bytes: stat.size, truncated: false };
    }
    return {
      path: safeRelative,
      content: slice.toString("utf8"),
      encoding: "utf8",
      bytes: stat.size,
      truncated: raw.length > maxBytes,
    };
  }

  updateManagedFile(managedId: string, relativePath: string, content: string): SkillPackageFileContent {
    const skill = this.requireManagedSkill(managedId);
    const safeRelative = safeRelativeSkillPath(relativePath);
    if (Buffer.byteLength(content, "utf8") > 256 * 1024) {
      throw new Error("Skill file exceeds the 256 KiB editor limit.");
    }
    const root = fs.realpathSync(skill.directoryPath);
    const target = path.resolve(root, ...safeRelative.split("/"));
    const check = path.relative(root, target);
    if (!check || check.startsWith("..") || path.isAbsolute(check)) {
      throw new Error("Unsafe Skill file path.");
    }
    const temp = `${target}.${randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temp, content, "utf8");
    fs.renameSync(temp, target);
    const bytes = Buffer.byteLength(content, "utf8");
    return { path: safeRelative, content, encoding: "utf8", bytes, truncated: false };
  }

  ensureBuiltinSkills(bundledSkillsPath: string): void {
    const disabledBuiltinIds = this.readDisabledBuiltinIds();
    for (const definition of AGENT_RECALL_BUILTIN_SKILLS) {
      if (disabledBuiltinIds.has(definition.installId)) continue;
      const sourceDir = path.join(bundledSkillsPath, definition.id);
      if (!fs.existsSync(path.join(sourceDir, "SKILL.md"))) continue;
      const managedId = safeManagedSkillId(definition.installId);
      const targetPath = this.managedSkillDirectory(managedId);
      const origin: ManagedSkillOrigin = {
        kind: "builtin",
        label: "AgentRecall",
        url: definition.sourceUrl,
      };
      try {
        const sourceHash = directoryContentHash(sourceDir);
        if (!fs.existsSync(targetPath)) {
          this.importDirectory(managedId, sourceDir, origin, definition.categoryId, false, sourceHash);
          continue;
        }

        const metadata = this.readMetadata(managedId);
        if (metadata?.origin.kind !== "builtin") continue;
        const currentHash = directoryContentHash(targetPath);
        const previousBundledHash = metadata.bundledContentHash
          ?? (managedId === "aihot" ? LEGACY_AIHOT_BUNDLED_CONTENT_HASH : undefined);
        if (currentHash !== sourceHash && currentHash === previousBundledHash) {
          this.importDirectory(managedId, sourceDir, origin, definition.categoryId, true, sourceHash);
          continue;
        }
        const nextBundledHash = currentHash === sourceHash ? sourceHash : metadata.bundledContentHash;
        if (metadata.categoryId !== definition.categoryId || metadata.bundledContentHash !== nextBundledHash) {
          this.writeMetadata(managedId, metadata.origin, definition.categoryId, nextBundledHash);
        }
      } catch {
        // A failed read or update must not stop synchronization of the other built-in Skills.
      }
    }
  }

  importFiles(input: ManagedSkillFileImport): ManagedSkillImportResult {
    const managedId = safeManagedSkillId(input.suggestedId);
    const validated = input.files.map((file) => ({ ...file, relativePath: safeRelativeSkillPath(file.relativePath) }));
    if (!validated.some((file) => file.relativePath.toLowerCase() === "skill.md")) {
      throw new Error("Downloaded Skill does not include SKILL.md.");
    }
    return this.importIntoStaging(managedId, input.origin, (stagingPath) => {
      for (const file of validated) {
        const targetPath = path.join(stagingPath, ...file.relativePath.split("/"));
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, file.contents);
        if (file.mode !== undefined && this.platform !== "win32") fs.chmodSync(targetPath, file.mode & 0o777);
      }
    });
  }

  replaceFiles(input: ManagedSkillFileImport): ManagedSkillImportResult {
    const managedId = safeManagedSkillId(input.suggestedId);
    const validated = input.files.map((file) => ({ ...file, relativePath: safeRelativeSkillPath(file.relativePath) }));
    if (!validated.some((file) => file.relativePath.toLowerCase() === "skill.md")) {
      throw new Error("Downloaded Skill does not include SKILL.md.");
    }
    return this.importIntoStaging(managedId, input.origin, (stagingPath) => {
      for (const file of validated) {
        const targetPath = path.join(stagingPath, ...file.relativePath.split("/"));
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, file.contents);
        if (file.mode !== undefined && this.platform !== "win32") fs.chmodSync(targetPath, file.mode & 0o777);
      }
    }, true);
  }

  updateTargets(
    managedId: string,
    targets: SkillInstallTarget[],
    forceTargets: SkillInstallTarget[] = [],
  ): ManagedSkillTargetUpdateResult {
    const skill = this.requireManagedSkill(managedId);
    const requestedTargets = new Set(targets);
    const requestedForceTargets = new Set(forceTargets);
    if (
      [...requestedTargets].some((target) => !INSTALL_TARGETS.includes(target))
      || [...requestedForceTargets].some((target) => !INSTALL_TARGETS.includes(target))
    ) {
      throw new Error("Unknown Skill installation target.");
    }
    if ([...requestedForceTargets].some((target) => !requestedTargets.has(target))) {
      throw new Error("A forced Skill installation target must also be selected.");
    }
    const installations = INSTALL_TARGETS.map((target) => this.inspectInstallation(managedId, target));
    const managedSkillRealPath = fs.realpathSync(skill.directoryPath);
    const physicalGroups = new Map<string, {
      key: string;
      path: string;
      installations: ManagedSkillInstallation[];
    }>();
    for (const installation of installations) {
      let physicalTargetPath: string;
      try {
        physicalTargetPath = physicalEntryPath(installation.path);
      } catch (error) {
        if (requestedTargets.has(installation.target) || installation.state === "installed") throw error;
        continue;
      }
      const physicalTargetKey = comparablePath(physicalTargetPath, this.platform);
      const group = physicalGroups.get(physicalTargetKey) ?? {
        key: physicalTargetKey,
        path: physicalTargetPath,
        installations: [],
      };
      group.installations.push(installation);
      physicalGroups.set(physicalTargetKey, group);
    }
    const targetPlans = [...physicalGroups.values()].map((group) => {
      const states = new Set(group.installations.map((installation) => installation.state));
      if (states.size !== 1) {
        throw new Error(
          `Refusing to update Skill targets ${group.installations.map((installation) => installation.target).join(", ")} because their shared physical path has inconsistent state.`,
        );
      }
      const requestedIntents = new Set(
        group.installations.map((installation) => requestedTargets.has(installation.target)),
      );
      if (requestedIntents.size !== 1) {
        throw new Error(
          `Refusing to update Skill targets ${group.installations.map((installation) => installation.target).join(", ")} because they resolve to the same path with different requested installation intent.`,
        );
      }
      const state = group.installations[0].state;
      const requested = requestedTargets.has(group.installations[0].target);
      if (
        state === "conflict"
        && requested
        && group.installations.some((installation) => !requestedForceTargets.has(installation.target))
      ) {
        throw new Error(
          `The ${group.installations.find((installation) => !requestedForceTargets.has(installation.target))!.target} Skill target conflicts with an existing path and requires explicit force installation.`,
        );
      }
      return {
        ...group,
        state,
        requested,
        representative: group.installations[0],
      };
    });
    const pathsToStage = targetPlans.filter((plan) =>
      (!plan.requested && plan.state === "installed")
      || (plan.requested && plan.state === "conflict"));
    const linksToCreate = targetPlans.filter((plan) =>
      plan.requested && (plan.state === "not-installed" || plan.state === "conflict"));
    for (const plan of [...pathsToStage, ...linksToCreate]) {
      if (pathsOverlap(plan.path, managedSkillRealPath, this.platform)) {
        throw new Error(`Refusing to update an overlapping managed Skill target at ${plan.representative.path}.`);
      }
    }

    const stagedPaths: Array<{ originalPath: string; backupPath: string }> = [];
    const createdLinks: typeof linksToCreate = [];
    try {
      for (const plan of pathsToStage) {
        const installation = plan.representative;
        if (
          comparablePath(physicalEntryPath(installation.path), this.platform)
          !== plan.key
        ) {
          throw new Error(`Refusing to update a ${installation.target} Skill target whose parent path changed.`);
        }
        const removingOwnedLink = !plan.requested;
        if (removingOwnedLink) {
          for (const alias of plan.installations) {
            if (this.inspectInstallation(managedId, alias.target).state !== "installed") {
              throw new Error(`Refusing to remove a ${alias.target} Skill link that is no longer owned by AgentRecall.`);
            }
          }
        }
        const backupPath = path.join(
          path.dirname(installation.path),
          `.${path.basename(installation.path)}.agent-recall-backup-${randomUUID()}`,
        );
        fs.renameSync(installation.path, backupPath);
        stagedPaths.push({ originalPath: installation.path, backupPath });
        if (removingOwnedLink && !symlinkPointsToDirectory(backupPath, skill.directoryPath)) {
          throw new Error(`Refusing to remove a ${installation.target} Skill path that changed during the update.`);
        }
      }
      for (const plan of linksToCreate) {
        const installation = plan.representative;
        fs.mkdirSync(path.dirname(installation.path), { recursive: true });
        if (
          comparablePath(physicalEntryPath(installation.path), this.platform)
          !== plan.key
        ) {
          throw new Error(`Refusing to install a ${installation.target} Skill target whose parent path changed.`);
        }
        fs.symlinkSync(skill.directoryPath, installation.path, managedSkillLinkType(this.platform));
        createdLinks.push(plan);
        for (const alias of plan.installations) {
          if (this.inspectInstallation(managedId, alias.target).state !== "installed") {
            throw new Error(`Managed Skill link verification failed for ${alias.target}.`);
          }
        }
      }
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const plan of [...createdLinks].reverse()) {
        const installation = plan.representative;
        try {
          const states = new Set(
            plan.installations.map((alias) => this.inspectInstallation(managedId, alias.target).state),
          );
          if (states.size === 1 && states.has("installed")) {
            fs.unlinkSync(installation.path);
          } else if (!(states.size === 1 && states.has("not-installed"))) {
            throw new Error(`Refusing to remove an unowned path while rolling back ${installation.target}.`);
          }
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      for (const staged of [...stagedPaths].reverse()) {
        try {
          if (lstatIfPresent(staged.originalPath)) {
            throw new Error(`Refusing to overwrite a path that appeared while restoring ${staged.originalPath}.`);
          }
          fs.renameSync(staged.backupPath, staged.originalPath);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          "Failed to update managed Skill targets and fully restore their previous state.",
        );
      }
      throw error;
    }

    const retainedBackupPaths: string[] = [];
    for (const staged of stagedPaths) {
      try {
        const stat = fs.lstatSync(staged.backupPath);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          fs.rmSync(staged.backupPath, { recursive: true, force: false });
        } else {
          fs.unlinkSync(staged.backupPath);
        }
      } catch {
        // The target update has committed. A cleanup failure must not roll
        // back after the requested visible state was reached. Report a backup
        // that still exists so the renderer can tell the user where it remains.
        try {
          fs.lstatSync(staged.backupPath);
          retainedBackupPaths.push(staged.backupPath);
        } catch (error) {
          if (!isMissingPathError(error)) retainedBackupPaths.push(staged.backupPath);
        }
      }
    }
    return {
      ...this.requireManagedSkill(managedId),
      retainedBackupPaths,
    };
  }

  delete(managedId: string): DeleteInstalledSkillResult {
    const normalizedId = safeManagedSkillId(managedId);
    if (normalizedId !== managedId) throw new Error("Unsafe managed Skill id.");
    const skill = this.requireManagedSkill(normalizedId);
    const managedSkillRealPath = path.resolve(fs.realpathSync(skill.directoryPath));
    const managedSkillStat = fs.lstatSync(skill.directoryPath);
    if (!managedSkillStat.isDirectory() || managedSkillStat.isSymbolicLink()) {
      throw new Error(`Refusing to delete managed Skill ${normalizedId} because its source is not a directory.`);
    }
    const realLibraryRoot = path.resolve(fs.realpathSync(this.libraryRoot));
    const metadataPath = this.metadataPath(normalizedId);
    const metadataStat = lstatIfPresent(metadataPath);
    if (metadataStat && !metadataStat.isFile()) {
      throw new Error(`Refusing to delete managed Skill ${normalizedId} because its metadata is not a regular file.`);
    }
    fs.accessSync(this.libraryRoot, fs.constants.W_OK);
    fs.accessSync(path.dirname(realLibraryRoot), fs.constants.W_OK);
    if (metadataStat) fs.accessSync(path.dirname(metadataPath), fs.constants.W_OK);

    const disabledBuiltinIdsBeforeDelete = this.readDisabledBuiltinIds();
    const shouldDisableBuiltin = skill.origin.kind === "builtin"
      && !disabledBuiltinIdsBeforeDelete.has(normalizedId);

    const ownedInstallations = new Map<string, {
      installation: ManagedSkillInstallation;
      stat: fs.Stats;
    }>();
    for (const target of INSTALL_TARGETS) {
      const previous = skill.installations.find((candidate) => candidate.target === target)!;
      const verified = this.inspectInstallation(normalizedId, target, true);
      if (previous.state === "installed" && verified.state !== "installed") {
        throw new Error(`Refusing to remove a ${target} Skill link that changed during deletion.`);
      }
      if (verified.state !== "installed") continue;
      const physicalPath = physicalEntryPath(verified.path);
      const physicalKey = comparablePath(physicalPath, this.platform);
      const stat = fs.lstatSync(verified.path);
      if (
        !stat.isSymbolicLink()
        || path.resolve(fs.realpathSync(verified.path)) !== managedSkillRealPath
      ) {
        throw new Error(`Refusing to remove a ${target} Skill link that changed during deletion.`);
      }
      fs.accessSync(path.dirname(verified.path), fs.constants.W_OK);
      const existing = ownedInstallations.get(physicalKey);
      if (existing) {
        if (!sameFileIdentity(existing.stat, stat)) {
          throw new Error(`Refusing to remove aliased Skill links whose shared path changed during deletion.`);
        }
        continue;
      }
      ownedInstallations.set(physicalKey, {
        installation: verified,
        stat,
      });
    }

    type DeleteStage = {
      originalPath: string;
      backupPath: string;
      movedStat: fs.Stats | null;
    };
    const stagedLinks: DeleteStage[] = [];
    let stagedSource: DeleteStage | null = null;
    let stagedMetadata: DeleteStage | null = null;
    const deleteToken = randomUUID();
    const libraryParent = path.dirname(realLibraryRoot);
    const backupStem = `.${path.basename(realLibraryRoot)}.agent-recall-delete-${deleteToken}`;
    const sourceBackupPath = path.join(libraryParent, backupStem);
    const metadataBackupPath = path.join(libraryParent, `${backupStem}.metadata`);

    if (shouldDisableBuiltin) {
      this.writeDisabledBuiltinIds(new Set([...disabledBuiltinIdsBeforeDelete, normalizedId]));
    }
    try {
      for (const [physicalKey, owned] of ownedInstallations) {
        const { installation } = owned;
        if (
          comparablePath(physicalEntryPath(installation.path), this.platform) !== physicalKey
        ) {
          throw new Error(`Refusing to remove a ${installation.target} Skill link whose parent path changed.`);
        }
        const currentStat = fs.lstatSync(installation.path);
        if (
          !sameFileIdentity(currentStat, owned.stat)
          || !currentStat.isSymbolicLink()
          || path.resolve(fs.realpathSync(installation.path)) !== managedSkillRealPath
        ) {
          throw new Error(`Refusing to remove a ${installation.target} Skill link that changed during deletion.`);
        }
        const backupPath = path.join(
          path.dirname(installation.path),
          `.${path.basename(installation.path)}.agent-recall-backup-${randomUUID()}`,
        );
        if (lstatIfPresent(backupPath)) {
          throw new Error(`Refusing to overwrite an existing Skill deletion backup at ${backupPath}.`);
        }
        const stage: DeleteStage = {
          originalPath: installation.path,
          backupPath,
          movedStat: null,
        };
        stagedLinks.push(stage);
        fs.renameSync(stage.originalPath, stage.backupPath);
        stage.movedStat = fs.lstatSync(stage.backupPath);
        if (
          !sameFileIdentity(stage.movedStat, owned.stat)
          || !stage.movedStat.isSymbolicLink()
          || !symlinkPointsToDirectory(stage.backupPath, skill.directoryPath)
        ) {
          throw new Error(`Refusing to remove a ${installation.target} Skill path that changed during deletion.`);
        }
      }

      if (lstatIfPresent(sourceBackupPath)) {
        throw new Error(`Refusing to overwrite an existing Skill deletion backup at ${sourceBackupPath}.`);
      }
      stagedSource = {
        originalPath: skill.directoryPath,
        backupPath: sourceBackupPath,
        movedStat: null,
      };
      fs.renameSync(stagedSource.originalPath, stagedSource.backupPath);
      stagedSource.movedStat = fs.lstatSync(stagedSource.backupPath);
      if (
        !sameFileIdentity(stagedSource.movedStat, managedSkillStat)
        || !stagedSource.movedStat.isDirectory()
        || stagedSource.movedStat.isSymbolicLink()
      ) {
        throw new Error(`Refusing to delete managed Skill ${normalizedId} because its source changed during deletion.`);
      }

      if (metadataStat) {
        if (lstatIfPresent(metadataBackupPath)) {
          throw new Error(`Refusing to overwrite an existing Skill deletion backup at ${metadataBackupPath}.`);
        }
        stagedMetadata = {
          originalPath: metadataPath,
          backupPath: metadataBackupPath,
          movedStat: null,
        };
        fs.renameSync(stagedMetadata.originalPath, stagedMetadata.backupPath);
        stagedMetadata.movedStat = fs.lstatSync(stagedMetadata.backupPath);
        if (
          !sameFileIdentity(stagedMetadata.movedStat, metadataStat)
          || !stagedMetadata.movedStat.isFile()
        ) {
          throw new Error(`Refusing to delete managed Skill ${normalizedId} because its metadata changed during deletion.`);
        }
      }
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      const restore = (stage: DeleteStage | null): boolean => {
        if (!stage) return true;
        try {
          const backupStat = lstatIfPresent(stage.backupPath);
          if (!backupStat) {
            if (!stage.movedStat && lstatIfPresent(stage.originalPath)) return true;
            throw new Error(`Cannot restore missing Skill deletion backup ${stage.backupPath}.`);
          }
          if (stage.movedStat && !sameFileIdentity(backupStat, stage.movedStat)) {
            throw new Error(`Refusing to restore a Skill deletion backup that changed at ${stage.backupPath}.`);
          }
          if (lstatIfPresent(stage.originalPath)) {
            throw new Error(`Refusing to overwrite a path that appeared while restoring ${stage.originalPath}.`);
          }
          fs.renameSync(stage.backupPath, stage.originalPath);
          if (
            stage.movedStat
            && !sameFileIdentity(fs.lstatSync(stage.originalPath), stage.movedStat)
          ) {
            throw new Error(`Skill deletion rollback verification failed for ${stage.originalPath}.`);
          }
          return true;
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
          return false;
        }
      };
      const sourceRestored = restore(stagedSource) && (() => {
        try {
          const restoredSourceStat = fs.lstatSync(skill.directoryPath);
          if (
            !sameFileIdentity(restoredSourceStat, managedSkillStat)
            || !restoredSourceStat.isDirectory()
            || restoredSourceStat.isSymbolicLink()
          ) {
            throw new Error(`Managed Skill source rollback verification failed for ${skill.directoryPath}.`);
          }
          return true;
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
          return false;
        }
      })();
      restore(stagedMetadata);
      if (sourceRestored) {
        for (const staged of [...stagedLinks].reverse()) restore(staged);
        if (shouldDisableBuiltin) {
          try {
            this.writeDisabledBuiltinIds(disabledBuiltinIdsBeforeDelete);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
      } else if (stagedLinks.length > 0) {
        rollbackErrors.push(new Error(
          "Skipped restoring installed Skill links because the managed Skill source was not safely restored.",
        ));
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          "Failed to delete the managed Skill and fully restore its previous state.",
        );
      }
      throw error;
    }

    const retainedBackupPaths: string[] = [];
    const cleanup = (stage: DeleteStage | null, recursive = false): void => {
      if (!stage?.movedStat) return;
      try {
        const backupStat = lstatIfPresent(stage.backupPath);
        if (!backupStat) return;
        if (!sameFileIdentity(backupStat, stage.movedStat)) {
          retainedBackupPaths.push(stage.backupPath);
          return;
        }
        if (recursive) {
          fs.rmSync(stage.backupPath, { recursive: true, force: false });
        } else {
          fs.unlinkSync(stage.backupPath);
        }
      } catch {
        // Deletion has committed. Hidden backups are deliberately retained
        // when cleanup cannot complete so the deleted state stays consistent.
        // Report any path that may remain so the renderer can tell the user.
        try {
          if (lstatIfPresent(stage.backupPath)) retainedBackupPaths.push(stage.backupPath);
        } catch {
          retainedBackupPaths.push(stage.backupPath);
        }
      }
    };
    for (const staged of stagedLinks) cleanup(staged);
    cleanup(stagedMetadata);
    cleanup(stagedSource, true);
    return {
      deletedPath: skill.directoryPath,
      skillName: skill.name,
      retainedBackupPaths,
    };
  }

  private importDirectory(
    managedId: string,
    sourceDirectory: string,
    origin: ManagedSkillOrigin,
    categoryId?: SkillCategoryId,
    replaceExisting = false,
    bundledContentHash?: string,
  ): ManagedSkillImportResult {
    return this.importIntoStaging(managedId, origin, (stagingPath) => {
      fs.cpSync(sourceDirectory, stagingPath, {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
    }, replaceExisting, categoryId, bundledContentHash);
  }

  private importIntoStaging(
    managedId: string,
    origin: ManagedSkillOrigin,
    populate: (stagingPath: string) => void,
    replaceExisting = false,
    categoryId?: SkillCategoryId,
    bundledContentHash?: string,
  ): ManagedSkillImportResult {
    fs.mkdirSync(this.libraryRoot, { recursive: true });
    const targetPath = this.managedSkillDirectory(managedId);
    const stagingPath = path.join(this.libraryRoot, `.staging-${managedId}-${randomUUID()}`);
    fs.rmSync(stagingPath, { recursive: true, force: true });
    try {
      populate(stagingPath);
      if (!fs.existsSync(path.join(stagingPath, "SKILL.md"))) {
        throw new Error("Imported Skill does not include SKILL.md.");
      }
      if (fs.existsSync(targetPath)) {
        if (directoryContentHash(targetPath) === directoryContentHash(stagingPath)) {
          fs.rmSync(stagingPath, { recursive: true, force: true });
          this.writeMetadata(managedId, origin, categoryId, bundledContentHash);
          return { status: "existing", managedId, skill: this.requireManagedSkill(managedId) };
        }
        if (!replaceExisting) {
          throw new Error(`Managed Skill ${managedId} already exists with different content.`);
        }
        const backupPath = path.join(this.libraryRoot, `.backup-${managedId}-${randomUUID()}`);
        fs.renameSync(targetPath, backupPath);
        try {
          fs.renameSync(stagingPath, targetPath);
          this.writeMetadata(managedId, origin, categoryId, bundledContentHash);
          fs.rmSync(backupPath, { recursive: true, force: true });
          return { status: "updated", managedId, skill: this.requireManagedSkill(managedId) };
        } catch (error) {
          fs.rmSync(targetPath, { recursive: true, force: true });
          if (fs.existsSync(backupPath)) fs.renameSync(backupPath, targetPath);
          throw error;
        }
      }
      fs.renameSync(stagingPath, targetPath);
      this.writeMetadata(managedId, origin, categoryId, bundledContentHash);
      return { status: "imported", managedId, skill: this.requireManagedSkill(managedId) };
    } catch (error) {
      fs.rmSync(stagingPath, { recursive: true, force: true });
      throw error;
    }
  }

  private requireManagedSkill(managedId: string): ManagedSkill {
    const skill = this.list().skills.find((candidate) => candidate.managedId === managedId);
    if (!skill) throw new Error(`Managed Skill ${managedId} could not be read after import.`);
    return skill;
  }

  private managedSkillDirectory(managedId: string): string {
    const target = path.resolve(this.libraryRoot, managedId);
    if (path.dirname(target) !== this.libraryRoot) throw new Error("Unsafe managed Skill id.");
    return target;
  }

  private metadataPath(managedId: string): string {
    return path.join(this.libraryRoot, ".metadata", `${managedId}.json`);
  }

  private disabledBuiltinsPath(): string {
    return path.join(this.libraryRoot, ".state", "disabled-builtins.json");
  }

  private readDisabledBuiltinIds(): Set<string> {
    try {
      const value = JSON.parse(fs.readFileSync(this.disabledBuiltinsPath(), "utf8")) as Partial<DisabledBuiltinSkillsState>;
      if (value.schemaVersion !== 1 || !Array.isArray(value.skillIds)) return new Set();
      const builtinIds = new Set(AGENT_RECALL_BUILTIN_SKILLS.map((definition) => definition.installId));
      return new Set(value.skillIds.filter((id): id is string => typeof id === "string" && builtinIds.has(id)));
    } catch {
      return new Set();
    }
  }

  private writeDisabledBuiltinIds(skillIds: Set<string>): void {
    const statePath = this.disabledBuiltinsPath();
    const temporaryPath = `${statePath}.${randomUUID()}.tmp`;
    const state: DisabledBuiltinSkillsState = {
      schemaVersion: 1,
      skillIds: [...skillIds].sort(),
    };
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, statePath);
  }

  private readMetadata(managedId: string): ManagedSkillMetadata | null {
    try {
      const value = JSON.parse(fs.readFileSync(this.metadataPath(managedId), "utf8")) as Partial<ManagedSkillMetadata>;
      if (value.schemaVersion !== 1 || value.managedId !== managedId || !isManagedSkillOrigin(value.origin)) return null;
      return {
        schemaVersion: 1,
        managedId,
        importedAt: typeof value.importedAt === "string" ? value.importedAt : "",
        origin: value.origin,
        categoryId: isSkillCategoryId(value.categoryId) ? value.categoryId : null,
        bundledContentHash: typeof value.bundledContentHash === "string" ? value.bundledContentHash : undefined,
      };
    } catch {
      return null;
    }
  }

  private writeMetadata(
    managedId: string,
    origin: ManagedSkillOrigin,
    categoryId?: SkillCategoryId,
    bundledContentHash?: string,
  ): void {
    const metadataPath = this.metadataPath(managedId);
    const temporaryPath = `${metadataPath}.${randomUUID()}.tmp`;
    const existing = this.readMetadata(managedId);
    const nextBundledHash = bundledContentHash ?? existing?.bundledContentHash;
    const metadata: ManagedSkillMetadata = {
      schemaVersion: 1,
      managedId,
      importedAt: existing?.importedAt || new Date(this.now()).toISOString(),
      origin,
      categoryId: categoryId ?? existing?.categoryId ?? null,
      ...(nextBundledHash ? { bundledContentHash: nextBundledHash } : {}),
    };
    fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
    fs.writeFileSync(temporaryPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, metadataPath);
  }

  private pointsIntoManagedLibrary(directoryPath: string): boolean {
    try {
      const realDirectory = fs.realpathSync(directoryPath);
      const relative = path.relative(this.libraryRoot, realDirectory);
      return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
    } catch {
      return false;
    }
  }

  private inspectInstallation(
    managedId: string,
    target: SkillInstallTarget,
    strict = false,
  ): ManagedSkillInstallation {
    const targetPath = this.installTargetPath(managedId, target);
    const detected = isAgentTargetDetected(target, this.homeDir, this.codexHome);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(targetPath);
    } catch (error) {
      if (strict && !isMissingPathError(error)) throw error;
      return {
        target,
        path: targetPath,
        state: isMissingPathError(error) ? "not-installed" : "conflict",
        detected,
      };
    }
    if (!stat.isSymbolicLink()) return { target, path: targetPath, state: "conflict", detected };
    try {
      const actual = path.resolve(fs.realpathSync(targetPath));
      const expected = path.resolve(fs.realpathSync(this.managedSkillDirectory(managedId)));
      return { target, path: targetPath, state: actual === expected ? "installed" : "conflict", detected };
    } catch (error) {
      if (strict && !isMissingPathError(error)) throw error;
      return { target, path: targetPath, state: "conflict", detected };
    }
  }

  private installTargetPath(managedId: string, target: SkillInstallTarget): string {
    return path.join(agentInstallTargetDir(target, this.homeDir, this.codexHome), managedId);
  }
}

function managedSkillLinkType(platform: NodeJS.Platform): "dir" | "junction" {
  return platform === "win32" ? "junction" : "dir";
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function lstatIfPresent(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function symlinkPointsToDirectory(linkPath: string, expectedDirectory: string): boolean {
  try {
    if (!fs.lstatSync(linkPath).isSymbolicLink()) return false;
    return path.resolve(fs.realpathSync(linkPath)) === path.resolve(fs.realpathSync(expectedDirectory));
  } catch {
    return false;
  }
}

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function physicalEntryPath(entryPath: string): string {
  const absoluteEntryPath = path.resolve(entryPath);
  let existingAncestor = path.dirname(absoluteEntryPath);
  const missingSegments: string[] = [];
  while (true) {
    try {
      return path.join(
        fs.realpathSync(existingAncestor),
        ...missingSegments,
        path.basename(absoluteEntryPath),
      );
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      if (lstatIfPresent(existingAncestor)) {
        throw new Error(`Cannot resolve the physical parent of Skill target ${entryPath}.`, { cause: error });
      }
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) throw error;
      missingSegments.unshift(path.basename(existingAncestor));
      existingAncestor = parent;
    }
  }
}

function comparablePath(targetPath: string, platform: NodeJS.Platform): string {
  const normalized = path.resolve(targetPath);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function pathsOverlap(left: string, right: string, platform: NodeJS.Platform): boolean {
  const normalizedLeft = comparablePath(left, platform);
  const normalizedRight = comparablePath(right, platform);
  const leftToRight = path.relative(normalizedLeft, normalizedRight);
  const rightToLeft = path.relative(normalizedRight, normalizedLeft);
  return leftToRight === ""
    || (leftToRight !== ".." && !leftToRight.startsWith(`..${path.sep}`) && !path.isAbsolute(leftToRight))
    || (rightToLeft !== ".." && !rightToLeft.startsWith(`..${path.sep}`) && !path.isAbsolute(rightToLeft));
}

function localSkillSourceLabel(source: SkillSource): string {
  if (source === "codex-shared" || source === "codex-system") return source === "codex-shared" ? "Shared" : "Codex System";
  if (source.startsWith("codex")) return "Codex";
  const agentName = source.split("-")[0];
  const entry = AGENT_SKILL_REGISTRY.find((candidate) => candidate.id === agentName);
  if (entry) return entry.label;
  return agentName;
}

function safeManagedSkillId(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (!normalized || normalized === "." || normalized === "..") throw new Error("Skill name cannot produce a safe managed id.");
  return normalized;
}

function safeRelativeSkillPath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || normalized.includes("\0")) {
    throw new Error("Unsafe Skill file path.");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Unsafe Skill file path.");
  }
  return segments.join("/");
}

function directoryContentHash(directoryPath: string): string {
  const root = path.resolve(directoryPath);
  const hash = createHash("sha256");
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const entryPath = path.join(current, entry.name);
      const relativePath = path.relative(root, entryPath).split(path.sep).join("/");
      hash.update(relativePath);
      hash.update("\0");
      if (entry.isDirectory()) {
        hash.update("directory\0");
        visit(entryPath);
      } else if (entry.isFile()) {
        hash.update("file\0");
        hash.update(fs.readFileSync(entryPath));
      } else if (entry.isSymbolicLink()) {
        hash.update("link\0");
        hash.update(fs.readlinkSync(entryPath));
      }
      hash.update("\0");
    }
  };
  visit(root);
  return hash.digest("hex");
}

function isManagedSkillOrigin(value: unknown): value is ManagedSkillOrigin {
  if (!value || typeof value !== "object") return false;
  const origin = value as Partial<ManagedSkillOrigin>;
  return (origin.kind === "local" || origin.kind === "skills-sh" || origin.kind === "remote" || origin.kind === "builtin")
    && typeof origin.label === "string";
}
