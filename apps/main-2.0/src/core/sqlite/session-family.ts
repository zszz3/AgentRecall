import type { SessionFamily, SubagentSessionNode, SubagentSessionSummary } from "../storage/types";
import { sessionSourceDescriptor, SESSION_SOURCE_DESCRIPTORS } from "../session-sources";
import type { SessionSource } from "../types";
import type { SqliteDatabase } from "./database";
import { jsonValue, numberValue, SQLITE_SESSION_ACTIVITY_SQL, timeValue } from "./session-records";

const MAX_FAMILY_DEPTH = 12;
const MAX_FAMILY_NODES = 200;

interface SqliteSessionFamilyRow extends Record<string, unknown> {
  session_key: string;
  raw_id: string;
  source: SessionSource;
  environment_id: string;
  environment_label: string | null;
  custom_title: string | null;
  original_title: string;
  first_question: string;
  message_count: number;
  last_activity_at: number | string;
  ai_summary: string | null;
  parent_session_id: string | null;
  origin_turn_index?: number | string | null;
  display_title_override?: string | null;
}

interface ParentCollabSpanRow extends Record<string, unknown> {
  parent_session_key: string;
  turn_id: string;
  started_at: number | string | null;
  attributes: string;
}

interface ParentSubagentToolRow extends Record<string, unknown> {
  parent_session_key: string;
  turn_id: string;
  started_at: number | string | null;
  name: string;
  attributes: string | null;
  input: string | null;
  output: string | null;
}

interface ChildTurnPreviewRow extends Record<string, unknown> {
  session_key: string;
  user_text: string | null;
  assistant_text: string | null;
  subagent_execution_start: number | string | null;
  turn_index: number | string;
}

interface VisibleParentTurnRow extends Record<string, unknown> {
  id: string;
  session_key: string;
  turn_index: number | string;
  started_at: number | string | null;
  visible_turn_index: number | string;
}

interface MatchedSpawnEvent {
  parentSessionKey: string;
  turnId: string;
  spawnedAt: number | null;
  spawnTitle: string | null;
}

interface SpawnResolution {
  originBySessionKey: Map<string, number>;
  titleBySessionKey: Map<string, string>;
}

const EMPTY_FAMILY: SessionFamily = {
  parent: null,
  children: [],
  truncated: false,
};

export async function findSqliteSessionFamily(
  database: SqliteDatabase,
  sessionKey: string,
): Promise<SessionFamily> {
  const target = database.get<Pick<
    SqliteSessionFamilyRow,
    "session_key" | "raw_id" | "source" | "environment_id" | "parent_session_id"
  > & { forked_from_id: string | null }>(
    `
      select session_key, raw_id, source, environment_id, parent_session_id, forked_from_id
      from local_sessions sessions
      where session_key = ?
    `,
    sessionKey,
  );
  if (!target) return EMPTY_FAMILY;

  // Use materialized scope + cross join so SQLite probes sessions by primary key
  // instead of scanning every visible row in the catalog.
  const rows = database.all<SqliteSessionFamilyRow>(
    `
      with recursive family_descendants as (
        select session_key, raw_id, parent_session_id
        from local_sessions
        where session_key = ?
        union
        select child.session_key, child.raw_id, child.parent_session_id
        from family_descendants ancestor
        cross join local_sessions child
        where child.environment_id = ?
          and child.source = ?
          and child.parent_session_id = ancestor.raw_id
          and child.hidden = 0
      ), family_parent as (
        select parent.session_key
        from local_sessions target
        cross join local_sessions parent
        where target.session_key = ?
          and target.parent_session_id is not null
          and parent.environment_id = target.environment_id
          and parent.raw_id = target.parent_session_id
          and parent.source = target.source
      ), family_scope as materialized (
        select session_key from family_descendants
        union
        select session_key from family_parent
      )
      select
        sessions.session_key,
        sessions.raw_id,
        sessions.source,
        sessions.environment_id,
        environments.label as environment_label,
        sessions.custom_title,
        sessions.original_title,
        sessions.first_question,
        sessions.message_count,
        sessions.ai_summary,
        sessions.parent_session_id,
        ${SQLITE_SESSION_ACTIVITY_SQL} as last_activity_at
      from family_scope scope
      cross join local_sessions sessions
      left join environments on environments.id = sessions.environment_id
      where sessions.session_key = scope.session_key
        and sessions.hidden = 0
    `,
    target.session_key,
    target.environment_id,
    target.source,
    target.session_key,
  );

  rows.sort(compareRows);
  const rowsByRawId = new Map<string, SqliteSessionFamilyRow>();
  const childrenByParentId = new Map<string, SqliteSessionFamilyRow[]>();
  for (const row of rows) {
    if (!rowsByRawId.has(row.raw_id)) rowsByRawId.set(row.raw_id, row);
    if (!row.parent_session_id) continue;
    const children = childrenByParentId.get(row.parent_session_id) ?? [];
    children.push(row);
    childrenByParentId.set(row.parent_session_id, children);
  }

  const { originBySessionKey, titleBySessionKey } = resolveSpawnOrigins(database, rows, rowsByRawId);
  for (const row of rows) {
    row.origin_turn_index = originBySessionKey.get(row.session_key) ?? null;
  }
  applyResolvedChildTitles(database, rows, rowsByRawId, titleBySessionKey);

  let truncated = false;
  let nodeCount = 0;
  const buildChildren = (
    parentRawId: string,
    depth: number,
    path: ReadonlySet<string>,
  ): SubagentSessionNode[] => {
    const candidates = childrenByParentId.get(parentRawId) ?? [];
    if (depth >= MAX_FAMILY_DEPTH) {
      if (candidates.length > 0) truncated = true;
      return [];
    }
    const children: SubagentSessionNode[] = [];
    for (const candidate of candidates) {
      if (path.has(candidate.raw_id)) {
        truncated = true;
        continue;
      }
      if (nodeCount >= MAX_FAMILY_NODES) {
        truncated = true;
        break;
      }
      nodeCount += 1;
      const nextPath = new Set(path);
      nextPath.add(candidate.raw_id);
      children.push({
        ...summaryFrom(candidate),
        children: buildChildren(candidate.raw_id, depth + 1, nextPath),
      });
    }
    return children;
  };

  const parentRow = target.parent_session_id
    ? rowsByRawId.get(target.parent_session_id) ?? null
    : null;
  const forkOrigin = target.forked_from_id && target.forked_from_id !== target.raw_id
    ? findForkOrigin(database, target.source, target.environment_id, target.forked_from_id)
    : undefined;
  return {
    parent: parentRow ? summaryFrom(parentRow, false) : null,
    parentOriginTurnIndex: nullableTurnIndex(
      rows.find((row) => row.session_key === target.session_key)?.origin_turn_index,
    ),
    ...(forkOrigin ? { forkOrigin } : {}),
    children: buildChildren(target.raw_id, 0, new Set([target.raw_id])),
    truncated,
  };
}

function resolveSpawnOrigins(
  database: SqliteDatabase,
  rows: readonly SqliteSessionFamilyRow[],
  rowsByRawId: ReadonlyMap<string, SqliteSessionFamilyRow>,
): SpawnResolution {
  const childrenByParentKey = new Map<string, SqliteSessionFamilyRow[]>();
  for (const row of rows) {
    if (!row.parent_session_id) continue;
    const parentRow = rowsByRawId.get(row.parent_session_id);
    if (!parentRow) continue;
    const list = childrenByParentKey.get(parentRow.session_key) ?? [];
    list.push(row);
    childrenByParentKey.set(parentRow.session_key, list);
  }
  const parentKeys = [...childrenByParentKey.keys()];
  if (parentKeys.length === 0) {
    return { originBySessionKey: new Map(), titleBySessionKey: new Map() };
  }

  const parentPlaceholders = parentKeys.map(() => "?").join(", ");
  const collabSpans = database.all<ParentCollabSpanRow>(
    `
      select
        turns.session_key as parent_session_key,
        spans.turn_id,
        spans.started_at,
        spans.attributes
      from session_turns turns
      join trace_spans spans on spans.turn_id = turns.id
      where turns.session_key in (${parentPlaceholders})
        and spans.kind = 'event'
        and json_extract(spans.attributes, '$.collaboration') is not null
      order by turns.session_key, turns.turn_index, spans.span_index
    `,
    ...parentKeys,
  );
  const subagentToolSpans = database.all<ParentSubagentToolRow>(
    `
      select
        turns.session_key as parent_session_key,
        spans.turn_id,
        spans.started_at,
        spans.name,
        spans.attributes,
        spans.input,
        spans.output
      from session_turns turns
      join trace_spans spans on spans.turn_id = turns.id
      where turns.session_key in (${parentPlaceholders})
        and spans.kind = 'tool'
        and spans.name like 'invoke_subagent%'
      order by turns.session_key, turns.turn_index, spans.span_index
    `,
    ...parentKeys,
  );
  if (collabSpans.length === 0 && subagentToolSpans.length === 0) {
    return { originBySessionKey: new Map(), titleBySessionKey: new Map() };
  }

  const spawnByChildKey = new Map<string, MatchedSpawnEvent>();
  const matchedParentKeys = new Set<string>();
  const titleBySessionKey = new Map<string, string>();
  for (const span of collabSpans) {
    const children = childrenByParentKey.get(span.parent_session_key);
    if (!children) continue;
    const attributes = jsonValue(span.attributes);
    const spawnedIds = extractSpawnedThreadIds(attributes);
    if (spawnedIds.size === 0) continue;
    const spawnTitle = extractCollabSpawnTitle(attributes);
    const spawnedAt = span.started_at === null || span.started_at === undefined
      ? null
      : timeValue(span.started_at);
    for (const child of children) {
      if (spawnByChildKey.has(child.session_key) || !spawnedIds.has(child.raw_id)) continue;
      spawnByChildKey.set(child.session_key, {
        parentSessionKey: span.parent_session_key,
        turnId: span.turn_id,
        spawnedAt,
        spawnTitle,
      });
      if (spawnTitle) titleBySessionKey.set(child.session_key, spawnTitle);
      matchedParentKeys.add(span.parent_session_key);
    }
  }
  for (const span of subagentToolSpans) {
    const children = childrenByParentKey.get(span.parent_session_key);
    if (!children || !span.output) continue;
    const spawnTitle = extractInvokeSubagentTitle(span);
    const spawnedAt = span.started_at === null || span.started_at === undefined
      ? null
      : timeValue(span.started_at);
    for (const child of children) {
      if (spawnByChildKey.has(child.session_key) || !span.output.includes(child.raw_id)) continue;
      spawnByChildKey.set(child.session_key, {
        parentSessionKey: span.parent_session_key,
        turnId: span.turn_id,
        spawnedAt,
        spawnTitle,
      });
      if (spawnTitle) titleBySessionKey.set(child.session_key, spawnTitle);
      matchedParentKeys.add(span.parent_session_key);
    }
  }
  if (spawnByChildKey.size === 0) {
    return { originBySessionKey: new Map(), titleBySessionKey };
  }

  const matchedParents = [...matchedParentKeys];
  const matchedPlaceholders = matchedParents.map(() => "?").join(", ");
  const visibleTurns = database.all<VisibleParentTurnRow>(
    `
      select
        turns.id,
        turns.session_key,
        turns.turn_index,
        turns.started_at,
        row_number() over (
          partition by turns.session_key
          order by turns.turn_index
        ) - 1 as visible_turn_index
      from session_turns turns
      where turns.session_key in (${matchedPlaceholders})
        and (
          turns.synthetic = 0
          or exists (
            select 1
            from trace_spans trigger_spans
            where trigger_spans.turn_id = turns.id
              and trigger_spans.kind = 'event'
              and json_extract(trigger_spans.attributes, '$.collaboration') is not null
              and json_extract(trigger_spans.attributes, '$.eventType') = 'codex.collaboration.message'
              and json_extract(trigger_spans.attributes, '$.collaboration.triggerTurn') in (1, 'true')
          )
        )
    `,
    ...matchedParents,
  );

  const visibleTurnById = new Map<string, number>();
  const visibleTurnsByParent = new Map<string, Array<{
    turnIndex: number;
    startedAt: number | null;
    visibleTurnIndex: number;
  }>>();
  for (const turn of visibleTurns) {
    const visibleTurnIndex = numberValue(turn.visible_turn_index);
    visibleTurnById.set(turn.id, visibleTurnIndex);
    const list = visibleTurnsByParent.get(turn.session_key) ?? [];
    list.push({
      turnIndex: numberValue(turn.turn_index),
      startedAt: turn.started_at === null || turn.started_at === undefined ? null : timeValue(turn.started_at),
      visibleTurnIndex,
    });
    visibleTurnsByParent.set(turn.session_key, list);
  }

  const origins = new Map<string, number>();
  for (const [childKey, spawn] of spawnByChildKey) {
    const exact = visibleTurnById.get(spawn.turnId);
    if (exact !== undefined) {
      origins.set(childKey, exact);
      continue;
    }
    if (spawn.spawnedAt === null) continue;
    const candidates = visibleTurnsByParent.get(spawn.parentSessionKey) ?? [];
    let best: { startedAt: number; turnIndex: number; visibleTurnIndex: number } | null = null;
    for (const candidate of candidates) {
      if (candidate.startedAt === null || candidate.startedAt > spawn.spawnedAt) continue;
      if (
        !best
        || candidate.startedAt > best.startedAt
        || (candidate.startedAt === best.startedAt && candidate.turnIndex > best.turnIndex)
      ) {
        best = {
          startedAt: candidate.startedAt,
          turnIndex: candidate.turnIndex,
          visibleTurnIndex: candidate.visibleTurnIndex,
        };
      }
    }
    if (best) origins.set(childKey, best.visibleTurnIndex);
  }
  return { originBySessionKey: origins, titleBySessionKey };
}

function cleanSnippetTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
  if (!line) return null;
  const chars = Array.from(line);
  return chars.length <= 96 ? line : `${chars.slice(0, 96).join("")}…`;
}

function extractCollabSpawnTitle(attributes: Record<string, unknown>): string | null {
  const collab = attributes.collaboration;
  if (!collab || typeof collab !== "object" || Array.isArray(collab)) return null;
  const record = collab as Record<string, unknown>;
  return cleanSnippetTitle(record.agentRole)
    ?? cleanSnippetTitle(record.role)
    ?? cleanSnippetTitle(record.agentNickname)
    ?? cleanSnippetTitle(record.prompt);
}

function extractInvokeSubagentTitle(span: ParentSubagentToolRow): string | null {
  if (span.input) {
    try {
      const parsed = JSON.parse(span.input) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const outer = parsed as Record<string, unknown>;
        let record = outer;
        // derive-turns wraps tool input strings as {"text":"{...}"} when persisting spans.
        if (typeof outer.text === "string") {
          try {
            const inner = JSON.parse(outer.text) as unknown;
            if (inner && typeof inner === "object" && !Array.isArray(inner)) {
              record = inner as Record<string, unknown>;
            }
          } catch {
            // Non-JSON text payload falls through to attributes/name title extraction.
          }
        }
        const candidate = cleanSnippetTitle(record.Role)
          ?? cleanSnippetTitle(record.Description)
          ?? cleanSnippetTitle(record.Prompt);
        if (candidate) return candidate;
      }
    } catch {
      // Malformed or truncated span input falls back to attributes/name title extraction.
    }
  }
  const attrTitle = span.attributes ? jsonValue(span.attributes).title : null;
  for (const label of [attrTitle, span.name]) {
    if (typeof label !== "string") continue;
    const separator = label.indexOf("·");
    if (separator >= 0) {
      const cleaned = cleanSnippetTitle(label.slice(separator + 1));
      if (cleaned) return cleaned;
    }
    const cleaned = cleanSnippetTitle(label);
    if (cleaned && cleaned !== span.name) return cleaned;
  }
  return null;
}

function applyResolvedChildTitles(
  database: SqliteDatabase,
  rows: SqliteSessionFamilyRow[],
  rowsByRawId: ReadonlyMap<string, SqliteSessionFamilyRow>,
  titleBySessionKey: ReadonlyMap<string, string>,
): void {
  const unresolved: SqliteSessionFamilyRow[] = [];
  for (const row of rows) {
    if (!row.parent_session_id || row.custom_title) continue;
    const parentRow = rowsByRawId.get(row.parent_session_id);
    const parentHeadline = parentRow ? (parentRow.original_title || parentRow.first_question || "") : "";
    const rawTitle = row.original_title?.trim() ?? "";
    const needsBetterTitle = !rawTitle
      || rawTitle === row.raw_id
      || Boolean(parentHeadline && rawTitle === parentHeadline.trim());
    if (!needsBetterTitle) continue;
    const spawnTitle = titleBySessionKey.get(row.session_key);
    if (spawnTitle) {
      row.display_title_override = spawnTitle;
    } else {
      unresolved.push(row);
    }
  }
  if (unresolved.length === 0) return;
  const placeholders = unresolved.map(() => "?").join(", ");
  const previews = database.all<ChildTurnPreviewRow>(
    `
      select session_key, user_text, assistant_text, subagent_execution_start, turn_index
      from session_turns
      where session_key in (${placeholders})
      order by session_key, coalesce(subagent_execution_start, 0) desc, turn_index asc
    `,
    ...unresolved.map((row) => row.session_key),
  );
  const previewByKey = new Map<string, string>();
  for (const preview of previews) {
    if (previewByKey.has(preview.session_key)) continue;
    const candidate = cleanSnippetTitle(preview.user_text) ?? cleanSnippetTitle(preview.assistant_text);
    if (candidate) previewByKey.set(preview.session_key, candidate);
  }
  for (const row of unresolved) {
    const parentRow = row.parent_session_id ? rowsByRawId.get(row.parent_session_id) : undefined;
    const parentHeadline = parentRow ? (parentRow.original_title || parentRow.first_question || "").trim() : "";
    const candidate = previewByKey.get(row.session_key);
    if (candidate && candidate !== parentHeadline) {
      row.display_title_override = candidate;
    }
  }
}

function extractSpawnedThreadIds(attributes: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const collaboration = attributes.collaboration;
  if (!collaboration || typeof collaboration !== "object" || Array.isArray(collaboration)) {
    return ids;
  }
  const collab = collaboration as Record<string, unknown>;
  if (
    attributes.eventType === "codex.collaboration.activity"
    && collab.kind === "started"
    && typeof collab.agentThreadId === "string"
  ) {
    ids.add(collab.agentThreadId);
  }
  const codex = attributes.codex;
  const rawType = codex && typeof codex === "object" && !Array.isArray(codex)
    ? (codex as Record<string, unknown>).rawType
    : undefined;
  const isSpawnTool = collab.tool === "spawn_agent"
    || (typeof rawType === "string" && rawType.toLowerCase().startsWith("collab_spawn"));
  if (isSpawnTool) {
    if (typeof collab.newThreadId === "string") ids.add(collab.newThreadId);
    if (typeof collab.receiverThreadId === "string") ids.add(collab.receiverThreadId);
    if (Array.isArray(collab.receiverThreadIds)) {
      for (const receiver of collab.receiverThreadIds) {
        if (typeof receiver === "string") ids.add(receiver);
      }
    }
  }
  return ids;
}

function findForkOrigin(
  database: SqliteDatabase, source: SessionSource, environmentId: string, rawId: string,
): SessionFamily["forkOrigin"] {
  const descriptor = sessionSourceDescriptor(source);
  if (descriptor.format !== "codex") return undefined;
  const sources = SESSION_SOURCE_DESCRIPTORS
    .filter((candidate) => candidate.family === descriptor.family)
    .map((candidate) => candidate.id);
  const origin = database.get<{ session_key: string; title: string }>(
    `select session_key,
        coalesce(nullif(custom_title, ''), nullif(original_title, ''), nullif(first_question, ''), raw_id) as title
      from local_sessions
      where environment_id = ? and raw_id = ? and hidden = 0
        and source in (${sources.map(() => "?").join(", ")})
      order by (source = ?) desc, session_key
      limit 1`,
    environmentId, rawId, ...sources, source,
  );
  return { rawId, sessionKey: origin?.session_key ?? null, title: origin?.title ?? null };
}

function summaryFrom(row: SqliteSessionFamilyRow, includeOrigin = true): SubagentSessionSummary {
  return {
    sessionKey: row.session_key,
    rawId: row.raw_id,
    title: row.custom_title || row.display_title_override || row.original_title || row.first_question || "Untitled Session",
    source: row.source,
    environmentId: row.environment_id,
    environmentLabel: row.environment_label || (row.environment_id === "local" ? "Local" : row.environment_id),
    messageCount: Number(row.message_count),
    lastActivityAt: Math.max(0, timeValue(row.last_activity_at)),
    aiSummary: row.ai_summary?.trim() || null,
    originTurnIndex: includeOrigin ? nullableTurnIndex(row.origin_turn_index) : null,
  };
}

function nullableTurnIndex(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function compareRows(left: SqliteSessionFamilyRow, right: SqliteSessionFamilyRow): number {
  return timeValue(left.last_activity_at) - timeValue(right.last_activity_at)
    || sessionTitle(left).localeCompare(sessionTitle(right))
    || left.session_key.localeCompare(right.session_key);
}

function sessionTitle(row: SqliteSessionFamilyRow): string {
  return (row.custom_title || row.display_title_override || row.original_title || row.first_question || "Untitled Session").toLocaleLowerCase();
}
