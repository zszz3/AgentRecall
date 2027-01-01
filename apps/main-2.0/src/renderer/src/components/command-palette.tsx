import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  Activity,
  BrainCircuit,
  LayoutDashboard,
  MessagesSquare,
  PackageSearch,
  PlugZap,
  Radio,
  Search,
  Settings,
  UsersRound,
} from "lucide-react";
import { formatRelativeTime } from "../../../core/format-session";
import type { SessionSearchResult } from "../../../core/types";
import type { LanguageMode } from "../language";
import { useAnimatedPresence } from "../ui/use-animated-presence";
import type { AppPage } from "./app-navigation";

const MAX_SESSION_MATCHES = 6;

interface CommandItem {
  id: string;
  title: string;
  meta: string;
  icon: ReactElement;
  run(): void;
}

/**
 * Cmd/Ctrl+K jump list over recent sessions and app pages. The caller owns the open state and the
 * global shortcut; the palette closes itself before running the chosen item.
 */
export function CommandPalette({
  open,
  language,
  sessions,
  onClose,
  onNavigate,
  onOpenSettings,
  onOpenSession,
}: {
  open: boolean;
  language: LanguageMode;
  sessions: SessionSearchResult[];
  onClose(): void;
  onNavigate(page: AppPage): void;
  onOpenSettings(): void;
  onOpenSession(session: SessionSearchResult): void;
}): ReactElement | null {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [remoteMatches, setRemoteMatches] = useState<SessionSearchResult[] | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const presence = useAnimatedPresence(open, 130);
  const l = (en: string, zh: string): string => language === "zh" ? zh : en;

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setSelectedIndex(0);
    setRemoteMatches(null);
    inputRef.current?.focus();
    return () => {
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previous && previous.isConnected) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed || typeof window.sessionSearch?.searchSessions !== "function") {
      setRemoteMatches(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.sessionSearch.searchSessions({ query: trimmed, limit: MAX_SESSION_MATCHES, sortBy: "smart" })
        .then((matches) => {
          if (!cancelled) setRemoteMatches(matches);
        })
        .catch(() => {
          if (!cancelled) setRemoteMatches(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const { sessionItems, pageItems } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchedSessions = q && remoteMatches !== null
      ? remoteMatches
      : sessions.filter((session) => !q
          || session.displayTitle.toLowerCase().includes(q)
          || session.projectPath.toLowerCase().includes(q)
          || session.source.toLowerCase().includes(q));
    const sessionItems: CommandItem[] = matchedSessions
      .slice(0, MAX_SESSION_MATCHES)
      .map((session) => {
        const folder = session.projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || session.projectPath;
        const relative = formatRelativeTime(session.lastActivityAt, language);
        return {
          id: `session:${session.sessionKey}`,
          title: session.displayTitle,
          meta: folder ? `${folder} · ${relative}` : relative,
          icon: <MessagesSquare size={14} aria-hidden="true" />,
          run: () => onOpenSession(session),
        };
      });

    const page = (id: AppPage, title: string, keywords: string, icon: ReactElement) => ({ id, title, keywords, icon, run: () => onNavigate(id) });
    const pages = [
      page("workbench", l("Workbench", "工作台"), "home overview dashboard workbench", <LayoutDashboard size={14} aria-hidden="true" />),
      page("sessions", l("Sessions", "会话"), "sessions history chat trajectory", <MessagesSquare size={14} aria-hidden="true" />),
      page("observability", l("Observability", "观测"), "observability agents tools traces activity", <Activity size={14} aria-hidden="true" />),
      page("providers", l("Models & Gateway", "模型与网关"), "models gateway providers api key", <Radio size={14} aria-hidden="true" />),
      page("skills", l("Library · Skills", "资产库 · Skills"), "library skills", <PackageSearch size={14} aria-hidden="true" />),
      page("mcp", l("Library · MCP", "资产库 · MCP"), "library mcp tools servers", <PlugZap size={14} aria-hidden="true" />),
      page("memories", l("Library · Experience cards", "资产库 · 经验卡"), "library memory experience cards", <BrainCircuit size={14} aria-hidden="true" />),
      page("team-space", l("Team Space", "团队空间"), "team workspace share", <UsersRound size={14} aria-hidden="true" />),
      { id: "settings", title: l("Settings", "设置"), keywords: "settings preferences theme terminal", icon: <Settings size={14} aria-hidden="true" />, run: onOpenSettings },
    ];
    const pageItems: CommandItem[] = pages
      .filter((item) => !q || item.title.toLowerCase().includes(q) || item.keywords.includes(q))
      .map((item) => ({ id: `page:${item.id}`, title: item.title, meta: l("Go to", "跳转"), icon: item.icon, run: item.run }));
    return { sessionItems, pageItems };
  }, [language, onNavigate, onOpenSession, onOpenSettings, query, remoteMatches, sessions]);

  const items = useMemo(() => [...sessionItems, ...pageItems], [sessionItems, pageItems]);
  const activeIndex = items.length === 0 ? -1 : Math.min(selectedIndex, items.length - 1);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    document.getElementById(`cmd-palette-item-${activeIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  if (!presence.mounted) return null;

  const runItem = (item: CommandItem | undefined): void => {
    if (!item) return;
    onClose();
    item.run();
  };

  const renderGroup = (label: string, group: CommandItem[], offset: number): ReactElement | null => group.length === 0 ? null : (
    <div role="group" aria-label={label}>
      <div className="cmd-palette-group-label" aria-hidden="true">{label}</div>
      {group.map((item, position) => {
        const index = offset + position;
        return (
          <button
            key={item.id}
            id={`cmd-palette-item-${index}`}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            tabIndex={-1}
            className={`cmd-palette-item${index === activeIndex ? " is-selected" : ""}`}
            onMouseEnter={() => setSelectedIndex(index)}
            onClick={() => runItem(item)}
          >
            <span className="cmd-palette-item-main">
              {item.icon}
              <span className="cmd-palette-item-title">{item.title}</span>
            </span>
            <span className="cmd-palette-item-meta">{item.meta}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div className="cmd-palette-backdrop" data-state={presence.state} onMouseDown={onClose}>
      <div
        ref={panelRef}
        className="cmd-palette-panel"
        role="dialog"
        aria-modal="true"
        aria-label={l("Quick jump", "快捷跳转")}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
          }
          if (event.key === "Tab") {
            const panel = panelRef.current;
            if (!panel) return;
            const focusables = [...panel.querySelectorAll<HTMLElement>(
              'input:not(:disabled), button:not(:disabled):not([tabindex="-1"]), [href], select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
            )];
            if (focusables.length === 0) {
              event.preventDefault();
              return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (event.shiftKey) {
              if (active === first || !panel.contains(active)) {
                event.preventDefault();
                last.focus();
              }
            } else if (active === last || !panel.contains(active)) {
              event.preventDefault();
              first.focus();
            }
            return;
          }
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (items.length === 0) return;
            const delta = event.key === "ArrowDown" ? 1 : -1;
            setSelectedIndex((activeIndex + delta + items.length) % items.length);
          } else if (event.key === "Enter") {
            event.preventDefault();
            runItem(items[activeIndex]);
          }
        }}
      >
        <div className="cmd-palette-input-row">
          <Search size={15} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmd-palette-list"
            aria-activedescendant={activeIndex >= 0 ? `cmd-palette-item-${activeIndex}` : undefined}
            aria-label={l("Search sessions and pages", "搜索会话和页面")}
            className="cmd-palette-input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            placeholder={l("Jump to a page or open a recent session…", "跳转页面或打开最近会话…")}
          />
          <kbd className="cmd-palette-kbd">ESC</kbd>
        </div>

        <div id="cmd-palette-list" className="cmd-palette-list" role="listbox">
          {renderGroup(query.trim() ? l("Matching sessions", "匹配会话") : l("Recent sessions", "最近会话"), sessionItems, 0)}
          {renderGroup(l("Navigation", "页面导航"), pageItems, sessionItems.length)}
          {items.length === 0 ? (
            <div className="cmd-palette-empty" role="status">{l("No matching pages or sessions.", "没有匹配的页面或会话。")}</div>
          ) : null}
        </div>
        <div className="cmd-palette-foot" aria-hidden="true">
          <span>{l("↑↓ Select", "↑↓ 选择")}</span>
          <span>{l("↵ Open", "↵ 打开")}</span>
          <span>{l("Esc Close", "Esc 关闭")}</span>
        </div>
      </div>
    </div>
  );
}
