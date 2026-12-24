import { connectSqliteDatabase } from "./services/sqlite-storage";
import type { SqliteDatabase } from "../core/sqlite/database";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  net,
  safeStorage,
  shell,
} from "electron";
import Store from "electron-store";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { mergeCodexDesktopProjects, readCodexDesktopProjects } from "../core/codex-projects";
import { connectDesktopSessionBackend, type DesktopSessionBackend, type SessionDatabaseRuntime } from "./session-backend-client";
import { createStartupTaskScheduler } from "./startup-tasks";
import { createInterfaceZoomController } from "./interface-zoom";
import { installApplicationMenu } from "./application-menu";
import {
  defaultSettings,
  mergeAppSettings,
  stampExperienceCardsEnabledAt,
  normalizeTerminal,
  revealInFileManager,
  type AppSettings,
  type AppSettingsUpdate,
} from "../core/platform";
import { loadUsageQuotaSnapshot } from "../core/quota";
import { repairLegacyAgentRecallCodexRollouts } from "../core/codex-migration-repair";
import { writeDatabaseUrlPointer, writeSkillLibraryPointer } from "../core/app-paths";
import { SessionStore } from "../core/session-store";
import {
  INITIAL_INDEX_DELAY_MS,
  INITIAL_PROVIDER_RESTORE_DELAY_MS,
  INITIAL_SESSION_SYNC_QUEUE_START_DELAY_MS,
} from "../core/refresh-policy";
import { globalShortcutLabel, normalizeGlobalShortcut } from "../core/shortcuts";
import { APP_UPDATE_EVENTS } from "../shared/ipc/app-update";
import { QUOTA_EVENTS } from "../shared/ipc/quota";
import { ISLAND_SNAPSHOT_CHANNEL, SHARE_SESSION_TO_TEAM_CHANNEL } from "../shared/ipc/island";
import { GATEWAY_SNAPSHOT_CHANNEL } from "../shared/ipc/model-gateway";
import { registerDesktopIpc } from "./ipc/register-all-ipc";
import { IslandService } from "./services/island-service";
import { ModelGatewayService } from "./services/model-gateway-service";
import { ModelDiagnosticsService } from "./services/model-diagnostics-service";
import type { TeamWorkspaceService } from "./services/team-workspace-service";
import {
  AppUpdateService,
  InstalledRuntimeMonitor,
  launchDetachedAppUpdateInstaller,
  type AppUpdateClient,
} from "./services/app-update-service";
import { SshCommandService, type SshCommandOptions } from "./services/ssh-command-service";
import { SshCredentialService } from "./services/ssh-credential-service";
import { AgentModelService } from "./services/agent-model-service";
import { completeWithAgentModel, type AgentModelReply } from "../core/agent-model";
import { AGENT_MODEL_CUSTOM_PROVIDER } from "../core/agent-model-config";
import { InstructionCatalogService } from "./services/instruction-catalog-service";
import { AgentMcpCatalogService } from "./services/agent-mcp-catalog-service";
import { createCachedAgentModelImportsScanner } from "../core/agent-model-imports";
import { ExperienceCardService } from "./services/experience-card-service";
import type { NativeAutomationService } from "./services/automation-service";
import { createConfiguredAutomationService, createMcpClientManager, type McpSetup } from "./services/automation-bootstrap";
import { createSessionAiService } from "./services/session-ai-service";
import { createSessionIndexingRuntime, enabledRemoteOptionalSources } from "./services/session-indexing-runtime";
import { SessionStatsService } from "./services/session-stats-service";
import { SimilarSessionService } from "./services/similar-session-service";
import { SIMILAR } from "../shared/ipc/similar-sessions";
import { createSessionMigrationCoordinator } from "./services/remote-session-migration";
import { ProviderService } from "./services/provider-service";
import { collectAndProbePoolQuotas, resolvePersistedKeySalt } from "./services/pool-quota-collector";
import {
  codexAuthPath,
  createPoolQuotaCache,
  createQuotaCache,
  QuotaService,
  readCodexAuthIdentity,
  watchQuotaAuthFile,
} from "./services/quota-service";
import { RemoteSessionService, type SessionSyncHookSetup } from "./services/remote-session-service";
import { SkillService, type SkillUsageHookSetup } from "./services/skill-service";
import { RemoteSessionAccess } from "./services/remote-session-access";
import { bootstrapApplicationPaths } from "./app-path-bootstrap";
import { createMainWindowController } from "./desktop/main-window";
import { createWindowBoundsController } from "./desktop/window-bounds";
import { createNativeDialogs } from "./desktop/native-dialogs";
import { createIslandOverlayWindowPort, islandConfigFromSettings } from "./desktop/island-overlay";
import { createDeepSeekWebWindowController, createQuickSearchWindowController } from "./desktop/quick-search-window";
import { applyDockVisibility, createTrayController } from "./desktop/tray-and-dock";
import type {
  ProjectQueryOptions,
  ProjectSummary,
  SearchOptions,
  SessionEnvironment,
  SessionStatsOptions,
} from "../core/types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(__dirname, "../preload/index.mjs");
const PRODUCT_NAME = "AgentRecall";
// Electron's internal name also participates in persistent/native identity.
// Keep it independent of the visible product name and packaged plist labels.
const APPLICATION_IDENTITY = "agent-recall-v2";
const releaseUpdateRuntime = process.env.AGENT_RECALL_RELEASE_BUILD === "1";

// Shared CommonJS installers in bin/ (sibling of out/) are loaded lazily so the
// bundler leaves them external and generated hooks point back at bin/*.cjs.
const requireCjs = createRequire(import.meta.url);
const SKILL_USAGE_HOOK_SETUP_PATH = path.join(__dirname, "../../bin/setup-skill-usage-hook.cjs");
const SESSION_SYNC_HOOK_SETUP_PATH = path.join(__dirname, "../../bin/setup-session-sync-hook.cjs");
const LEGACY_MEMORY_HOOK_CLEANUP_PATH = path.join(__dirname, "../../bin/remove-legacy-memory-hooks.cjs");
const MCP_SETUP_PATH = path.join(__dirname, "../../bin/setup-mcp.cjs");
const UPDATE_CLIENT_PATH = path.join(__dirname, "../../bin/update-client.cjs");
const APPLY_UPDATE_PATH = path.join(__dirname, "../../bin/apply-update.cjs");
const APP_ENTRY_PATH = fileURLToPath(import.meta.url);
const NPM_LAUNCHER_PATH = path.join(__dirname, "../../bin/agent-recall.cjs");

interface LegacyMemoryHookCleanup {
  removeLegacyMemoryHooks(options: { homeDir: string }):
    | { status: "removed" | "unchanged" }
    | { status: "error"; detail: string };
}

const loadSkillUsageHookSetup = (): SkillUsageHookSetup => requireCjs(SKILL_USAGE_HOOK_SETUP_PATH) as SkillUsageHookSetup;
const loadSessionSyncHookSetup = (): SessionSyncHookSetup => requireCjs(SESSION_SYNC_HOOK_SETUP_PATH) as SessionSyncHookSetup;
const loadMcpSetup = (): McpSetup => requireCjs(MCP_SETUP_PATH) as McpSetup;
const loadUpdateClient = (): AppUpdateClient => requireCjs(UPDATE_CLIENT_PATH) as AppUpdateClient;

if (process.env.AGENT_RECALL_USE_MOCK_KEYCHAIN === "1") {
  app.commandLine.appendSwitch("use-mock-keychain");
}
app.setName(APPLICATION_IDENTITY);
app.setAppUserModelId("dev.zszz3.agent-recall-v2");
bootstrapApplicationPaths({
  app,
  userDataName: APPLICATION_IDENTITY,
  legacyProductNames: [],
});

let islandService: IslandService | null = null;
let modelGatewayService: ModelGatewayService | null = null;
let modelDiagnostics: ModelDiagnosticsService;
let lastGatewayRunning = false;
let automationService: NativeAutomationService | null = null;
let experienceCardService: ExperienceCardService | null = null;
let teamWorkspaceService: TeamWorkspaceService | null = null;
let disposeRegisteredIpc: (() => void) | null = null;
let automationQuitReady = false;
let automationQuitStarted = false;
let databaseRuntime: SessionDatabaseRuntime | null = null;
let databaseRuntimeStartup: Promise<SessionDatabaseRuntime> | null = null;
let appDatabase: SqliteDatabase | null = null;
let sessionStats: SessionStatsService | null = null;
let similarSessions: SimilarSessionService | null = null;
let sessionBackend: DesktopSessionBackend | null = null;
let store: SessionStore;
let quotaService: QuotaService;

const startupTasks = createStartupTaskScheduler(() => automationQuitStarted);
const windowBounds = createWindowBoundsController();
const mainWindow = createMainWindowController({
  productName: PRODUCT_NAME,
  preloadPath: PRELOAD_PATH,
  rendererUrl: process.env.ELECTRON_RENDERER_URL,
  rendererHtmlPath: path.join(__dirname, "../renderer/index.html"),
  windowBounds,
});
const nativeDialogs = createNativeDialogs({ getMainWindow: () => mainWindow.getWindow() });
const deepSeekWebWindow = createDeepSeekWebWindowController();
const quickSearchWindow = createQuickSearchWindowController({
  preloadPath: PRELOAD_PATH,
  rendererUrl: process.env.ELECTRON_RENDERER_URL,
  rendererHtmlPath: path.join(__dirname, "../renderer/quick-search.html"),
  onDidFinishLoad: (window) => interfaceZoomController.applyTo(window),
});
const interfaceZoomController = createInterfaceZoomController(() => [mainWindow.getWindow(), quickSearchWindow.getWindow()]);

const settingsStore = new Store<AppSettings>({ defaults: defaultSettings });
migrateLegacySourceSettings();
const modelGatewayStore = new Store<Record<string, unknown>>({ name: "model-gateway", defaults: {} });
const sshCredentialStore = new Store<{ passwords: Record<string, string> }>({
  name: "ssh-credentials",
  defaults: { passwords: {} },
});
const sshCredentialService = new SshCredentialService(sshCredentialStore, safeStorage);
const sshCommandService = new SshCommandService({
  getPassword: (environmentId) => sshCredentialService.getPassword(environmentId),
});

const runSshSessionCommand = (environment: SessionEnvironment, remoteCommand: string, options?: SshCommandOptions): Promise<string> =>
  sshCommandService.run(environment, remoteCommand, options);
const runSshHealthCommand = (environment: SessionEnvironment, remoteCommand: string): Promise<string> =>
  sshCommandService.run(environment, remoteCommand, { maxBuffer: 512 * 1024, timeout: 20_000 });
const runSshWithInput = (environment: SessionEnvironment, remoteCommand: string, input: string): Promise<string> =>
  sshCommandService.run(environment, remoteCommand, { input, maxBuffer: 128 * 1024 * 1024, timeout: 90_000 });

const mcpClients = createMcpClientManager({ loadMcpSetup, homePath: app.getPath("home") });

/**
 * Settings files written before StepCode was removed and Qoder IDE joined Qoder keep those keys,
 * and `settingsStore.set(object)` never deletes keys it does not overwrite. An enabled Qoder IDE
 * toggle carries over to `includeQoder` once; the keys are then dropped so a later Qoder toggle sticks.
 */
function migrateLegacySourceSettings(): void {
  const stored: Record<string, unknown> = Object.fromEntries(Object.entries(settingsStore.store));
  if (stored.includeQoderIde === true) settingsStore.set("includeQoder", true);
  for (const key of ["includeStepcode", "stepcodeBinary", "includeQoderIde"]) {
    if (key in stored) settingsStore.delete(key as keyof AppSettings);
  }
}

function getSettings(): AppSettings {
  const settings = mergeAppSettings(defaultSettings, settingsStore.store);
  return {
    ...settings,
    globalShortcut: normalizeGlobalShortcut(settings.globalShortcut),
    defaultTerminal: normalizeTerminal(settings.defaultTerminal),
  };
}

const indexingRuntime = createSessionIndexingRuntime({
  mainDir: __dirname,
  isQuitting: () => automationQuitStarted,
  getStore: () => store,
  getSettings,
  getSessionBackend: () => sessionBackend,
  sshCommandService,
  sshCredentialService,
  sendIndexStatus: (status) => mainWindow.send("index-status", status),
  sendEnvironmentsUpdated: (environments) => mainWindow.send("environments-updated", environments),
  onIndexCompleted: () => {
    // The service owns this run and aborts it on quit; it never rejects.
    void experienceCardService?.afterIndexRun();
    similarSessions?.indexPending();
  },
});

async function applySettingsUpdate(settings: AppSettingsUpdate): Promise<AppSettings> {
  const previous = getSettings();
  const next = stampExperienceCardsEnabledAt(previous, mergeAppSettings(previous, settings), new Date());
  if (next.globalShortcut !== previous.globalShortcut && !mainWindow.registerGlobalShortcut(next.globalShortcut)) {
    throw new Error(
      `Shortcut ${globalShortcutLabel(next.globalShortcut)} could not be registered. It may be used by another app.`,
    );
  }
  if ("remoteSyncEnabled" in settings && !next.remoteSyncEnabled) remoteSessionService.disableSync();
  await providerService.persistKeysFromUpdate(settings, next);
  settingsStore.set(providerService.removeStoredKeys(next));
  if ("wslPollingIntervalMs" in settings) indexingRuntime.updateWslPollingInterval(next.wslPollingIntervalMs);
  if ("autoCheckUpdates" in settings) await appUpdateService.setAutoCheckEnabled(next.autoCheckUpdates);
  await indexingRuntime.pruneDisabledOptionalSources(next);
  if ("showInDock" in settings) applyDockVisibility(next.showInDock, __dirname);
  if (
    "islandEnabled" in settings
    || "islandSoundEnabled" in settings
    || "islandSuppressWhenFocused" in settings
    || "islandAutoCollapseSeconds" in settings
  ) {
    islandService?.applyConfig(islandConfigFromSettings(next));
    trayController.refreshMenu();
  }
  experienceCardService?.settingsChanged();
  if ("semanticIndexEnabled" in settings) similarSessions?.settingsChanged();
  return providerService.addStoredKeys(next);
}

const trayController = createTrayController({
  productName: PRODUCT_NAME,
  mainDir: __dirname,
  getSettings,
  isGatewayRunning: () => lastGatewayRunning,
  onOpenMain: () => mainWindow.show(),
  onShowQuickSearch: () => quickSearchWindow.show(),
  onToggleIsland: (nextEnabled) => void applySettingsUpdate({ islandEnabled: nextEnabled }),
  onToggleGateway: (nextEnabled) => {
    void modelGatewayService?.setEnabled(nextEnabled).catch((error) => {
      console.error(`Failed to toggle local model gateway: ${error instanceof Error ? error.message : String(error)}`);
    });
  },
  onRefresh: () => void indexingRuntime.runIndexSync(true),
  onQuit: () => app.quit(),
});

const appUpdateService = new AppUpdateService({
  getClient: loadUpdateClient,
  releaseRuntime: releaseUpdateRuntime,
  getAutoCheckEnabled: () => getSettings().autoCheckUpdates,
  autoCheckDisabled: () => process.env.AGENT_RECALL_NO_UPDATE_CHECK === "1",
  publishStatus: (status) => mainWindow.send(APP_UPDATE_EVENTS.status, status),
  publishProgress: (progress) => mainWindow.send(APP_UPDATE_EVENTS.progress, progress),
  stageInstaller: (manifest, onProgress) => loadUpdateClient().stageUpdate(manifest, {
    nodePath: process.env.AGENT_RECALL_NODE_PATH,
    onProgress,
  }),
  launchInstaller: (staged) => launchDetachedAppUpdateInstaller(staged, { applyUpdatePath: APPLY_UPDATE_PATH }),
  requestQuit: () => app.quit(),
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  showMessageBox: (options) => {
    const owner = mainWindow.getWindow();
    return owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
  },
  copyText: (text) => clipboard.writeText(text),
  openExternal: (url) => shell.openExternal(url),
  processId: process.pid,
  logError: (message) => console.error(message),
});

const installedRuntimeMonitor = releaseUpdateRuntime && process.env.AGENT_RECALL_NODE_PATH
  ? new InstalledRuntimeMonitor({
      appEntryPath: APP_ENTRY_PATH,
      electronPath: process.execPath,
      launcherPath: NPM_LAUNCHER_PATH,
      nodePath: process.env.AGENT_RECALL_NODE_PATH,
      requestQuit: () => app.quit(),
      logError: (message) => console.error(message),
    })
  : null;

const providerService = new ProviderService({
  getSettings,
  keys: {
    get: (target, providerId) => store.getApiProviderKey(target, providerId),
    set: (target, providerId, apiKey) => store.setApiProviderKey(target, providerId, apiKey),
  },
  settings: {
    has: (settingPath) => settingsStore.has(settingPath as never),
    get: (settingPath) => settingsStore.get(settingPath as never),
    set: (settingPath, value) => settingsStore.set(settingPath as never, value as never),
  },
  logError: (message) => console.error(message),
});

const scanCachedAgentModelImports = createCachedAgentModelImportsScanner(() => app.getPath("home"), process.env);

const agentModelService = new AgentModelService({
  config: () => getSettings().agentModel,
  onCompletion: (config, apiKey) => modelDiagnostics.recordAgentModel(config, apiKey),
  keys: {
    get: (providerId) => store.getApiProviderKey("agent", providerId),
    set: (providerId, apiKey) => store.setApiProviderKey("agent", providerId, apiKey),
  },
  scanImports: () => scanCachedAgentModelImports(),
});

async function completeForAgentRecall(prompt: string, signal?: AbortSignal): Promise<AgentModelReply> {
  const gatewayRoute = await modelGatewayService?.resolveAgentRecallRoute();
  if (gatewayRoute) {
    const api = gatewayRoute.protocol === "anthropic"
      ? "anthropic-messages"
      : gatewayRoute.protocol === "openai_responses"
        ? "openai-responses"
        : "openai-completions";
    const timeout = AbortSignal.timeout(5 * 60_000);
    const reply = await completeWithAgentModel(
      { provider: AGENT_MODEL_CUSTOM_PROVIDER, api, baseUrl: gatewayRoute.baseUrl, model: gatewayRoute.model },
      gatewayRoute.apiKey,
      prompt,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    modelDiagnostics.recordRelay(gatewayRoute);
    return reply;
  }
  return agentModelService.complete(prompt, signal);
}

const visibleSearchOptions = (options: SearchOptions = {}): SearchOptions => ({
  ...options,
  excludeSubagents: true,
  excludeEmptyCodexSessions: true,
});
const visibleStatsOptions = (options: SessionStatsOptions = {}): SessionStatsOptions => ({ ...options, excludeSubagents: true });
const visibleProjectOptions = (): { excludeSubagents: boolean } => ({ excludeSubagents: true });
const codexDesktopHome = (): string => process.env.CODEX_HOME?.trim() || path.join(app.getPath("home"), ".codex");

async function listVisibleProjects(options: ProjectQueryOptions = {}): Promise<ProjectSummary[]> {
  const indexed = await store.listProjects(options);
  if (options.origin === "agentrecall" || options.origin === "automatic") return indexed;
  if (options.environmentId && options.environmentId !== "all" && options.environmentId !== "local") return indexed;
  return mergeCodexDesktopProjects(indexed, await readCodexDesktopProjects(codexDesktopHome()));
}

const fileCatalogDependencies = {
  home: app.getPath("home"),
  env: process.env,
  localProjects: async () => (await listVisibleProjects({ environmentId: "local" }))
    .filter((project) => project.environmentId === "local")
    .map((project) => project.path),
  openPath: (file: string) => shell.openPath(file),
  revealPath: (file: string) => shell.showItemInFolder(file),
};
const instructionCatalogService = new InstructionCatalogService(fileCatalogDependencies);
const agentMcpCatalogService = new AgentMcpCatalogService(fileCatalogDependencies);

const skillLibraryRoot = path.join(app.getPath("userData"), "skills");
const skillService = new SkillService({
  getStore: () => store,
  getSettings,
  getHookSetup: loadSkillUsageHookSetup,
  libraryRoot: skillLibraryRoot,
  skillsShCachePath: path.join(app.getPath("userData"), "cache", "skills-sh.json"),
  homeDir: app.getPath("home"),
  codexHome: process.env.CODEX_HOME,
  executeAiSearch: async (prompt) => (await completeForAgentRecall(prompt)).text,
  copyText: (text) => clipboard.writeText(text),
  revealPath: (targetPath) => revealInFileManager(targetPath),
  openPath: (targetPath) => shell.openPath(targetPath),
  pickSkillFolder: async () => {
    const owner = BrowserWindow.getFocusedWindow() ?? mainWindow.getWindow();
    const options = { properties: ["openDirectory"] as Array<"openDirectory"> };
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  },
  now: () => Date.now(),
  logError: (message) => console.error(message),
});

try {
  skillService.ensureBuiltinSkills(path.join(app.getAppPath(), "assets", "bundled-skills"));
} catch (error) {
  console.error(`Failed to seed built-in Skills: ${error instanceof Error ? error.message : String(error)}`);
}

const remoteSessionAccess = new RemoteSessionAccess({
  getStore: () => store,
  runSshCommand: runSshSessionCommand,
  runSshHealthCommand,
});

const sessionAiService = createSessionAiService({
  getStore: () => store,
  getGatewayService: () => modelGatewayService,
  trackSummary: (endpoint) => modelDiagnostics.trackSummary(endpoint),
  providerService,
  remoteSessionAccess,
  visibleSearchOptions,
  visibleProjectOptions,
  listVisibleProjects,
});

const sessionMigration = createSessionMigrationCoordinator({
  getStore: () => store,
  getSettings,
  hydrateSettings: () => providerService.hydrateSettings(),
  resolveSummaryEndpoint: () => sessionAiService.resolveSummaryEndpoint(),
  buildCodexExecEndpoint: (settings) => sessionAiService.buildCodexExecEndpoint(settings),
  remoteSessionAccess,
  runSshSessionCommand,
  runSshWithInput,
  enabledRemoteOptionalSources,
  tempDir: () => app.getPath("temp"),
  onIndexStatusUpdated: (status) => indexingRuntime.setIndexStatus(status),
  onEnvironmentsUpdated: (environments) => indexingRuntime.emitEnvironmentsUpdated(environments),
});

const remoteSessionService = new RemoteSessionService({
  getStore: () => store,
  getSettings,
  getHookSetup: loadSessionSyncHookSetup,
  ensureSessionDetails: (sessionKey) => remoteSessionAccess.ensureDetails(sessionKey),
  runIndexSync: () => indexingRuntime.runIndexSync(),
  chooseLocalProject: () => nativeDialogs.chooseLocalProjectDirectory(),
  createLocalRestoreDependencies: (onProgress) => sessionMigration.createLocalRemoteRestoreDependencies(onProgress),
  createSourceRestoreDependencies: (environment, onProgress) =>
    sessionMigration.createSourceRemoteRestoreDependencies(environment, onProgress),
  copyText: (text) => clipboard.writeText(text),
  now: () => Date.now(),
  logError: (message) => console.error(message),
});

function createQuotaService(): QuotaService {
  const userDataDir = app.getPath("userData");
  const authFile = codexAuthPath(process.env, homedir());
  const cache = createQuotaCache(path.join(userDataDir, "quota-cache.json"));
  const poolCache = createPoolQuotaCache(path.join(userDataDir, "pool-quota-cache.json"));
  return new QuotaService({
    load: () => loadUsageQuotaSnapshot(),
    authPath: () => authFile,
    identity: readCodexAuthIdentity,
    ...cache,
    ...poolCache,
    publish: (snapshot) => mainWindow.send(QUOTA_EVENTS.updated, snapshot),
    publishPool: (snapshot) => mainWindow.send(QUOTA_EVENTS.poolUpdated, snapshot),
    delay: (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
    now: () => Date.now(),
    watch: watchQuotaAuthFile,
    loadPool: (options) =>
      collectAndProbePoolQuotas(
        {
          userDataPath: userDataDir,
          getGatewaySnapshot: () => (modelGatewayService ? modelGatewayService.getSnapshot() : Promise.resolve(null)),
          getGatewayApiKey: (providerId) => store.getApiProviderKey("gateway", providerId),
          listSavedProviders: () => providerService.listSavedProviders(),
          readSavedProvider: (id) => providerService.readSavedProvider(id),
          scanModelImports: () => scanCachedAgentModelImports(Boolean(options.force)),
          fetchImpl: (input, init) =>
            net.fetch(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, init),
        },
        options,
      ),
  });
}

/** Removes hooks the retired directory Memory feature registered; never touches other entries. */
function removeLegacyMemoryHooks(): void {
  const cleanup = requireCjs(LEGACY_MEMORY_HOOK_CLEANUP_PATH) as LegacyMemoryHookCleanup;
  const result = cleanup.removeLegacyMemoryHooks({ homeDir: app.getPath("home") });
  if (result.status === "error") console.error(`Could not remove the retired memory hooks: ${result.detail}`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    // second-instance can fire before whenReady resolves; defer to avoid
    // creating a BrowserWindow before Electron is fully initialized.
    app.whenReady().then(() => { if (!automationQuitStarted) mainWindow.show(); });
  });
}

app.whenReady().then(async () => {
  await appUpdateService.registerRunningProcess();
  void installedRuntimeMonitor?.start();
  databaseRuntimeStartup = connectDesktopSessionBackend({
    userDataPath: app.getPath("userData"),
    homeDir: app.getPath("home"),
    nodePath: process.env.AGENT_RECALL_NODE_PATH,
    onError: (message) => console.error(`Session search backend: ${message}`),
  }).then((backend) => {
    sessionBackend = backend;
    return backend;
  });
  databaseRuntime = await databaseRuntimeStartup;
  if (automationQuitStarted) return;
  // Schema initialization and database backend lifetime belong to the shared backend.
  // Desktop services retain their own connection for UI and automation queries.
  appDatabase = connectSqliteDatabase(databaseRuntime.connectionUrl);
  sessionStats = new SessionStatsService(__dirname, databaseRuntime.connectionUrl);
  similarSessions = new SimilarSessionService({
    mainDir: __dirname,
    userDataPath: app.getPath("userData"),
    connectionUrl: databaseRuntime.connectionUrl,
    appDatabase,
    isEnabled: () => getSettings().semanticIndexEnabled,
    publish: (status) => mainWindow.send(SIMILAR.status, status),
    fetchModel: (url, init) => net.fetch(url, init),
  });
  // Catches up on questions added while the app was closed; a no-op when the index is off.
  similarSessions.indexPending();
  store = new SessionStore(
    appDatabase,
    Promise.resolve(),
    path.join(app.getPath("userData"), "session-attachments"),
  );
  quotaService = createQuotaService();
  try {
    removeLegacyMemoryHooks();
  } catch (error) {
    console.error(`Could not remove the retired memory hooks: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Publish the live endpoint so standalone MCP clients use the same store.
  try {
    writeDatabaseUrlPointer(databaseRuntime.connectionUrl, app.getPath("home"));
  } catch {
    // Non-fatal: the MCP server can still use AGENT_RECALL_DATABASE_URL.
  }
  try {
    writeSkillLibraryPointer(skillLibraryRoot, app.getPath("home"));
  } catch {
    // Non-fatal: the MCP server can still use AGENT_RECALL_SKILL_LIBRARY.
  }
  try {
    mcpClients.ensureClients();
  } catch (error) {
    console.error(`Failed to configure AgentRecall Gateway MCP: ${error instanceof Error ? error.message : String(error)}`);
  }
  await providerService.migrateLegacyKeys();
  await indexingRuntime.pruneDisabledOptionalSources(getSettings());
  if (automationQuitStarted) return;

  automationService = createConfiguredAutomationService({
    mainDir: __dirname,
    database: appDatabase,
    connectionUrl: () => databaseRuntime?.connectionUrl ?? null,
    userDataPath: app.getPath("userData"),
    homePath: app.getPath("home"),
    appDataPath: app.getPath("appData"),
    skillLibraryRoot,
    getTeamWorkspaceService: () => teamWorkspaceService,
    getSettings,
    setSetting: (key, value) => settingsStore.set(key, value),
    loadMcpSetup,
    mcpClients,
    credentialEncryption: safeStorage,
    openExternal: (url) => shell.openExternal(url),
  });
  experienceCardService = new ExperienceCardService({
    repository: () => store.memoryCardRepository(),
    settings: getSettings,
    complete: (prompt, signal) => completeForAgentRecall(prompt, signal),
  });
  islandService = new IslandService({
    homeDir: app.getPath("home"),
    env: process.env,
    getConfig: () => islandConfigFromSettings(getSettings()),
    window: createIslandOverlayWindowPort({
      preloadPath: PRELOAD_PATH,
      rendererUrl: process.env.ELECTRON_RENDERER_URL,
      rendererHtmlPath: path.join(__dirname, "../renderer/island.html"),
    }),
    broadcastSnapshot: (snapshot) => mainWindow.send(ISLAND_SNAPSHOT_CHANNEL, snapshot),
    findSessionByRawId: (rawId) => store.findByRawId(rawId),
    refreshIndex: () => indexingRuntime.runIndexSync(true),
    loadLiveSessions: () => indexingRuntime.loadLocalLiveSessions({
      includeTrae: getSettings().includeTrae,
      includeQoder: getSettings().includeQoder,
    }),
    openSessionInMain: (sessionKey) => {
      mainWindow.show();
      mainWindow.send("open-session", sessionKey);
    },
    shareSessionToTeamInMain: (sessionKey) => {
      mainWindow.show();
      mainWindow.send(SHARE_SESSION_TO_TEAM_CHANNEL, sessionKey);
    },
    openSessionsPageInMain: () => mainWindow.show({ focusSearch: true }),
    onDisable: () => applySettingsUpdate({ islandEnabled: false }),
    logError: (message) => console.error(message),
  });
  modelGatewayService = new ModelGatewayService({
    homeDir: app.getPath("home"),
    userDataPath: app.getPath("userData"),
    env: process.env,
    settings: {
      get: (key) => modelGatewayStore.get(key),
      set: (key, value) => modelGatewayStore.set(key, value),
    },
    keys: {
      get: (providerId) => store.getApiProviderKey("gateway", providerId),
      set: (providerId, apiKey) => store.setApiProviderKey("gateway", providerId, apiKey),
    },
    scanImports: () => scanCachedAgentModelImports(),
    onSuccessfulRoute: (route) => modelDiagnostics.recordRelay(route),
    onIslandEvent: (event) => {
      void islandService?.ingestEvent(event);
    },
    onSnapshotChanged: (snapshot) => {
      if (snapshot.status.running !== lastGatewayRunning) {
        lastGatewayRunning = snapshot.status.running;
        trayController.refreshMenu();
      }
      mainWindow.send(GATEWAY_SNAPSHOT_CHANNEL, snapshot);
    },
    logError: (message) => console.error(message),
  });

  const diagnosticStore = new Store<Record<string, unknown>>({ name: "model-diagnostics" });
  modelDiagnostics = new ModelDiagnosticsService({
    home: app.getPath("home"),
    env: process.env,
    salt: await resolvePersistedKeySalt(app.getPath("userData")),
    storage: diagnosticStore,
    gateway: () => modelGatewayService!.readConfig(),
    gatewayKey: (id) => store.getApiProviderKey("gateway", id),
    saved: async () => settingsStore.has("providerLibrary" as never)
      ? Promise.all((await providerService.listSavedProviders()).map(({ id }) => providerService.readSavedProvider(id)))
      : [],
    balances: () => quotaService.currentBalances(),
  });
  const registeredIpc = registerDesktopIpc({
    mainDir: __dirname,
    homePath: app.getPath("home"),
    userDataPath: app.getPath("userData"),
    connectionUrl: databaseRuntime.connectionUrl,
    appDatabase,
    store,
    automationService,
    experienceCardService,
    islandService,
    modelGatewayService,
    modelDiagnostics,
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
    setInterfaceZoom: (factor) => interfaceZoomController.set(factor),
    listVisibleProjects,
    visibleSearchOptions,
    visibleStatsOptions,
    sessionStats,
    similarSessions,
    visibleProjectOptions,
    runSshSessionCommand,
    runSshHealthCommand,
  });
  teamWorkspaceService = registeredIpc.teamWorkspaceService;
  disposeRegisteredIpc = registeredIpc.dispose;

  islandService.start();
  void modelGatewayService.startIfEnabled().then((snapshot) => {
    lastGatewayRunning = snapshot.status.running;
    trayController.refreshMenu();
  }).catch((error) => {
    console.error(`Local model gateway startup failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  quotaService.start();
  installApplicationMenu({
    productName: PRODUCT_NAME,
    openSettings: () => {
      mainWindow.show();
      mainWindow.send("open-settings");
    },
    refresh: () => void indexingRuntime.runIndexSync(true),
  });
  mainWindow.create();
  trayController.create();
  applyDockVisibility(getSettings().showInDock, __dirname);
  void appUpdateService.showPreviousUpdateResult();
  const shortcut = getSettings().globalShortcut;
  if (!mainWindow.registerGlobalShortcut(shortcut)) {
    console.error(`Global shortcut ${globalShortcutLabel(shortcut)} could not be registered.`);
  }

  const initialIndexSettled = new Promise<void>((resolve) => {
    startupTasks.schedule(INITIAL_INDEX_DELAY_MS, () => {
      void (async () => {
        try {
          const repair = await repairLegacyAgentRecallCodexRollouts(homedir());
          if (repair.failedFiles > 0) {
            console.warn(`[session-migration] ${repair.failedFiles} legacy Codex rollout(s) could not be repaired; they will be retried on the next startup.`);
          }
        } catch (error) {
          console.warn("[session-migration] Legacy Codex rollout repair failed; startup indexing will continue.", error);
        }
        await indexingRuntime.runIndexSync();
      })().then(() => resolve(), () => resolve());
    });
  });
  indexingRuntime.startAutoIndexRefresh();
  startupTasks.whenSettled(initialIndexSettled, () => skillService.startUsageRefresh());
  startupTasks.schedule(INITIAL_SESSION_SYNC_QUEUE_START_DELAY_MS, () => {
    startupTasks.whenSettled(initialIndexSettled, () => remoteSessionService.startQueue());
  });
  startupTasks.schedule(INITIAL_PROVIDER_RESTORE_DELAY_MS, () => {
    startupTasks.whenSettled(initialIndexSettled, () => providerService.restoreCodexChatProxy());
  });
  startupTasks.whenSettled(initialIndexSettled, () => appUpdateService.scheduleInitialCheck());
}).catch(async (error) => {
  if (error?.code === "UNSUPPORTED_SQLITE_SEARCH") dialog.showErrorBox("AgentRecall 启动失败", error.message);
  console.error(`Failed to start AgentRecall: ${error instanceof Error ? error.message : String(error)}`);
  await sessionStats?.stop();
  await appDatabase?.close().catch(() => undefined);
  await databaseRuntime?.stop().catch(() => undefined);
  appDatabase = null;
  databaseRuntime = null;
  app.quit();
});

app.on("window-all-closed", () => {
  // Keep the menu bar app alive; users can quit from the tray/menu.
});

app.on("activate", () => {
  if (!automationQuitStarted) mainWindow.show();
});

app.on("before-quit", async (event) => {
  if (automationQuitReady) return;
  event.preventDefault();
  if (automationQuitStarted) return;
  automationQuitStarted = true;
  startupTasks.cancelAll();
  mainWindow.unregisterAllGlobalShortcuts();
  // The renderer can still send delayed requests between close() and the closed event.
  const window = mainWindow.getWindow();
  if (window) {
    await new Promise<void>((resolve) => {
      window.once("closed", () => resolve());
      window.close();
    });
  }
  installedRuntimeMonitor?.stop();
  indexingRuntime.stop();
  islandService?.stop();
  islandService = null;
  skillService.stopUsageRefresh();
  remoteSessionService.stopQueue();
  quotaService?.stop();
  disposeRegisteredIpc?.();
  disposeRegisteredIpc = null;
  void Promise.allSettled([
    sessionStats?.stop(),
    similarSessions?.stop(),
    teamWorkspaceService?.close() ?? Promise.resolve(),
    appUpdateService.clearRunningProcess(),
    // Extraction calls a Runtime, so it stops before the automation service shuts down.
    (experienceCardService?.stop() ?? Promise.resolve()).then(() => automationService?.shutdown()),
    modelGatewayService?.shutdown() ?? Promise.resolve(),
    modelDiagnostics?.cancel(),
    providerService.shutdown(),
  ]).then(async () => {
    // Quit can land during backend startup. Adopt the pending desktop lease
    // and release it only after all desktop database users have closed.
    if (!databaseRuntime && databaseRuntimeStartup) {
      databaseRuntime = await databaseRuntimeStartup.catch(() => null);
    }
    await appDatabase?.close().catch((error) => {
      console.error(`Failed to close AgentRecall data store: ${error instanceof Error ? error.message : String(error)}`);
    });
    appDatabase = null;
    await databaseRuntime?.stop().catch((error) => {
      console.error(`Failed to release AgentRecall search backend: ${error instanceof Error ? error.message : String(error)}`);
    });
    databaseRuntime = null;
    sessionBackend = null;
  }).finally(() => {
    automationQuitReady = true;
    app.quit();
  });
});
