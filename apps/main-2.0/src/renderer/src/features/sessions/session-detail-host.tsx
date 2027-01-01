import type { Dispatch, ReactElement, SetStateAction } from "react";
import type { MigrationTargetSettings } from "../../../../core/migration-targets";
import type { SessionSearchResult } from "../../../../core/types";
import type { TeamPushDraft } from "../../../../shared/team-push";
import type { ActionStatus } from "../../app-types";
import type { LanguageMode } from "../../language";
import { getLiveSessionState } from "../../live-filter";
import { resumeActionLabel, resumeRouteMessage } from "../../session-ui";
import { SessionDetails } from "./session-details";
import type { useSessionActions } from "./use-session-actions";
import type { useSessionDetail } from "./use-session-detail";
import type { useSessionMigration } from "./use-session-migration";

export interface SessionDetailHostProps {
  sessionDetail: ReturnType<typeof useSessionDetail>;
  sessionActions: ReturnType<typeof useSessionActions>;
  query: string;
  liveSessionKeys: Set<string>;
  liveDetectionFailed: boolean;
  language: LanguageMode;
  revealLabel: string;
  showItermAction: boolean;
  familyRefreshVersion: number;
  t: (en: string, zh: string) => string;
  reportSessionDetailError: (error: unknown) => void;
  onMigrate: ReturnType<typeof useSessionMigration>["begin"];
  onDeleteSession: (session: SessionSearchResult) => void;
  onVisibilityChanged?: () => void;
  setTeamPushDrafts: Dispatch<SetStateAction<TeamPushDraft[]>>;
  setTeamUploadKeys: Dispatch<SetStateAction<string[] | null>>;
  setActionStatus: Dispatch<SetStateAction<ActionStatus | null>>;
  appSettings?: MigrationTargetSettings | null;
  inline?: boolean;
  mode?: "all" | "local" | "remote-only";
}

export function SessionDetailHost(props: SessionDetailHostProps): ReactElement {
  const {
    sessionDetail,
    sessionActions,
    query,
    liveSessionKeys,
    liveDetectionFailed,
    language,
    revealLabel,
    showItermAction,
    familyRefreshVersion,
    t,
    reportSessionDetailError,
    onMigrate,
    onDeleteSession,
    onVisibilityChanged,
    setTeamPushDrafts,
    setTeamUploadKeys,
    setActionStatus,
    appSettings,
    inline = false,
    mode = "all",
  } = props;

  return (
    <SessionDetails
      inline={inline}
      mode={mode}
      appSettings={appSettings}
      detail={sessionDetail.detail}
      remoteDetail={sessionDetail.remoteDetail}
      turns={sessionDetail.turns}
      turnsLoading={sessionDetail.turnsLoading}
      diagnosticSpanIds={sessionDetail.diagnosticSpanIds}
      matchedTurnId={sessionDetail.matchedTurnId}
      matchedMessageIndex={sessionDetail.matchedMessageIndex}
      actionStatus={sessionActions.actionStatus}
      query={query}
      liveState={sessionDetail.detail
        ? getLiveSessionState(sessionDetail.detail, liveSessionKeys, liveDetectionFailed)
        : "closed"}
      language={language}
      revealLabel={revealLabel}
      showItermAction={showItermAction}
      familyRefreshVersion={familyRefreshVersion}
      actions={{
        loadTurn: sessionDetail.loadTurn,
        openFamilySession: async (sessionKey) => {
          try {
            const session = await window.sessionSearch.getSession(sessionKey);
            if (!session || session.hidden) {
              setActionStatus({
                kind: "error",
                message: t(
                  "This related session is no longer available. Session relationships have been refreshed.",
                  "关联会话已不可用，会话关联已刷新。",
                ),
              });
              return "missing";
            }
            await sessionDetail.openLocal(session);
            return "opened";
          } catch (error) {
            reportSessionDetailError(error);
            return "failed";
          }
        },
        closeLocal: sessionDetail.closeLocal,
        closeRemote: sessionDetail.closeRemote,
        rename: sessionActions.beginRename,
        addTag: sessionActions.beginAddTag,
        removeTag: (session, tagName) => void sessionActions.removeTag(session, tagName),
        toggleFavorite: (session) => {
          const next = !session.favorited;
          void sessionActions.runAction(
            next ? t("Adding to favorites", "正在收藏") : t("Removing from favorites", "正在取消收藏"),
            async () => {
              await window.sessionSearch.setFavorited(session.sessionKey, next);
              await sessionDetail.refreshLocal();
              onVisibilityChanged?.();
            },
            next ? t("Added to favorites.", "已收藏。") : t("Removed from favorites.", "已取消收藏。"),
          );
        },
        toggleHidden: (session) => {
          const next = !session.hidden;
          void sessionActions.runAction(
            next ? t("Hiding session", "正在隐藏会话") : t("Unhiding session", "正在取消隐藏"),
            async () => {
              await window.sessionSearch.setHidden(session.sessionKey, next);
              if (next) sessionDetail.closeLocal();
              else await sessionDetail.refreshLocal();
              onVisibilityChanged?.();
            },
            next ? t("Session hidden.", "已隐藏会话。") : t("Session restored.", "已恢复显示。"),
          );
        },
        resume: (session) => void sessionActions.runAction(
          resumeActionLabel(session.source, language),
          () => window.sessionSearch.resumeSession(session.sessionKey),
          (result) => resumeRouteMessage(result, language),
        ),
        resumeInIterm: (session) => void sessionActions.runAction(
          t("Opening iTerm", "正在打开 iTerm"),
          () => window.sessionSearch.resumeSessionInIterm(session.sessionKey),
          t("Resume command sent to iTerm.", "恢复命令已发送到 iTerm。"),
        ),
        openApp: (session) => void sessionActions.runAction(
          session.source === "antigravity"
            ? t("Opening Antigravity", "正在打开 Antigravity")
            : t("Opening native app", "正在打开原生应用"),
          () => window.sessionSearch.openNativeApp(session.sessionKey),
          session.source === "antigravity"
            ? t("Antigravity opened.", "已打开 Antigravity。")
            : t("Native app opened.", "原生应用已打开。"),
        ),
        migrate: onMigrate,
        shareTurns: (session, turnIds) => {
          const entries: TeamPushDraft[] = sessionDetail.turns
            .filter((turn) => turnIds.includes(turn.id))
            .map((turn) => ({
              item: { kind: "turn", key: `turn:${session.sessionKey}:${turn.id}`, sessionKey: session.sessionKey, turnId: turn.id },
              title: `${session.displayTitle || session.originalTitle} · Turn ${turn.turnIndex + 1}`,
              subtitle: turn.userPreview || turn.assistantPreview,
            }));
          setTeamPushDrafts((previous) => [
            ...previous.filter((item) => !entries.some((entry) => entry.item.key === item.item.key)),
            ...entries,
          ]);
          setTeamUploadKeys(entries.map((entry) => entry.item.key));
        },
        uploadRemote: (session) => void sessionActions.uploadRemoteSession(session),
        copyResume: (session) => void sessionActions.runAction(
          t("Copying resume command", "正在复制恢复命令"),
          () => window.sessionSearch.copyResumeCommand(session.sessionKey),
          t("Resume command copied.", "恢复命令已复制。"),
        ),
        copyMarkdown: (session) => void sessionActions.runAction(
          t("Copying markdown", "正在复制 Markdown"),
          () => window.sessionSearch.copyMarkdown(session.sessionKey),
          t("Markdown copied.", "Markdown 已复制。"),
        ),
        exportMarkdown: (session, includeToolTrace) => void sessionActions.exportMarkdown(session.sessionKey, includeToolTrace),
        exportJson: (session) => void sessionActions.exportJson(session.sessionKey),
        copyPlain: (session) => void sessionActions.runAction(
          t("Copying plain text", "正在复制纯文本"),
          () => window.sessionSearch.copyPlainText(session.sessionKey),
          t("Plain text copied.", "纯文本已复制。"),
        ),
        deleteSession: onDeleteSession,
        reveal: (session) => void sessionActions.runAction(
          t(`Opening ${revealLabel}`, `正在打开 ${revealLabel}`),
          () => window.sessionSearch.revealSession(session.sessionKey),
          t(`${revealLabel} opened.`, `已打开 ${revealLabel}。`),
        ),
      }}
    />
  );
}
