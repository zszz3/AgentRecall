import { memo } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  ReactElement,
} from "react";
import {
  Container,
  Edit3,
  GitFork,
  Laptop,
  Server,
} from "lucide-react";
import { formatRelativeTime } from "../../../../core/format-session";
import type {
  SessionMatchHit,
  SessionSearchResult,
  SessionSortBy,
} from "../../../../core/types";
import {
  formatCostBreakdownTooltip,
  formatModelDisplayName,
  formatModelUsageTooltip,
  formatTokenCount,
  mergeSessionModelUsages,
} from "../../format-count";
import { HighlightedSearchText } from "../../search-highlight";
import { localize, type LanguageMode } from "../../language";
import type { LiveSessionState } from "../../live-filter";
import {
  SOURCE_LABEL,
  displayTagName,
  environmentBadgeLabel,
  environmentBadgeTitle,
  hasTokenUsage,
  isBranchTag,
  isRemoteSession,
  localizedLiveStateLabel,
  sessionAvailableSources,
  sessionSortTimestamp,
  sourceUiFamily,
} from "../../session-ui";
import { AgentIcon } from "../sessions/agent-icon";

export const SessionRow = memo(function SessionRow({
  session,
  sortBy,
  selected,
  liveState,
  language,
  hideProjectName = false,
  onSelect,
  onOpen,
  onOpenMatch,
  onRename,
  onContextMenu,
  menuOpen = false,
  bulkSelectionActive = false,
  bulkSelected = false,
  onToggleBulk,
}: {
  session: SessionSearchResult;
  sortBy?: SessionSortBy;
  selected: boolean;
  liveState: LiveSessionState;
  language: LanguageMode;
  hideProjectName?: boolean;
  onSelect: (sessionKey: string) => void;
  onOpen: (session: SessionSearchResult) => void;
  onOpenMatch: (session: SessionSearchResult, hit: SessionMatchHit) => void;
  onRename: (session: SessionSearchResult) => void;
  onContextMenu: (event: ReactMouseEvent, session: SessionSearchResult) => void;
  /** This row owns the open context menu. */
  menuOpen?: boolean;
  bulkSelectionActive?: boolean;
  bulkSelected?: boolean;
  /** `range` extends the selection from the session ticked last. */
  onToggleBulk?: (sessionKey: string, range: boolean) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const matchHits = session.matchHits ?? [];
  const metadataMatchLabel =
    session.metadataMatch === "title"
      ? l("Matched session title", "命中会话标题")
      : session.metadataMatch === "project"
        ? l("Matched project path", "命中项目路径")
        : session.metadataMatch === "summary"
          ? l("Matched session summary", "命中会话摘要")
          : null;
  const partialMatchLabel = !session.missingTerms ? null
    : session.missingTerms.length === 0
      ? l("The title and the conversation contain every word together", "标题和对话合起来包含全部关键词")
      : l(`Without ${session.missingTerms.map((term) => `“${term}”`).join(", ")}`, `没有${session.missingTerms.map((term) => `「${term}」`).join("")}`);
  const tokenLabel = hasTokenUsage(session.tokenUsage)
    ? formatTokenCount(session.tokenUsage.totalTokens)
    : "";
  const sessionModels = mergeSessionModelUsages(session.models);
  const primaryModel = sessionModels[0] ?? null;
  const costTooltip = formatCostBreakdownTooltip({
    estimatedCostUsd: session.tokenUsage.estimatedCostUsd,
    tokenUsage: session.tokenUsage,
    models: sessionModels,
    language,
  });
  const usageTooltip = tokenLabel
    ? [
        `${l("Tokens", "Token 用量")}: ${tokenLabel}`,
        costTooltip,
      ].filter(Boolean).join("\n")
    : undefined;
  const availableSources = sessionAvailableSources(session);
  const primarySource = availableSources[0] ?? session.source;
  const extraSources = availableSources.slice(1);
  const projectDisplay = session.projectPath
    ? (session.projectPath.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? session.projectPath)
    : null;
  const manualTags = session.tags.filter((tagName) => !isBranchTag(tagName));
  return (
    <article
      className={`session-row ${selected ? "selected" : ""} ${bulkSelectionActive ? "bulk-selecting" : ""} ${menuOpen ? "menu-open" : ""}`}
      data-session-key={session.sessionKey}
      onClick={(event) => {
        if (bulkSelectionActive && onToggleBulk) {
          onToggleBulk(session.sessionKey, event.shiftKey);
          return;
        }
        onSelect(session.sessionKey);
        onOpen(session);
      }}
      onContextMenu={(event) => onContextMenu(event, session)}
    >
      {bulkSelectionActive && onToggleBulk ? (
        <input
          className="session-bulk-checkbox"
          type="checkbox"
          checked={bulkSelected}
          readOnly
          aria-label={l("Select session", "选择会话")}
        />
      ) : null}
      <div className="session-main">
        <div className="session-title">
          <span className={`session-agent-lead ${sourceUiFamily(primarySource)}`} title={SOURCE_LABEL[primarySource]}>
            <AgentIcon source={primarySource} size={15} decorative />
          </span>
          <span className="session-name" title={session.displayTitle}>{session.displayTitle}</span>
          {session.forkedFromId ? <GitFork size={12} role="img" aria-label={l("Forked session", "分叉会话")} /> : null}
          <button
            type="button"
            className="title-edit-button"
            onClick={(event) => {
              event.stopPropagation();
              onRename(session);
            }}
            aria-label={l("Rename session", "重命名会话")}
            title={l("Rename session", "重命名会话")}
          >
            <Edit3 size={12} />
          </button>
          <span className="session-row-trailing">
            {liveState === "open" ? (
              <span
                className="live-status open"
                title={localizedLiveStateLabel(liveState, language)}
                aria-label={localizedLiveStateLabel(liveState, language)}
              >
                <span className="live-status-dot" />
              </span>
            ) : null}
            <span className="session-row-time">{formatRelativeTime(sessionSortTimestamp(session, sortBy), language)}</span>
          </span>
        </div>
        <div className="session-meta">
          {!hideProjectName && projectDisplay ? (
            <span className="session-project-name" title={session.projectPath || undefined}>{projectDisplay}</span>
          ) : null}
          {extraSources.map((source) => (
            <span className={`source-badge ${sourceUiFamily(source)}`} key={source}>
              <AgentIcon source={source} size={12} decorative />
              {SOURCE_LABEL[source]}
            </span>
          ))}
          {session.sourceAvailable === false ? (
            <span
              className="source-cache-badge"
              title={l("The original Cursor session is unavailable. AgentRecall is showing its cached messages.", "原始 Cursor 会话已不可用，当前展示的是 AgentRecall 缓存消息。")}
            >
              {l("Cache", "缓存")}
            </span>
          ) : null}
          {isRemoteSession(session) || session.environmentKind === "wsl" ? (
            <span className={`environment-badge ${session.environmentKind}`} title={environmentBadgeTitle(session, language)}>
              {session.environmentKind === "wsl" ? <Container size={12} /> : isRemoteSession(session) ? <Server size={12} /> : <Laptop size={12} />}
              {environmentBadgeLabel(session, language)}
            </span>
          ) : null}
          {primaryModel ? (
            <span
              className="session-model"
              title={formatModelUsageTooltip(sessionModels, language)}
            >
              <span>{formatModelDisplayName(primaryModel.model)}</span>
              {sessionModels.length > 1 ? (
                <span className="session-model-extra">+{sessionModels.length - 1}</span>
              ) : null}
            </span>
          ) : !projectDisplay || hideProjectName ? (
            <span className="session-source-name">{SOURCE_LABEL[primarySource]}</span>
          ) : null}
          {tokenLabel ? (
            <span className="session-tokens" title={usageTooltip}>
              {tokenLabel}
            </span>
          ) : null}
        </div>
        {manualTags.length > 0 ? (
          <div className="row-tags">
            {manualTags.slice(0, 2).map((tagName) => (
              <span key={tagName} title={displayTagName(tagName)}>
                #{displayTagName(tagName)}
              </span>
            ))}
          </div>
        ) : null}
        {matchHits.length > 0 ? (
          <div className="search-match-list">
            <div className="search-match-count">
              {partialMatchLabel ?? l(`${session.messageMatchCount ?? matchHits.length} message matches`, `${session.messageMatchCount ?? matchHits.length} 条消息命中`)}
            </div>
            {matchHits.map((hit) => {
              const timestamp = Date.parse(hit.timestamp);
              return (
                <button
                  type="button"
                  className="search-match-hit"
                  key={hit.messageIndex}
                  onClick={(event) => {
                    if (bulkSelectionActive) return;
                    event.stopPropagation();
                    onOpenMatch(session, hit);
                  }}
                  onDoubleClick={(event) => event.stopPropagation()}
                >
                  <span className="search-match-meta">
                    <strong>{hit.role === "user" ? l("User", "用户") : l("Assistant", "助手")}</strong>
                    {Number.isFinite(timestamp) ? <time>{formatRelativeTime(timestamp, language)}</time> : null}
                  </span>
                  <span className="search-match-snippet">
                    <HighlightedSearchText text={hit.snippet} terms={hit.matchedTerms} />
                  </span>
                </button>
              );
            })}
          </div>
        ) : partialMatchLabel || metadataMatchLabel ? (
          <div className="search-metadata-match">
            <span>{partialMatchLabel ?? metadataMatchLabel}</span>
            {session.matchSnippet ? <span className="snippet">{session.matchSnippet}</span> : null}
          </div>
        ) : session.matchSnippet ? <div className="snippet">{session.matchSnippet}</div> : null}
      </div>
    </article>
  );
});
