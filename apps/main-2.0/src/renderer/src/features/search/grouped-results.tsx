import { memo, useMemo, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactElement } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { SessionMatchHit, SessionSearchResult, SessionSortBy } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import type { LiveSessionState } from "../../live-filter";
import { SOURCE_LABEL, sessionSortTimestamp } from "../../session-ui";
import { SessionRow } from "./session-row";
import { groupSessions, isNoProjectGroupKey, TIME_BUCKETS, type GroupMode, type SessionGroup } from "./group-logic";

const EMPTY_BULK_SELECTED_KEYS = new Set<string>();
const INITIAL_PROJECT_GROUP_LIMIT = 5;
const PROJECT_GROUP_EXPAND_STEP = 15;

export const GroupedResults = memo(function GroupedResults({
  sessions,
  groupMode,
  sortBy,
  selectedKey,
  liveStateFor,
  language,
  onSelect,
  onOpen,
  onOpenMatch,
  onRename,
  onContextMenu,
  contextMenuKey = null,
  bulkSelectionActive = false,
  bulkSelectedKeys = EMPTY_BULK_SELECTED_KEYS,
  onToggleBulk,
}: {
  sessions: SessionSearchResult[];
  groupMode: GroupMode;
  sortBy: SessionSortBy;
  selectedKey: string | null;
  liveStateFor: (session: SessionSearchResult) => LiveSessionState;
  language: LanguageMode;
  onSelect: (sessionKey: string) => void;
  onOpen: (session: SessionSearchResult) => void;
  onOpenMatch: (session: SessionSearchResult, hit: SessionMatchHit) => void;
  onRename: (session: SessionSearchResult) => void;
  onContextMenu: (event: ReactMouseEvent, session: SessionSearchResult) => void;
  contextMenuKey?: string | null;
  bulkSelectionActive?: boolean;
  bulkSelectedKeys?: ReadonlySet<string>;
  onToggleBulk?: (sessionKey: string, range: boolean) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const groups = useMemo(
    () => groupSessions(sessions, groupMode, Date.now(), (session) => sessionSortTimestamp(session, sortBy)),
    [sessions, groupMode, sortBy],
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [groupLimits, setGroupLimits] = useState<Record<string, number>>({});

  function toggleGroup(key: string): void {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  if (groupMode === "flat") {
    return (
      <div className="grouped-results">
        {sessions.map((session) => (
          <SessionRow
            key={session.sessionKey}
            session={session}
            sortBy={sortBy}
            selected={session.sessionKey === selectedKey}
            liveState={liveStateFor(session)}
            language={language}
            onSelect={onSelect}
            onOpen={onOpen}
            onOpenMatch={onOpenMatch}
            onRename={onRename}
            onContextMenu={onContextMenu}
            menuOpen={session.sessionKey === contextMenuKey}
            bulkSelectionActive={bulkSelectionActive}
            bulkSelected={bulkSelectedKeys.has(session.sessionKey)}
            onToggleBulk={onToggleBulk}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="grouped-results">
      {groups.map((group) => {
        const isCollapsed = collapsed.has(group.key);
        const capGroup = groupMode === "project";
        const configuredLimit = capGroup ? (groupLimits[group.key] ?? INITIAL_PROJECT_GROUP_LIMIT) : group.sessions.length;
        const selectedIndex = capGroup && selectedKey
          ? group.sessions.findIndex((item) => item.sessionKey === selectedKey)
          : -1;
        const effectiveLimit = capGroup && selectedIndex >= configuredLimit ? selectedIndex + 1 : configuredLimit;
        const displayedSessions = capGroup ? group.sessions.slice(0, effectiveLimit) : group.sessions;
        const remainingCount = Math.max(0, group.sessions.length - displayedSessions.length);
        const canShowLess = capGroup
          && configuredLimit > INITIAL_PROJECT_GROUP_LIMIT
          && displayedSessions.length > INITIAL_PROJECT_GROUP_LIMIT;
        return (
          <section key={group.key} className="result-group">
            <button type="button" className="result-group-head" onClick={() => toggleGroup(group.key)} aria-expanded={!isCollapsed}>
              {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              <span className="result-group-label">{groupLabel(group, groupMode, l)}</span>
              <span className="result-group-count">{group.sessions.length}</span>
            </button>
            {!isCollapsed ? (
              <div className="result-group-body">
                {displayedSessions.map((session) => (
                  <SessionRow
                    key={session.sessionKey}
                    session={session}
                    sortBy={sortBy}
                    selected={session.sessionKey === selectedKey}
                    liveState={liveStateFor(session)}
                    language={language}
                    hideProjectName={groupMode === "project"}
                    onSelect={onSelect}
                    onOpen={onOpen}
                    onOpenMatch={onOpenMatch}
                    onRename={onRename}
                    onContextMenu={onContextMenu}
                    menuOpen={session.sessionKey === contextMenuKey}
                    bulkSelectionActive={bulkSelectionActive}
                    bulkSelected={bulkSelectedKeys.has(session.sessionKey)}
                    onToggleBulk={onToggleBulk}
                  />
                ))}
                {remainingCount > 0 || canShowLess ? (
                  <div className="project-folder-more-row">
                    {remainingCount > 0 ? (
                      <button
                        type="button"
                        className="project-folder-more"
                        onClick={() => {
                          setGroupLimits((current) => ({
                            ...current,
                            [group.key]: effectiveLimit + PROJECT_GROUP_EXPAND_STEP,
                          }));
                        }}
                      >
                        {l(`Show more (${remainingCount})`, `显示更多 (${remainingCount})`)}
                      </button>
                    ) : null}
                    {canShowLess ? (
                      <button
                        type="button"
                        className="project-folder-less"
                        onClick={() => {
                          setGroupLimits((current) => ({
                            ...current,
                            [group.key]: INITIAL_PROJECT_GROUP_LIMIT,
                          }));
                        }}
                      >
                        {l("Show less", "收起")}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
});

function groupLabel(
  group: SessionGroup<SessionSearchResult>,
  mode: GroupMode,
  l: (en: string, zh: string) => string,
): string {
  const { key } = group;
  if (mode === "time") {
    const index = TIME_BUCKETS.indexOf(key as (typeof TIME_BUCKETS)[number]);
    if (index === 0) return l("Today", "今天");
    if (index === 1) return l("Yesterday", "昨天");
    if (index === 2) return l("This week", "本周");
    return l("Older", "更早");
  }
  if (mode === "source") {
    return SOURCE_LABEL[key as keyof typeof SOURCE_LABEL] ?? key;
  }
  if (isNoProjectGroupKey(key)) {
    const source = group.sessions[0]?.source;
    const sourceLabel = source ? SOURCE_LABEL[source] : l("Unknown source", "未知来源");
    return `${sourceLabel} · ${l("No project", "无项目")}`;
  }
  // project: show the basename of the path
  const parts = key.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : key;
}
