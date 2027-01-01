import { lazy, useCallback, useState } from "react";
import type { Dispatch, MouseEvent as ReactMouseEvent, ReactElement, ReactNode, SetStateAction } from "react";

import type { IndexStatus } from "../../../../core/indexer";
import type { AppSettings } from "../../../../core/platform";
import type {
  ProjectLocation,
  SessionDailyTokenUsage,
  SessionEnvironment,
  SessionMatchHit,
  SessionModelFilter,
  SessionSearchResult,
  SessionStats,
} from "../../../../core/types";
import type { TeamPushDraft } from "../../../../shared/team-push";
import type { AppPage } from "../../components/app-navigation";
import { PageErrorBoundary } from "../../components/page-error-boundary";
import { localize, type LanguageMode } from "../../language";
import { KeepAlivePane } from "../navigation/keep-alive-pane";
import type { NavigationHistoryEntry, ObservabilitySubview, PageNavigation, PageRequest } from "../navigation/use-page-navigation";
import type { ProviderView } from "../providers/provider-page";
import type { TeamTab } from "../team-workspace/team-workspace-page";
import { SessionsPage, type SessionScopeFilter, type SessionSidebarGroup } from "../sessions/sessions-page";
import type { useBulkSessionDelete } from "../sessions/use-bulk-session-delete";
import type { useSessionActions } from "../sessions/use-session-actions";
import type { useSessionCatalog } from "../sessions/use-session-catalog";
import type { useSessionDetail } from "../sessions/use-session-detail";
import type { useSessionTreeState } from "../sessions/use-session-tree-state";
import type { SettingsSection } from "../settings/settings-dialog";
import type { AppSettingsController } from "../settings/use-app-settings";
import type { useSkillsController } from "../skills/use-skills-controller";
import type { useWorkbenchOverview } from "../workbench/use-workbench-overview";
import { WorkbenchPage } from "../workbench/workbench-page";
import type { useWorkbenchFeeds } from "./use-workbench-feeds";
import type { TurnFocus } from "../observability/observability-issues";

const TeamWorkspacePage = lazy(() =>
  import("../team-workspace/team-workspace-page").then((module) => ({ default: module.TeamWorkspacePage })));
const SkillsPage = lazy(() =>
  import("../skills/skills-page").then((module) => ({ default: module.SkillsPage })));
const McpPage = lazy(() =>
  import("../mcp/mcp-page").then((module) => ({ default: module.McpPage })));
const MemoryPage = lazy(() =>
  import("../memory/memory-page").then((module) => ({ default: module.MemoryPage })));
const AgentObservabilityPage = lazy(() =>
  import("../observability/agent-observability-page").then((module) => ({ default: module.AgentObservabilityPage })));
const ProviderPage = lazy(() =>
  import("../providers/provider-page").then((module) => ({ default: module.ProviderPage })));

export interface AppPageHostProps {
  language: LanguageMode;
  revealLabel: string;
  t: (en: string, zh: string) => string;
  activePage: AppPage;
  visitedPages: ReadonlySet<AppPage>;
  pageRequest: PageRequest | null;
  consumePageRequest: () => void;
  navigateToPage: PageNavigation["navigate"];
  drillDownToPage?: (page: AppPage, targetSeed?: Partial<NavigationHistoryEntry>) => void;
  obsView?: ObservabilitySubview;
  onObsViewChange?: (view: ObservabilitySubview) => void;
  obsIssueKey?: string | null;
  onObsIssueKeyChange?: (key: string | null) => void;
  onBackFromObsIssue?: () => void;
  providerView?: ProviderView;
  onProviderViewChange?: (view: ProviderView) => void;
  skillDiscoveryOpen?: boolean;
  onSkillDiscoveryOpenChange?: (open: boolean) => void;
  teamTab?: TeamTab;
  onTeamTabChange?: (tab: TeamTab) => void;
  secondarySidebarCollapsed?: boolean;
  onToggleSecondarySidebar?: () => void;
  appSettings: AppSettings | null;
  updateSettings: AppSettingsController["update"];
  settingsOpen: boolean;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  setSettingsInitialSection: Dispatch<SetStateAction<SettingsSection>>;
  aiAssistantOpen: boolean;
  setAiAssistantOpen: Dispatch<SetStateAction<boolean>>;
  remoteSessionsOpen: boolean;
  setRemoteSessionsOpen: Dispatch<SetStateAction<boolean>>;
  indexStatus: IndexStatus | null;
  environments: SessionEnvironment[];
  tags: string[];
  sidebarTree: SessionSidebarGroup[];
  activeScopeFilters: SessionScopeFilter[];
  visibleSourceFilters: AppSettingsController["visibleSourceFilters"];
  searchPlaceholder: string;
  workbench: ReturnType<typeof useWorkbenchOverview>;
  catalog: ReturnType<typeof useSessionCatalog>;
  highlightedKey: string | null;
  sessionTree: ReturnType<typeof useSessionTreeState>;
  feeds: ReturnType<typeof useWorkbenchFeeds>;
  skills: ReturnType<typeof useSkillsController>;
  sessionDetail: ReturnType<typeof useSessionDetail>;
  onOpenOverlaySession?: (session: SessionSearchResult, focus?: SessionMatchHit, spanIds?: readonly string[]) => void;
  sessionActions: ReturnType<typeof useSessionActions>;
  bulkDelete: ReturnType<typeof useBulkSessionDelete>;
  teamPushDrafts: TeamPushDraft[];
  setTeamPushDrafts: Dispatch<SetStateAction<TeamPushDraft[]>>;
  openTeamSpace: () => void;
  openAgentModel: () => void;
  reportSessionDetailError: (error: unknown) => void;
  inlineSessionDetail: ReactNode;
  onRowSelect: (sessionKey: string) => void;
  onRowOpen: (session: SessionSearchResult) => void;
  onRowOpenMatch: (session: SessionSearchResult, hit: SessionMatchHit) => void;
  onRowRename: (session: SessionSearchResult) => void;
  onRowContextMenu: (event: ReactMouseEvent, session: SessionSearchResult) => void;
}

/** Renders the active top-level page and keeps visited pages mounted for instant switching. */
export function AppPageHost({
  language,
  revealLabel,
  t,
  activePage,
  visitedPages,
  pageRequest,
  consumePageRequest,
  navigateToPage,
  drillDownToPage,
  obsView,
  onObsViewChange,
  obsIssueKey,
  onObsIssueKeyChange,
  onBackFromObsIssue,
  providerView,
  onProviderViewChange,
  skillDiscoveryOpen,
  onSkillDiscoveryOpenChange,
  teamTab,
  onTeamTabChange,
  secondarySidebarCollapsed = false,
  onToggleSecondarySidebar,
  appSettings,
  updateSettings,
  settingsOpen,
  setSettingsOpen,
  setSettingsInitialSection,
  aiAssistantOpen,
  setAiAssistantOpen,
  remoteSessionsOpen,
  setRemoteSessionsOpen,
  indexStatus,
  environments,
  tags,
  sidebarTree,
  activeScopeFilters,
  visibleSourceFilters,
  searchPlaceholder,
  workbench,
  catalog,
  highlightedKey,
  sessionTree,
  feeds,
  skills,
  sessionDetail,
  onOpenOverlaySession,
  sessionActions,
  bulkDelete,
  teamPushDrafts,
  setTeamPushDrafts,
  openTeamSpace,
  openAgentModel,
  reportSessionDetailError,
  inlineSessionDetail,
  onRowSelect,
  onRowOpen,
  onRowOpenMatch,
  onRowRename,
  onRowContextMenu,
}: AppPageHostProps): ReactElement {
  const pageLoadingFallback = <div className="app-page-loading" role="status">{t("Loading feature...", "正在加载功能...")}</div>;
  const [observabilityFocus, setObservabilityFocus] = useState<{ harnessId: string; requestId: number }>();
  const handleWorkbenchRefreshStats = useCallback(() => {
    void workbench.refreshStats();
  }, [workbench.refreshStats]);
  const handleWorkbenchRefreshQuotas = useCallback(() => {
    void workbench.loadQuotas("manual");
    void feeds.refreshPoolQuotas();
  }, [feeds.refreshPoolQuotas, workbench.loadQuotas]);
  const goDrillDown = drillDownToPage ?? ((page: AppPage) => navigateToPage(page));
  const handleShowModelSessions = useCallback((filter: SessionModelFilter) => {
    catalog.showModelSessions(filter);
    goDrillDown("sessions");
  }, [catalog.showModelSessions, goDrillDown]);
  const showSessionsActiveIn = useCallback((days: Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> | null, project?: ProjectLocation) => {
    const openDetail = sessionDetail.detail;
    if (openDetail) {
      const activityTs = openDetail.lastActivityAt || openDetail.timestamp;
      const outOfDays = days !== null && (activityTs < days.dayStart || activityTs >= days.dayEndExclusive);
      const outOfProject = Boolean(project && (openDetail.projectPath !== project.path || openDetail.environmentId !== project.environmentId));
      if (outOfDays || outOfProject) {
        sessionDetail.closeLocal();
        catalog.setSelectedKey(null);
      }
    }
    catalog.setQuery("");
    catalog.setSource("all");
    catalog.setOrigin("ordinary");
    catalog.setInvocationSurface("all");
    catalog.clearModelUsage();
    catalog.selectEnvironment("all");
    if (project) catalog.selectProject(project);
    else catalog.clearProjectFilter();
    catalog.setTag(undefined);
    catalog.setVisibility("default");
    catalog.setLiveStatus("all");
    catalog.setDateRange("all");
    catalog.setCustomDateRange(days);
    goDrillDown("sessions");
  }, [
    catalog.clearProjectFilter,
    catalog.selectEnvironment,
    catalog.selectProject,
    catalog.setCustomDateRange,
    catalog.setDateRange,
    catalog.setInvocationSurface,
    catalog.setLiveStatus,
    catalog.setQuery,
    catalog.setSelectedKey,
    catalog.setSource,
    catalog.setTag,
    catalog.setVisibility,
    goDrillDown,
    sessionDetail.closeLocal,
    sessionDetail.detail,
  ]);
  const handleSelectTrendDay = useCallback(({ dayStart, dayEndExclusive }: SessionDailyTokenUsage) => {
    showSessionsActiveIn({ dayStart, dayEndExclusive });
  }, [showSessionsActiveIn]);
  const handleShowProject = useCallback((project: ProjectLocation, { since, until }: SessionStats["range"]) => {
    // Sessions that went on after the statistics were read still belong to the period.
    showSessionsActiveIn(since === null ? null : { dayStart: since, dayEndExclusive: new Date(until).setHours(24, 0, 0, 0) }, project);
  }, [showSessionsActiveIn]);
  const handleShowGateway = useCallback(() => {
    goDrillDown("providers", { providerView: "gateway-overview" });
  }, [goDrillDown]);
  const handleOpenObservability = useCallback((harnessId?: string) => {
    setObservabilityFocus((current) => ({
      harnessId: harnessId ?? "all",
      requestId: (current?.requestId ?? 0) + 1,
    }));
    goDrillDown("observability", { obsView: "issues", obsIssueKey: null });
  }, [goDrillDown]);
  const handleFocusIslandTask = useCallback((taskId: string) => {
    void window.sessionSearch.focusIslandTask?.(taskId).catch(() => undefined);
  }, []);
  const handleOpenIslandTrajectory = useCallback((taskId: string) => {
    void window.sessionSearch.openIslandTrajectory?.(taskId).catch(() => undefined);
  }, []);
  const handleShareIslandTaskToTeam = useCallback((taskId: string) => {
    void window.sessionSearch.shareIslandTaskToTeam?.(taskId).catch(() => undefined);
  }, []);
  const turnHit = (turn: TurnFocus): SessionMatchHit => ({
    messageIndex: turn.sourceMessageIndex ?? 0,
    role: "user",
    timestamp: turn.startedAt ?? "",
    snippet: "",
    matchedTerms: [],
    turnId: turn.id,
    turnIndex: turn.turnIndex,
  });
  const openTargetSession = (session: SessionSearchResult, hit?: SessionMatchHit, spanIds?: readonly string[]): void => {
    if (onOpenOverlaySession) {
      onOpenOverlaySession(session, hit, spanIds);
      return;
    }
    void sessionDetail.openLocal(session, hit, spanIds);
  };
  const openIndexedSessionByKey = (sessionKey: string, focus?: readonly string[] | TurnFocus, openTrajectory = false): void => {
    void (async () => {
      const session = await window.sessionSearch.getSession(sessionKey);
      if (!session) throw new Error(localize(language, "This Session is no longer indexed. Refresh and try again.", "该会话已不在索引中，请刷新后重试。"));
      const isSpanFocus = Array.isArray(focus);
      const hit = focus && !isSpanFocus ? turnHit(focus as TurnFocus) : undefined;
      openTargetSession(session, hit, isSpanFocus ? focus : openTrajectory ? [] : undefined);
    })().catch(reportSessionDetailError);
  };
  return (
    <div className="app-page-host">
      {visitedPages.has("workbench") || activePage === "workbench" ? (
        <KeepAlivePane active={activePage === "workbench"}>
          <PageErrorBoundary pageName={t("Workbench", "工作台")} language={language}>
          <WorkbenchPage
            stats={workbench.stats}
            statsPeriod={workbench.statsPeriod}
            indexStatus={indexStatus}
            recentAgents={workbench.recentAgents}
            recentAgentsFailed={workbench.recentAgentsFailed}
            statsRefreshing={workbench.statsRefreshing}
            statsFeedback={workbench.statsFeedback}
            quotas={workbench.quotas}
            quotaLoading={workbench.quotaLoading || feeds.poolQuotaLoading}
            quotaFeedback={workbench.quotaFeedback}
            sessions={workbench.sessions}
            language={language}
            onStatsPeriodChange={workbench.setStatsPeriod}
            onRefreshStats={handleWorkbenchRefreshStats}
            onRefreshQuotas={handleWorkbenchRefreshQuotas}
            onShowSessions={handleShowModelSessions}
            onShowProject={handleShowProject}
            onSelectTrendDay={handleSelectTrendDay}
            savedProviders={feeds.savedProviders}
            modelImports={feeds.modelImports}
            poolQuotas={feeds.poolQuotas}
            poolQuotaLoading={feeds.poolQuotaLoading}
            islandSnapshot={feeds.islandSnapshot}
            gatewaySnapshot={feeds.gatewaySnapshot}
            onShowGateway={handleShowGateway}
            onOpenObservability={handleOpenObservability}
            onFocusIslandTask={handleFocusIslandTask}
            onOpenIslandTrajectory={handleOpenIslandTrajectory}
            onShareIslandTaskToTeam={handleShareIslandTaskToTeam}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("sessions") || activePage === "sessions" ? (
        <KeepAlivePane active={activePage === "sessions"}>
          <PageErrorBoundary pageName={t("Sessions", "会话")} language={language}>
          <SessionsPage
            detailPane={inlineSessionDetail}
            sidebarCollapsed={secondarySidebarCollapsed}
            onToggleSidebar={onToggleSecondarySidebar}
            model={{
              active: activePage === "sessions",
              language,
              indexStatus,
              sessionTotalCount: catalog.sessionTotalCount,
              sidebarSections: sessionTree.sections,
              environments,
              environmentId: catalog.environmentId,
              projectPath: catalog.projectPath,
              projectEnvironmentId: catalog.projectEnvironmentId,
              tag: catalog.tag,
              tags,
              sidebarTree,
              collapsedProjectGroups: sessionTree.collapsedEnvironments,
              expandedTreeProjects: sessionTree.expandedProjects,
              source: catalog.source,
              visibility: catalog.visibility,
              origin: catalog.origin,
              originCounts: catalog.originCounts,
              invocationSurface: catalog.invocationSurface,
              invocationSurfaceCounts: catalog.invocationSurfaceCounts,
              sourceFilters: visibleSourceFilters,
              searchRef: catalog.searchRef,
              searchPlaceholder,
              query: catalog.query,
              modelUsage: catalog.modelUsage,
              activeScopeFilters,
              liveStatus: catalog.liveStatus,
              customDateRange: catalog.customDateRange,
              dateRange: catalog.dateRange,
              sortBy: catalog.sortBy,
              aiAssistantOpen,
              remoteSessionsOpen,
              selected: sessionDetail.detail ?? catalog.selected,
              selectedKey: highlightedKey,
              contextMenuKey: sessionActions.contextMenu?.session.sessionKey ?? null,
              sessions: catalog.displayedResults,
              hasMore: catalog.hasMore,
              loadingMore: catalog.loadingMore,
              currentPage: catalog.currentPage,
              totalPages: catalog.totalPages,
              liveSessionKeys: catalog.liveSessionKeys,
              liveDetectionFailed: catalog.liveDetectionFailed,
              bulkSelectionActive: bulkDelete.selectionActive,
              bulkSelectedKeys: bulkDelete.selectedKeys,
            }}
            actions={{
              refresh: () => void sessionActions.refreshNow(),
              toggleSidebarSection: sessionTree.toggleSection,
              selectAllSessions: () => {
                catalog.clearEnvironmentScopeFilter();
                catalog.clearModelUsage();
              },
              toggleEnvironment: sessionTree.toggleEnvironment,
              selectEnvironment: (nextEnvironmentId) => {
                catalog.selectEnvironment(nextEnvironmentId);
                catalog.clearProjectFilter();
                catalog.setTag(undefined);
              },
              toggleProject: sessionTree.toggleProject,
              selectProject: catalog.selectProject,
              toggleProjectTag: catalog.toggleProjectTag,
              deleteTag: sessionActions.setDeleteTagName,
              setSource: catalog.setSource,
              setVisibility: catalog.setVisibility,
              setOrigin: catalog.setOrigin,
              setInvocationSurface: catalog.setInvocationSurface,
              setTag: catalog.setTag,
              search: catalog.setQuery,
              setLiveStatus: catalog.setLiveStatus,
              clearCustomDateRange: () => catalog.setCustomDateRange(null),
              setCustomDateRange: (nextRange) => {
                catalog.setDateRange("all");
                catalog.setCustomDateRange(nextRange);
              },
              setDateRange: (nextRange) => {
                catalog.setCustomDateRange(null);
                catalog.setDateRange(nextRange);
              },
              setSortBy: catalog.setSortBy,
              openAiAssistant: () => {
                setSettingsOpen(false);
                setRemoteSessionsOpen(false);
                setAiAssistantOpen(true);
              },
              openRemoteSessions: () => {
                setSettingsOpen(false);
                setRemoteSessionsOpen(true);
              },
              selectSession: onRowSelect,
              openSession: onRowOpen,
              openMatch: onRowOpenMatch,
              renameSession: onRowRename,
              openContextMenu: onRowContextMenu,
              goToPage: catalog.goToPage,
              loadMore: () => void catalog.loadMore(),
              startBulkSelection: bulkDelete.start,
              toggleBulkSession: bulkDelete.toggle,
              selectBulkSessions: bulkDelete.select,
              toggleLoadedSelection: bulkDelete.toggleShown,
              exitBulkSelection: bulkDelete.exit,
              selectAllMatching: () => void bulkDelete.selectAllMatching(),
              deleteSelected: () => void bulkDelete.previewSelected(),
              openDateCleanup: bulkDelete.openDateCleanup,
              openOrphanCleanup: () => void bulkDelete.openOrphanCleanup(),
            }}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {/* Its first list takes a while to read, so it starts once the sessions are indexed instead of on the first visit. */}
      {visitedPages.has("observability") || activePage === "observability" || typeof indexStatus?.lastIndexedAt === "number" ? (
        <KeepAlivePane active={activePage === "observability"} fallback={pageLoadingFallback}>
          <PageErrorBoundary pageName={t("Observability", "观测")} language={language}>
          <AgentObservabilityPage
            active={activePage === "observability"}
            language={language}
            indexStatus={indexStatus}
            onOpenSessionByKey={(sessionKey, focus) => openIndexedSessionByKey(sessionKey, focus, true)}
            focusRequest={observabilityFocus}
            view={obsView}
            onViewChange={onObsViewChange}
            selectedIssueKey={obsIssueKey}
            onSelectIssueKey={onObsIssueKeyChange}
            onBackFromIssue={onBackFromObsIssue}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("skills") || activePage === "skills" ? (
        <KeepAlivePane active={activePage === "skills"} fallback={pageLoadingFallback}>
          <PageErrorBoundary pageName={t("Skills", "Skills")} language={language}>
          <SkillsPage
            active={activePage === "skills"}
            sidebarCollapsed={secondarySidebarCollapsed}
            onOpenTeamSpace={openTeamSpace}
            snapshot={skills.snapshot}
            syncSnapshot={skills.syncSnapshot}
            loading={skills.loading}
            feedback={skills.feedback}
            localSnapshot={skills.localSnapshot}
            localLoading={skills.localLoading}
            localError={skills.localError}
            language={language}
            revealLabel={revealLabel}
            onRefresh={() => void skills.load({ silent: true })}
            onEnsureLocalLoaded={skills.ensureLocalLoaded}
            onRefreshLoadedLocal={skills.refreshLoadedLocal}
            onRefreshLocal={skills.refreshLocal}
            onUpload={(skill, force) => skills.upload(skill, force)}
            onInstallRemote={(remoteSkillId) => skills.installRemote(remoteSkillId)}
            onFetchVersion={(remoteSkillId) => skills.fetchVersion(remoteSkillId)}
            onRefreshRemote={() => void skills.load({ silent: true })}
            onCopySetupSql={() => void skills.copySetupSql()}
            onOpenSqlEditor={() => window.sessionSearch.openSupabaseSqlEditor("skills")}
            onCopyPath={(skillPath) =>
              void sessionActions.runUtilityAction(t("Copying skill path", "正在复制 Skill 路径"), () => window.sessionSearch.copySkillPath(skillPath), t("Skill path copied.", "Skill 路径已复制。"))
            }
            onReveal={(skillPath) =>
              void sessionActions.runUtilityAction(t(`Opening ${revealLabel}`, `正在打开 ${revealLabel}`), () => window.sessionSearch.revealSkill(skillPath), t(`${revealLabel} opened.`, `已打开 ${revealLabel}。`))
            }
            onDelete={(skill) => skills.deleteSkill(skill)}
            onOpenTrigger={(trigger) => openIndexedSessionByKey(trigger.sessionKey, trigger.spanId ? [trigger.spanId] : {
              id: trigger.turnId, turnIndex: trigger.turnIndex, sourceMessageIndex: null, startedAt: new Date(trigger.occurredAt).toISOString(),
            })}
            initialDiscoveryOpen={pageRequest?.page === "skills"}
            onInitialDiscoveryConsumed={consumePageRequest}
            discoveryOpen={skillDiscoveryOpen}
            onDiscoveryOpenChange={onSkillDiscoveryOpenChange}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("mcp") || activePage === "mcp" ? (
        <KeepAlivePane active={activePage === "mcp"} fallback={pageLoadingFallback}>
          <PageErrorBoundary pageName="MCP" language={language}>
          <McpPage
            active={activePage === "mcp"} sidebarCollapsed={secondarySidebarCollapsed} language={language} revealLabel={revealLabel} initialServers={feeds.workbenchMcpServers}
            onOpenStep={(sessionKey, spanId) => openIndexedSessionByKey(sessionKey, [spanId])} onOpenTeamSpace={openTeamSpace}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("memories") || activePage === "memories" ? (
        <KeepAlivePane active={activePage === "memories"} fallback={pageLoadingFallback}>
          <PageErrorBoundary pageName={t("Memory", "经验卡")} language={language}>
          <MemoryPage
            active={activePage === "memories"}
            sidebarCollapsed={secondarySidebarCollapsed}
            language={language}
            settings={appSettings}
            gatewayModelLabel={feeds.gatewayBuiltInModelLabel}
            onSettingsChange={updateSettings}
            onOpenAgentModel={openAgentModel}
            onSkillCreated={() => void skills.load({ silent: true })}
            onViewSource={(sessionKey, turnIndex) => {
              void (async () => {
                const session = await window.sessionSearch.getSession(sessionKey);
                if (!session) throw new Error(localize(language, "The source Session is no longer indexed.", "来源会话已不在索引中。"));
                const turn = (await window.sessionSearch.listSessionTurns(sessionKey)).find((item) => item.turnIndex === turnIndex);
                goDrillDown("sessions", { sessionKey: session.sessionKey });
                window.requestAnimationFrame(() => void sessionDetail.openLocal(session, turn ? turnHit(turn) : undefined));
              })().catch(reportSessionDetailError);
            }}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("providers") || activePage === "providers" ? (
        <KeepAlivePane active={activePage === "providers"} fallback={pageLoadingFallback}>
          <PageErrorBoundary pageName={t("Models & Gateway", "模型网关")} language={language}>
          <ProviderPage
            language={language}
            requestedView={pageRequest?.page === "providers" ? pageRequest.view : null}
            onRequestedViewConsumed={consumePageRequest}
            onOpenMcp={() => goDrillDown("mcp")}
            view={providerView}
            onViewChange={onProviderViewChange}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("team-space") || activePage === "team-space" ? (
        <KeepAlivePane active={activePage === "team-space"} fallback={<p role="status">{t("Loading team space…", "正在读取团队空间…")}</p>}>
          <PageErrorBoundary pageName={t("Team Space", "团队空间")} language={language}>
          <TeamWorkspacePage
            drafts={teamPushDrafts}
            onPushed={(keys) => setTeamPushDrafts((previous) => previous.filter((item) => !keys.includes(item.item.key)))}
            onSkillCopied={() => void skills.load({ silent: true })}
            language={language}
            settingsOpen={settingsOpen}
            onOpenSettings={() => { setSettingsInitialSection("team"); setSettingsOpen(true); }}
            tab={teamTab}
            onTabChange={onTeamTabChange}
          />
          </PageErrorBoundary>
        </KeepAlivePane>
      ) : null}
    </div>
  );
}
