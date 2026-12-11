import type { ReactElement } from "react";
import { Eye, EyeOff, Search } from "lucide-react";
import { localize, type LanguageMode } from "../../language";
import type { ConversationRoleFilter } from "./conversation-timeline";

const CONVERSATION_ROLE_FILTERS: ConversationRoleFilter[] = ["all", "user", "assistant"];

function conversationRoleFilterLabel(filter: ConversationRoleFilter, language: LanguageMode): string {
  if (filter === "all") return localize(language, "All", "全部");
  if (filter === "user") return localize(language, "User", "用户");
  return localize(language, "Assistant", "助手");
}

/**
 * Compact conversation filter strip: role filter, tool-call visibility toggle, and optional find trigger.
 */
export function ConversationToolbar({
  turnCount,
  turnsLoading,
  roleFilter,
  showTools,
  language,
  onRoleFilterChange,
  onToggleTools,
  onOpenFind,
  compact = false,
}: {
  turnCount: number | null;
  turnsLoading: boolean;
  roleFilter: ConversationRoleFilter;
  showTools: boolean;
  language: LanguageMode;
  onRoleFilterChange: (filter: ConversationRoleFilter) => void;
  onToggleTools: () => void;
  onOpenFind?: () => void;
  compact?: boolean;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  return (
    <div className={`detail-timeline-toolbar ${compact ? "is-compact" : ""}`.trim()}>
      {!compact ? (
        <div className="detail-timeline-heading">
          <h3>{turnCount !== null ? l("Turns", "对话轮次") : l("Full Conversation", "完整会话")}</h3>
          {turnCount !== null && !turnsLoading ? (
            <span className="turn-count">{l(`${turnCount} Turns`, `${turnCount} 轮`)}</span>
          ) : null}
        </div>
      ) : turnCount !== null && !turnsLoading ? (
        <span className="turn-count">{l(`${turnCount} Turns`, `${turnCount} 轮`)}</span>
      ) : null}
      <div className="conversation-filters">
        <div className="conversation-role-filter" role="group" aria-label={l("Conversation role filter", "会话角色过滤")}>
          {CONVERSATION_ROLE_FILTERS.map((filter) => (
            <button
              key={filter}
              type="button"
              className={roleFilter === filter ? "active" : ""}
              onClick={() => onRoleFilterChange(filter)}
              aria-pressed={roleFilter === filter}
            >
              {conversationRoleFilterLabel(filter, language)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`conversation-tools-toggle ${showTools ? "active" : ""}`}
          onClick={onToggleTools}
          aria-pressed={showTools}
          aria-label={showTools ? l("Hide tool calls", "隐藏工具调用") : l("Show tool calls", "显示工具调用")}
        >
          {showTools ? <Eye size={13} /> : <EyeOff size={13} />}
          <span>{l("Tools", "工具")}</span>
          <strong aria-live="polite">{showTools ? l("Shown", "显示") : l("Hidden", "隐藏")}</strong>
        </button>
        {onOpenFind ? (
          <button
            type="button"
            className="conversation-find-button"
            onClick={onOpenFind}
            title={l("Find in conversation (⌘F)", "在会话中查找 (⌘F)")}
            aria-label={l("Find in conversation", "在会话中查找")}
          >
            <Search size={13} />
          </button>
        ) : null}
      </div>
    </div>
  );
}
