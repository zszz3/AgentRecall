import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { IndexStatus } from "../../../../core/indexer";
import type { SessionEnvironment, SessionSearchResult } from "../../../../core/types";
import type { TeamPushDraft } from "../../../../shared/team-push";
import type { RefreshFeedback } from "../../app-types";
import type { AppPage } from "../../components/app-navigation";
import { coalesceIndexStatusForRender } from "../../index-status";
import { reduceIndexFeedback } from "../../index-status-feedback";
import type { SettingsSection } from "../settings/settings-dialog";

export interface AppIpcSubscriptionsOptions {
  activePage: AppPage;
  searchRef: RefObject<HTMLInputElement | null>;
  load: () => Promise<void>;
  loadSidebarMetadata: () => Promise<void>;
  loadStats: (force?: boolean) => Promise<void>;
  loadWorkbenchSessions: () => Promise<void>;
  navigateToPage: (page: AppPage) => void;
  openDetail: (session: SessionSearchResult) => Promise<void>;
  refreshDetail: () => Promise<void>;
  reportSessionDetailError: (error: unknown) => void;
  setSelectedKey: (sessionKey: string) => void;
  setRefreshFeedback: Dispatch<SetStateAction<RefreshFeedback>>;
  setTeamPushDrafts: Dispatch<SetStateAction<TeamPushDraft[]>>;
  setTeamUploadKeys: Dispatch<SetStateAction<string[] | null>>;
  setSettingsInitialSection: (section: SettingsSection) => void;
  setSettingsOpen: (open: boolean) => void;
  setEnvironments: Dispatch<SetStateAction<SessionEnvironment[]>>;
  t: (en: string, zh: string) => string;
}

export function useAppIpcSubscriptions(options: AppIpcSubscriptionsOptions) {
  const [indexStatus, setIndexStatus] = useState<IndexStatus | null>(null);
  const [sessionFamilyRefreshVersion, setSessionFamilyRefreshVersion] = useState(0);
  const indexStatusEventVersionRef = useRef(0);
  const openSessionSeqRef = useRef(0);
  const handlersRef = useRef(options);
  handlersRef.current = options;

  useEffect(() => {
    let active = true;
    const snapshotEventVersion = indexStatusEventVersionRef.current;
    const applyIndexStatus = (nextStatus: IndexStatus): void => {
      const showProgress = handlersRef.current.activePage === "observability";
      setIndexStatus((current) => showProgress && current?.total !== nextStatus.total
        ? nextStatus
        : coalesceIndexStatusForRender(current, nextStatus));
      handlersRef.current.setRefreshFeedback((current) =>
        reduceIndexFeedback(current, { type: "index-status", status: nextStatus }),
      );
    };

    const offIndex = window.sessionSearch.onIndexStatus((nextStatus) => {
      indexStatusEventVersionRef.current += 1;
      applyIndexStatus(nextStatus);
      if (!nextStatus.running && nextStatus.indexed > 0) {
        const current = handlersRef.current;
        setSessionFamilyRefreshVersion((value) => value + 1);
        if (current.activePage === "sessions") void Promise.resolve(current.load()).catch(() => undefined);
        void Promise.resolve(current.refreshDetail()).catch(() => undefined);
        void Promise.resolve(current.loadSidebarMetadata()).catch(() => undefined);
        void Promise.resolve(current.loadStats(true)).catch(() => undefined);
        void Promise.resolve(current.loadWorkbenchSessions()).catch(() => undefined);
      }
    });
    void window.sessionSearch.getIndexStatus()
      .then((nextStatus) => {
        if (active && indexStatusEventVersionRef.current === snapshotEventVersion) applyIndexStatus(nextStatus);
      })
      .catch(() => undefined);

    const offFocus = window.sessionSearch.onFocusSearch(() => {
      const current = handlersRef.current;
      current.navigateToPage("sessions");
      window.requestAnimationFrame(() => current.searchRef.current?.focus());
    });

    const offOpenSession = window.sessionSearch.onOpenSession((sessionKey) => {
      const current = handlersRef.current;
      const seq = ++openSessionSeqRef.current;
      void (async () => {
        current.setSettingsOpen(false);
        const session = await window.sessionSearch.getSession(sessionKey);
        if (!active || seq !== openSessionSeqRef.current) return;
        if (!session) {
          throw new Error(current.t("This Session is no longer indexed. Refresh and try again.", "该会话已不在索引中，请刷新后重试。"));
        }
        current.navigateToPage("sessions");
        current.setSelectedKey(session.sessionKey);
        await current.openDetail(session);
      })().catch(current.reportSessionDetailError);
    });

    const offShareToTeam = window.sessionSearch.onShareSessionToTeam?.((sessionKey) => {
      const current = handlersRef.current;
      const seq = ++openSessionSeqRef.current;
      void (async () => {
        const session = await window.sessionSearch.getSession(sessionKey);
        if (!active || seq !== openSessionSeqRef.current) return;
        if (!session) {
          throw new Error(current.t("This Session is no longer indexed. Refresh and try again.", "该会话已不在索引中，请刷新后重试。"));
        }
        const draft: TeamPushDraft = {
          item: { kind: "session", key: `session:${session.sessionKey}`, sessionKey: session.sessionKey },
          title: session.displayTitle || session.originalTitle,
          subtitle: current.t("Full session snapshot", "完整会话快照"),
        };
        current.setTeamPushDrafts((previous) => [...previous.filter((item) => item.item.key !== draft.item.key), draft]);
        current.navigateToPage("sessions");
        current.setSelectedKey(session.sessionKey);
        current.setTeamUploadKeys([draft.item.key]);
      })().catch(current.reportSessionDetailError);
    }) ?? (() => undefined);

    const offOpenSettings = window.sessionSearch.onOpenSettings(() => {
      handlersRef.current.setSettingsInitialSection("terminal");
      handlersRef.current.setSettingsOpen(true);
    });

    const offEnvironments = window.sessionSearch.onEnvironmentsUpdated((nextEnvironments) => {
      const current = handlersRef.current;
      void current.refreshDetail().catch(() => undefined);
      setSessionFamilyRefreshVersion((value) => value + 1);
      current.setEnvironments(nextEnvironments);
      if (current.activePage === "sessions") void current.load().catch(() => undefined);
      void current.loadSidebarMetadata().catch(() => undefined);
    });

    return () => {
      active = false;
      offIndex();
      offFocus();
      offOpenSession();
      offShareToTeam();
      offOpenSettings();
      offEnvironments();
    };
  }, []);

  return { indexStatus, setIndexStatus, sessionFamilyRefreshVersion };
}
