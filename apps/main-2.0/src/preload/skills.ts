import type { IpcRenderer } from "electron";
import type { DeleteInstalledSkillResult, InstalledSkillsSnapshot } from "../core/skill-manager";
import type { SkillAiSearchResult } from "../core/skill-ai-search";
import type {
  ManagedSkillImportResult,
  ManagedSkillTargetUpdateResult,
  SkillInstallTarget,
  SkillPackageFileContent,
  SkillPackageFileEntry,
} from "../core/managed-skill-library";
import type { SkillsShDetail, SkillsShPage } from "../core/skills-sh";
import type { SkillDiffSnapshot } from "../core/skill-diff";
import type { RemoteSkill, SkillSyncBatchResult, SkillSyncInstallResult, SkillSyncSnapshot, SkillSyncUploadOutcome } from "../core/skill-sync";
import type { SkillUsageRefreshStatus } from "../core/skill-usage";
import type { SkillTriggerLink } from "../core/session-store";
import type {
  LibrarySkillCreateResult,
  LibrarySkillDraft,
  SkillPerformanceDetail,
  SkillPerformanceOverview,
} from "../shared/ipc/skills";
import { SKILLS_IPC } from "../shared/ipc/skills";

export type SkillsIpcRenderer = Pick<IpcRenderer, "invoke">;

export function createSkillsApi(ipc: SkillsIpcRenderer) {
  return {
    listSkills: (): Promise<InstalledSkillsSnapshot> => ipc.invoke(SKILLS_IPC.list.channel),
    listSkillImportCandidates: (forceRefresh = false): Promise<InstalledSkillsSnapshot> => forceRefresh
      ? ipc.invoke(SKILLS_IPC.listImportCandidates.channel, true)
      : ipc.invoke(SKILLS_IPC.listImportCandidates.channel),
    importLocalSkills: (skillPaths: string[]): Promise<ManagedSkillImportResult[]> =>
      ipc.invoke(SKILLS_IPC.importLocal.channel, skillPaths),
    adoptLocalSkill: (skillPath: string, toggleTarget?: SkillInstallTarget): Promise<ManagedSkillTargetUpdateResult> =>
      toggleTarget
        ? ipc.invoke(SKILLS_IPC.adoptLocal.channel, skillPath, toggleTarget)
        : ipc.invoke(SKILLS_IPC.adoptLocal.channel, skillPath),
    importSkillFolder: (): Promise<ManagedSkillImportResult | null> =>
      ipc.invoke(SKILLS_IPC.importFolder.channel),
    listSkillFiles: (skillPath: string): Promise<SkillPackageFileEntry[]> =>
      ipc.invoke(SKILLS_IPC.listFiles.channel, skillPath),
    readSkillFile: (skillPath: string, relativePath: string): Promise<SkillPackageFileContent> =>
      ipc.invoke(SKILLS_IPC.readFile.channel, skillPath, relativePath),
    updateManagedSkillFile: (managedId: string, relativePath: string, content: string): Promise<SkillPackageFileContent> =>
      ipc.invoke(SKILLS_IPC.updateFile.channel, managedId, relativePath, content),
    openSkillFile: (skillPath: string): Promise<void> =>
      ipc.invoke(SKILLS_IPC.openFile.channel, skillPath),
    updateManagedSkillTargets: (
      managedId: string,
      targets: SkillInstallTarget[],
      forceTargets: SkillInstallTarget[] = [],
    ): Promise<ManagedSkillTargetUpdateResult> =>
      ipc.invoke(SKILLS_IPC.updateTargets.channel, managedId, targets, forceTargets),
    listDiscoveredSkills: (input: { page: number; query: string }): Promise<SkillsShPage> =>
      ipc.invoke(SKILLS_IPC.listDiscovered.channel, input),
    aiSearchDiscoveredSkills: (input: { query: string; language: "en" | "zh" }): Promise<SkillAiSearchResult> =>
      ipc.invoke(SKILLS_IPC.aiSearchDiscovered.channel, input),
    getDiscoveredSkill: (id: string): Promise<SkillsShDetail> => ipc.invoke(SKILLS_IPC.getDiscovered.channel, id),
    importDiscoveredSkill: (id: string): Promise<ManagedSkillImportResult> =>
      ipc.invoke(SKILLS_IPC.importDiscovered.channel, id),
    createLibrarySkill: (draft: LibrarySkillDraft): Promise<LibrarySkillCreateResult> => ipc.invoke(SKILLS_IPC.create.channel, draft),
    refreshSkillUsage: (): Promise<SkillUsageRefreshStatus> => ipc.invoke(SKILLS_IPC.refreshUsage.channel),
    getSkillSyncSnapshot: (): Promise<SkillSyncSnapshot> => ipc.invoke(SKILLS_IPC.getSyncSnapshot.channel),
    uploadSkillToSync: (skillPath: string, force?: boolean): Promise<SkillSyncUploadOutcome> =>
      ipc.invoke(SKILLS_IPC.upload.channel, skillPath, force),
    installSyncedSkill: (remoteSkillId: string): Promise<SkillSyncInstallResult> =>
      ipc.invoke(SKILLS_IPC.install.channel, remoteSkillId),
    downloadSyncedSkills: (fingerprints: string[]): Promise<SkillSyncBatchResult> =>
      ipc.invoke(SKILLS_IPC.downloadMany.channel, fingerprints),
    deleteSyncedSkills: (fingerprints: string[]): Promise<SkillSyncBatchResult> =>
      ipc.invoke(SKILLS_IPC.deleteMany.channel, fingerprints),
    getSyncedSkillVersion: (remoteSkillId: string): Promise<RemoteSkill> =>
      ipc.invoke(SKILLS_IPC.getVersion.channel, remoteSkillId),
    getSyncedSkillDiff: (localSkillPath: string | null, remoteSkillId: string | null): Promise<SkillDiffSnapshot> =>
      ipc.invoke(SKILLS_IPC.getDiff.channel, localSkillPath, remoteSkillId),
    copySkillSyncSetupSql: (): Promise<void> => ipc.invoke(SKILLS_IPC.copySetupSql.channel),
    copySkillPath: (skillPath: string): Promise<void> => ipc.invoke(SKILLS_IPC.copyPath.channel, skillPath),
    revealSkill: (targetPath: string): Promise<void> => ipc.invoke(SKILLS_IPC.reveal.channel, targetPath),
    deleteSkill: (skillPath: string): Promise<DeleteInstalledSkillResult> => ipc.invoke(SKILLS_IPC.delete.channel, skillPath),
    getSkillUsageHookStatus: (): Promise<boolean> => ipc.invoke(SKILLS_IPC.getUsageHookStatus.channel),
    installSkillUsageHook: (): Promise<string> => ipc.invoke(SKILLS_IPC.installUsageHook.channel),
    uninstallSkillUsageHook: (): Promise<string> => ipc.invoke(SKILLS_IPC.uninstallUsageHook.channel),
    listSkillTriggers: (options?: { skill?: string; limit?: number }): Promise<SkillTriggerLink[]> =>
      options ? ipc.invoke(SKILLS_IPC.listTriggers.channel, options) : ipc.invoke(SKILLS_IPC.listTriggers.channel),
    getSkillPerformanceOverview: (): Promise<SkillPerformanceOverview> => ipc.invoke(SKILLS_IPC.getPerformanceOverview.channel),
    getSkillPerformanceDetail: (skill: string): Promise<SkillPerformanceDetail> =>
      ipc.invoke(SKILLS_IPC.getPerformanceDetail.channel, skill),
  };
}

export type SkillsApi = ReturnType<typeof createSkillsApi>;
