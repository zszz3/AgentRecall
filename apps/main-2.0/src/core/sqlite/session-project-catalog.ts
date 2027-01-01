import type { SQLInputValue } from "node:sqlite";

import type {
  ProjectQueryOptions,
  ProjectSummary,
  ProjectTagEntry,
  SessionSource,
  TagListOptions,
} from "../types";
import { codexTaskWorkspaceDate } from "../project-identity";
import type { SqliteQueryable } from "./database";
import type { SqliteSessionDatabase } from "./session-deletion";
import {
  normalizedProjectPathSql,
  normalizeProjectPath,
  numberValue,
  projectPathMatchVariants,
  SQLITE_AGENTRECALL_CREATED_SESSION_SQL,
  SQLITE_SESSION_ACTIVITY_SQL,
  sqliteAutomaticTaskSql,
  sqliteSessionOriginPredicate,
  timeValue,
} from "./session-records";

function projectParts(projectPath: string): string[] {
  return projectPath.split(/[\\/]+/u).filter(Boolean);
}

function projectBasename(projectPath: string): string {
  return projectParts(projectPath).at(-1) || projectPath;
}

function projectParentLabel(projectPath: string): string {
  const parts = projectParts(projectPath);
  return parts.length >= 2 ? `${parts.at(-2)}/${parts.at(-1)}` : projectBasename(projectPath);
}

type ProjectSummaryDraft = ProjectSummary & {
  taskWorkspaceDate: string | null;
  rootStartedAt: number;
  taskBasenameApplied: boolean;
};

function rootProjectTitle(row: {
  root_custom_title: string | null;
  root_original_title: string | null;
  root_first_question: string | null;
}): string | null {
  const customTitle = row.root_custom_title?.trim();
  if (customTitle) return customTitle;
  const originalTitle = row.root_original_title?.trim();
  if (originalTitle && originalTitle !== "Untitled Session") return originalTitle;
  return row.root_first_question?.trim() || null;
}

function appendLabelSuffix(current: string | null, next: string | null): string | null {
  if (!next) return current;
  return current ? `${current} · ${next}` : next;
}

function formatMonthDayTime(timestamp: number | null): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatClock(timestamp: number): string | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function compareProjectText(left: string, right: string): number {
  const localized = left.localeCompare(right);
  if (localized !== 0 || left === right) return localized;
  return left < right ? -1 : 1;
}

function visibleTaskLabelVariants(summary: ProjectSummaryDraft): string[] {
  const suffix = summary.labelSuffix ? ` · ${summary.labelSuffix}` : "";
  const bases = summary.labelKind === "codex-task-untitled"
    ? ["Untitled session", "未命名会话"]
    : [summary.label];
  return bases.map((base) => `${base}${suffix}`);
}

function compareTaskIdentity(
  left: ProjectSummaryDraft,
  right: ProjectSummaryDraft,
): number {
  return compareProjectText(left.environmentId, right.environmentId)
    || compareProjectText(left.path, right.path);
}

function visibleTaskCollisionGroups(
  summaries: ProjectSummaryDraft[],
): ProjectSummaryDraft[][] {
  const parents = new Map<ProjectSummaryDraft, ProjectSummaryDraft>();
  const collided = new Set<ProjectSummaryDraft>();
  const owners = new Map<string, ProjectSummaryDraft>();
  const findRoot = (summary: ProjectSummaryDraft): ProjectSummaryDraft => {
    const parent = parents.get(summary) ?? summary;
    if (parent === summary) return summary;
    const root = findRoot(parent);
    parents.set(summary, root);
    return root;
  };
  const union = (left: ProjectSummaryDraft, right: ProjectSummaryDraft): void => {
    const leftRoot = findRoot(left);
    const rightRoot = findRoot(right);
    if (leftRoot !== rightRoot) parents.set(rightRoot, leftRoot);
  };

  for (const summary of summaries) {
    if (!summary.labelKind.startsWith("codex-task")) continue;
    parents.set(summary, summary);
    for (const visibleLabel of visibleTaskLabelVariants(summary)) {
      const key = `${summary.environmentId}\0${visibleLabel}`;
      const owner = owners.get(key);
      if (owner) {
        union(owner, summary);
        collided.add(owner);
        collided.add(summary);
      } else {
        owners.set(key, summary);
      }
    }
  }

  const groupsByRoot = new Map<ProjectSummaryDraft, ProjectSummaryDraft[]>();
  for (const summary of collided) {
    const root = findRoot(summary);
    const group = groupsByRoot.get(root) ?? [];
    group.push(summary);
    groupsByRoot.set(root, group);
  }
  const groups = [...groupsByRoot.values()];
  for (const group of groups) group.sort(compareTaskIdentity);
  return groups.sort((left, right) => compareTaskIdentity(left[0], right[0]));
}

function stableTaskIdentityDiscriminator(summary: ProjectSummaryDraft): string {
  const identity = `${summary.environmentId}\0${summary.path}`;
  let encoded = "";
  for (let index = 0; index < identity.length; index += 1) {
    encoded += identity.charCodeAt(index).toString(16).padStart(4, "0");
  }
  return `id:${encoded}`;
}

function disambiguateTaskLabels(
  summaries: ProjectSummaryDraft[],
): ProjectSummaryDraft[] {
  const titleGroups = new Map<string, ProjectSummaryDraft[]>();
  for (const summary of summaries) {
    if (summary.labelKind !== "codex-task-title") continue;
    const key = `${summary.environmentId}\0${summary.label.trim().toLocaleLowerCase()}`;
    const group = titleGroups.get(key) ?? [];
    group.push(summary);
    titleGroups.set(key, group);
  }

  const resolved = summaries.map((summary) => ({ ...summary }));
  const byIdentity = new Map(
    resolved.map((summary) => [`${summary.environmentId}\0${summary.path}`, summary]),
  );
  for (const group of titleGroups.values()) {
    if (group.length < 2) continue;
    const dateCounts = new Map<string, number>();
    for (const summary of group) {
      const date = summary.taskWorkspaceDate || "";
      dateCounts.set(date, (dateCounts.get(date) ?? 0) + 1);
    }
    for (const summary of group) {
      const target = byIdentity.get(`${summary.environmentId}\0${summary.path}`)!;
      const date = summary.taskWorkspaceDate;
      const clock = formatClock(summary.rootStartedAt);
      const suffix = date
        ? (dateCounts.get(date) ?? 0) > 1 && clock
          ? `${date.slice(5)} ${clock}`
          : date.slice(5)
        : projectBasename(summary.path);
      target.labelSuffix = appendLabelSuffix(target.labelSuffix, suffix);
    }
  }

  for (const group of visibleTaskCollisionGroups(resolved)) {
    for (const summary of group) {
      if (summary.taskBasenameApplied) continue;
      summary.labelSuffix = appendLabelSuffix(
        summary.labelSuffix,
        projectBasename(summary.path),
      );
      summary.taskBasenameApplied = true;
    }
  }

  for (const group of visibleTaskCollisionGroups(resolved)) {
    const partsBySummary = group.map((summary) => projectParts(summary.path));
    const maxParentDepth = Math.max(...partsBySummary.map((parts) => parts.length - 1));
    let uniqueFragments: string[] | null = null;
    for (let depth = 1; depth <= maxParentDepth; depth += 1) {
      const fragments = partsBySummary.map((parts) => parts.at(-1 - depth) || "");
      if (fragments.every(Boolean) && new Set(fragments).size === group.length) {
        uniqueFragments = fragments;
        break;
      }
    }
    group.forEach((summary, index) => {
      summary.labelSuffix = appendLabelSuffix(
        summary.labelSuffix,
        uniqueFragments?.[index] || summary.path,
      );
    });
  }

  for (const group of visibleTaskCollisionGroups(resolved)) {
    for (const summary of group) {
      summary.labelSuffix = appendLabelSuffix(
        summary.labelSuffix,
        stableTaskIdentityDiscriminator(summary),
      );
    }
  }
  return resolved;
}

function publicProjectSummary(draft: ProjectSummaryDraft): ProjectSummary {
  return {
    path: draft.path,
    label: draft.label,
    labelKind: draft.labelKind,
    labelSuffix: draft.labelSuffix,
    sessionCount: draft.sessionCount,
    ...(draft.automaticSessionCount && draft.automaticSessionCount > 0
      ? { automaticSessionCount: draft.automaticSessionCount }
      : {}),
    environmentId: draft.environmentId,
    environmentLabel: draft.environmentLabel,
    createdAt: draft.createdAt,
    lastActivityAt: draft.lastActivityAt,
  };
}

export async function listTags(
  database: SqliteSessionDatabase,
  options: TagListOptions = {},
): Promise<string[]> {
  const values: SQLInputValue[] = [];
  const conditions: string[] = ["sessions.hidden = 0"];
  if (options.environmentId && options.environmentId !== "all") {
    values.push(options.environmentId);
    conditions.push("sessions.environment_id = ?");
  }
  if (options.projectPath) {
    const variants = projectPathMatchVariants(options.projectPath);
    if (variants.length === 1) {
      values.push(variants[0]);
      conditions.push("sessions.project_path = ?");
    } else {
      values.push(JSON.stringify(variants));
      conditions.push("sessions.project_path in (select value from json_each(?))");
    }
  }
  if (options.projectEnvironmentId) {
    values.push(options.projectEnvironmentId);
    conditions.push("sessions.environment_id = ?");
  }
  if (options.excludeSubagents) conditions.push("sessions.is_subagent = 0");
  const rows = database.all<{ name: string }>(
    `
      select name
      from (
        select distinct tags.name
        from tags
        join session_tags on session_tags.tag_id = tags.id
        join local_sessions sessions on sessions.session_key = session_tags.session_key
        ${conditions.length > 0 ? `where ${conditions.join(" and ")}` : ""}
      ) distinct_tags
      order by lower(name), name
    `,
    ...values,
  );
  return rows.map((row) => row.name);
}

export async function listTagsByProject(
  database: SqliteSessionDatabase,
  options: { excludeSubagents?: boolean } = {},
): Promise<ProjectTagEntry[]> {
  const normalizedPathSql = normalizedProjectPathSql("sessions.project_path");
  const rows = database.all<{
    environment_id: string;
    project_path: string;
    tag_name: string;
  }>(
    `
      select
        sessions.environment_id,
        ${normalizedPathSql} as project_path,
        tags.name as tag_name
      from tags
      join session_tags on session_tags.tag_id = tags.id
      join local_sessions sessions on sessions.session_key = session_tags.session_key
      where trim(sessions.project_path) <> ''
        and sessions.hidden = 0
        ${options.excludeSubagents ? "and sessions.is_subagent = 0" : ""}
      order by sessions.environment_id, ${normalizedPathSql}, lower(tags.name)
    `,
  );
  const entries = new Map<string, ProjectTagEntry>();
  for (const row of rows) {
    const projectPath = normalizeProjectPath(row.project_path);
    const key = `${row.environment_id}\0${projectPath}`;
    const entry = entries.get(key) ?? {
      environmentId: row.environment_id,
      projectPath,
      tags: [],
    };
    if (!entry.tags.includes(row.tag_name)) entry.tags.push(row.tag_name);
    entries.set(key, entry);
  }
  return [...entries.values()];
}

export async function listProjects(
  database: SqliteSessionDatabase,
  options: ProjectQueryOptions & { excludeEmptyCodexSessions?: boolean } = {},
): Promise<ProjectSummary[]> {
  const values: SQLInputValue[] = [];
  const conditions = ["trim(sessions.project_path) <> ''", "sessions.hidden = 0"];
  if (options.excludeSubagents) conditions.push("sessions.is_subagent = 0");
  const isOrdinaryOrigin = options.origin === "ordinary";
  const isAllOrigin = options.origin === "all";
  const splitAutomatic = isOrdinaryOrigin || isAllOrigin;
  if (isOrdinaryOrigin) {
    // Keep automatic sessions in the same scan so each project can report its collapsed
    // automation bucket count without changing ordinary session counts or adding extra IPC calls.
    conditions.push(`not (${SQLITE_AGENTRECALL_CREATED_SESSION_SQL})`);
  } else if (!isAllOrigin) {
    const originPredicate = sqliteSessionOriginPredicate(options.origin);
    if (originPredicate) conditions.push(originPredicate);
  }
  if (options.environmentId && options.environmentId !== "all") {
    values.push(options.environmentId);
    conditions.push("sessions.environment_id = ?");
  }
  const normalizedPathSql = normalizedProjectPathSql("sessions.project_path");
  const baseNormalizedPathSql = normalizedProjectPathSql("base_sessions.project_path");
  const autoBucketSql = `(${sqliteAutomaticTaskSql} and not (${SQLITE_AGENTRECALL_CREATED_SESSION_SQL}))`;
  const nonAutoFilterSql = `not ${autoBucketSql}`;
  const rows = database.all<{
    project_path: string;
    environment_id: string;
    environment_label: string;
    session_count: number | string;
    automatic_session_count: number | string;
    created_at: number | string;
    last_activity_at: number | string;
    root_count: number | string;
    root_source: SessionSource | null;
    root_custom_title: string | null;
    root_original_title: string | null;
    root_first_question: string | null;
    root_started_at: number | string | null;
  }>(
    `
      select
        ${normalizedPathSql} as project_path,
        sessions.environment_id,
        environments.label as environment_label,
        ${splitAutomatic ? `sum(case when ${nonAutoFilterSql} then 1 else 0 end)` : "count(*)"} as session_count,
        ${splitAutomatic ? `sum(case when ${autoBucketSql} then 1 else 0 end)` : "0"} as automatic_session_count,
        ${splitAutomatic
          ? `case when sum(case when ${nonAutoFilterSql} then 1 else 0 end) > 0
               then max(case when ${nonAutoFilterSql} then sessions.started_at else 0 end)
               else max(sessions.started_at)
             end`
          : "max(sessions.started_at)"} as created_at,
        ${splitAutomatic
          ? `case when sum(case when ${nonAutoFilterSql} then 1 else 0 end) > 0
               then max(case when ${nonAutoFilterSql} then ${SQLITE_SESSION_ACTIVITY_SQL} else 0 end)
               else max(${SQLITE_SESSION_ACTIVITY_SQL})
             end`
          : `max(${SQLITE_SESSION_ACTIVITY_SQL})`} as last_activity_at,
        sum(case when sessions.is_subagent = 0${splitAutomatic ? ` and ${nonAutoFilterSql}` : ""} then 1 else 0 end) as root_count,
        max(case when sessions.is_subagent = 0${splitAutomatic ? ` and ${nonAutoFilterSql}` : ""} then sessions.source end) as root_source,
        max(case when sessions.is_subagent = 0${splitAutomatic ? ` and ${nonAutoFilterSql}` : ""} then sessions.custom_title end) as root_custom_title,
        max(case when sessions.is_subagent = 0${splitAutomatic ? ` and ${nonAutoFilterSql}` : ""} then sessions.original_title end) as root_original_title,
        max(case when sessions.is_subagent = 0${splitAutomatic ? ` and ${nonAutoFilterSql}` : ""} then sessions.first_question end) as root_first_question,
        max(
          case when sessions.is_subagent = 0${splitAutomatic ? ` and ${nonAutoFilterSql}` : ""} and sessions.source = 'codex-app' then (
            select min(events.occurred_at)
            from session_message_events events
            where events.session_key = sessions.session_key
          ) end
        ) as root_started_at
      from (
        select
          base_sessions.session_key,
          row_number() over (
            partition by
              base_sessions.environment_id,
              base_sessions.raw_id,
              ${baseNormalizedPathSql},
              base_sessions.is_subagent,
              base_sessions.parent_session_id,
              case
                when base_sessions.source in ('claude-cli', 'claude-app') then 'claude'
                when base_sessions.source in ('codex-cli', 'codex-app') then 'codex'
                else base_sessions.source
              end
            order by base_sessions.session_key
          ) as source_rank
        from local_sessions base_sessions
        where trim(base_sessions.project_path) <> ''
          and base_sessions.hidden = 0
          ${options.excludeEmptyCodexSessions
            ? "and (base_sessions.message_count > 0 or base_sessions.source not in ('codex-cli', 'codex-app', 'tcodex-cli'))"
            : ""}
      ) ranked
      join local_sessions sessions on sessions.session_key = ranked.session_key
      join environments on environments.id = sessions.environment_id
      where ranked.source_rank = 1 and ${conditions.join(" and ")}
      group by ${normalizedPathSql}, sessions.environment_id, environments.label
      ${splitAutomatic ? "having session_count > 0 or automatic_session_count > 0" : ""}
    `,
    ...values,
  );
  const summaries = rows.map<ProjectSummaryDraft>((row) => {
    const taskDate = numberValue(row.root_count) === 1 && row.root_source === "codex-app"
      ? codexTaskWorkspaceDate(row.project_path)
      : null;
    const rootTitle = rootProjectTitle(row);
    const taskWorkspace = taskDate !== null;
    const automaticSessionCount = numberValue(row.automatic_session_count);
    return {
      path: row.project_path,
      label: taskWorkspace ? (rootTitle || "Untitled session") : projectBasename(row.project_path),
      labelKind: taskWorkspace
        ? rootTitle
          ? "codex-task-title"
          : "codex-task-untitled"
        : "path",
      labelSuffix: null,
      sessionCount: numberValue(row.session_count),
      ...(automaticSessionCount > 0 ? { automaticSessionCount } : {}),
      environmentId: row.environment_id,
      environmentLabel: row.environment_label,
      createdAt: timeValue(row.created_at),
      lastActivityAt: timeValue(row.last_activity_at),
      taskWorkspaceDate: taskDate,
      rootStartedAt: row.root_started_at ? timeValue(row.root_started_at) : 0,
      taskBasenameApplied: false,
    };
  });
  const basenameCounts = new Map<string, number>();
  const environmentsByPath = new Map<string, Set<string>>();
  for (const summary of summaries) {
    if (summary.labelKind === "path") {
      const basename = projectBasename(summary.path);
      basenameCounts.set(basename, (basenameCounts.get(basename) ?? 0) + 1);
    }
    const environments = environmentsByPath.get(summary.path) ?? new Set<string>();
    environments.add(summary.environmentId);
    environmentsByPath.set(summary.path, environments);
  }
  return disambiguateTaskLabels(summaries
    .map((summary) => {
      const repeatedAcrossEnvironments =
        (environmentsByPath.get(summary.path)?.size ?? 0) > 1;
      return {
        ...summary,
        label:
          summary.labelKind === "path"
            && !repeatedAcrossEnvironments
            && (basenameCounts.get(projectBasename(summary.path)) ?? 0) > 1
            ? projectParentLabel(summary.path)
            : summary.label,
        labelSuffix: repeatedAcrossEnvironments
          ? appendLabelSuffix(summary.labelSuffix, summary.environmentLabel)
          : summary.labelSuffix,
      };
    })
    .map((summary) => {
      if (summary.labelKind !== "codex-task-untitled") return summary;
      const startedAtSuffix = formatMonthDayTime(summary.rootStartedAt);
      return {
        ...summary,
        labelSuffix: appendLabelSuffix(
          summary.labelSuffix,
          startedAtSuffix || projectBasename(summary.path),
        ),
        taskBasenameApplied: summary.taskBasenameApplied || !startedAtSuffix,
      };
    }))
    .map(publicProjectSummary)
    .sort(
      (left, right) =>
        (left.environmentId === "local" ? 0 : 1) - (right.environmentId === "local" ? 0 : 1)
        || right.lastActivityAt - left.lastActivityAt
        || compareProjectText(left.label, right.label)
        || compareProjectText(left.labelSuffix ?? "", right.labelSuffix ?? "")
        || compareProjectText(left.path, right.path)
        || compareProjectText(left.environmentId, right.environmentId),
    );
}

export function addTagWithTx(tx: SqliteQueryable, sessionKey: string, tagName: string): void {
  tx.run("insert or ignore into tags (name) values (?)", tagName);
  tx.run(
    `
      insert or ignore into session_tags (session_key, tag_id)
      select ?, id from tags where name = ?
    `,
    sessionKey,
    tagName,
  );
}
