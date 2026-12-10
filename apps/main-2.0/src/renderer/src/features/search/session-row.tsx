import { memo } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  ReactElement,
} from "react";
import {
  Container,
  Edit3,
  EyeOff,
  GitFork,
  Laptop,
  Server,
  Star,
} from "lucide-react";
import { formatRelativeTime } from "../../../../core/format-session";
import type {
  SessionMatchHit,
  SessionSearchResult,
  SessionSortBy,
} from "../../../../core/types";
import {
  formatApproxCost,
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
  onSelect,
  onOpen,
  onOpenMatch,
  onRename,
  onFavorite,
  onContextMenu,
  bulkSelectionActive = false,
  bulkSelected = false,
  onToggleBulk,
}: {
  session: SessionSearchResult;
  sortBy?: SessionSortBy;
  selected: boolean;
  liveState: LiveSessionState;
  language: LanguageMode;
  onSelect: (sessionKey: string) => void;
  onOpen: (session: SessionSearchResult) => void;
  onOpenMatch: (session: SessionSearchResult, hit: SessionMatchHit) => void;
  onRename: (session: SessionSearchResult) => void;
  onFavorite: (session: SessionSearchResult) => void;
  onContextMenu: (event: ReactMouseEvent, session: SessionSearchResult) => void;
  bulkSelectionActive?: boolean;
  bulkSelected?: boolean;
  onToggleBulk?: (sessionKey: string) => void;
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
  const compactCost = formatApproxCost(session.tokenUsage.estimatedCostUsd, language, { compact: true });
  const sessionModels = mergeSessionModelUsages(session.models);
  const primaryModel = sessionModels[0] ?? null;
  const costTooltip = formatCostBreakdownTooltip({
    estimatedCostUsd: session.tokenUsage.estimatedCostUsd,
    tokenUsage: session.tokenUsage,
    models: sessionModels,
    language,
  });
  const projectDisplay = session.projectPath
    ? (session.projectPath.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? session.projectPath)
    : l("No project path", "无项目路径");
  return (
    <article
      className={`session-row ${selected ? "selected" : ""} ${bulkSelectionActive ? "bulk-selecting" : ""}`}
      onClick={() => {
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
          onChange={() => onToggleBulk(session.sessionKey)}
          onClick={(event) => event.stopPropagation()}
          aria-label={l("Select session", "选择会话")}
        />
      ) : null}
      <div className="session-main">
        <div className="session-title">
          <button
            className={`favorite-button ${session.favorited ? "active" : ""}`}
            onClick={(event) => {
              event.stopPropagation();
              onFavorite(session);
            }}
            aria-label={session.favorited ? l("Remove from favorites", "取消收藏") : l("Add to favorites", "加入收藏")}
            title={session.favorited ? l("Remove from favorites", "取消收藏") : l("Add to favorites", "加入收藏")}
          >
            <Star size={14} fill={session.favorited ? "currentColor" : "none"} />
          </button>
          {session.hidden ? <EyeOff size={14} role="img" aria-label={l("Hidden", "已隐藏")} /> : null}
          <span className="session-name" title={session.displayTitle}>{session.displayTitle}</span>
          {session.forkedFromId ? <GitFork size={13} role="img" aria-label={l("Forked session", "分叉会话")} /> : null}
          <button
            className="title-edit-button"
            onClick={(event) => {
              event.stopPropagation();
              onRename(session);
            }}
            aria-label={l("Rename session", "重命名会话")}
            title={l("Rename session", "重命名会话")}
          >
            <Edit3 size={13} />
          </button>
          <span
            className="session-cost"
            title={costTooltip}
          >
            {compactCost ?? ""}
          </span>
        </div>
        <div className="session-meta">
          {liveState === "open" ? (
            <span className={`live-status ${liveState}`}>
              <span className="live-status-dot" />
              {localizedLiveStateLabel(liveState, language)}
            </span>
          ) : null}
          {sessionAvailableSources(session).map((source) => (
            <span className={`source-badge ${sourceUiFamily(source)}`} key={source}>
              <AgentIcon source={source} size={13} decorative />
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
              {session.environmentKind === "wsl" ? <Container size={13} /> : isRemoteSession(session) ? <Server size={13} /> : <Laptop size={13} />}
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
          ) : null}
          <span title={session.projectPath || undefined}>{projectDisplay}</span>
          {hasTokenUsage(session.tokenUsage) ? <span>{formatTokenCount(session.tokenUsage.totalTokens)}</span> : null}
          <span className="session-row-time">{formatRelativeTime(sessionSortTimestamp(session, sortBy), language)}</span>
        </div>
        {matchHits.length > 0 ? (
          <div className="search-match-list">
            <div className="search-match-count">
              {l(`${session.messageMatchCount ?? matchHits.length} message matches`, `${session.messageMatchCount ?? matchHits.length} 条消息命中`)}
            </div>
            {matchHits.map((hit) => {
              const timestamp = Date.parse(hit.timestamp);
              return (
                <button
                  type="button"
                  className="search-match-hit"
                  key={hit.messageIndex}
                  onClick={(event) => {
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
        ) : metadataMatchLabel ? (
          <div className="search-metadata-match">
            <span>{metadataMatchLabel}</span>
            {session.matchSnippet ? <span className="snippet">{session.matchSnippet}</span> : null}
          </div>
        ) : session.matchSnippet ? <div className="snippet">{session.matchSnippet}</div> : null}
      </div>
      {session.tags.length > 0 ? (
        <div className="row-tags">
          {session.tags.slice(0, 3).map((tagName) => (
           <span key={tagName} title={displayTagName(tagName)} className={isBranchTag(tagName) ? "branch-tag" : undefined}>
              {isBranchTag(tagName) ? "" : "#"}{displayTagName(tagName)}
           </span>
          ))}
        </div>
      ) : null}
    </article>
  );
});
