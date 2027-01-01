import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { ChevronRight, CornerUpLeft, GitFork, Search, X } from "lucide-react";
import { Collapsible } from "../../ui/collapsible";
import type {
  SessionFamily,
  SubagentSessionNode,
  SubagentSessionSummary,
} from "../../../../core/storage/types";
import { formatRelativeTime } from "../../../../core/format-session";
import { localize, type LanguageMode } from "../../language";
import { AgentIcon } from "../sessions/agent-icon";

function filterSubagentNodes(nodes: readonly SubagentSessionNode[], needle: string): SubagentSessionNode[] {
  if (!needle) return [...nodes];
  const filtered: SubagentSessionNode[] = [];
  for (const node of nodes) {
    const matchingChildren = filterSubagentNodes(node.children, needle);
    const turnText = node.originTurnIndex !== null && node.originTurnIndex !== undefined
      ? `turn ${node.originTurnIndex + 1} 第 ${node.originTurnIndex + 1} 轮`
      : "";
    const selfMatches = `${node.title} ${node.rawId} ${turnText}`.toLowerCase().includes(needle);
    if (selfMatches || matchingChildren.length > 0) {
      filtered.push({
        ...node,
        children: matchingChildren.length > 0 ? matchingChildren : node.children,
      });
    }
  }
  return filtered;
}

/**
 * Compact inline session-relationship pills rendered on the detail view subbar.
 * Subagent lists open inside an anchored floating popover so they never split the
 * main conversation viewport or push controls off screen.
 */
export function SubagentSessionTree({
  family,
  language,
  onOpen,
  loadFailed = false,
  onRetry,
}: {
  family: SessionFamily;
  language: LanguageMode;
  onOpen: (sessionKey: string) => void;
  loadFailed?: boolean;
  onRetry?: () => void;
}): ReactElement | null {
  const [open, setOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const l = (en: string, zh: string) => localize(language, en, zh);
  const forkOrigin = family.forkOrigin;
  const forkOriginKey = forkOrigin?.sessionKey;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const filteredChildren = useMemo(
    () => filterSubagentNodes(family.children, filterText.trim().toLowerCase()),
    [family.children, filterText],
  );

  if (!forkOrigin && !family.parent && family.children.length === 0 && !family.truncated && !loadFailed) return null;

  const toggle = (sessionKey: string): void => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(sessionKey)) next.delete(sessionKey);
      else next.add(sessionKey);
      return next;
    });
  };

  const openAndClose = (sessionKey: string): void => {
    setOpen(false);
    onOpen(sessionKey);
  };

  return (
    <div className="subagent-bar" ref={containerRef}>
      {loadFailed ? (
        <div className="subagent-inline-error" role="alert">
          <span>{l("Failed to load session relationships", "会话关联加载失败")}</span>
          {onRetry ? (
            <button type="button" onClick={onRetry}>
              {l("Retry", "重试")}
            </button>
          ) : null}
        </div>
      ) : null}

      {forkOrigin ? (
        <div className="subagent-inline-relation">
          <span className="subagent-relation-label">
            <GitFork size={12} aria-hidden="true" />
            {l("Forked from", "分叉来源")}
          </span>
          {forkOriginKey ? (
            <button
              type="button"
              className="subagent-inline-link"
              title={forkOrigin.title ?? forkOrigin.rawId}
              onClick={() => openAndClose(forkOriginKey)}
            >
              {forkOrigin.title}
            </button>
          ) : (
            <span className="subagent-relation-muted" title={forkOrigin.rawId}>
              {l("Source session is not available", "来源会话不可用")}
            </span>
          )}
        </div>
      ) : null}

      {family.parent ? (
        <button
          type="button"
          className="subagent-parent-pill"
          title={family.parent.title}
          onClick={() => openAndClose(family.parent!.sessionKey)}
        >
          <span className="subagent-relation-label">
            <CornerUpLeft size={12} aria-hidden="true" />
            {family.parentOriginTurnIndex == null
              ? l("Parent session", "父会话")
              : l(
                  `Parent session · started in Turn ${family.parentOriginTurnIndex + 1}`,
                  `父会话 · 由第 ${family.parentOriginTurnIndex + 1} 轮发起`,
                )}
          </span>
          <strong>{family.parent.title}</strong>
        </button>
      ) : null}

      {family.children.length > 0 ? (
        <div className="subagent-popover-anchor">
          <button
            type="button"
            className={`subagent-pill-trigger${open ? " is-open" : ""}`}
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen((value) => !value)}
          >
            <GitFork size={12} aria-hidden="true" />
            <span>{l("Subagent sessions", "子 Agent")}</span>
            <strong>{family.children.length}{family.truncated ? "+" : ""}</strong>
            {open ? <ChevronRight size={13} className="motion-chevron is-open" aria-hidden="true" /> : <ChevronRight size={13} className="motion-chevron" aria-hidden="true" />}
          </button>

          {open ? (
            <div
              className="subagent-popover"
              role="dialog"
              aria-label={l("Subagent sessions", "子 Agent 会话")}
            >
              <div className="subagent-popover-head">
                <strong>
                  {l(
                    `Subagent sessions (${family.children.length}${family.truncated ? "+" : ""})`,
                    `子 Agent 会话（${family.children.length}${family.truncated ? "+" : ""}）`,
                  )}
                </strong>
                <button
                  type="button"
                  className="subagent-popover-close"
                  aria-label={l("Close subagent list", "关闭子 Agent 列表")}
                  onClick={() => setOpen(false)}
                >
                  <X size={13} />
                </button>
              </div>
              {family.children.length >= 4 ? (
                <div className="subagent-popover-search">
                  <Search size={12} aria-hidden="true" />
                  <input
                    ref={inputRef}
                    type="text"
                    value={filterText}
                    onChange={(event) => setFilterText(event.currentTarget.value)}
                    placeholder={l("Filter by role, turn, or title…", "按角色、轮次或标题筛选…")}
                    aria-label={l("Filter subagent sessions", "筛选子 Agent 会话")}
                  />
                  {filterText ? (
                    <button
                      type="button"
                      aria-label={l("Clear filter", "清空筛选")}
                      onClick={() => setFilterText("")}
                    >
                      <X size={12} />
                    </button>
                  ) : null}
                </div>
              ) : null}
              <div className="subagent-popover-list">
                {filteredChildren.length > 0 ? (
                  filteredChildren.map((node) => (
                    <SubagentPopoverNode
                      key={node.sessionKey}
                      node={node}
                      expanded={expanded}
                      forceExpand={Boolean(filterText.trim())}
                      language={language}
                      onOpen={openAndClose}
                      onToggle={toggle}
                    />
                  ))
                ) : (
                  <p className="subagent-popover-empty">
                    {l("No matching subagent sessions.", "没有匹配的子 Agent 会话。")}
                  </p>
                )}
                {family.truncated ? (
                  <p className="subagent-popover-truncated">
                    {l("More subagent sessions are not shown.", "还有更多子会话未展示")}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SubagentPopoverNode({
  node,
  expanded,
  forceExpand,
  language,
  onOpen,
  onToggle,
}: {
  node: SubagentSessionNode;
  expanded: ReadonlySet<string>;
  forceExpand: boolean;
  language: LanguageMode;
  onOpen: (sessionKey: string) => void;
  onToggle: (sessionKey: string) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const hasChildren = node.children.length > 0;
  const isExpanded = forceExpand || expanded.has(node.sessionKey);
  const toggleLabel = isExpanded
    ? l(`Collapse child sessions of ${node.title}`, `收起${node.title}的子会话`)
    : l(`Expand child sessions of ${node.title}`, `展开${node.title}的子会话`);

  return (
    <div className="subagent-popover-node">
      <div className="subagent-popover-row">
        {hasChildren ? (
          <button
            type="button"
            className="subagent-popover-toggle"
            aria-label={toggleLabel}
            aria-expanded={isExpanded}
            onClick={() => onToggle(node.sessionKey)}
          >
            <ChevronRight size={13} className={`motion-chevron${isExpanded ? " is-open" : ""}`} />
          </button>
        ) : null}
        <SubagentRowButton session={node} language={language} onOpen={onOpen} />
      </div>
      {hasChildren ? (
        <Collapsible open={isExpanded} animate={!forceExpand}>
          <div className="subagent-popover-children">
            {node.children.map((child) => (
              <SubagentPopoverNode
                key={child.sessionKey}
                node={child}
                expanded={expanded}
                forceExpand={forceExpand}
                language={language}
                onOpen={onOpen}
                onToggle={onToggle}
              />
            ))}
          </div>
        </Collapsible>
      ) : null}
    </div>
  );
}

function SubagentRowButton({
  session,
  language,
  onOpen,
}: {
  session: SubagentSessionSummary;
  language: LanguageMode;
  onOpen: (sessionKey: string) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const startedIn = session.originTurnIndex === null || session.originTurnIndex === undefined
    ? null
    : l(`Turn ${session.originTurnIndex + 1}`, `第 ${session.originTurnIndex + 1} 轮`);
  return (
    <button
      type="button"
      className="subagent-popover-item"
      title={session.title}
      onClick={() => onOpen(session.sessionKey)}
    >
      <AgentIcon source={session.source} size={14} />
      <span className="subagent-popover-item-copy">
        <strong>{session.title}</strong>
        <span className="subagent-popover-meta">
          {startedIn ? <>{startedIn} · </> : null}
          {l(`${session.messageCount} msgs`, `${session.messageCount} 条`)} · {formatRelativeTime(session.lastActivityAt, language)}
        </span>
      </span>
      <ChevronRight size={13} className="subagent-popover-go" aria-hidden="true" />
    </button>
  );
}
