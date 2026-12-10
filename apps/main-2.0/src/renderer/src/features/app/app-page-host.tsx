import { Suspense, lazy } from "react";
import type { Dispatch, MouseEvent as ReactMouseEvent, ReactElement, SetStateAction } from "react";

import type { IndexStatus } from "../../../../core/indexer";
import type { AppSettings } from "../../../../core/platform";
import type { SessionMatchHit, SessionSearchResult, SessionSourceFilter } from "../../../../core/types";
import type { TeamPushDraft } from "../../../../shared/team-push";
import type { AppPage } from "../../components/app-navigation";
import { localize, type LanguageMode } from "../../language";
import { resumeActionLabel, resumeRouteMessage } from "../../session-ui";
import { KeepAlivePane } from "../navigation/keep-alive-pane";
import type { PageNavigation, PageRequest } from "../navigation/use-page-navigation";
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

const TeamWorkspacePage = lazy(() =>
  import("../team-workspace/team-workspace-page").then((module) => ({ default: module.TeamWorkspacePage })));
const SkillsPage = lazy(() =>
  import("../skills/skills-page").then((module) => ({ default: module.SkillsPage })));
const EvaluationFeaturePage = lazy(() =>
  import("../eval/eval-page").then((module) => ({ default: module.EvalPage })));
const RuntimeFeaturePage = lazy(() =>
  import("../automation/runtime-feature-page").then((module) => ({ default: module.RuntimeFeaturePage })));
const McpFeaturePage = lazy(() =>
  import("../automation/mcp-feature-page").then((module) => ({ default: module.McpFeaturePage })));
const InstructionsPage = lazy(() =>
  import("../instructions/instructions-page").then((module) => ({ default: module.InstructionsPage })));
const MemoryPage = lazy(() =>
  import("../memory/memory-page").then((module) => ({ default: module.MemoryPage })));
const AgentObservabilityPage = lazy(() =>
  import("../observability/agent-observability-page").then((module) => ({ default: module.AgentObservabilityPage })));
const ProviderPage = lazy(() =>
  import("../providers/provider-page").then((module) => ({ default: module.ProviderPage })));

export interface AppPageHostProps {
  platform: NodeJS.Platform;
  language: LanguageMode;
  revealLabel: string;
  t: (en: string, zh: string) => string;
  activePage: AppPage;
  visitedPages: ReadonlySet<AppPage>;
  pageRequest: PageRequest | null;
  consumePageRequest: () => void;
  navigateToPage: PageNavigation["navigate"];
  openPage: PageNavigation["open"];
  setPageNavigationGuard: PageNavigation["setGuard"];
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
  tags: string[];
  sidebarTree: SessionSidebarGroup[];
  activeScopeFilters: SessionScopeFilter[];
  visibleSourceFilters: AppSettingsController["visibleSourceFilters"];
  searchPlaceholder: string;
  workbench: ReturnType<typeof useWorkbenchOverview>;
  catalog: ReturnType<typeof useSessionCatalog>;
  sessionTree: ReturnType<typeof useSessionTreeState>;
  feeds: ReturnType<typeof useWorkbenchFeeds>;
  skills: ReturnType<typeof useSkillsController>;
  sessionDetail: ReturnType<typeof useSessionDetail>;
  sessionActions: ReturnType<typeof useSessionActions>;
  bulkDelete: ReturnType<typeof useBulkSessionDelete>;
  teamPushDrafts: TeamPushDraft[];
  setTeamPushDrafts: Dispatch<SetStateAction<TeamPushDraft[]>>;
  openTeamSpace: () => void;
  openAgentModel: () => void;
  reportSessionDetailError: (error: unknown) => void;
  onRowSelect: (sessionKey: string) => void;
  onRowOpen: (session: SessionSearchResult) => void;
  onRowOpenMatch: (session: SessionSearchResult, hit: SessionMatchHit) => void;
  onRowRename: (session: SessionSearchResult) => void;
  onRowFavorite: (session: SessionSearchResult) => void;
  onRowContextMenu: (event: ReactMouseEvent, session: SessionSearchResult) => void;
}

/** Renders the active top-level page and keeps visited pages mounted for instant switching. */
export function AppPageHost({
  platform,
  language,
  revealLabel,
  t,
  activePage,
  visitedPages,
  pageRequest,
  consumePageRequest,
  navigateToPage,
  openPage,
  setPageNavigationGuard,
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
  tags,
  sidebarTree,
  activeScopeFilters,
  visibleSourceFilters,
  searchPlaceholder,
  workbench,
  catalog,
  sessionTree,
  feeds,
  skills,
  sessionDetail,
  sessionActions,
  bulkDelete,
  teamPushDrafts,
  setTeamPushDrafts,
  openTeamSpace,
  openAgentModel,
  reportSessionDetailError,
  onRowSelect,
  onRowOpen,
  onRowOpenMatch,
  onRowRename,
  onRowFavorite,
  onRowContextMenu,
}: AppPageHostProps): ReactElement {
  const evaluationRequest = pageRequest?.page === "evaluation" ? pageRequest : null;
  const evaluationRun = evaluationRequest && !("skill" in evaluationRequest) ? evaluationRequest : null;
  const pageLoadingFallback = <div className="app-page-loading" role="status">{t("Loading feature...", "正在加载功能...")}</div>;
  const showSessionsByQuery = (submittedQuery: string): void => {
    catalog.setQuery(submittedQuery);
    catalog.setLiveStatus("all");
    void navigateToPage("sessions");
  };
  const filterSessionsBySource = (sourceFilter: SessionSourceFilter): void => {
    catalog.setQuery("");
    catalog.setSource(sourceFilter);
    catalog.setLiveStatus("all");
    void navigateToPage("sessions");
  };
  const openIndexedSessionByKey = (sessionKey: string): void => {
    void window.sessionSearch.getSession(sessionKey).then((s) => (s ? sessionDetail.openLocal(s) : undefined), reportSessionDetailError);
  };

  return (
    <div className="app-page-host">
      {visitedPages.has("workbench") || activePage === "workbench" ? (
        <KeepAlivePane active={activePage === "workbench"}>
          <WorkbenchPage
            stats={workbench.stats}
            statsPeriod={workbench.statsPeriod}
            statsRefreshing={workbench.statsRefreshing}
            statsFeedback={workbench.statsFeedback}
            quotas={workbench.quotas}
            quotaLoading={workbench.quotaLoading || feeds.poolQuotaLoading}
            quotaFeedback={workbench.quotaFeedback}
            sessions={workbench.sessions}
            totalSessionCount={catalog.sessionTotalCount}
            sessionQuery={workbench.query}
            liveSessionKeys={catalog.liveSessionKeys}
            liveDetectionFailed={catalog.liveDetectionFailed}
            platform={platform}
            language={language}
            onStatsPeriodChange={workbench.setStatsPeriod}
            onRefreshStats={() => void workbench.refreshStats()}
            onRefreshQuotas={() => { void workbench.loadQuotas("manual"); void feeds.refreshPoolQuotas(); }}
            onOpenSettings={() => { setSettingsInitialSection("usage"); setSettingsOpen(true); }}
            onSearchSessions={workbench.setQuery}
            onOpenSession={(session) => void sessionDetail.openLocal(session)}
            onResumeSession={(session) => void sessionActions.runAction(resumeActionLabel(session.source, language), () => window.sessionSearch.resumeSession(session.sessionKey), (result) => resumeRouteMessage(result, language))}
            onShowSessions={showSessionsByQuery}
            onFilterSessionsBySource={filterSessionsBySource}
            onSelectTrendDay={(day) => {
              catalog.setQuery(""); catalog.setSource("all"); catalog.selectEnvironment("all"); catalog.clearProjectFilter();
              catalog.setTag(undefined); catalog.setVisibility("default"); catalog.setLiveStatus("all"); catalog.setDateRange("all");
              catalog.setCustomDateRange({ dayStart: day.dayStart, dayEndExclusive: day.dayEndExclusive });
              void navigateToPage("sessions");
            }}
            mcpServers={feeds.workbenchMcpServers}
            skills={feeds.workbenchSkills ?? []}
            skillsLoading={feeds.workbenchSkills === null}
            onShowMcp={() => void navigateToPage("mcp")}
            onShowSkills={() => void navigateToPage("skills")}
            onShowMemories={() => void navigateToPage("memories")}
            savedProviders={feeds.savedProviders}
            modelImports={feeds.modelImports}
            poolQuotas={feeds.poolQuotas}
            poolQuotaLoading={feeds.poolQuotaLoading}
            experienceCardStatus={feeds.experienceCardStatus}
            islandSnapshot={feeds.islandSnapshot}
            gatewaySnapshot={feeds.gatewaySnapshot}
            gatewaySnapshotError={feeds.gatewaySnapshotError}
            onShowGateway={() => void navigateToPage("providers")}
            onOpenObservability={() => void navigateToPage("observability")}
            onFocusIslandTask={(taskId) => { void window.sessionSearch.focusIslandTask?.(taskId).catch(() => undefined); }}
            onOpenIslandTrajectory={(taskId) => { void window.sessionSearch.openIslandTrajectory?.(taskId).catch(() => undefined); }}
            onShareIslandTaskToTeam={(taskId) => { void window.sessionSearch.shareIslandTaskToTeam?.(taskId).catch(() => undefined); }}
          />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("sessions") || activePage === "sessions" ? (
        <KeepAlivePane active={activePage === "sessions"}>
          <SessionsPage
            model={{
              language,
              indexStatus,
              sessionTotalCount: catalog.sessionTotalCount,
              sidebarSections: sessionTree.sections,
              environmentId: catalog.environmentId,
              projectPath: catalog.projectPath,
              projectEnvironmentId: catalog.projectEnvironmentId,
              tag: catalog.tag,
              tags,
              sidebarTree,
              collapsedProjectGroups: sessionTree.collapsedEnvironments,
              expandedTreeProjects: sessionTree.expandedProjects,
              source: catalog.source,
              origin: catalog.origin,
              originCounts: catalog.originCounts,
              invocationSurface: catalog.invocationSurface,
              invocationSurfaceCounts: catalog.invocationSurfaceCounts,
              sourceFilters: visibleSourceFilters,
              visibility: catalog.visibility,
              searchRef: catalog.searchRef,
              searchPlaceholder,
              query: catalog.query,
              activeScopeFilters,
              liveStatus: catalog.liveStatus,
              customDateRange: catalog.customDateRange,
              dateRange: catalog.dateRange,
              sortBy: catalog.sortBy,
              aiAssistantOpen,
              remoteSessionsOpen,
              selected: catalog.selected,
              sessions: catalog.displayedResults,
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
              selectAllSessions: catalog.clearEnvironmentScopeFilter,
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
              setOrigin: catalog.setOrigin,
              setInvocationSurface: catalog.setInvocationSurface,
              setTag: catalog.setTag,
              setVisibility: catalog.setVisibility,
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
              toggleFavorite: onRowFavorite,
              openContextMenu: onRowContextMenu,
              goToPage: catalog.goToPage,
              toggleBulkSession: bulkDelete.toggle,
              toggleLoadedSelection: bulkDelete.toggleShown,
              exitBulkSelection: bulkDelete.exit,
              selectAllMatching: () => void bulkDelete.selectAllMatching(),
              deleteSelected: () => void bulkDelete.previewSelected(),
              openDateCleanup: bulkDelete.openDateCleanup,
              openOrphanCleanup: () => void bulkDelete.openOrphanCleanup(),
            }}
          />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("observability") || activePage === "observability" ? (
        <KeepAlivePane active={activePage === "observability"} fallback={pageLoadingFallback}>
          <AgentObservabilityPage
            language={language}
            refreshTrigger={indexStatus?.lastIndexedAt ?? 0}
            onOpenSessionByKey={openIndexedSessionByKey}
          />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("skills") || activePage === "skills" ? (
        <KeepAlivePane active={activePage === "skills"} fallback={pageLoadingFallback}>
          <SkillsPage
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
            onRefresh={() => void skills.load({ refreshUsage: true })}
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
              void sessionActions.runUtilityAction(`Opening ${revealLabel}`, () => window.sessionSearch.revealSkill(skillPath), `${revealLabel} opened.`)
            }
            onDelete={(skill) => skills.deleteSkill(skill)}
            evalBadgeCounts={Boolean(appSettings?.evalEnabled) ? feeds.evalFindingCounts : undefined}
            onNavigateToEval={(skillName) => void openPage({ page: "evaluation", skill: skillName })}
            initialDiscoveryOpen={pageRequest?.page === "skills"}
            onInitialDiscoveryConsumed={consumePageRequest}
          />
        </KeepAlivePane>
      ) : null}

      {activePage === "evaluation" ? (
        <Suspense fallback={pageLoadingFallback}>
          <EvaluationFeaturePage
            language={language}
            enabled={Boolean(appSettings?.evalEnabled)}
            preselectedSkill={evaluationRequest && "skill" in evaluationRequest ? evaluationRequest.skill : null}
            onPreselectedConsumed={consumePageRequest}
            initialRunId={evaluationRun?.runId}
            initialCaseId={evaluationRun?.caseId}
            initialEvaluatorId={evaluationRun?.evaluatorId}
            onInitialRunConsumed={consumePageRequest}
            onOpenSettings={() => { setSettingsInitialSection("eval"); setSettingsOpen(true); }}
            onOpenSession={openIndexedSessionByKey}
            onNavigationGuardChange={setPageNavigationGuard}
          />
        </Suspense>
      ) : null}

      {activePage === "runtimes" ? (
        <Suspense fallback={pageLoadingFallback}>
          <RuntimeFeaturePage
            language={language}
            initialChannelId={pageRequest?.page === "runtimes" ? pageRequest.channelId : undefined}
            onInitialChannelConsumed={consumePageRequest}
            initialAgentId={pageRequest?.page === "runtimes" ? pageRequest.agentId : undefined}
            onInitialAgentConsumed={consumePageRequest}
            onNavigationGuardChange={setPageNavigationGuard}
          />
        </Suspense>
      ) : null}

      {visitedPages.has("mcp") || activePage === "mcp" ? (
        <KeepAlivePane active={activePage === "mcp"} fallback={pageLoadingFallback}>
          <McpFeaturePage language={language} onOpenTeamSpace={openTeamSpace} initialServers={feeds.workbenchMcpServers} />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("memories") || activePage === "memories" ? (
        <KeepAlivePane active={activePage === "memories"} fallback={pageLoadingFallback}>
          <MemoryPage
            language={language}
            settings={appSettings}
            gatewayModelLabel={feeds.gatewayBuiltInModelLabel}
            onSettingsChange={updateSettings}
            onOpenAgentModel={openAgentModel}
            onViewSource={(sessionKey, turnIndex) => {
              void (async () => {
                const session = await window.sessionSearch.getSession(sessionKey);
                if (!session) throw new Error(localize(language, "The source Session is no longer indexed.", "来源会话已不在索引中。"));
                const turn = (await window.sessionSearch.listSessionTurns(sessionKey)).find((item) => item.turnIndex === turnIndex);
                if (!(await navigateToPage("sessions"))) return;
                window.requestAnimationFrame(() => void sessionDetail.openLocal(session, turn ? {
                  messageIndex: turn.sourceMessageIndex ?? 0,
                  role: "user",
                  timestamp: turn.startedAt ?? "",
                  snippet: "",
                  matchedTerms: [],
                  turnId: turn.id,
                  turnIndex,
                } : undefined));
              })().catch(reportSessionDetailError);
            }}
          />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("instructions") || activePage === "instructions" ? (
        <KeepAlivePane active={activePage === "instructions"} fallback={pageLoadingFallback}>
          <InstructionsPage language={language} onOpenTeamSpace={openTeamSpace} />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("providers") || activePage === "providers" ? (
        <KeepAlivePane active={activePage === "providers"} fallback={pageLoadingFallback}>
          <ProviderPage
            language={language}
            requestedView={pageRequest?.page === "providers" ? pageRequest.view : null}
            onRequestedViewConsumed={consumePageRequest}
          />
        </KeepAlivePane>
      ) : null}

      {visitedPages.has("team-space") || activePage === "team-space" ? (
        <KeepAlivePane active={activePage === "team-space"} fallback={<p role="status">{t("Loading team space…", "正在读取团队空间…")}</p>}>
          <TeamWorkspacePage
            drafts={teamPushDrafts}
            onPushed={(keys) => setTeamPushDrafts((previous) => previous.filter((item) => !keys.includes(item.item.key)))}
            onSkillCopied={() => void skills.load({ refreshUsage: true })}
            language={language}
            settingsOpen={settingsOpen}
            onOpenSettings={() => { setSettingsInitialSection("team"); setSettingsOpen(true); }}
          />
        </KeepAlivePane>
      ) : null}
    </div>
  );
}
