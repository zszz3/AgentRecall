import { useState, type ReactElement, type ReactNode } from "react";
import { ChevronRight, Search } from "lucide-react";
import { localize, type LanguageMode } from "../language";

export interface ListSection { id: string; title: string; count: number; /** Says what the numbers in the open section mean. */ unit?: string; content: ReactNode }

/** One name in a library list, with an optional number and a word about it. A number that needs its unit comes as text. */
export function SectionListRow({ name, count, hint, alert, selected, onSelect }: {
  name: string;
  count?: number | string;
  hint?: string;
  alert?: string;
  selected: boolean;
  onSelect(): void;
}): ReactElement {
  return (
    <li>
      <button type="button" className="skill-row" aria-current={selected ? "true" : undefined} title={name} onClick={onSelect}>
        <span>{name}</span>
        {alert ? <strong>{alert}</strong> : null}
        {hint ? <small>{hint}</small> : null}
        {count ? <em>{count.toLocaleString()}</em> : null}
      </button>
    </li>
  );
}

/**
 * The narrow list of a library page: a search box over sections. One section is open at a time, or
 * all of them when they are short enough to stay in sight (`isFlat`). `search` returns the rows for a query.
 */
export function SectionList({ label, searchLabel, language, action, sections, isFlat = false, search, emptyText }: {
  label: string;
  searchLabel: string;
  language: LanguageMode;
  action: ReactNode;
  sections: readonly ListSection[];
  isFlat?: boolean;
  search(needle: string): ReactNode[];
  emptyText: string;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [query, setQuery] = useState("");
  /** Undefined until the user picks a section, null when the open one was folded. */
  const [chosen, setChosen] = useState<string | null>();
  const shown = sections.filter(({ count }) => count > 0);
  const open = chosen === null || shown.some(({ id }) => id === chosen) ? chosen : shown[0]?.id;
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
      ) : isFlat ? (
        <div className="skill-list-scroll">
          {shown.map(({ id, title, content }) => (
            <section key={id} className="skill-list-section is-flat" aria-label={title}>
              <h3 className="skill-section-head">{title}</h3>
              {content}
            </section>
          ))}
        </div>
      ) : shown.map(({ id, title, count, unit, content }) => (
        <section key={id} className={`skill-list-section${id === open ? " is-open" : ""}`} aria-label={title}>
          <button type="button" className="skill-section-head" aria-expanded={id === open} onClick={() => setChosen(id === open ? null : id)}>
            <ChevronRight size={13} aria-hidden="true" />
            <span>{title}</span>
            <em>{id === open && unit ? unit : count}</em>
          </button>
          {id === open ? <div className="skill-list-scroll">{content}</div> : null}
        </section>
      ))}
      {!found && shown.length === 0 ? <p className="skill-empty-note">{emptyText}</p> : null}
    </nav>
  );
}
