import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AppSettings } from "../../core/platform";
import type {
  SkillSyncBinding,
  SkillTrigger,
} from "../../core/session-store";
import { runSkillAiSearch, type SkillAiSearchResult } from "../../core/skill-ai-search";
import {
  ManagedSkillLibrary,
  type ManagedSkillFileImport,
  type ManagedSkillImportResult,
  type ManagedSkillsSnapshot,
  type ManagedSkillTargetUpdateResult,
  type SkillInstallTarget,
  type SkillPackageFileContent,
  type SkillPackageFileEntry,
} from "../../core/managed-skill-library";
import {
  SkillsShClient,
  type SkillsShDetail,
  type SkillsShEntry,
  type SkillsShPage,
} from "../../core/skills-sh";
import {
  deleteInstalledSkill,
  installRemoteSkillLocally,
  isSyncableSkill,
  listInstalledSkills,
  portableSkillLocation,
  skillProjectDirsFromIndexedProjects,
  type DeleteInstalledSkillResult,
  type InstalledSkill,
  type InstalledSkillsSnapshot,
} from "../../core/skill-manager";
import { buildSkillDiffSnapshot, type SkillContentSnapshot, type SkillDiffSnapshot } from "../../core/skill-diff";
import {
  buildSkillSyncSetupSql,
  buildSkillVersionBasePayload,
  groupRemoteSkillVersions,
  skillSyncFilesFromMetadata,
  skillSyncFingerprint,
  skillSyncLocalContentHash,
  SupabaseSkillSyncClient,
  type RemoteSkill,
  type RemoteSkillVersion,
  type SkillSyncBatchResult,
  type SkillSyncInstallResult,
  type SkillSyncRelation,
  type SkillSyncSnapshot,
  type SkillSyncStatus,
  type SkillSyncUploadOutcome,
  type SkillVersionBasePayload,
} from "../../core/skill-sync";
import type { ProjectSummary } from "../../core/types";
import type {
  LibrarySkillCreateResult,
  LibrarySkillDraft,
} from "../../shared/ipc/skills";

export interface SkillUsageHookSetup {
  uninstallSkillUsageHook(options?: Record<string, unknown>): { status: string; detail?: string };
  skillUsageHookStatus(options?: Record<string, unknown>): { installed: boolean };
}

export interface SkillStorePort {
  listProjects(): Promise<ProjectSummary[]>;
  listSkillTriggers(since: number): Promise<SkillTrigger[]>;
  listSkillSyncBindings(): Promise<SkillSyncBinding[]>;
  getSkillSyncBindingForPortableIdentity(identity: string): Promise<SkillSyncBinding | null>;
  upsertSkillSyncBinding(binding: SkillSyncBinding): Promise<void>;
  deleteSkillSyncBindingsForRemoteIds(remoteIds: string[]): Promise<void>;
}

export interface SkillSyncClientPort {
  checkStatus(): Promise<SkillSyncStatus>;
  listRemoteSkillVersions(): Promise<RemoteSkillVersion[]>;
  uploadSkillVersion(base: SkillVersionBasePayload, version: number): Promise<RemoteSkill>;
  getRemoteSkill(remoteId: string): Promise<RemoteSkill>;
  deleteRemoteSkillVersions(remoteIds: string[]): Promise<string[]>;
}

export interface ManagedSkillLibraryPort {
  list(): ManagedSkillsSnapshot;
  listImportCandidates(projectDirs: string[]): InstalledSkillsSnapshot;
  importLocalSkill(skillPath: string, projectDirs?: string[]): ManagedSkillImportResult;
  adoptLocalSkill?(skillPath: string, toggleTarget?: SkillInstallTarget, projectDirs?: string[]): ManagedSkillTargetUpdateResult;
  importExternalDirectory?(directoryPath: string): ManagedSkillImportResult;
  listPackageFiles?(directoryPath: string): SkillPackageFileEntry[];
  readPackageFile?(directoryPath: string, relativePath: string): SkillPackageFileContent;
  updateManagedFile?(managedId: string, relativePath: string, content: string): SkillPackageFileContent;
  ensureBuiltinSkills(bundledSkillsPath: string): void;
  importFiles(input: ManagedSkillFileImport): ManagedSkillImportResult;
  replaceFiles(input: ManagedSkillFileImport): ManagedSkillImportResult;
  updateTargets(
    managedId: string,
    targets: SkillInstallTarget[],
    forceTargets?: SkillInstallTarget[],
  ): ManagedSkillTargetUpdateResult;
  delete(managedId: string): DeleteInstalledSkillResult;
}

export interface SkillsShClientPort {
  list(input: { page: number; query: string }): Promise<SkillsShPage>;
  getDetail(entry: SkillsShEntry): Promise<SkillsShDetail>;
}

export interface SkillServiceOperations {
  listInstalledSkills: typeof listInstalledSkills;
  skillProjectDirsFromIndexedProjects: typeof skillProjectDirsFromIndexedProjects;
  isSyncableSkill: typeof isSyncableSkill;
  portableSkillLocation: typeof portableSkillLocation;
  skillSyncLocalContentHash: typeof skillSyncLocalContentHash;
  skillSyncFingerprint: typeof skillSyncFingerprint;
  buildSkillVersionBasePayload: typeof buildSkillVersionBasePayload;
  groupRemoteSkillVersions: typeof groupRemoteSkillVersions;
  installRemoteSkillLocally: typeof installRemoteSkillLocally;
  skillSyncFilesFromMetadata: typeof skillSyncFilesFromMetadata;
  buildSkillDiffSnapshot: typeof buildSkillDiffSnapshot;
  deleteInstalledSkill: typeof deleteInstalledSkill;
  buildSkillSyncSetupSql: typeof buildSkillSyncSetupSql;
}

export interface SkillServiceDependencies {
  getStore(): SkillStorePort;
  getSettings(): AppSettings;
  getHookSetup(): SkillUsageHookSetup;
  createSyncClient?(options: { url: string; anonKey: string }): SkillSyncClientPort;
  copyText(text: string): void;
  revealPath(path: string): Promise<void>;
  openPath?(path: string): Promise<string>;
  pickSkillFolder?(): Promise<string | null>;
  now(): number;
  logError(message: string): void;
  managedLibrary?: ManagedSkillLibraryPort;
  skillsShClient?: SkillsShClientPort;
  /** One call to the AgentRecall model; returns its text answer. */
  executeAiSearch?(prompt: string): Promise<string>;
  libraryRoot?: string;
  skillsShCachePath?: string;
  homeDir?: string;
  codexHome?: string;
  operations?: Partial<SkillServiceOperations>;
}

const defaultOperations: SkillServiceOperations = {
  listInstalledSkills,
  skillProjectDirsFromIndexedProjects,
  isSyncableSkill,
  portableSkillLocation,
  skillSyncLocalContentHash,
  skillSyncFingerprint,
  buildSkillVersionBasePayload,
  groupRemoteSkillVersions,
  installRemoteSkillLocally,
  skillSyncFilesFromMetadata,
  buildSkillDiffSnapshot,
  deleteInstalledSkill,
  buildSkillSyncSetupSql,
};

export class SkillService {
  private readonly operations: SkillServiceOperations;
  private readonly managedLibrary: ManagedSkillLibraryPort | null;
  private readonly skillsShClient: SkillsShClientPort | null;
  private readonly discoveredSkills = new Map<string, SkillsShEntry>();
  private importCandidatesCache: InstalledSkillsSnapshot | null = null;

  constructor(private readonly dependencies: SkillServiceDependencies) {
    this.operations = { ...defaultOperations, ...dependencies.operations };
    const homeDir = dependencies.homeDir ?? os.homedir();
    this.managedLibrary = dependencies.managedLibrary ?? (dependencies.libraryRoot
      ? new ManagedSkillLibrary({
        libraryRoot: dependencies.libraryRoot,
        homeDir,
        codexHome: dependencies.codexHome,
      })
      : null);
    this.skillsShClient = dependencies.skillsShClient ?? (dependencies.skillsShCachePath
      ? new SkillsShClient({ cachePath: dependencies.skillsShCachePath })
      : null);
  }

  async listSkills(): Promise<InstalledSkillsSnapshot> {
    return this.managedLibrary
      ? this.managedLibrary.list()
      : this.operations.listInstalledSkills({ projectDirs: await this.projectDirs() });
  }

  async listImportCandidates(forceRefresh = false): Promise<InstalledSkillsSnapshot> {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    if (forceRefresh || !this.importCandidatesCache) {
      this.importCandidatesCache = this.managedLibrary.listImportCandidates(await this.projectDirs());
    }
    return this.importCandidatesCache;
  }

  async importLocalSkills(skillPaths: string[]): Promise<ManagedSkillImportResult[]> {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    const projectDirs = await this.projectDirs();
    const results = this.uniqueValues(skillPaths).map((skillPath) => this.managedLibrary!.importLocalSkill(skillPath, projectDirs));
    this.importCandidatesCache = null;
    return results;
  }

  async adoptLocalSkill(skillPath: string, toggleTarget?: SkillInstallTarget): Promise<ManagedSkillTargetUpdateResult> {
    if (!this.managedLibrary?.adoptLocalSkill) throw new Error("The managed Skill library is unavailable.");
    const projectDirs = await this.projectDirs();
    const result = this.managedLibrary.adoptLocalSkill(skillPath, toggleTarget, projectDirs);
    this.importCandidatesCache = null;
    return result;
  }

  async importSkillFolder(): Promise<ManagedSkillImportResult | null> {
    if (!this.managedLibrary?.importExternalDirectory) throw new Error("The managed Skill library is unavailable.");
    if (!this.dependencies.pickSkillFolder) throw new Error("Folder picker is unavailable.");
    const chosen = await this.dependencies.pickSkillFolder();
    if (!chosen) return null;
    const result = this.managedLibrary.importExternalDirectory(chosen);
    this.importCandidatesCache = null;
    return result;
  }

  async listSkillFiles(skillPath: string): Promise<SkillPackageFileEntry[]> {
    if (!this.managedLibrary?.listPackageFiles) return [];
    const skill = await this.findInstalledSkill(skillPath);
    return this.managedLibrary.listPackageFiles(skill.directoryPath);
  }

  async readSkillFile(skillPath: string, relativePath: string): Promise<SkillPackageFileContent> {
    if (!this.managedLibrary?.readPackageFile) throw new Error("The managed Skill library is unavailable.");
    const skill = await this.findInstalledSkill(skillPath);
    return this.managedLibrary.readPackageFile(skill.directoryPath, relativePath);
  }

  updateManagedSkillFile(managedId: string, relativePath: string, content: string): SkillPackageFileContent {
    if (!this.managedLibrary?.updateManagedFile) throw new Error("The managed Skill library is unavailable.");
    const result = this.managedLibrary.updateManagedFile(managedId, relativePath, content);
    this.importCandidatesCache = null;
    return result;
  }

  async openSkillFile(skillPath: string): Promise<void> {
    const targetPath = await this.resolveOpenableSkillFilePath(skillPath);
    if (!this.dependencies.openPath) {
      await this.dependencies.revealPath(targetPath);
      return;
    }
    const error = await this.dependencies.openPath(targetPath);
    if (error) throw new Error(error);
  }

  updateManagedSkillTargets(
    managedId: string,
    targets: SkillInstallTarget[],
    forceTargets: SkillInstallTarget[] = [],
  ): ManagedSkillTargetUpdateResult {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    const result = this.managedLibrary.updateTargets(managedId, targets, forceTargets);
    this.importCandidatesCache = null;
    return result;
  }

  async listDiscoveredSkills(input: { page: number; query: string }): Promise<SkillsShPage> {
    const client = this.requireSkillsShClient();
    const result = await client.list(input);
    this.rememberDiscoveredSkills(result.skills);
    return result;
  }

  async aiSearchDiscoveredSkills(input: { query: string; language: "en" | "zh" }): Promise<SkillAiSearchResult> {
    if (!this.dependencies.executeAiSearch) throw new Error("AI Skill exploration is unavailable.");
    const client = this.requireSkillsShClient();
    const result = await runSkillAiSearch(
      input,
      (query) => client.list({ page: 0, query }),
      (skill) => client.getDetail(skill),
      (prompt) => this.dependencies.executeAiSearch!(prompt),
    );
    this.rememberDiscoveredSkills(result.skills);
    return result;
  }

  private rememberDiscoveredSkills(entries: readonly SkillsShEntry[]): void {
    const maxDiscoveredSkills = 500;
    for (const entry of entries) {
      this.discoveredSkills.delete(entry.id);
      this.discoveredSkills.set(entry.id, entry);
      if (this.discoveredSkills.size > maxDiscoveredSkills) {
        const oldest = this.discoveredSkills.keys().next().value;
        if (oldest !== undefined) this.discoveredSkills.delete(oldest);
      }
    }
  }

  getDiscoveredSkill(id: string): Promise<SkillsShDetail> {
    const entry = this.discoveredSkills.get(id);
    if (!entry) throw new Error("This Skill is no longer in the current discovery results. Refresh and try again.");
    return this.requireSkillsShClient().getDetail(entry);
  }

  /** Adds Skill files that come from elsewhere in AgentRecall, such as a team Skill, to the managed library. Never replaces a different Skill with the same ID. */
  importSkillFiles(input: ManagedSkillFileImport): ManagedSkillImportResult {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    const result = this.managedLibrary.importFiles(input);
    this.importCandidatesCache = null;
    return result;
  }

  /**
   * Writes a Skill from text into the library, as when an experience card is promoted. An identical Skill
   * already in the library is reported as `existing`; a different one with the same ID is never replaced.
   */
  createLibrarySkill(draft: LibrarySkillDraft): LibrarySkillCreateResult {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    const description = draft.description.replace(/\s+/g, " ").trim();
    const contents = `---\nname: ${draft.id}\ndescription: ${JSON.stringify(description)}\n---\n\n${draft.body.trim()}\n`;
    const taken = this.managedLibrary.list().skills.some((skill) => skill.managedId === draft.id);
    try {
      const result = this.managedLibrary.importFiles({
        suggestedId: draft.id,
        origin: { kind: "local", label: draft.originLabel?.trim() || "经验卡" },
        files: [{ relativePath: "SKILL.md", contents, mode: 0o644 }],
      });
      this.importCandidatesCache = null;
      return { status: result.status === "existing" ? "existing" : "imported", managedId: result.managedId };
    } catch (error) {
      // Only an ID already in the library can collide; any other failure is a real error.
      if (taken) return { status: "conflict", managedId: draft.id };
      throw error;
    }
  }

  /** Where a library Skill's files live, for sharing it to a team. Throws when the library no longer has it. */
  librarySkillLocation(managedId: string): { directory: string; folder: string; name: string } {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    const skill = this.managedLibrary.list().skills.find((item) => item.managedId === managedId);
    if (!skill) throw new Error(`The Skill library no longer has ${managedId}.`);
    return { directory: path.dirname(skill.directoryPath), folder: path.basename(skill.directoryPath), name: skill.name };
  }

  async importDiscoveredSkill(id: string): Promise<ManagedSkillImportResult> {
    if (!this.managedLibrary) throw new Error("The managed Skill library is unavailable.");
    const detail = await this.getDiscoveredSkill(id);
    const result = this.managedLibrary.importFiles({
      suggestedId: detail.entry.skillId,
      origin: {
        kind: "skills-sh",
        label: "skills.sh",
        source: detail.entry.source,
        url: detail.entry.url,
      },
      files: detail.files,
    });
    this.importCandidatesCache = null;
    return result;
  }

  ensureBuiltinSkills(bundledSkillsPath: string): void {
    this.managedLibrary?.ensureBuiltinSkills(bundledSkillsPath);
    this.importCandidatesCache = null;
  }

  async getSyncSnapshot(): Promise<SkillSyncSnapshot> {
    const setupSql = this.operations.buildSkillSyncSetupSql();
    const settings = this.dependencies.getSettings();
    const store = this.dependencies.getStore();
    if (!this.syncConfigured(settings)) {
      return {
        status: {
          kind: "unconfigured",
          setupSql,
          remediation: "settings",
          message: "Configure Supabase URL and anon key in Settings to sync skills.",
        },
        remoteSkillGroups: [],
        bindings: await store.listSkillSyncBindings(),
        relations: [],
        scannedAt: this.dependencies.now(),
      };
    }
    const client = this.createSyncClient();
    const status = await client.checkStatus();
    const remoteSkillGroups = status.kind === "ready"
      ? this.operations.groupRemoteSkillVersions(await client.listRemoteSkillVersions())
      : [];
    const bindings = await store.listSkillSyncBindings();
    return {
      status,
      remoteSkillGroups,
      bindings,
      relations: status.kind === "ready"
        ? await this.buildSyncRelations((await this.listSkills()).skills, remoteSkillGroups, bindings)
        : [],
      scannedAt: this.dependencies.now(),
    };
  }

  async upload(skillPath: string, force = false): Promise<SkillSyncUploadOutcome> {
    const store = this.dependencies.getStore();
    const skill = await this.findInstalledSkill(skillPath);
    if (!this.operations.isSyncableSkill(skill)) throw new Error("Only user and shared Skills can be uploaded.");
    const location = this.operations.portableSkillLocation(skill);
    if (!location) throw new Error("Only user and shared Skills can be uploaded.");
    const client = this.createSyncClient();
    const fingerprint = this.operations.skillSyncFingerprint(skill);
    const { base, contentHash } = this.operations.buildSkillVersionBasePayload(skill);
    const remoteGroup = this.operations.groupRemoteSkillVersions(await client.listRemoteSkillVersions())
      .find((group) => group.fingerprint === fingerprint) ?? null;
    const latest = remoteGroup?.latest ?? null;
    if (latest && latest.contentHash === contentHash) {
      const binding = await this.persistBinding(skill.path, location.identity, latest.id, latest.updatedAt, latest.version, contentHash, "upload");
      return { status: "skipped", remoteSkillId: latest.id, binding, version: latest.version };
    }
    const existingBinding = await store.getSkillSyncBindingForPortableIdentity(location.identity);
    if (latest && !force && (!existingBinding?.lastContentHash || latest.contentHash !== existingBinding.lastContentHash)) {
      return {
        status: "needs-confirmation",
        conflict: {
          name: latest.name,
          agent: latest.agent,
          latestVersion: latest.version,
          latestSource: latest.source,
          latestPath: latest.relativePath ?? "",
        },
      };
    }
    const existingVersions = remoteGroup?.versions
      .filter((version) => version.localFingerprint === fingerprint)
      .map((version) => version.version) ?? [];
    const remoteSkill = await client.uploadSkillVersion(base, Math.max(0, ...existingVersions) + 1);
    const binding = await this.persistBinding(skill.path, location.identity, remoteSkill.id, remoteSkill.updatedAt, remoteSkill.version, contentHash, "upload");
    return { status: "uploaded", remoteSkill, binding, version: remoteSkill.version };
  }

  async install(remoteSkillId: string): Promise<SkillSyncInstallResult> {
    const remoteSkill = await this.createSyncClient().getRemoteSkill(remoteSkillId);
    if (remoteSkill.legacy || !remoteSkill.portableScope || !remoteSkill.relativePath) {
      throw new Error("This legacy Skill can only be previewed or deleted because its install location is uncertain.");
    }
    if (!this.managedLibrary) {
      const installed = this.operations.installRemoteSkillLocally(remoteSkill);
      const identity = `${remoteSkill.portableScope}/${remoteSkill.relativePath}`;
      const binding = await this.persistBinding(installed.installedPath, identity, remoteSkill.id, remoteSkill.updatedAt, remoteSkill.version, remoteSkill.contentHash, "download");
      return { remoteSkill, binding, installedPath: installed.installedPath, overwritten: installed.overwritten };
    }
    const suggestedId = remoteSkill.relativePath.split("/").filter(Boolean).at(-1) || remoteSkill.name;
    const existing = this.managedLibrary.list().skills.some((skill) => skill.managedId === suggestedId);
    const files = this.operations.skillSyncFilesFromMetadata(remoteSkill.metadata)
      .filter((file) => file.relativePath.toLowerCase() !== "skill.md")
      .map((file) => ({
        relativePath: file.relativePath,
        contents: Buffer.from(file.contentBase64, "base64"),
        mode: file.mode,
      }));
    const input: ManagedSkillFileImport = {
      suggestedId,
      origin: { kind: "remote", label: "Cloud sync" },
      files: [{ relativePath: "SKILL.md", contents: remoteSkill.markdown }, ...files],
    };
    const imported = existing ? this.managedLibrary.replaceFiles(input) : this.managedLibrary.importFiles(input);
    this.importCandidatesCache = null;
    const identity = `agent-recall-v2/${imported.managedId}`;
    const binding = await this.persistBinding(imported.skill.path, identity, remoteSkill.id, remoteSkill.updatedAt, remoteSkill.version, remoteSkill.contentHash, "download");
    return { remoteSkill, binding, installedPath: imported.skill.path, overwritten: existing };
  }

  getVersion(remoteSkillId: string): Promise<RemoteSkill> {
    return this.createSyncClient().getRemoteSkill(remoteSkillId);
  }

  async getDiff(localSkillPath: string | null, remoteSkillId: string | null): Promise<SkillDiffSnapshot> {
    let localSnapshot: SkillContentSnapshot | null = null;
    let remoteSnapshot: SkillContentSnapshot | null = null;
    if (localSkillPath) {
      const localSkill = await this.findInstalledSkill(localSkillPath);
      const { base, contentHash } = this.operations.buildSkillVersionBasePayload(localSkill);
      localSnapshot = { contentHash, files: this.operations.skillSyncFilesFromMetadata(base.metadata ?? {}) };
    }
    if (remoteSkillId) {
      const remoteSkill = await this.getVersion(remoteSkillId);
      const files = this.operations.skillSyncFilesFromMetadata(remoteSkill.metadata);
      remoteSnapshot = {
        contentHash: remoteSkill.contentHash,
        files: files.some((file) => file.relativePath === "SKILL.md")
          ? files
          : [{ relativePath: "SKILL.md", contentBase64: Buffer.from(remoteSkill.markdown, "utf8").toString("base64") }, ...files],
      };
    }
    return this.operations.buildSkillDiffSnapshot(localSnapshot, remoteSnapshot);
  }

  async downloadMany(fingerprints: string[]): Promise<SkillSyncBatchResult> {
    const requested = this.uniqueValues(fingerprints);
    const snapshot = await this.getSyncSnapshot();
    const groups = new Map(snapshot.remoteSkillGroups.map((group) => [group.fingerprint, group]));
    const relations = new Map((snapshot.relations ?? []).flatMap((relation) =>
      relation.remoteFingerprint ? [[relation.remoteFingerprint, relation] as const] : []));
    const result = this.emptyBatchResult(requested.length);
    await this.runBounded(requested, 4, async (fingerprint) => {
      const group = groups.get(fingerprint);
      const relation = relations.get(fingerprint);
      if (!group || !relation) {
        result.skipped.push({ id: fingerprint, reason: "Remote Skill no longer exists." });
      } else if (relation.state === "legacy") {
        result.skipped.push({ id: fingerprint, reason: "Legacy record has no safe install location." });
      } else if (relation.state === "synced" || relation.state === "local-newer") {
        result.skipped.push({ id: fingerprint, reason: relation.state === "synced" ? "Already synced." : "Local version is newer." });
      } else if (relation.state === "conflict") {
        result.conflicts.push(fingerprint);
      } else {
        try {
          await this.install(group.latest.id);
          result.succeeded.push(fingerprint);
        } catch (error) {
          result.failures.push({ id: fingerprint, message: error instanceof Error ? error.message : String(error) });
        }
      }
    });
    return result;
  }

  async deleteMany(fingerprints: string[]): Promise<SkillSyncBatchResult> {
    const requested = this.uniqueValues(fingerprints);
    const client = this.createSyncClient();
    const groups = new Map(this.operations.groupRemoteSkillVersions(await client.listRemoteSkillVersions())
      .map((group) => [group.fingerprint, group]));
    const result = this.emptyBatchResult(requested.length);
    await this.runBounded(requested, 4, async (fingerprint) => {
      try {
        const group = groups.get(fingerprint);
        if (!group) {
          result.skipped.push({ id: fingerprint, reason: "Remote Skill no longer exists." });
          return;
        }
        const deletedIds = await client.deleteRemoteSkillVersions(group.versions.map((version) => version.id));
        if (deletedIds.length === 0) {
          result.skipped.push({ id: fingerprint, reason: "Remote Skill no longer exists." });
        } else {
          await this.dependencies.getStore().deleteSkillSyncBindingsForRemoteIds(deletedIds);
          result.succeeded.push(fingerprint);
        }
      } catch (error) {
        result.failures.push({ id: fingerprint, message: error instanceof Error ? error.message : String(error) });
      }
    });
    return result;
  }

  copySetupSql(): void {
    this.dependencies.copyText(this.operations.buildSkillSyncSetupSql());
  }

  async copyPath(skillPath: string): Promise<void> {
    this.dependencies.copyText((await this.findInstalledSkill(skillPath)).path);
  }

  async reveal(skillPath: string): Promise<void> {
    const skill = await this.findInstalledSkill(skillPath);
    const normalized = path.resolve(skillPath);
    const target = path.resolve(skill.directoryPath) === normalized ? skill.directoryPath : skill.path;
    await this.dependencies.revealPath(target);
  }

  async delete(skillPath: string): Promise<DeleteInstalledSkillResult> {
    if (this.managedLibrary) {
      const normalized = path.resolve(skillPath);
      const skill = this.managedLibrary.list().skills.find((item) =>
        path.resolve(item.path) === normalized || path.resolve(item.directoryPath) === normalized);
      if (skill) {
        const result = this.managedLibrary.delete(skill.managedId);
        this.importCandidatesCache = null;
        return result;
      }
    }
    const projectDirs = this.operations.skillProjectDirsFromIndexedProjects(
      await this.dependencies.getStore().listProjects(),
    );
    let result: DeleteInstalledSkillResult;
    try {
      result = this.operations.deleteInstalledSkill(skillPath, {
        homeDir: this.dependencies.homeDir,
        codexHome: this.dependencies.codexHome,
        projectDirs,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== "Skill is no longer installed or is outside managed roots.") throw error;
      const fallback = this.deleteProjectSkillFallback(skillPath, projectDirs);
      if (!fallback) throw error;
      result = fallback;
    }
    this.importCandidatesCache = null;
    return result;
  }

  private deleteProjectSkillFallback(
    skillPath: string,
    projectDirs: string[],
  ): DeleteInstalledSkillResult | null {
    if (!this.managedLibrary) return null;
    const normalized = path.resolve(skillPath);
    const skill = this.managedLibrary.listImportCandidates(projectDirs).skills.find((item) =>
      item.source.endsWith("-project")
      && (path.resolve(item.path) === normalized || path.resolve(item.directoryPath) === normalized));
    if (!skill) return null;
    const directoryPath = path.resolve(skill.directoryPath);
    const rootPath = path.resolve(skill.rootPath);
    const relativeToRoot = path.relative(rootPath, directoryPath);
    if (!relativeToRoot || relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
      throw new Error("Refusing to delete an unsafe skill directory.");
    }
    // Verify the resolved real path stays inside the project skill root before recursive removal.
    const stat = fs.lstatSync(directoryPath);
    if (!stat.isSymbolicLink()) {
      const rootReal = fs.realpathSync(rootPath);
      const dirReal = fs.realpathSync(directoryPath);
      const realRelative = path.relative(rootReal, dirReal);
      if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
        throw new Error("Refusing to delete an unsafe skill directory.");
      }
    }
    fs.rmSync(directoryPath, { recursive: true, force: false });
    return { deletedPath: directoryPath, skillName: skill.name, retainedBackupPaths: [] };
  }

  async listSkillTriggers(days: number): Promise<SkillTrigger[]> {
    return this.dependencies.getStore().listSkillTriggers(this.dependencies.now() - days * 86_400_000);
  }

  /** Earlier versions recorded Skill use through a hook in the Claude Code settings; Sessions already hold it. */
  removeUsageHook(): void {
    try {
      const hook = this.dependencies.getHookSetup();
      if (!hook.skillUsageHookStatus().installed) return;
      const result = hook.uninstallSkillUsageHook();
      if (result.status === "error") throw new Error(result.detail);
    } catch (error) {
      this.dependencies.logError(`Failed to remove the Skill usage hook: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private syncConfigured(settings: AppSettings): boolean {
    return Boolean(settings.skillSyncEnabled && settings.skillSyncSupabaseUrl && settings.skillSyncSupabaseAnonKey);
  }

  private async projectDirs(): Promise<string[]> {
    return this.operations.skillProjectDirsFromIndexedProjects(
      await this.dependencies.getStore().listProjects(),
    );
  }

  private requireSkillsShClient(): SkillsShClientPort {
    if (!this.skillsShClient) throw new Error("Skill discovery is unavailable.");
    return this.skillsShClient;
  }

  private createSyncClient(): SkillSyncClientPort {
    const settings = this.dependencies.getSettings();
    if (!this.syncConfigured(settings)) throw new Error("Supabase skill sync is not configured.");
    const options = { url: settings.skillSyncSupabaseUrl, anonKey: settings.skillSyncSupabaseAnonKey };
    return this.dependencies.createSyncClient?.(options) ?? new SupabaseSkillSyncClient(options);
  }

  private async findInstalledSkill(skillPath: string): Promise<InstalledSkill> {
    const normalized = path.resolve(skillPath);
    const installed = (await this.listSkills()).skills;
    const installedSkill = installed.find((item) =>
      path.resolve(item.path) === normalized || path.resolve(item.directoryPath) === normalized);
    if (installedSkill) return installedSkill;
    const localSkill = this.managedLibrary
      ? (await this.listImportCandidates()).skills.find((item) =>
        path.resolve(item.path) === normalized || path.resolve(item.directoryPath) === normalized)
      : null;
    if (!localSkill) throw new Error("Skill is no longer installed or is outside managed roots.");
    return localSkill;
  }

  private async resolveOpenableSkillFilePath(skillPath: string): Promise<string> {
    const normalized = path.resolve(skillPath);
    const allSkills = [
      ...(await this.listSkills()).skills,
      ...(this.managedLibrary ? (await this.listImportCandidates()).skills : []),
    ];
    const exact = allSkills.find((item) =>
      path.resolve(item.path) === normalized || path.resolve(item.directoryPath) === normalized);
    if (exact) return exact.path;
    const owner = allSkills.find((item) => {
      const relative = path.relative(path.resolve(item.directoryPath), normalized);
      return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
    });
    if (!owner) throw new Error("Skill is no longer installed or is outside managed roots.");
    const ownerReal = fs.realpathSync(path.resolve(owner.directoryPath));
    const targetReal = fs.realpathSync(normalized);
    const realRelative = path.relative(ownerReal, targetReal);
    if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
      throw new Error("Refusing to open a file outside the skill directory.");
    }
    return normalized;
  }

  private async buildSyncRelations(
    skills: InstalledSkill[],
    remoteGroups: SkillSyncSnapshot["remoteSkillGroups"],
    bindings: SkillSyncBinding[],
  ): Promise<SkillSyncRelation[]> {
    const syncable = skills.flatMap((skill) => {
      const location = this.operations.portableSkillLocation(skill);
      return location ? [{ skill, location }] : [];
    });
    const local = await Promise.all(syncable.map(async (entry) => ({
      ...entry,
      contentHash: await this.operations.skillSyncLocalContentHash(entry.skill),
    })));
    const localsByIdentity = new Map(local.map((entry) => [entry.location.identity, entry]));
    const bindingsByIdentity = new Map(bindings.flatMap((binding) =>
      binding.portableIdentity ? [[binding.portableIdentity, binding] as const] : []));
    const used = new Set<string>();
    const relations: SkillSyncRelation[] = [];
    for (const group of remoteGroups) {
      const identity = group.portableScope && group.relativePath
        ? `${group.portableScope}/${group.relativePath}`
        : `legacy:${group.fingerprint}`;
      const localEntry = group.legacy ? null : localsByIdentity.get(identity) ?? null;
      const binding = bindingsByIdentity.get(identity);
      if (localEntry) used.add(identity);
      let state: SkillSyncRelation["state"];
      if (group.legacy) state = "legacy";
      else if (!localEntry) state = "remote-only";
      else if (localEntry.contentHash === group.latest.contentHash) state = "synced";
      else if (!binding?.lastContentHash) state = "conflict";
      else {
        const localChanged = localEntry.contentHash !== binding.lastContentHash;
        const remoteChanged = group.latest.contentHash !== binding.lastContentHash;
        state = localChanged && remoteChanged ? "conflict" : localChanged ? "local-newer" : remoteChanged ? "remote-newer" : "synced";
      }
      relations.push({
        identity,
        localSkillPath: localEntry?.skill.path ?? null,
        localContentHash: localEntry?.contentHash ?? "",
        remoteFingerprint: group.fingerprint,
        remoteLatestId: group.latest.id,
        remoteContentHash: group.latest.contentHash,
        state,
      });
    }
    for (const entry of local) {
      if (!used.has(entry.location.identity)) {
        relations.push({
          identity: entry.location.identity,
          localSkillPath: entry.skill.path,
          localContentHash: entry.contentHash,
          remoteFingerprint: null,
          remoteLatestId: null,
          remoteContentHash: "",
          state: "local-only",
        });
      }
    }
    return relations;
  }

  private async persistBinding(
    localSkillPath: string,
    portableIdentity: string,
    remoteSkillId: string,
    remoteUpdatedAt: string,
    remoteVersion: number,
    lastContentHash: string,
    direction: "upload" | "download",
  ): Promise<SkillSyncBinding> {
    const binding: SkillSyncBinding = {
      localSkillPath,
      portableIdentity,
      remoteSkillId,
      remoteUpdatedAt,
      remoteVersion,
      lastContentHash,
      lastSyncedAt: this.dependencies.now(),
      direction,
    };
    await this.dependencies.getStore().upsertSkillSyncBinding(binding);
    return binding;
  }

  private uniqueValues(values: string[]): string[] {
    return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  }

  private emptyBatchResult(requested: number): SkillSyncBatchResult {
    return { requested, succeeded: [], skipped: [], conflicts: [], failures: [] };
  }

  private async runBounded<T>(items: T[], concurrency: number, action: (item: T) => Promise<void>): Promise<void> {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
      while (cursor < items.length) await action(items[cursor++]);
    });
    await Promise.all(workers);
  }
}
