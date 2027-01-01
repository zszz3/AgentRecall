import type { TeamPushDraft } from "../../shared/team-push";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactElement } from "react";
import { OPTIONAL_SESSION_SOURCE_DESCRIPTORS } from "../../core/session-sources";
import type { ProjectSummary, ProjectTagEntry, SessionEnvironment, SessionMatchHit, SessionSearchResult } from "../../core/types";
import { AppPageHost } from "./features/app/app-page-host";
import { useAppIpcSubscriptions } from "./features/app/use-app-ipc-subscriptions";
import { useAppPreferences } from "./features/app/use-app-preferences";
import { useAppShortcuts } from "./features/app/use-app-shortcuts";
import { useShellLayout } from "./features/app/use-shell-layout";
import { useWorkbenchFeeds } from "./features/app/use-workbench-feeds";
import { buildSidebarTree, findSelectedProject } from "./features/sessions/build-sidebar-tree";
import { SessionDetailHost } from "./features/sessions/session-detail-host";
import { useSessionActions } from "./features/sessions/use-session-actions";
import { SessionOverlaysHost } from "./features/sessions/session-overlays-host";
import { useSessionDelete } from "./features/sessions/use-session-delete";
import { recordKeepAlivePage, usePageNavigation } from "./features/navigation/use-page-navigation";
import { useScopedNavigationHistory } from "./features/navigation/use-scoped-navigation-history";
import { HistorySwipeIndicator } from "./features/navigation/history-swipe-indicator";
import { useHorizontalHistorySwipe } from "./features/navigation/use-horizontal-history-swipe";
import { useBulkSessionDelete } from "./features/sessions/use-bulk-session-delete";
import { useSessionMigration } from "./features/sessions/use-session-migration";
import { errorText } from "./features/status/status-messages";
import { useAppSettings } from "./features/settings/use-app-settings";
import { useSessionSyncHook } from "./features/settings/use-session-sync-hook";
import { useEnvironmentActions } from "./features/settings/use-environment-actions";
import { checkLiveSessionsBeforeDelete } from "./features/sessions/live-session-check";
import { useAppUpdate } from "./features/settings/use-app-update";
import { AppNavigation, type AppPage } from "./components/app-navigation";
import { TitlebarControls } from "./components/titlebar-controls";
import { CommandPalette } from "./components/command-palette";
import { SectionSubnav } from "./components/section-subnav";
import { AppTooltip } from "./ui/app-tooltip";
import { useSkillsController } from "./features/skills/use-skills-controller";
import { useRemoteSessionsCache } from "./features/remote-sessions/use-remote-sessions-cache";
import { useSessionCatalog } from "./features/sessions/use-session-catalog";
import { sessionReadCache } from "./features/sessions/session-read-cache";
import { useSessionDetail } from "./features/sessions/use-session-detail";
import type { SettingsSection } from "./features/settings/settings-dialog";
import { useWorkbenchOverview } from "./features/workbench/use-workbench-overview";
import { useSessionTreeState } from "./features/sessions/use-session-tree-state";
import { buildSessionScopeFilters } from "./features/sessions/session-scope-filters";
import {
  detectedSourceFilters,
  displayTagName,
  resumeActionLabel,
  resumeRouteMessage,
  type DetectedSourcesState,
} from "./session-ui";

const RUNTIME_PLATFORM: NodeJS.Platform = window.sessionSearch.platform;
const IS_MAC = RUNTIME_PLATFORM === "darwin";
const FILE_MANAGER_LABEL = IS_MAC ? "Finder" : RUNTIME_PLATFORM === "win32" ? "Explorer" : "File Manager";

const OPTIONAL_SOURCE_SETTINGS = OPTIONAL_SESSION_SOURCE_DESCRIPTORS.map((descriptor) => ({
  key: descriptor.optionalSetting,
  filter: descriptor.id,
}));

export function App(): ReactElement {
  const { theme, resolvedTheme, setTheme, language, setLanguage, messageFontSize, setMessageFontSize, t } = useAppPreferences();

  const skills = useSkillsController(language);
  const remoteSessions = useRemoteSessionsCache();
  const {
    activePage,
    navigate: navigateToPage,
    open: openPage,
    request: pageRequest,
    consumeRequest: consumePageRequest,
  } = usePageNavigation();
  const [keepAliveOrder, setKeepAliveOrder] = useState<readonly AppPage[]>(["workbench"]);
  useEffect(() => {
    setKeepAliveOrder((current) => (current.at(-1) === activePage ? current : recordKeepAlivePage(current, activePage)));
  }, [activePage]);
  const visitedPages = useMemo<ReadonlySet<AppPage>>(() => new Set(keepAliveOrder), [keepAliveOrder]);

  const {
    primaryNavExpanded,
    secondarySidebarCollapsed,
    togglePrimaryNav,
    toggleSecondarySidebar,
  } = useShellLayout(activePage);

  const [teamPushDrafts, setTeamPushDrafts] = useState<TeamPushDraft[]>([]);
  const [teamUploadKeys, setTeamUploadKeys] = useState<string[] | null>(null);
  const workbench = useWorkbenchOverview(language, activePage === "workbench");
  const [tags, setTags] = useState<string[]>([]);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectTags, setProjectTags] = useState<ProjectTagEntry[]>([]);
  const [environments, setEnvironments] = useState<SessionEnvironment[]>([]);
  const [detectedSources, setDetectedSources] = useState<DetectedSourcesState>({ status: "loading" });
  const catalog = useSessionCatalog({
    active: activePage === "sessions",
    liveSessions: workbench.liveSessions,
    projects,
    environments,
    tags,
  });
  const sessionTree = useSessionTreeState();

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSection>("terminal");
  const [sshDialogOpen, setSshDialogOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [wslDialogOpen, setWslDialogOpen] = useState(false);
  const [aiAssistantOpen, setAiAssistantOpen] = useState(false);
  const [remoteSessionsOpen, setRemoteSessionsOpen] = useState(false);

  const metadataLoadSeqRef = useRef(0);
  const metadataLoadedOriginRef = useRef<string | null>(null);
  const appUpdate = useAppUpdate(window.sessionSearch);
  const refreshSessionHookRef = useRef<() => void>(() => undefined);

  const loadSidebarMetadata = useCallback(async () => {
    const requestId = ++metadataLoadSeqRef.current;
    const targetOrigin = catalog.origin;
    try {
      const [nextTags, nextProjects, nextEnvironments, nextProjectTags, nextDetectedSources] = await Promise.all([
        window.sessionSearch.listTags(),
        window.sessionSearch.listProjects({ origin: targetOrigin }),
        window.sessionSearch.listEnvironments(),
        window.sessionSearch.listTagsByProject(),
        // A failed detection only widens the source list to every enabled source; the next refresh retries it.
        window.sessionSearch.listDetectedSources(targetOrigin).then(
          (sources): DetectedSourcesState => ({ status: "ready", sources }),
          (): DetectedSourcesState => ({ status: "failed" }),
        ),
      ]);
      if (requestId !== metadataLoadSeqRef.current) return;
      metadataLoadedOriginRef.current = targetOrigin;
      setTags(nextTags);
      setProjects(nextProjects);
      setEnvironments(nextEnvironments);
      setProjectTags(nextProjectTags);
      setDetectedSources(nextDetectedSources);
    } catch (error) {
      if (requestId === metadataLoadSeqRef.current) {
        console.warn("[sidebar-metadata] refresh failed:", error);
      }
    }
  }, [catalog.origin]);
  useEffect(() => () => { metadataLoadSeqRef.current += 1; }, []);

  const {
    settings: appSettings,
    feedback: settingsFeedback,
    setFeedback: setSettingsFeedback,
    visibleSourceFilters,
    update: updateSettings,
  } = useAppSettings({
    api: window.sessionSearch,
    reloadSessions: async () => {
      await Promise.all([catalog.load(), loadSidebarMetadata(), workbench.loadStats(true)]);
    },
    invalidateRemoteSessions: () => remoteSessions.invalidate(),
    refreshSessionHookStatus: () => refreshSessionHookRef.current(),
    t,
  });

  const sessionSyncHook = useSessionSyncHook({ settingsOpen, setFeedback: setSettingsFeedback, t });
  refreshSessionHookRef.current = sessionSyncHook.refresh;
  const feeds = useWorkbenchFeeds({ activePage, listMcpServers: window.sessionSearch.automation.listMcpServers });

  const actionStatusSetterRef = useRef<(status: { kind: "error"; message: string }) => void>(() => undefined);
  const reportSessionDetailError = useCallback((error: unknown): void => {
    actionStatusSetterRef.current({ kind: "error", message: errorText(error) });
  }, []);
  const sessionDetail = useSessionDetail(reportSessionDetailError);

  const history = useScopedNavigationHistory({
    activePage,
    navigateToPage,
    openPage,
    catalog,
    sessionDetail,
  });

  const openTeamSpace = useCallback(() => { history.navigateUserToPage("team-space"); }, [history.navigateUserToPage]);
  const openAgentModel = useCallback(() => { history.openUserPage({ page: "providers", view: "gateway-overview" }); }, [history.openUserPage]);

  const openOverlaySession = useCallback(
    (session: SessionSearchResult, focus?: SessionMatchHit, spanIds?: readonly string[]): void => {
      history.openSessionOverlay(() => {
        void sessionDetail.openLocal(session, focus, spanIds);
      });
    },
    [history.openSessionOverlay, sessionDetail.openLocal],
  );

  const closeOverlaySession = useCallback((): void => {
    history.setLocalDetailOverlayOpen(false);
    sessionDetail.closeLocal();
  }, [history.setLocalDetailOverlayOpen, sessionDetail.closeLocal]);

  const overlaySessionDetail = useMemo(
    () => ({ ...sessionDetail, closeLocal: closeOverlaySession }),
    [closeOverlaySession, sessionDetail],
  );

  const indexStatusSetterRef = useRef<Parameters<typeof useSessionActions>[0]["setIndexStatus"]>(() => undefined);
  const sessionActions = useSessionActions({
    load: catalog.load,
    loadSidebarMetadata,
    loadStats: workbench.loadStats,
    refreshDetail: sessionDetail.refreshLocal,
    refreshLiveSessions: workbench.refreshLiveSessions,
    tag: catalog.tag,
    setTag: catalog.setTag,
    setIndexStatus: useCallback((next) => indexStatusSetterRef.current(next), []),
    setRemoteSessionsOpen,
    queueRemoteUploads: remoteSessions.queueUploads,
    ensureRemoteSessionsLoaded: remoteSessions.ensureLoaded,
    t,
  });
  actionStatusSetterRef.current = sessionActions.setActionStatus;

  const { indexStatus, setIndexStatus, sessionFamilyRefreshVersion } = useAppIpcSubscriptions({
    activePage,
    searchRef: catalog.searchRef,
    load: catalog.load,
    loadSidebarMetadata,
    loadStats: workbench.loadStats,
    loadWorkbenchSessions: workbench.loadSessions,
    navigateToPage: history.navigateUserToPage,
    openDetail: sessionDetail.openLocal,
    refreshDetail: sessionDetail.refreshLocal,
    reportSessionDetailError,
    setSelectedKey: catalog.setSelectedKey,
    setRefreshFeedback: sessionActions.setRefreshFeedback,
    setTeamPushDrafts,
    setTeamUploadKeys,
    setSettingsInitialSection,
    setSettingsOpen,
    setEnvironments,
    t,
  });
  indexStatusSetterRef.current = setIndexStatus;

  useEffect(() => {
    void window.sessionSearch.setOpenSession(sessionDetail.detail?.sessionKey);
  }, [sessionDetail.detail?.sessionKey]);

  const checkLiveSessions = useCallback(
    () => checkLiveSessionsBeforeDelete(window.sessionSearch, (message) => sessionActions.setActionStatus({ kind: "error", message }), t),
    [sessionActions.setActionStatus, t],
  );

  const sessionDelete = useSessionDelete({
    api: window.sessionSearch,
    openSessionKey: sessionDetail.detail?.sessionKey,
    checkLiveSessions,
    setStatus: sessionActions.setActionStatus,
    onDeleted: async (session) => {
      sessionReadCache(window.sessionSearch).clear();
      if (sessionDetail.detail?.sessionKey === session.sessionKey) sessionDetail.closeLocal();
      else void sessionDetail.refreshLocal();
      catalog.setSelectedKey((current) => (current === session.sessionKey ? null : current));
      await Promise.all([catalog.load(), loadSidebarMetadata(), workbench.loadStats(true)]);
    },
    onAlreadyDeleted: catalog.load,
    t,
  });

  const bulkDelete = useBulkSessionDelete({
    api: window.sessionSearch,
    openSessionKey: sessionDetail.detail?.sessionKey,
    sessions: catalog.displayedResults,
    searchAllMatching: catalog.searchAllMatching,
    checkLiveSessions,
    setStatus: sessionActions.setActionStatus,
    onSelectionStarted: sessionActions.closeContextMenu,
    onDeleted: async (deletedSessionKeys) => {
      if (deletedSessionKeys.length) sessionReadCache(window.sessionSearch).clear();
      if (sessionDetail.detail && deletedSessionKeys.includes(sessionDetail.detail.sessionKey)) sessionDetail.closeLocal();
      else if (deletedSessionKeys.length) void sessionDetail.refreshLocal();
      await Promise.all([catalog.load(), loadSidebarMetadata(), workbench.loadStats(true), workbench.loadSessions()]);
    },
    t,
  });

  const migration = useSessionMigration({
    api: window.sessionSearch,
    environments,
    language,
    setStatus: sessionActions.setActionStatus,
    onStarted: sessionActions.closeContextMenu,
    onMigrated: async () => {
      await Promise.all([catalog.load(), loadSidebarMetadata(), workbench.loadStats(true)]);
      await workbench.refreshLiveSessions();
    },
    t,
  });

  const reloadEnvironmentData = useCallback(async (): Promise<void> => {
    setEnvironments(await window.sessionSearch.listEnvironments());
    await catalog.load();
  }, [catalog.load]);

  const environmentActions = useEnvironmentActions({
    api: window.sessionSearch,
    setStatus: setSettingsFeedback,
    reload: reloadEnvironmentData,
    onRemoved: (environment) => {
      if (catalog.environmentId === environment.id) catalog.setEnvironmentId("all");
      if (catalog.projectEnvironmentId === environment.id) catalog.clearProjectFilter();
    },
    t,
  });

  useEffect(() => {
    if (metadataLoadedOriginRef.current === catalog.origin) return;
    if (activePage === "sessions") {
      void loadSidebarMetadata();
      return;
    }
    const timer = window.setTimeout(() => void loadSidebarMetadata(), 450);
    return () => window.clearTimeout(timer);
  }, [activePage, catalog.origin, loadSidebarMetadata]);

  useEffect(() => {
    bulkDelete.exit();
  }, [
    bulkDelete.exit, catalog.query, catalog.source, catalog.environmentId, catalog.tag,
    catalog.projectPath, catalog.projectEnvironmentId, catalog.visibility, catalog.dateRange,
    catalog.customDateRange, catalog.modelUsage, catalog.sortBy, catalog.liveStatus,
  ]);

  useEffect(() => {
    if (!remoteSessionsOpen || remoteSessions.cache.initialized) return;
    let timeoutId: number | null = null;
    const frameId = window.requestAnimationFrame(() => {
      timeoutId = window.setTimeout(() => void remoteSessions.ensureLoaded(), 0);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [remoteSessions.cache.initialized, remoteSessions.ensureLoaded, remoteSessionsOpen]);

  useEffect(() => {
    if (activePage === "skills") skills.ensureLoaded();
  }, [activePage, skills.ensureLoaded]);

  useEffect(() => {
    if (!appSettings) return;
    if (OPTIONAL_SOURCE_SETTINGS.some((item) => catalog.source === item.filter && !appSettings[item.key])) {
      catalog.setSource("all");
    }
  }, [catalog.source, appSettings, catalog.setSource]);

  const deleteSessionCandidate = sessionDelete.request?.session ?? null;
  const showLocalDetailOverlay = Boolean(activePage !== "sessions" && history.localDetailOverlayOpen && sessionDetail.detail);
  const detailOverlayOpen = Boolean(sessionDetail.remoteDetail || showLocalDetailOverlay);
  const modalOverlayOpen = Boolean(
    detailOverlayOpen || bulkDelete.dialog || aiAssistantOpen || settingsOpen
    || sshDialogOpen || wslDialogOpen || remoteSessionsOpen || commandPaletteOpen || teamUploadKeys !== null,
  );
  const anyOverlayOpen = Boolean(
    modalOverlayOpen || sessionActions.dialog || migration.dialog || deleteSessionCandidate
    || sessionActions.deleteTagName || sessionActions.contextMenu,
  );

  const workspaceRef = useRef<HTMLElement>(null);
  const swipeIndicatorRef = useRef<HTMLDivElement>(null);

  useHorizontalHistorySwipe({
    canGoBack: history.canGoBack,
    canGoForward: history.canGoForward,
    onGoBack: history.goBack,
    onGoForward: history.goForward,
    disabled: anyOverlayOpen,
    indicatorRef: swipeIndicatorRef,
    workspaceRef,
  });

  const openSessionKey = sessionDetail.detail?.sessionKey ?? null;
  const highlightedKey = bulkDelete.selectionActive ? catalog.selectedKey ?? openSessionKey : openSessionKey ?? catalog.selectedKey;

  const handleEscapeOverlay = useCallback((): boolean => {
    if (commandPaletteOpen) setCommandPaletteOpen(false);
    else if (teamUploadKeys !== null) setTeamUploadKeys(null);
    else if (sshDialogOpen) setSshDialogOpen(false);
    else if (wslDialogOpen) setWslDialogOpen(false);
    else if (migration.dialog) migration.close();
    else if (sessionActions.dialog) sessionActions.setDialog(null);
    else if (bulkDelete.dialog) bulkDelete.closeDialog();
    else if (deleteSessionCandidate && !sessionDelete.deleting) sessionDelete.cancel();
    else if (sessionActions.deleteTagName) sessionActions.setDeleteTagName(null);
    else if (aiAssistantOpen) setAiAssistantOpen(false);
    else if (settingsOpen) setSettingsOpen(false);
    else if (sessionDetail.remoteDetail) sessionDetail.closeRemote();
    else if (remoteSessionsOpen) setRemoteSessionsOpen(false);
    else if (showLocalDetailOverlay) closeOverlaySession();
    else if (activePage === "sessions" && bulkDelete.selectionActive) bulkDelete.exit();
    else return false;
    return true;
  }, [
    activePage, aiAssistantOpen, bulkDelete, closeOverlaySession, commandPaletteOpen,
    deleteSessionCandidate, migration, remoteSessionsOpen, sessionActions, sessionDelete,
    sessionDetail, settingsOpen, showLocalDetailOverlay, sshDialogOpen, teamUploadKeys, wslDialogOpen,
  ]);

  useAppShortcuts({
    platform: RUNTIME_PLATFORM,
    activePage,
    searchRef: catalog.searchRef,
    navigateToPage: history.navigateUserToPage,
    displayedResults: catalog.displayedResults,
    openSession: sessionDetail.detail,
    selectedKey: highlightedKey,
    setSelectedKey: catalog.setSelectedKey,
    bulkSelectionActive: bulkDelete.selectionActive,
    actionStatus: sessionActions.actionStatus,
    anyOverlayOpen,
    modalOverlayOpen,
    commandPaletteOpen,
    onToggleCommandPalette: useCallback(() => setCommandPaletteOpen((open) => !open), []),
    onTogglePrimaryNav: togglePrimaryNav,
    onToggleSidebar: toggleSecondarySidebar,
    onGoBack: history.goBack,
    onGoForward: history.goForward,
    onOpenSettingsShortcut: useCallback(() => {
      sessionActions.setContextMenu(null);
      setSettingsInitialSection("terminal");
      setSettingsOpen(true);
    }, [sessionActions.setContextMenu]),
    onEscapeOverlay: handleEscapeOverlay,
    onResumeSession: useCallback((session: SessionSearchResult) => {
      void sessionActions.runAction(
        resumeActionLabel(session.source, language),
        () => window.sessionSearch.resumeSession(session.sessionKey),
        (result) => resumeRouteMessage(result, language),
      );
    }, [language, sessionActions.runAction]),
  });

  const selectedProject = useMemo(
    () => findSelectedProject(projects, catalog.projectPath, catalog.projectEnvironmentId),
    [projects, catalog.projectPath, catalog.projectEnvironmentId],
  );
  const sidebarTree = useMemo(
    () => buildSidebarTree(projects, environments, projectTags, catalog.projectPath, catalog.projectEnvironmentId),
    [projects, environments, projectTags, catalog.projectPath, catalog.projectEnvironmentId],
  );
  const sessionSourceFilters = useMemo(
    () => detectedSourceFilters(visibleSourceFilters, detectedSources, catalog.source),
    [visibleSourceFilters, detectedSources, catalog.source],
  );
  const activeScopeFilters = buildSessionScopeFilters({
    language,
    environment: environments.find((environment) => environment.id === catalog.environmentId) ?? null,
    project: selectedProject,
    tag: catalog.tag,
    modelUsage: catalog.modelUsage,
    clearModelUsage: catalog.clearModelUsage,
    clearEnvironment: catalog.clearEnvironmentScopeFilter,
    clearProject: catalog.clearProjectScopeFilter,
    clearTag: () => catalog.setTag(undefined),
  });
  const searchPlaceholder = catalog.projectPath
    ? t(`Search within ${selectedProject?.label || "project"}`, `在 ${selectedProject?.label || "项目"} 中搜索`)
    : catalog.tag
      ? t(`Search within ${displayTagName(catalog.tag)}`, `在 ${displayTagName(catalog.tag)} 中搜索`)
      : t("Search titles, content, or paths", "搜索标题、内容或路径");

  const rowHandlersRef = useRef({ openDetail: sessionDetail.openLocal, beginRename: sessionActions.beginRename });
  rowHandlersRef.current = { openDetail: sessionDetail.openLocal, beginRename: sessionActions.beginRename };
  const handleRowSelect = useCallback((sessionKey: string) => catalog.setSelectedKey(sessionKey), [catalog.setSelectedKey]);
  const handleRowOpen = useCallback((session: SessionSearchResult) => {
    history.setLocalDetailOverlayOpen(false);
    void rowHandlersRef.current.openDetail(session);
  }, [history.setLocalDetailOverlayOpen]);
  const handleRowOpenMatch = useCallback((session: SessionSearchResult, hit: SessionMatchHit) => {
    history.setLocalDetailOverlayOpen(false);
    void rowHandlersRef.current.openDetail(session, hit);
  }, [history.setLocalDetailOverlayOpen]);
  const handleRowRename = useCallback((session: SessionSearchResult) => rowHandlersRef.current.beginRename(session), []);
  const handleRowContextMenu = useCallback((event: ReactMouseEvent, session: SessionSearchResult) => {
    event.preventDefault();
    sessionActions.setContextMenu({ x: event.clientX, y: event.clientY, session });
  }, [sessionActions.setContextMenu]);

  const inlineSessionDetail = sessionDetail.detail ? (
    <SessionDetailHost
      inline
      mode="local"
      sessionDetail={sessionDetail}
      sessionActions={sessionActions}
      query={catalog.query}
      liveSessionKeys={catalog.liveSessionKeys}
      liveDetectionFailed={catalog.liveDetectionFailed}
      language={language}
      revealLabel={FILE_MANAGER_LABEL}
      showItermAction={IS_MAC}
      familyRefreshVersion={sessionFamilyRefreshVersion}
      appSettings={appSettings}
      t={t}
      reportSessionDetailError={reportSessionDetailError}
      onMigrate={migration.begin}
      onDeleteSession={sessionDelete.requestDelete}
      onVisibilityChanged={() => { void catalog.load(); void loadSidebarMetadata(); }}
      setTeamPushDrafts={setTeamPushDrafts}
      setTeamUploadKeys={setTeamUploadKeys}
      setActionStatus={sessionActions.setActionStatus}
    />
  ) : null;

  return (
    <main className="app" data-theme={resolvedTheme} data-platform={RUNTIME_PLATFORM} data-nav-expanded={primaryNavExpanded ? "true" : "false"}>
      <AppNavigation
        activePage={activePage}
        settingsOpen={settingsOpen}
        signalUpdate={appUpdate.signal}
        language={language}
        expanded={primaryNavExpanded}
        resolvedTheme={resolvedTheme}
        liveSessionCount={catalog.liveSessionKeys.size}
        gatewayRunning={Boolean(feeds.gatewaySnapshot?.status.running)}
        gatewayOffline={Boolean(feeds.gatewaySnapshot?.config.enabled && !feeds.gatewaySnapshot.status.running)}
        indexingRunning={Boolean(indexStatus?.running)}
        onNavigate={history.navigateUserToPage}
        onOpenSettings={() => { setSettingsInitialSection(appUpdate.signal ? "about" : "terminal"); setSettingsOpen(true); }}
        onSelectTheme={setTheme}
      />

      <section className="app-workspace" ref={workspaceRef}>
        <SectionSubnav
          activePage={activePage}
          language={language}
          sidebarCollapsed={secondarySidebarCollapsed}
          onToggleSidebar={toggleSecondarySidebar}
          onNavigate={history.navigateUserToPage}
        />
        <AppPageHost
          language={language} revealLabel={FILE_MANAGER_LABEL} t={t}
          activePage={activePage} visitedPages={visitedPages}
          pageRequest={pageRequest} consumePageRequest={consumePageRequest}
          navigateToPage={history.navigateUserToPage}
          drillDownToPage={history.drillDownToPage}
          obsView={history.obsView} onObsViewChange={history.setObsView}
          obsIssueKey={history.obsIssueKey} onObsIssueKeyChange={history.setObsIssueKey}
          onBackFromObsIssue={history.backFromObsIssue}
          providerView={history.providerView} onProviderViewChange={history.setProviderView}
          skillDiscoveryOpen={history.skillDiscoveryOpen} onSkillDiscoveryOpenChange={history.setSkillDiscoveryOpen}
          teamTab={history.teamTab} onTeamTabChange={history.setTeamTab}
          secondarySidebarCollapsed={secondarySidebarCollapsed} onToggleSecondarySidebar={toggleSecondarySidebar}
          appSettings={appSettings} updateSettings={updateSettings}
          settingsOpen={settingsOpen} setSettingsOpen={setSettingsOpen}
          setSettingsInitialSection={setSettingsInitialSection}
          aiAssistantOpen={aiAssistantOpen} setAiAssistantOpen={setAiAssistantOpen}
          remoteSessionsOpen={remoteSessionsOpen} setRemoteSessionsOpen={setRemoteSessionsOpen}
          indexStatus={indexStatus} environments={environments} tags={tags}
          sidebarTree={sidebarTree} activeScopeFilters={activeScopeFilters}
          visibleSourceFilters={sessionSourceFilters} searchPlaceholder={searchPlaceholder}
          workbench={workbench} catalog={catalog} highlightedKey={highlightedKey}
          sessionTree={sessionTree} feeds={feeds} skills={skills}
          sessionDetail={sessionDetail} onOpenOverlaySession={openOverlaySession}
          sessionActions={sessionActions} bulkDelete={bulkDelete}
          teamPushDrafts={teamPushDrafts} setTeamPushDrafts={setTeamPushDrafts}
          openTeamSpace={openTeamSpace} openAgentModel={openAgentModel}
          reportSessionDetailError={reportSessionDetailError}
          inlineSessionDetail={inlineSessionDetail}
          onRowSelect={handleRowSelect} onRowOpen={handleRowOpen}
          onRowOpenMatch={handleRowOpenMatch} onRowRename={handleRowRename}
          onRowContextMenu={handleRowContextMenu}
        />
        <HistorySwipeIndicator ref={swipeIndicatorRef} />
      </section>

      {/* Keep titlebar-drag after nav-rail and app-workspace in DOM order so macOS
          app-region traversal evaluates its no-drag controls after expanded drag surfaces. */}
      <div className="titlebar-drag">
        <TitlebarControls
          platform={RUNTIME_PLATFORM} language={language}
          primaryNavExpanded={primaryNavExpanded}
          canGoBack={history.canGoBack} canGoForward={history.canGoForward}
          onTogglePrimaryNav={togglePrimaryNav}
          onGoBack={history.goBack} onGoForward={history.goForward}
          onOpenSearch={() => setCommandPaletteOpen(true)}
        />
      </div>

      <SessionDetailHost
        mode={showLocalDetailOverlay ? "all" : "remote-only"}
        sessionDetail={overlaySessionDetail} sessionActions={sessionActions} query={catalog.query}
        liveSessionKeys={catalog.liveSessionKeys} liveDetectionFailed={catalog.liveDetectionFailed}
        language={language} revealLabel={FILE_MANAGER_LABEL} showItermAction={IS_MAC}
        familyRefreshVersion={sessionFamilyRefreshVersion} appSettings={appSettings} t={t} reportSessionDetailError={reportSessionDetailError}
        onMigrate={migration.begin} onDeleteSession={sessionDelete.requestDelete}
        onVisibilityChanged={() => { void catalog.load(); void loadSidebarMetadata(); }}
        setTeamPushDrafts={setTeamPushDrafts} setTeamUploadKeys={setTeamUploadKeys}
        setActionStatus={sessionActions.setActionStatus}
      />

      <SessionOverlaysHost
        platform={RUNTIME_PLATFORM} language={language} revealLabel={FILE_MANAGER_LABEL} showMacActions={IS_MAC} t={t}
        tags={tags} environments={environments} appSettings={appSettings}
        sessionDetail={sessionDetail} sessionActions={sessionActions}
        load={catalog.load} loadSidebarMetadata={loadSidebarMetadata}
        teamPushDrafts={teamPushDrafts} setTeamPushDrafts={setTeamPushDrafts}
        teamUploadKeys={teamUploadKeys} setTeamUploadKeys={setTeamUploadKeys}
        sessionDelete={sessionDelete} bulkDelete={bulkDelete} migration={migration}
        remoteSessions={remoteSessions} appUpdate={appUpdate} environmentActions={environmentActions}
        settingsOpen={settingsOpen} setSettingsOpen={setSettingsOpen}
        settingsInitialSection={settingsInitialSection} setSettingsInitialSection={setSettingsInitialSection}
        settingsFeedback={settingsFeedback} updateSettings={updateSettings}
        theme={theme} setTheme={setTheme} setLanguage={setLanguage}
        messageFontSize={messageFontSize} setMessageFontSize={setMessageFontSize}
        sessionHookStatus={sessionSyncHook.status} sessionHookBusy={sessionSyncHook.busy}
        toggleSessionSyncHook={sessionSyncHook.toggle} gatewayBuiltInModelLabel={feeds.gatewayBuiltInModelLabel}
        onOpenProviders={() => history.navigateUserToPage("providers")} onOpenAgentModel={openAgentModel}
        sshDialogOpen={sshDialogOpen} setSshDialogOpen={setSshDialogOpen}
        wslDialogOpen={wslDialogOpen} setWslDialogOpen={setWslDialogOpen}
        remoteSessionsOpen={remoteSessionsOpen} setRemoteSessionsOpen={setRemoteSessionsOpen}
        aiAssistantOpen={aiAssistantOpen} setAiAssistantOpen={setAiAssistantOpen}
      />
      <CommandPalette
        open={commandPaletteOpen} language={language} sessions={workbench.sessions}
        onClose={() => setCommandPaletteOpen(false)}
        onNavigate={history.navigateUserToPage}
        onOpenSettings={() => { setSettingsInitialSection("terminal"); setSettingsOpen(true); }}
        onOpenSession={(session) => openOverlaySession(session)}
      />
      <AppTooltip />
    </main>
  );
}
