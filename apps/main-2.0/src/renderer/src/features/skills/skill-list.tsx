import { useState, type ReactElement, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { LIBRARY_DAYS } from "../../components/day-chart";
import { SectionList, SectionListRow } from "../../components/section-list";
import { localize, type LanguageMode } from "../../language";
import { Collapsible } from "../../ui/collapsible";
import { groupSkillsByProject, type SkillEntry } from "./skill-entries";

export interface TeamSkillRow { key: string; id: string; description: string; teamName: string }
/** What the page shows: a Skill, one project's copy of it, or a Skill shared by a team. */
export type SkillSelection = { kind: "skill"; key: string; project?: string } | { kind: "team"; key: string };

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
  const [projectOpenOverrides, setProjectOpenOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());

  const used = entries.filter((entry) => entry.triggers.length > 0 && entry.home?.kind !== "cloud");
  const unused = entries.filter((entry) => entry.triggers.length === 0 && entry.home && entry.home.kind !== "cloud");
  const cloud = entries.filter((entry) => entry.home?.kind === "cloud");
  const projects = groupSkillsByProject(entries);
  const isSelected = (key: string, project?: string) => selection?.kind === "skill" && selection.key === key && selection.project === project;
  const skillRow = (entry: SkillEntry, project?: string, hint?: string) => (
    <SectionListRow
      key={`${project ?? ""}:${entry.key}`} name={entry.name} hint={hint} count={entry.triggers.length}
      selected={isSelected(entry.key, project)} onSelect={() => onSelect({ kind: "skill", key: entry.key, ...(project ? { project } : {}) })}
    />
  );
  /** A Skill that only projects have opens with the copy of the first one. */
  const ownRow = (entry: SkillEntry) => skillRow(entry, entry.home ? undefined : entry.projects[0]!.key);
  const teamRow = (item: TeamSkillRow, hint?: string) => (
    <SectionListRow
      key={item.key} name={item.id} hint={hint} selected={selection?.kind === "team" && selection.key === item.key}
      onSelect={() => onSelect({ kind: "team", key: item.key })}
    />
  );

  const projectList = projects.map((project) => {
    const isOpen = projectOpenOverrides.get(project.key) ?? projects.length <= 3;
    return (
      <section key={project.key}>
        <button
          type="button" className="skill-project-head" aria-expanded={isOpen} title={project.path}
          onClick={() => setProjectOpenOverrides((current) => {
            const next = new Map(current);
            const currentOpen = next.get(project.key) ?? projects.length <= 3;
            next.set(project.key, !currentOpen);
            return next;
          })}
        >
          <ChevronRight size={12} aria-hidden="true" /><span>{project.name}</span><em>{project.entries.length}</em>
        </button>
        <Collapsible open={isOpen} animate={projectOpenOverrides.has(project.key)}>
          <ul>{project.entries.map((entry) => skillRow(entry, project.key))}</ul>
        </Collapsible>
      </section>
    );
  });
  const search = (needle: string) => {
    const matches = (...texts: string[]) => texts.some((text) => text.toLowerCase().includes(needle));
    return [
      ...entries.filter((entry) => matches(entry.name, entry.description, ...entry.projects.map(({ name }) => name))).map(ownRow),
      ...teamSkills.filter((item) => matches(item.id, item.description, item.teamName)).map((item) => teamRow(item, item.teamName)),
    ];
  };

  return (
    <SectionList
      label={l("Skills", "Skill 列表")} searchLabel={l("Search Skills", "搜索 Skill")} language={language} action={action} search={search}
      emptyText={loading ? l("Looking for Skills…", "正在查找 Skill…") : l("No Skills yet.", "还没有 Skill。")}
      sections={[
        { id: "used", title: l("Used", "用过的"), count: used.length, unit: l(`${LIBRARY_DAYS} days`, `近 ${LIBRARY_DAYS} 天`), content: <ul>{used.map(ownRow)}</ul> },
        { id: "unused", title: l("Not used", "没用过"), count: unused.length, content: <ul>{unused.map(ownRow)}</ul> },
        { id: "projects", title: l("In projects", "项目自带"), count: entries.filter((entry) => entry.projects.length > 0).length, content: projectList },
        { id: "team", title: l("Team", "团队"), count: teamSkills.length, content: <ul>{teamSkills.map((item) => teamRow(item))}</ul> },
        { id: "cloud", title: l("Cloud only", "只在云端"), count: cloud.length, content: <ul>{cloud.map(ownRow)}</ul> },
      ]}
    />
  );
}
