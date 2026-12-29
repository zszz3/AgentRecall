import { useState, type ReactElement, type ReactNode } from "react";
import { ChevronRight, Search } from "lucide-react";
import { localize, type LanguageMode } from "../../language";
import { groupSkillsByProject, type SkillEntry } from "./skill-entries";
import { SKILL_USE_DAYS } from "./skill-trigger-history";

export interface TeamSkillRow { key: string; id: string; description: string; teamName: string }
/** What the page shows: a Skill, one project's copy of it, or a Skill shared by a team. */
export type SkillSelection = { kind: "skill"; key: string; project?: string } | { kind: "team"; key: string };
type Section = "used" | "unused" | "projects" | "team" | "cloud";

function SkillRow({ name, count, hint, selected, onSelect }: { name: string; count?: number; hint?: string; selected: boolean; onSelect(): void }): ReactElement {
  return (
    <li>
      <button type="button" className="skill-row" aria-current={selected ? "true" : undefined} title={name} onClick={onSelect}>
        <span>{name}</span>
        {hint ? <small>{hint}</small> : null}
        {count ? <em>{count}</em> : null}
      </button>
    </li>
  );
}

export function SkillList({ entries, teamSkills, selection, language, action, loading, onSelect }: {
  entries: readonly SkillEntry[];
  teamSkills: readonly TeamSkillRow[];
  selection: SkillSelection | null;
  language: LanguageMode;
  action: ReactNode;
  loading: boolean;
  onSelect(selection: SkillSelection): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<Section>("used");
  const [openProjects, setOpenProjects] = useState<ReadonlySet<string>>(new Set());

  const used = entries.filter((entry) => entry.triggers.length > 0 && entry.home?.kind !== "cloud");
  const unused = entries.filter((entry) => entry.triggers.length === 0 && entry.home && entry.home.kind !== "cloud");
  const cloud = entries.filter((entry) => entry.home?.kind === "cloud");
  const projects = groupSkillsByProject(entries);
  const sections: Array<{ id: Section; title: string; count: number }> = [
    { id: "used" as const, title: l("Used", "用过的"), count: used.length },
    { id: "unused" as const, title: l("Not used", "没用过"), count: unused.length },
    { id: "projects" as const, title: l("In projects", "项目自带"), count: entries.filter((entry) => entry.projects.length > 0).length },
    { id: "team" as const, title: l("Team", "团队"), count: teamSkills.length },
    { id: "cloud" as const, title: l("Cloud only", "只在云端"), count: cloud.length },
  ].filter(({ count }) => count > 0);
  const open = sections.some(({ id }) => id === chosen) ? chosen : sections[0]?.id;

  const isSelected = (key: string, project?: string) => selection?.kind === "skill" && selection.key === key && selection.project === project;
  const skillRow = (entry: SkillEntry, project?: string, hint?: string) => (
    <SkillRow
      key={`${project ?? ""}:${entry.key}`} name={entry.name} hint={hint} count={entry.triggers.length}
      selected={isSelected(entry.key, project)} onSelect={() => onSelect({ kind: "skill", key: entry.key, ...(project ? { project } : {}) })}
    />
  );
  /** A Skill that only projects have opens with the copy of the first one. */
  const ownRow = (entry: SkillEntry) => skillRow(entry, entry.home ? undefined : entry.projects[0]!.key);
  const teamRow = (item: TeamSkillRow, hint?: string) => (
    <SkillRow
      key={item.key} name={item.id} hint={hint} selected={selection?.kind === "team" && selection.key === item.key}
      onSelect={() => onSelect({ kind: "team", key: item.key })}
    />
  );

  const needle = query.trim().toLowerCase();
  const matches = (...texts: string[]) => texts.some((text) => text.toLowerCase().includes(needle));
  const found = needle ? [
    ...entries.filter((entry) => matches(entry.name, entry.description, ...entry.projects.map(({ name }) => name))).map(ownRow),
    ...teamSkills.filter((item) => matches(item.id, item.description, item.teamName)).map((item) => teamRow(item, item.teamName)),
  ] : null;

  const content = (id: Section): ReactNode => {
    if (id === "used") return <ul>{used.map(ownRow)}</ul>;
    if (id === "unused") return <ul>{unused.map(ownRow)}</ul>;
    if (id === "cloud") return <ul>{cloud.map(ownRow)}</ul>;
    if (id === "team") return <ul>{teamSkills.map((item) => teamRow(item))}</ul>;
    return projects.map((project) => {
      const isOpen = projects.length <= 3 || openProjects.has(project.key);
      return (
        <section key={project.key}>
          <button
            type="button" className="skill-project-head" aria-expanded={isOpen} title={project.path}
            onClick={() => setOpenProjects((current) => {
              const next = new Set(current);
              if (!next.delete(project.key)) next.add(project.key);
              return next;
            })}
          >
            <ChevronRight size={12} aria-hidden="true" /><span>{project.name}</span><em>{project.entries.length}</em>
          </button>
          {isOpen ? <ul>{project.entries.map((entry) => skillRow(entry, project.key))}</ul> : null}
        </section>
      );
    });
  };

  return (
    <nav className="skill-list" aria-label={l("Skills", "Skill 列表")}>
      <div className="skill-list-head">
        <label>
          <Search size={13} aria-hidden="true" />
          <input
            type="search" value={query} placeholder={l("Search", "搜索")} aria-label={l("Search Skills", "搜索 Skill")}
            className="h-full min-h-0 w-full min-w-0 border-0 bg-transparent p-0 text-[13px] text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:border-0 focus-visible:shadow-none"
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        {action}
      </div>
      {found ? (
        <div className="skill-list-scroll">
          {found.length ? <ul>{found}</ul> : <p className="skill-empty-note">{l("Nothing matches.", "没有匹配的 Skill。")}</p>}
        </div>
      ) : sections.map(({ id, title, count }) => (
        <section key={id} className={`skill-list-section${id === open ? " is-open" : ""}`} aria-label={title}>
          <button type="button" className="skill-section-head" aria-expanded={id === open} onClick={() => setChosen(id)}>
            <ChevronRight size={13} aria-hidden="true" />
            <span>{title}</span>
            <em>{id === "used" && id === open ? l(`${SKILL_USE_DAYS} days`, `近 ${SKILL_USE_DAYS} 天`) : count}</em>
          </button>
          {id === open ? <div className="skill-list-scroll">{content(id)}</div> : null}
        </section>
      ))}
      {!found && sections.length === 0 ? (
        <p className="skill-empty-note">{loading ? l("Looking for Skills…", "正在查找 Skill…") : l("No Skills yet.", "还没有 Skill。")}</p>
      ) : null}
    </nav>
  );
}
