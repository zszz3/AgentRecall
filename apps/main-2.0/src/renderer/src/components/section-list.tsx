import { useState, type ReactElement, type ReactNode } from "react";
import { ChevronRight, Search } from "lucide-react";
import { localize, type LanguageMode } from "../language";
import { Collapsible } from "../ui/collapsible";

export interface ListSection { id: string; title: string; count: number; /** Says what the numbers in the open section mean. */ unit?: string; content: ReactNode }

/** One name in a library list, with an optional number and a word about it. */
export function SectionListRow({ name, count, hint, selected, onSelect }: {
  name: string;
  count?: number;
  hint?: string;
  selected: boolean;
  onSelect(): void;
}): ReactElement {
  return (
    <li>
      <button type="button" className="skill-row" aria-current={selected ? "true" : undefined} title={name} onClick={onSelect}>
        <span>{name}</span>
        {hint ? <small>{hint}</small> : null}
        {count ? <em>{count.toLocaleString()}</em> : null}
      </button>
    </li>
  );
}

/** The narrow list of a library page: a search box over sections of which at most one is open. `search` returns the rows for a query. */
export function SectionList({ label, searchLabel, language, action, sections, search, emptyText }: {
  label: string;
  searchLabel: string;
  language: LanguageMode;
  action: ReactNode;
  sections: readonly ListSection[];
  search(needle: string): ReactNode[];
  emptyText: string;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [query, setQuery] = useState("");
  /** Null until the user toggles a section; initially only the first non-empty section opens. */
  const [openIds, setOpenIds] = useState<ReadonlySet<string> | null>(null);
  const shown = sections.filter(({ count }) => count > 0);
  const activeOpenIds = openIds ?? new Set(shown[0] ? [shown[0].id] : []);
  const toggleSection = (id: string) => {
    setOpenIds((current) => {
      const next = new Set(current ?? (shown[0] ? [shown[0].id] : []));
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const needle = query.trim().toLowerCase();
  const found = needle ? search(needle) : null;
  return (
    <nav className="skill-list" aria-label={label}>
      <div className="skill-list-head">
        <label>
          <Search size={13} aria-hidden="true" />
          <input
            type="search" value={query} placeholder={l("Search", "搜索")} aria-label={searchLabel}
            className="h-full min-h-0 w-full min-w-0 border-0 bg-transparent p-0 text-[13px] text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:border-0 focus-visible:shadow-none"
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        {action}
      </div>
      {found ? (
        <div className="skill-list-scroll">
          {found.length ? <ul>{found}</ul> : <p className="skill-empty-note">{l("Nothing matches.", "没有匹配的结果。")}</p>}
        </div>
      ) : (
        <div className="skill-list-scroll">
          {shown.map(({ id, title, count, unit, content }) => {
            const isOpen = activeOpenIds.has(id);
            return (
              <section key={id} className={`skill-list-section${isOpen ? " is-open" : ""}`} aria-label={title}>
                <button type="button" className="skill-section-head" aria-expanded={isOpen} title={unit} onClick={() => toggleSection(id)}>
                  <ChevronRight size={13} aria-hidden="true" />
                  <span>{title}</span>
                  <em>{count}</em>
                </button>
                <Collapsible open={isOpen} animate={openIds !== null}>
                  {content}
                </Collapsible>
              </section>
            );
          })}
          {shown.length === 0 ? <p className="skill-empty-note">{emptyText}</p> : null}
        </div>
      )}
    </nav>
  );
}
