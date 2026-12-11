import { clipboard, ipcMain, shell } from "electron";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

import { activateDesktopAppForSource } from "../../core/app-focus";
import { legacyMemoryManifestPointerPath } from "../../core/app-paths";
import { indexMigratedSessionFile } from "../../core/indexer";
import { assertMigrationTargetEnabled, migrationTargetDescriptor } from "../../core/migration-targets";
import type { AppSettings, AppSettingsUpdate } from "../../core/platform";
import { fetchRemoteSessionMessagePage } from "../../core/remote-sync";
import { setLiveSessionTerminalTitle } from "../../core/session-focus";
import { writeMigratedSession } from "../../core/session-migration-writers";
import type { SessionStore } from "../../core/session-store";
import { setSessionCustomTitleAndSyncTerminal } from "../../core/session-title-sync";
import type { SqliteDatabase } from "../../core/sqlite/database";
import type {
  ProjectQueryOptions,
  ProjectSummary,
  SearchOptions,
  SessionEnvironment,
  SessionStatsOptions,
} from "../../core/types";
import type { NativeDialogs } from "../desktop/native-dialogs";
import type { DeepSeekWebWindowController, QuickSearchWindowController } from "../desktop/quick-search-window";
import type { MainWindowController } from "../desktop/main-window";
import { refreshApplicationMenuZoom } from "../application-menu";
import type { AgentMcpCatalogService } from "../services/agent-mcp-catalog-service";
import type { AgentModelService } from "../services/agent-model-service";
import type { AppUpdateService } from "../services/app-update-service";
import type { NativeAutomationService } from "../services/automation-service";
import { materializeEvaluationArtifactFile } from "../services/evaluation-artifact-file";
import type { ExperienceCardService } from "../services/experience-card-service";
import type { InstructionCatalogService } from "../services/instruction-catalog-service";
import type { IslandService } from "../services/island-service";
import { LegacyMemoryDataService } from "../services/legacy-memory-data-service";
import type { ModelGatewayService } from "../services/model-gateway-service";
import type { ProviderService } from "../services/provider-service";
import type { QuotaService } from "../services/quota-service";
import type { RemoteSessionAccess } from "../services/remote-session-access";
import { pathIsDirectory, type SessionMigrationCoordinator } from "../services/remote-session-migration";
import type { RemoteSessionService } from "../services/remote-session-service";
import type { SessionAiService } from "../services/session-ai-service";
import { SessionCatalogService } from "../services/session-catalog-service";
import { SessionCommandService } from "../services/session-command-service";
import type { SessionIndexingRuntime } from "../services/session-indexing-runtime";
import type { SkillService } from "../services/skill-service";
import { createTeamSessionRepository } from "../services/sqlite-storage";
import type { SshCommandOptions } from "../services/ssh-command-service";
import { TeamSessionDownloads } from "../services/team-session-downloads";
import { TeamSessionSharing } from "../services/team-session-sharing";
import { TeamWorkspaceService } from "../services/team-workspace-service";
import { registerAgentMcpIpc } from "./agent-mcp";
import { registerAgentModelIpc } from "./agent-model";
import { registerAppUpdateIpc } from "./app-update";
import { registerAutomationIpc } from "./automation";
import { registerCoreIpc } from "./core-ipc";
import { registerDiscoveryIpc, type DiscoveryIpcService } from "./discovery";
import { registerExperienceCardsIpc } from "./experience-cards";
import { registerInstructionsIpc } from "./instructions";
import { registerIslandIpc } from "./island";
import { registerLegacyMemoryDataIpc } from "./legacy-memory-data";
import { registerModelGatewayIpc } from "./model-gateway";
import { registerProvidersIpc } from "./providers";
import { registerQuotaIpc } from "./quota";
import { combineIpcDisposers } from "./register-ipc-handler";
import { registerRemoteSessionsIpc } from "./remote-sessions";
import { registerSessionCatalogIpc } from "./session-catalog";
import { registerSessionCommandIpc } from "./session-commands";
import { registerSkillsIpc } from "./skills";
import { registerTeamWorkspaceIpc } from "./team-workspace";

export interface RegisterDesktopIpcDependencies {
  mainDir: string;
  homePath: string;
  appDataPath: string;
  userDataPath: string;
  connectionUrl: string;
  appDatabase: SqliteDatabase;
  store: SessionStore;
  automationService: NativeAutomationService;
  experienceCardService: ExperienceCardService;
  islandService: IslandService;
  modelGatewayService: ModelGatewayService;
  appUpdateService: AppUpdateService;
  quotaService: QuotaService;
  providerService: ProviderService;
  skillService: SkillService;
  remoteSessionService: RemoteSessionService;
  remoteSessionAccess: RemoteSessionAccess;
  sessionAiService: SessionAiService;
  sessionMigration: SessionMigrationCoordinator;
  agentModelService: AgentModelService;
  instructionCatalogService: InstructionCatalogService;
  agentMcpCatalogService: AgentMcpCatalogService;
  indexingRuntime: SessionIndexingRuntime;
  nativeDialogs: NativeDialogs;
  mainWindow: MainWindowController;
  quickSearchWindow: QuickSearchWindowController;
  deepSeekWebWindow: DeepSeekWebWindowController;
  getSettings(): AppSettings;
  applySettingsUpdate(update: AppSettingsUpdate): Promise<AppSettings>;
  setInterfaceZoom(factor: unknown): number;
  listVisibleProjects(options?: ProjectQueryOptions): Promise<ProjectSummary[]>;
  visibleSearchOptions(options?: SearchOptions): SearchOptions;
  visibleStatsOptions(options?: SessionStatsOptions): SessionStatsOptions;
  visibleProjectOptions(): { excludeSubagents: boolean };
  runSshSessionCommand(environment: SessionEnvironment, remoteCommand: string, options?: SshCommandOptions): Promise<string>;
  runSshHealthCommand(environment: SessionEnvironment, remoteCommand: string): Promise<string>;
}

export interface RegisteredDesktopIpc {
  teamWorkspaceService: TeamWorkspaceService;
  dispose(): void;
}

function createDiscoveryService(store: SessionStore): DiscoveryIpcService {
  return {
    listSavedSearches: () => store.listSavedSearches(),
    createSavedSearch: (name, options) => store.createSavedSearch(name, options),
    deleteSavedSearch: (id) => store.deleteSavedSearch(id),
    touchSavedSearch: (id) => store.touchSavedSearch(id),
    listRecentSearches: (limit) => store.listRecentSearches(limit),
    searchHistory: (query, limit) => store.searchHistory(query, limit),
    clearSearchHistory: () => store.clearSearchHistory(),
    recordSearch: (query, resultCount, options) => store.recordSearch(query, resultCount, options),
    getSessionFamily: (sessionKey) => store.getSessionFamily(sessionKey),
  };
}

function liveSessionOptionsFromSettings(settings: AppSettings, fresh = false) {
  return {
    fresh,
    includeTrae: settings.includeTrae,
    includeQoder: settings.includeQoder,
    includeOpenClaw: settings.includeOpenClaw,
    includeHermes: settings.includeHermes,
    includeOpenCode: settings.includeOpenCode,
    includeZcode: settings.includeZcode,
    includeCursor: settings.includeCursorAgent,
    includeCodeBuddy: settings.includeCodeBuddyCli,
    includeCodeWiz: settings.includeCodeWizCli,
    includeOmp: settings.includeOmp,
  };
}

export function registerDesktopIpc(deps: RegisterDesktopIpcDependencies): RegisteredDesktopIpc {
  const {
    mainDir,
    homePath,
    appDataPath,
    userDataPath,
    connectionUrl,
    appDatabase,
    store,
    automationService,
    experienceCardService,
    islandService,
    modelGatewayService,
    appUpdateService,
    quotaService,
    providerService,
    skillService,
    remoteSessionService,
    remoteSessionAccess,
    sessionAiService,
    sessionMigration,
    agentModelService,
    instructionCatalogService,
    agentMcpCatalogService,
    indexingRuntime,
    nativeDialogs,
    mainWindow,
    quickSearchWindow,
    deepSeekWebWindow,
    getSettings,
    applySettingsUpdate,
    setInterfaceZoom,
    listVisibleProjects,
    visibleSearchOptions,
    visibleStatsOptions,
    visibleProjectOptions,
    runSshSessionCommand,
    runSshHealthCommand,
  } = deps;

  const teamSharing = new TeamSessionSharing({
    cache: createTeamSessionRepository(appDatabase),
    store,
    ensureDetails: (key) => remoteSessionAccess.ensureDetails(key),
    confirm: (owner, message) => nativeDialogs.confirmTeamOperation(owner, message),
    restore: async (owner, target, session, signal) => {
      assertMigrationTargetEnabled(target, getSettings());
      const projectPath = await nativeDialogs.chooseFolderFromOwnerWindow(
        owner,
        {
          title: `导出为 ${migrationTargetDescriptor(target).label} Session`,
          message: "选择继续工作时使用的目录。会在本机创建新的 Agent 会话，原会话保持不变；历史工具记录不执行。",
          buttonLabel: "创建 Session",
          properties: ["openDirectory"],
        },
        signal,
      );
      if (!projectPath) return null;
      if (!(await pathIsDirectory(projectPath))) throw new Error("工作目录不存在，请重新选择。");
      signal.throwIfAborted();
      const written = await writeMigratedSession({
        target,
        session: { ...session, projectPath },
        ...(process.env.AGENT_RECALL_MIGRATION_HOME ? { homeDir: process.env.AGENT_RECALL_MIGRATION_HOME } : {}),
      });
      // The native file is committed. Index failure must not invite a duplicate export.
      try {
        indexingRuntime.setIndexStatus(await indexMigratedSessionFile(store, target, written.filePath, written.sessionId));
      } catch (error) {
        console.warn("Shared session created; local indexing failed", error);
        return `Session 已创建，但列表更新失败。请刷新 Session 页面，无需再次导出。文件：${written.filePath}`;
      }
      return `已创建 ${migrationTargetDescriptor(target).label} Session「${session.title}」，可在 Session 页面选择 Resume。`;
    },
    save: (owner, bytes, suggestedName) =>
      nativeDialogs.saveFromOwnerWindow(owner, bytes, { title: "导出共享会话", defaultPath: suggestedName }),
  });

  const teamWorkspaceService = new TeamWorkspaceService(
    process.env.AGENTRECALL_HOME ?? path.join(homedir(), ".agentrecall-cli"),
    {
      chooseFolder: (owner) => nativeDialogs.chooseFolderFromOwnerWindow(owner, { title: "选择本地目录", properties: ["openDirectory"] }),
      confirm: (owner, message) => nativeDialogs.confirmTeamOperation(owner, message),
      saveFile: (owner, bytes, suggestedName) => nativeDialogs.saveFromOwnerWindow(owner, bytes, {
        title: "导出 Skill",
        defaultPath: suggestedName,
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      }),
    },
    teamSharing,
    TeamSessionDownloads.worker(path.join(mainDir, "team-session-download-worker.js"), connectionUrl),
    {
      add: (input) => skillService.importSkillFiles(input),
      locate: (managedId) => skillService.librarySkillLocation(managedId),
    },
  );

  registerSessionCatalogIpc(ipcMain, new SessionCatalogService({
    store,
    listProjects: listVisibleProjects,
    visibleSearchOptions,
    visibleStatsOptions,
    visibleProjectOptions,
    ensureRemoteDetails: (sessionKey) => remoteSessionAccess.ensureDetails(sessionKey),
    hasRemoteDetails: (sessionKey) => remoteSessionAccess.hasHydratedDetails(sessionKey),
    requireWslEnvironment: (session) => remoteSessionAccess.requireWslEnvironment(session),
    requireSshEnvironment: (session) => remoteSessionAccess.requireRemoteSshEnvironment(session),
    fetchRemoteMessages: (environment, session, offset, limit) =>
      fetchRemoteSessionMessagePage(environment, session, offset, limit, {
        ...(environment.kind === "ssh" ? { runSsh: runSshSessionCommand } : {}),
      }),
    loadLiveSessions: (fresh = false) => indexingRuntime.loadAllLiveSessions(liveSessionOptionsFromSettings(getSettings(), fresh)),
    refreshIndex: () => indexingRuntime.runIndexSync(true),
    getIndexStatus: () => indexingRuntime.getIndexStatus(),
    setCustomTitle: (sessionKey, title) =>
      setSessionCustomTitleAndSyncTerminal(sessionKey, title, {
        getSession: (key) => store.getSession(key),
        setCustomTitle: (key, customTitle) => store.setCustomTitle(key, customTitle),
        loadLiveSessions: () => indexingRuntime.loadLocalLiveSessions(liveSessionOptionsFromSettings(getSettings())),
        setLiveTerminalTitle: (pid, displayTitle) => setLiveSessionTerminalTitle(pid, displayTitle),
        onSyncError: (error) => console.warn("[terminal-title] Could not synchronize live terminal title.", error),
      }),
  }));

  registerAppUpdateIpc(ipcMain, appUpdateService);
  registerQuotaIpc(ipcMain, quotaService);
  registerProvidersIpc(ipcMain, providerService, (target, defaultPath) =>
    nativeDialogs.chooseProviderConfigDirectory(target, defaultPath),
  );
  registerSkillsIpc(ipcMain, skillService);
  registerDiscoveryIpc(ipcMain, createDiscoveryService(store));
  registerRemoteSessionsIpc(ipcMain, remoteSessionService);
  registerSessionCommandIpc(ipcMain, new SessionCommandService({
    store,
    remoteAccess: remoteSessionAccess,
    getSettings,
    loadLiveSessions: () => indexingRuntime.loadLocalLiveSessions({
      includeTrae: getSettings().includeTrae,
      includeQoder: getSettings().includeQoder,
    }),
    copyText: (text) => clipboard.writeText(text),
    openExternal: (url) => shell.openExternal(url),
    openDeepSeekWebSession: (sessionId) => deepSeekWebWindow.showSession(sessionId),
    activateRunningDeepSeekDesktop: async () =>
      (await activateDesktopAppForSource("deepseek-cli", { runningOnly: true })).activated,
    chooseMarkdownPath: (defaultFileName) => nativeDialogs.chooseMarkdownExportPath(defaultFileName),
    chooseJsonFormat: () => nativeDialogs.chooseJsonExportFormat(),
    chooseJsonPath: (defaultFileName) => nativeDialogs.chooseJsonExportPath(defaultFileName),
    writeTextFile: (filePath, content) => fs.writeFile(filePath, content, "utf-8"),
    showJsonExportNotice: (exportPath, fidelity) => nativeDialogs.showJsonExportNotice(exportPath, fidelity),
  }));

  const dispose = combineIpcDisposers([
    registerAutomationIpc({
      ipc: ipcMain,
      service: automationService,
      send: (channel, payload) => mainWindow.send(channel, payload),
      pickDirectory: (defaultPath) => nativeDialogs.pickAutomationDirectory(defaultPath),
      openEvaluationArtifact: async ({ runId, resultId }) => {
        const run = await automationService.evaluations.getRun(runId);
        if (!run) throw new Error(`Evaluation run was not found: ${runId}`);
        const experiment = (await automationService.evaluations.listExperiments())
          .find((item) => item.id === run.experimentId);
        const filePath = await materializeEvaluationArtifactFile({
          userDataPath,
          run,
          experimentName: experiment?.name || run.experimentId,
          resultId,
        });
        const error = await shell.openPath(filePath);
        if (error) throw new Error(`The evaluation artifact could not be opened: ${error}`);
        return filePath;
      },
    }),
    registerCoreIpc(ipcMain, {
      store,
      providerService,
      remoteSessionAccess,
      sessionAiService,
      sessionMigration,
      ensureRemoteEnvironmentLifecycle: () => indexingRuntime.ensureRemoteEnvironmentLifecycle(),
      runSshHealthCommand,
      getSettings,
      applySettingsUpdate,
      setInterfaceZoom,
      refreshApplicationMenuZoom,
      openQuickSearchSession: async (sessionKey) => {
        const session = await store.getSession(sessionKey);
        if (!session) throw new Error("Session was not found.");
        await store.markOpened(sessionKey);
        quickSearchWindow.hide();
        mainWindow.show();
        mainWindow.send("open-session", sessionKey);
      },
      appDataPath,
      userDataPath,
      emitEnvironmentsUpdated: () => indexingRuntime.emitEnvironmentsUpdated(),
    }),
    registerLegacyMemoryDataIpc(ipcMain, new LegacyMemoryDataService({
      dataDir: path.join(userDataPath, "openviking"),
      pointerPath: legacyMemoryManifestPointerPath(homePath),
    })),
    registerExperienceCardsIpc(ipcMain, experienceCardService),
    registerAgentModelIpc(ipcMain, agentModelService),
    registerInstructionsIpc(ipcMain, instructionCatalogService),
    registerAgentMcpIpc(ipcMain, agentMcpCatalogService),
    registerIslandIpc(ipcMain, islandService),
    registerModelGatewayIpc(ipcMain, modelGatewayService),
    registerTeamWorkspaceIpc(ipcMain, teamWorkspaceService),
  ]);

  return { teamWorkspaceService, dispose };
}
