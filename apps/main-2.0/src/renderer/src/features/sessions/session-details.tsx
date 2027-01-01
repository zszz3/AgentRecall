import { useEffect, useRef, useState, type ReactElement } from "react";
import type { MigrationTargetSettings } from "../../../../core/migration-targets";
import type { RemoteSessionDetailSnapshot } from "../../../../core/remote-session-sync";
import type { SessionFamily } from "../../../../core/storage/types";
import type {
  SessionMessage,
  SessionSearchResult,
  SessionTraceEvent,
  SessionTurnDetail,
  SessionTurnSummary,
} from "../../../../core/types";
import type { ActionStatus } from "../../app-types";
import type { LanguageMode } from "../../language";
import type { LiveSessionState } from "../../live-filter";
import {
  canMigrateSession,
  isRemoteSession,
  remoteMigrationTitle,
  supportsOpenAppSource,
  supportsResumeSource,
  unsupportedMigrationTitle,
} from "../../session-ui";
import { DetailPanel } from "../session-detail/detail-panel";
import { sessionReadCache } from "./session-read-cache";

const EMPTY_SESSION_FAMILY: SessionFamily = {
  parent: null,
  children: [],
  truncated: false,
};
const EMPTY_MESSAGES: SessionMessage[] = [];
const EMPTY_TRACE_EVENTS: SessionTraceEvent[] = [];

type SessionFamilyLoadState = {
  sessionKey: string | null;
  family: SessionFamily;
  status: "idle" | "loading" | "ready" | "error";
};

export interface SessionDetailsActions {
  loadTurn(session: SessionSearchResult, turnId: string): Promise<SessionTurnDetail | null>;
  openFamilySession(sessionKey: string): Promise<"opened" | "missing" | "failed">;
  closeLocal(): void;
  closeRemote(): void;
  rename(session: SessionSearchResult): void;
  addTag(session: SessionSearchResult): void;
  removeTag(session: SessionSearchResult, tagName: string): void;
  toggleFavorite?(session: SessionSearchResult): void;
  toggleHidden?(session: SessionSearchResult): void;
  resume(session: SessionSearchResult): void;
  resumeInIterm(session: SessionSearchResult): void;
  openApp?(session: SessionSearchResult): void;
  shareTurns?(session: SessionSearchResult, turnIds: string[]): void;
  migrate(session: SessionSearchResult, turn?: SessionTurnSummary): void;
  uploadRemote(session: SessionSearchResult): void;
  copyResume(session: SessionSearchResult): void;
  copyMarkdown(session: SessionSearchResult): void;
  exportMarkdown(session: SessionSearchResult, includeToolTrace: boolean): void;
  exportJson(session: SessionSearchResult): void;
  copyPlain(session: SessionSearchResult): void;
  deleteSession(session: SessionSearchResult): void;
  reveal(session: SessionSearchResult): void;
}

export function SessionDetails({
  detail,
  remoteDetail,
  turns,
  turnsLoading,
  diagnosticSpanIds,
  matchedTurnId,
  matchedMessageIndex,
  actionStatus,
  query,
  liveState,
  language,
  revealLabel,
  showItermAction,
  familyRefreshVersion,
  appSettings,
  inline = false,
  mode = "all",
  actions,
}: {
  detail: SessionSearchResult | null;
  remoteDetail: { snapshot: RemoteSessionDetailSnapshot; query: string } | null;
  turns: SessionTurnSummary[];
  turnsLoading: boolean;
  diagnosticSpanIds?: readonly string[];
  matchedTurnId: string | null;
  matchedMessageIndex: number | null;
  actionStatus: ActionStatus | null;
  query: string;
  liveState: LiveSessionState;
  language: LanguageMode;
  revealLabel: string;
  showItermAction: boolean;
  familyRefreshVersion: number;
  appSettings?: MigrationTargetSettings | null;
  inline?: boolean;
  mode?: "all" | "local" | "remote-only";
  actions: SessionDetailsActions;
}): ReactElement | null {
  const l = (en: string, zh: string): string => language === "zh" ? zh : en;
  const effectiveDetail = mode === "remote-only" ? null : detail;
  const effectiveRemoteDetail = mode === "local" ? null : remoteDetail;
  const familyCache = window.sessionSearch ? sessionReadCache(window.sessionSearch).families : null;
  const familyCacheKey = effectiveDetail ? JSON.stringify([effectiveDetail.sessionKey, familyRefreshVersion]) : null;
  const cachedFamily = familyCacheKey ? familyCache?.peek(familyCacheKey) : undefined;
  const [familyState, setFamilyState] = useState<SessionFamilyLoadState>({
    sessionKey: null,
    family: EMPTY_SESSION_FAMILY,
    status: "idle",
  });
  const [familyRetryVersion, setFamilyRetryVersion] = useState(0);
  const lastRetryVersionRef = useRef(0);

  useEffect(() => {
    const forceRefresh = familyRetryVersion !== lastRetryVersionRef.current;
    lastRetryVersionRef.current = familyRetryVersion;
    if (!effectiveDetail || !familyCacheKey) {
      setFamilyState({ sessionKey: null, family: EMPTY_SESSION_FAMILY, status: "idle" });
      return;
    }
    const sessionKey = effectiveDetail.sessionKey;
    if (!forceRefresh && familyCache) {
      const hit = familyCache.peek(familyCacheKey);
      if (hit) {
        setFamilyState({ sessionKey, family: hit, status: "ready" });
        return;
      }
    }
    let cancelled = false;
    setFamilyState((current) => current.sessionKey === sessionKey
      ? { ...current, status: "loading" }
      : { sessionKey, family: EMPTY_SESSION_FAMILY, status: "loading" });
    const request = familyCache
      ? familyCache.read(familyCacheKey, () => window.sessionSearch.getSessionFamily(sessionKey), forceRefresh)
      : window.sessionSearch.getSessionFamily(sessionKey);
    void request
      .then((family) => {
        if (!cancelled) setFamilyState({ sessionKey, family, status: "ready" });
      })
      .catch(() => {
        if (!cancelled) {
          setFamilyState((current) => current.sessionKey === sessionKey
            ? { ...current, status: "error" }
            : current);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveDetail?.sessionKey, familyCache, familyCacheKey, familyRefreshVersion, familyRetryVersion]);

  if (effectiveDetail) {
    const sessionFamily = familyState.sessionKey === effectiveDetail.sessionKey
      ? familyState.family
      : (cachedFamily ?? EMPTY_SESSION_FAMILY);
    const familyLoadFailed = familyState.sessionKey === effectiveDetail.sessionKey
      && familyState.status === "error";
    const canMigrate = canMigrateSession(effectiveDetail, appSettings ?? undefined);
    const migrationTitle = canMigrate
        ? l("Migrate session to…", "迁移会话到…")
        : effectiveDetail.environmentKind === "ssh"
          ? remoteMigrationTitle(language)
          : unsupportedMigrationTitle(language);
    return (
      <DetailPanel
        inline={inline}
        session={effectiveDetail}
        sessionFamily={sessionFamily}
        turns={turns}
        turnsLoading={turnsLoading}
        diagnosticSpanIds={diagnosticSpanIds}
        matchedTurnId={matchedTurnId}
        onLoadTurn={(turnId) => actions.loadTurn(effectiveDetail, turnId)}
        onMigrateTurn={canMigrate ? (turn) => actions.migrate(effectiveDetail, turn) : undefined}
        onShareTurns={effectiveDetail.environmentKind === "local" && actions.shareTurns ? (turnIds) => actions.shareTurns?.(effectiveDetail, turnIds) : undefined}
        onOpenFamilySession={(sessionKey) => {
          void actions.openFamilySession(sessionKey).then((result) => {
            if (result === "missing") setFamilyRetryVersion((current) => current + 1);
          });
        }}
        sessionFamilyLoadFailed={familyLoadFailed}
        onRetrySessionFamily={() => setFamilyRetryVersion((current) => current + 1)}
        messages={EMPTY_MESSAGES}
        matchedContextMessages={EMPTY_MESSAGES}
        matchedMessageIndex={matchedMessageIndex}
        traceEvents={EMPTY_TRACE_EVENTS}
        loading={false}
        actionStatus={actionStatus}
        query={query}
        liveState={liveState}
        language={language}
        messagePageSize={0}
        olderMessageCount={0}
        revealLabel={revealLabel}
        showItermAction={showItermAction && effectiveDetail.source !== "codex-app"}
        onClose={actions.closeLocal}
        onShowMore={() => undefined}
        onRename={() => actions.rename(effectiveDetail)}
        onAddTag={() => actions.addTag(effectiveDetail)}
        onRemoveTag={(tagName) => actions.removeTag(effectiveDetail, tagName)}
        onToggleFavorite={actions.toggleFavorite ? () => actions.toggleFavorite?.(effectiveDetail) : undefined}
        onToggleHidden={actions.toggleHidden ? () => actions.toggleHidden?.(effectiveDetail) : undefined}
        canResume={supportsResumeSource(effectiveDetail.source)}
        canOpenApp={showItermAction && !isRemoteSession(effectiveDetail) && supportsOpenAppSource(effectiveDetail.source)}
        canMigrate={canMigrate}
        migrationTitle={migrationTitle}
        onResume={() => actions.resume(effectiveDetail)}
        onResumeIterm={() => actions.resumeInIterm(effectiveDetail)}
        onOpenApp={actions.openApp ? () => actions.openApp?.(effectiveDetail) : undefined}
        onMigrate={() => actions.migrate(effectiveDetail)}
        onUploadRemote={() => actions.uploadRemote(effectiveDetail)}
        remoteUploadDisabled={effectiveDetail.source === "zcode-cli"}
        onCopyResume={() => actions.copyResume(effectiveDetail)}
        onCopyMarkdown={() => actions.copyMarkdown(effectiveDetail)}
        onExportMarkdown={(includeToolTrace) => actions.exportMarkdown(effectiveDetail, includeToolTrace)}
        onExportJson={() => actions.exportJson(effectiveDetail)}
        onCopyPlain={() => actions.copyPlain(effectiveDetail)}
        onDelete={() => actions.deleteSession(effectiveDetail)}
        onReveal={() => actions.reveal(effectiveDetail)}
      />
    );
  }

  if (!effectiveRemoteDetail) return null;
  return (
    <DetailPanel
      session={effectiveRemoteDetail.snapshot.session}
      sessionFamily={EMPTY_SESSION_FAMILY}
      turns={null}
      turnsLoading={false}
      matchedTurnId={null}
      onLoadTurn={async () => null}
      onMigrateTurn={undefined}
      messages={effectiveRemoteDetail.snapshot.messages}
      matchedContextMessages={EMPTY_MESSAGES}
      matchedMessageIndex={null}
      traceEvents={effectiveRemoteDetail.snapshot.traceEvents}
      loading={false}
      actionStatus={null}
      query={effectiveRemoteDetail.query}
      liveState="closed"
      language={language}
      messagePageSize={0}
      olderMessageCount={0}
      revealLabel={revealLabel}
      showItermAction={false}
      backdropClassName="remote-detail-backdrop"
      onClose={actions.closeRemote}
      onShowMore={() => undefined}
      onRename={() => undefined}
      onAddTag={() => undefined}
      onRemoveTag={() => undefined}
      canResume={false}
      canMigrate={false}
      migrationTitle={l(
        "Use Restore from the remote session list.",
        "请从远程会话列表点击恢复。",
      )}
      onResume={() => undefined}
      onResumeIterm={() => undefined}
      onMigrate={() => undefined}
      onCopyResume={() => undefined}
      onCopyMarkdown={() => undefined}
      onExportMarkdown={() => undefined}
      onExportJson={() => undefined}
      onCopyPlain={() => undefined}
      onDelete={() => undefined}
      onReveal={() => undefined}
      readOnly
    />
  );
}
