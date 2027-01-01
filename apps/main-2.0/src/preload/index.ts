import { contextBridge, ipcRenderer } from "electron";
import type { AiChatMessage } from "../core/ai-assistant";
import { APPEARANCE_IPC, type ThemeSource } from "../shared/ipc/appearance";
import type { AppSettings, AppSettingsUpdate } from "../core/platform";
import type { IndexStatus } from "../core/indexer";
import type { RemoteHealthReport } from "../core/remote-health";
import type { WslDistributionInfo } from "../core/wsl";
import type { ResumeRouteResult } from "../core/resume-router";
import type { TraceEventQueryOptions } from "../core/session-store";
import type {
  SessionBulkDeletePreview,
  SessionBulkDeleteRequest,
  SessionBulkDeleteResult,
  SessionDeleteOptions,
} from "../core/session-bulk-delete";
import type { SshConfigHost } from "../core/ssh-config";
import type { SessionContextComponents } from "../core/session-context-components";
import type { SessionMarkdownExportOptions } from "../core/format-session";
import type {
  EnvironmentUpsertInput,
  LiveSessionSnapshot,
  ProjectSummary,
  ProjectQueryOptions,
  ProjectTagEntry,
  RuntimeInvocationLookup,
  RuntimeInvocationSessionResolution,
  SearchOptions,
  SessionEnvironment,
  SessionMessage,
  SessionMigrationProgress,
  SessionMigrationRequest,
  SessionMigrationResult,
  SessionOriginFilter,
  SessionSearchPage,
  SessionSearchResult,
  SessionSourceFilter,
  SessionStats,
  SessionStatsOptions,
  SessionStatsTrend,
  RecentAgentObservability,
  SessionTraceEvent,
  SessionTurnDetail,
  SessionContextSample,
  SessionTurnSummary,
  TagListOptions,
} from "../core/types";
import { SESSION_CATALOG_IPC } from "../shared/ipc/session-catalog";
import type { IssueStepsTarget, ObservabilityIssueReport, ObservabilityIssueScope, ObservabilityIssueSteps } from "../core/observability-issues";
import { createAppUpdateApi } from "./app-update";
import { createAutomationApi } from "./automation";
import { createQuotaApi } from "./quota";
import { createProvidersApi } from "./providers";
import { createRemoteSessionsApi } from "./remote-sessions";
import { createLegacyMemoryDataApi } from "./legacy-memory-data";
import { createAgentModelApi } from "./agent-model";
import { createAgentMcpApi } from "./agent-mcp";
import { createExperienceCardsApi } from "./experience-cards";
import { createDiscoveryApi } from "./discovery";
import { SIMILAR, type SemanticIndexStatus, type SimilarRequest, type SimilarResult } from "../shared/ipc/similar-sessions";
import { createTeamWorkspaceApi } from "./team-workspace";
import { createSkillsApi } from "./skills";
import { createIslandApi } from "./island";
import { createModelGatewayApi } from "./model-gateway";
import { createModelDiagnosticsApi } from "./model-diagnostics";

export type ScrollGesturePhase = "begin" | "end" | "cancel";

export interface AiAssistantReply {
  reply: string;
  sessions: SessionSearchResult[];
}

const api = {
  platform: process.platform as NodeJS.Platform,
  teamWorkspace: createTeamWorkspaceApi(ipcRenderer),
  automation: createAutomationApi(ipcRenderer),
  quota: createQuotaApi(ipcRenderer),
  askAiAssistant: (messages: AiChatMessage[]): Promise<AiAssistantReply> => ipcRenderer.invoke("ai:assistant-chat", messages),
  searchSessions: (options: SearchOptions): Promise<SessionSearchResult[]> => ipcRenderer.invoke("search:sessions", options),
  searchSessionPage: (options: SearchOptions): Promise<SessionSearchPage> => ipcRenderer.invoke("search:session-page", options),
  similarSessions: (request: SimilarRequest): Promise<SimilarResult> => ipcRenderer.invoke(SIMILAR.search.channel, request),
  semanticIndex: (action: "status" | "retry" | "remove"): Promise<SemanticIndexStatus> =>
    ipcRenderer.invoke(SIMILAR.index.channel, action),
  onSemanticIndexStatus: (callback: (status: SemanticIndexStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: SemanticIndexStatus) => callback(status);
    ipcRenderer.on(SIMILAR.status, listener);
    return () => ipcRenderer.removeListener(SIMILAR.status, listener);
  },
  getSession: (sessionKey: string): Promise<SessionSearchResult | null> => ipcRenderer.invoke("session:get", sessionKey),
  findSessionByRawId: (rawId: string): Promise<SessionSearchResult | null> => ipcRenderer.invoke("session:find-by-raw-id", rawId),
  /** Resolves the Session associated with an exact AgentRecall invocation owner. */
  resolveRuntimeInvocationSession: (
    lookup: RuntimeInvocationLookup,
  ): Promise<RuntimeInvocationSessionResolution> => ipcRenderer.invoke("session:resolve-runtime-owner", lookup),
  getSessionContextComponents: (sessionKey: string): Promise<SessionContextComponents> =>
    ipcRenderer.invoke("session:context-components", sessionKey),
  getMessages: (sessionKey: string, offset?: number, limit?: number): Promise<SessionMessage[]> =>
    ipcRenderer.invoke("session:messages", sessionKey, offset, limit),
  previewAttachment: (
    sessionKey: string,
    attachmentId: string,
  ): Promise<{ kind: "image" | "text" | "external"; data?: string }> =>
    ipcRenderer.invoke("attachment:preview", sessionKey, attachmentId),
  openAttachment: (sessionKey: string, attachmentId: string): Promise<void> =>
    ipcRenderer.invoke("attachment:open", sessionKey, attachmentId),
  getTraceEvents: (sessionKey: string, options?: TraceEventQueryOptions): Promise<SessionTraceEvent[]> =>
    ipcRenderer.invoke("session:trace-events", sessionKey, options),
  listSessionTurns: (sessionKey: string): Promise<SessionTurnSummary[]> =>
    ipcRenderer.invoke("session:turns", sessionKey),
  getSessionTurn: (sessionKey: string, turnId: string): Promise<SessionTurnDetail | null> =>
    ipcRenderer.invoke("session:turn", sessionKey, turnId),
  getSessionTrajectory: (sessionKey: string): Promise<SessionTurnDetail[]> =>
    ipcRenderer.invoke("session:trajectory", sessionKey),
  getSessionContext: (sessionKey: string): Promise<SessionContextSample[]> =>
    ipcRenderer.invoke("session:context", sessionKey),
  getLiveSessions: (fresh = false): Promise<LiveSessionSnapshot> => ipcRenderer.invoke("sessions:live", fresh),

  getStats: (options?: SessionStatsOptions, fresh = false): Promise<SessionStats> => ipcRenderer.invoke("stats:get", options, fresh),
  getStatsTrend: (options?: SessionStatsOptions): Promise<SessionStatsTrend> => ipcRenderer.invoke("stats:trend", options),
  getRecentAgentObservability: (fresh = false): Promise<RecentAgentObservability> => ipcRenderer.invoke("stats:recent-agents", fresh),
  listObservabilityIssues: (scope: ObservabilityIssueScope): Promise<ObservabilityIssueReport> =>
    ipcRenderer.invoke(SESSION_CATALOG_IPC.listObservabilityIssues.channel, scope),
  getObservabilityIssueSteps: (target: IssueStepsTarget): Promise<ObservabilityIssueSteps> =>
    ipcRenderer.invoke(SESSION_CATALOG_IPC.getObservabilityIssueSteps.channel, target),
  ...createQuotaApi(ipcRenderer),
  listTags: (options?: TagListOptions): Promise<string[]> => ipcRenderer.invoke("tags:list", options),
  listDetectedSources: (origin: SessionOriginFilter): Promise<SessionSourceFilter[]> =>
    ipcRenderer.invoke(SESSION_CATALOG_IPC.listDetectedSources.channel, origin),
  listProjects: (options?: ProjectQueryOptions): Promise<ProjectSummary[]> => ipcRenderer.invoke("projects:list", options),
  listTagsByProject: (): Promise<ProjectTagEntry[]> => ipcRenderer.invoke("tags:by-project"),
  listEnvironments: (): Promise<SessionEnvironment[]> => ipcRenderer.invoke("environments:list"),
  listSshConfigHosts: (): Promise<SshConfigHost[]> => ipcRenderer.invoke("ssh-config:list-hosts"),
  listWslDistributions: (): Promise<string[]> => ipcRenderer.invoke("wsl:list-distributions"),
  listWslDistributionDetails: (): Promise<WslDistributionInfo[]> => ipcRenderer.invoke("wsl:list-distribution-details"),
  saveEnvironment: (environment: EnvironmentUpsertInput): Promise<SessionEnvironment> =>
    ipcRenderer.invoke("environment:save", environment),
  deleteEnvironment: (environmentId: string): Promise<void> => ipcRenderer.invoke("environment:delete", environmentId),
  refreshEnvironment: (environmentId: string): Promise<void> => ipcRenderer.invoke("environment:refresh", environmentId),
  diagnoseEnvironment: (environmentId: string): Promise<RemoteHealthReport> => ipcRenderer.invoke("environment:diagnose", environmentId),
  setCustomTitle: (sessionKey: string, title: string | null): Promise<void> => ipcRenderer.invoke("title:set", sessionKey, title),
  addTag: (sessionKey: string, tagName: string): Promise<void> => ipcRenderer.invoke("tag:add", sessionKey, tagName),
  removeTag: (sessionKey: string, tagName: string): Promise<void> => ipcRenderer.invoke("tag:remove", sessionKey, tagName),
  deleteTag: (tagName: string): Promise<void> => ipcRenderer.invoke("tag:delete", tagName),
  setFavorited: (sessionKey: string, favorited: boolean): Promise<void> => ipcRenderer.invoke("favorite:set", sessionKey, favorited),
  setHidden: (sessionKey: string, hidden: boolean): Promise<void> => ipcRenderer.invoke("hide:set", sessionKey, hidden),
  setOpenSession: (sessionKey?: string): Promise<void> => ipcRenderer.invoke("session:set-open", sessionKey),
  deleteSession: (sessionKey: string, options?: SessionDeleteOptions): Promise<boolean> =>
    ipcRenderer.invoke("session:delete", sessionKey, options),
  previewBulkDelete: (request: SessionBulkDeleteRequest): Promise<SessionBulkDeletePreview> =>
    ipcRenderer.invoke("session:bulk-delete-preview", request),
  bulkDeleteSessions: (request: SessionBulkDeleteRequest): Promise<SessionBulkDeleteResult> =>
    ipcRenderer.invoke("session:bulk-delete", request),
  refreshIndex: (): Promise<IndexStatus> => ipcRenderer.invoke("index:refresh"),
  getIndexStatus: (): Promise<IndexStatus> => ipcRenderer.invoke("index:status"),
  ...createAppUpdateApi(ipcRenderer),
  ...createLegacyMemoryDataApi(ipcRenderer),
  ...createExperienceCardsApi(ipcRenderer),
  ...createAgentModelApi(ipcRenderer),
  ...createAgentMcpApi(ipcRenderer),
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke("settings:get"),
  setSettings: (settings: AppSettingsUpdate): Promise<AppSettings> => ipcRenderer.invoke("settings:set", settings),
  setInterfaceZoomFactor: (factor: number): Promise<number> => ipcRenderer.invoke("interface-zoom:set", factor),
  setThemeSource: (source: ThemeSource): Promise<void> => ipcRenderer.invoke(APPEARANCE_IPC.setThemeSource.channel, source),
  ...createProvidersApi(ipcRenderer),
  ...createSkillsApi(ipcRenderer),
  ...createDiscoveryApi(ipcRenderer),
  ...createRemoteSessionsApi(ipcRenderer),
  ...createIslandApi(ipcRenderer),
  ...createModelGatewayApi(ipcRenderer),
  ...createModelDiagnosticsApi(ipcRenderer),
  copyCombinedSyncSetupSql: (): Promise<void> => ipcRenderer.invoke("supabase:copy-combined-setup-sql"),
  openSupabaseSqlEditor: (target: "sessions" | "skills"): Promise<void> => ipcRenderer.invoke("supabase:open-sql-editor", target),
  copyResumeCommand: (sessionKey: string): Promise<void> => ipcRenderer.invoke("command:copy-resume", sessionKey),
  resumeSession: (sessionKey: string): Promise<ResumeRouteResult> => ipcRenderer.invoke("command:resume", sessionKey),
  resumeSessionInIterm: (sessionKey: string): Promise<void> => ipcRenderer.invoke("command:resume-iterm", sessionKey),
  migrateSession: (request: SessionMigrationRequest): Promise<SessionMigrationResult> =>
    ipcRenderer.invoke("session:migrate", request),
  openNativeApp: (sessionKey: string): Promise<void> => ipcRenderer.invoke("command:open-app", sessionKey),
  revealSession: (sessionKey: string): Promise<void> => ipcRenderer.invoke("command:reveal", sessionKey),
  copyMarkdown: (sessionKey: string): Promise<void> => ipcRenderer.invoke("command:copy-markdown", sessionKey),
  exportMarkdown: (sessionKey: string, options: SessionMarkdownExportOptions): Promise<boolean> =>
    ipcRenderer.invoke("command:export-markdown", sessionKey, options),
  exportJson: (sessionKey: string): Promise<{
    exported: boolean;
    fidelity?: "exact-trace" | "reconstructed" | "normalized";
  }> => ipcRenderer.invoke("command:export-json", sessionKey),
  copyPlainText: (sessionKey: string): Promise<void> => ipcRenderer.invoke("command:copy-plain", sessionKey),
  openExternalLink: (url: string): Promise<void> => ipcRenderer.invoke("markdown:open-external", url),
  onIndexStatus: (callback: (status: IndexStatus) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: IndexStatus) => callback(status);
    ipcRenderer.on("index-status", listener);
    return () => ipcRenderer.removeListener("index-status", listener);
  },
  onMigrationProgress: (callback: (progress: SessionMigrationProgress) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: SessionMigrationProgress) => callback(progress);
    ipcRenderer.on("session:migration-progress", listener);
    return () => ipcRenderer.removeListener("session:migration-progress", listener);
  },
  onEnvironmentsUpdated: (callback: (environments: SessionEnvironment[]) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, environments: SessionEnvironment[]) => callback(environments);
    ipcRenderer.on("environments-updated", listener);
    return () => ipcRenderer.removeListener("environments-updated", listener);
  },
  onFocusSearch: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on("focus-search", listener);
    return () => ipcRenderer.removeListener("focus-search", listener);
  },
  onScrollGesture: (callback: (phase: ScrollGesturePhase) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, phase: ScrollGesturePhase) => callback(phase);
    ipcRenderer.on("input:scroll-gesture", listener);
    return () => ipcRenderer.removeListener("input:scroll-gesture", listener);
  },
  openQuickSearchSession: (sessionKey: string): Promise<void> =>
    ipcRenderer.invoke("quick-search:open-session", sessionKey),
  onOpenSession: (callback: (sessionKey: string) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionKey: string) => callback(sessionKey);
    ipcRenderer.on("open-session", listener);
    return () => ipcRenderer.removeListener("open-session", listener);
  },
  onOpenSettings: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on("open-settings", listener);
    return () => ipcRenderer.removeListener("open-settings", listener);
  },
};

contextBridge.exposeInMainWorld("sessionSearch", api);

export type SessionSearchApi = typeof api;
