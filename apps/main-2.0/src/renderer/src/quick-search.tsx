import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Search } from "lucide-react";
import type { SearchOptions, SessionSearchResult } from "../../core/types";
import { formatRelativeTime } from "../../core/format-session";
import { LANGUAGE_STORAGE_KEY, localize, readInitialLanguage, readStoredLanguage } from "./language";
import { DARK_SCHEME_QUERY, readInitialTheme, resolveTheme, THEME_STORAGE_KEY } from "./theme";

export function quickSearchOptions(query: string): SearchOptions {
  return { query, limit: 8, sortBy: "smart" };
}

export function QuickSearch(): ReactElement {
  const [language, setLanguage] = useState(readInitialLanguage);
  const l = (en: string, zh: string): string => localize(language, en, zh);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SessionSearchResult[] | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [openError, setOpenError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const blurredRef = useRef(false);
  const trimmedQuery = useMemo(() => query.trim(), [query]);

  useEffect(() => {
    inputRef.current?.focus();
    const media = window.matchMedia(DARK_SCHEME_QUERY);
    const applyTheme = () => {
      document.documentElement.dataset.theme = resolveTheme(readInitialTheme(), media.matches);
    };
    applyTheme();
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) applyTheme();
      if (event.key === LANGUAGE_STORAGE_KEY || event.key === null) {
        setLanguage(readStoredLanguage(window.localStorage?.getItem?.(LANGUAGE_STORAGE_KEY) ?? null));
      }
    };
    const onBlur = () => {
      blurredRef.current = true;
    };
    const onFocus = () => {
      if (blurredRef.current) {
        blurredRef.current = false;
        setQuery("");
        setSelectedIndex(0);
        setOpenError(null);
      }
      inputRef.current?.focus();
    };
    media.addEventListener("change", applyTheme);
    window.addEventListener("storage", onStorage);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      media.removeEventListener("change", applyTheme);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.sessionSearch.searchSessions(quickSearchOptions(trimmedQuery))
        .then((sessions) => {
          if (cancelled) return;
          setResults(sessions);
          setSelectedIndex(0);
        })
        .catch(() => {
          if (!cancelled) setResults([]);
        });
    }, trimmedQuery ? 100 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trimmedQuery]);

  useEffect(() => {
    document.getElementById(`quick-search-item-${selectedIndex}`)?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, results]);

  const openSession = (sessionKey: string): void => {
    setOpenError(null);
    void Promise.resolve(window.sessionSearch.openQuickSearchSession(sessionKey)).catch(() => {
      setOpenError(l("Could not open session. Try again.", "打开会话失败，请重试。"));
    });
  };

  const openSelected = (): void => {
    const selected = results?.[selectedIndex];
    if (selected) openSession(selected.sessionKey);
  };

  return (
    <main
      className="quick-search-shell"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          if (results?.length) setSelectedIndex((index) => Math.min(results.length - 1, index + 1));
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          setSelectedIndex((index) => Math.max(0, index - 1));
        } else if (event.key === "Enter") {
          event.preventDefault();
          openSelected();
        } else if (event.key === "Escape") {
          window.close();
        }
      }}
    >
      <div className="quick-search-input">
        <Search size={17} />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (value.trim() !== trimmedQuery) setResults(null);
            setOpenError(null);
            setQuery(value);
          }}
          placeholder={l("Search sessions…", "搜索会话…")}
          aria-label={l("Search sessions", "搜索会话")}
        />
      </div>
      {openError ? <p className="quick-search-error" role="alert">{openError}</p> : null}
      <div className="quick-search-results">
        {results?.map((session, index) => (
          <button
            id={`quick-search-item-${index}`}
            type="button"
            key={session.sessionKey}
            className={index === selectedIndex ? "selected" : ""}
            onMouseEnter={() => setSelectedIndex(index)}
            onClick={() => openSession(session.sessionKey)}
          >
            <strong>{session.displayTitle}</strong>
            <span>
              {session.projectPath || l("No project path", "无项目路径")} · {formatRelativeTime(session.lastActivityAt, language)}
            </span>
          </button>
        ))}
        {results === null && <p>{l("Searching…", "搜索中…")}</p>}
        {results?.length === 0 ? <p>{trimmedQuery ? l("No matching sessions", "没有匹配的会话") : l("Type a keyword to search sessions", "输入关键词快速查找会话")}</p> : null}
      </div>
    </main>
  );
}
