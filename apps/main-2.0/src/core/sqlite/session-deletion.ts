import type { SessionSource } from "../types";
import type { SessionBulkDeleteTarget } from "../session-bulk-delete";
import { SESSION_SOURCE_DESCRIPTORS, sessionSourceDescriptor } from "../session-sources";
import type { SqliteDatabase, SqliteQueryable } from "./database";
import { SQLITE_SESSION_ACTIVITY_SQL, timeValue } from "./session-records";

export type SqliteSessionDatabase = Pick<SqliteDatabase, "all" | "get" | "run" | "transaction">;

interface SessionDeletionRelationRow extends Record<string, unknown> {
  session_key: string;
  raw_id: string;
  source: SessionSource;
  environment_id: string;
  is_subagent: number | boolean;
  parent_session_id: string | null;
}

interface SessionDeletionPair {
  cascadeRootSessionKey: string;
  sessionKey: string;
  orphanedParentSessionId: string | null;
  ancestorRawIds: string[];
}

function sessionDeletionScope(row: Pick<SessionDeletionRelationRow, "source" | "environment_id">): string {
  return `${sessionSourceDescriptor(row.source).family}\0${row.environment_id}`;
}

function sessionDeletionFamilySources(source: SessionSource): SessionSource[] {
  const family = sessionSourceDescriptor(source).family;
  return SESSION_SOURCE_DESCRIPTORS
    .filter((descriptor) => descriptor.family === family)
    .map((descriptor) => descriptor.id);
}

function collectSessionDeletionPairs(
  rows: readonly SessionDeletionRelationRow[],
  requestedSessionKeys: readonly string[],
  includeOrphanedSubagents: boolean,
): SessionDeletionPair[] {
  const rowsBySessionKey = new Map(rows.map((row) => [row.session_key, row]));
  const rawIdsByScope = new Map<string, Set<string>>();
  const rowsByScopeAndRawId = new Map<string, Map<string, SessionDeletionRelationRow>>();
  const childrenByScopeAndParent = new Map<string, Map<string, SessionDeletionRelationRow[]>>();
  for (const row of rows) {
    const scope = sessionDeletionScope(row);
    const rawIds = rawIdsByScope.get(scope) ?? new Set<string>();
    rawIds.add(row.raw_id);
    rawIdsByScope.set(scope, rawIds);
    const rowsByRawId = rowsByScopeAndRawId.get(scope) ?? new Map<string, SessionDeletionRelationRow>();
    if (!rowsByRawId.has(row.raw_id)) rowsByRawId.set(row.raw_id, row);
    rowsByScopeAndRawId.set(scope, rowsByRawId);
    if (!row.parent_session_id) continue;
    const childrenByParent = childrenByScopeAndParent.get(scope) ?? new Map<string, SessionDeletionRelationRow[]>();
    const children = childrenByParent.get(row.parent_session_id) ?? [];
    children.push(row);
    childrenByParent.set(row.parent_session_id, children);
    childrenByScopeAndParent.set(scope, childrenByParent);
  }

  const orphanGroups = new Map<string, {
    parentSessionId: string;
    rows: SessionDeletionRelationRow[];
  }>();
  const orphanGroupBySessionKey = new Map<string, {
    parentSessionId: string;
    rows: SessionDeletionRelationRow[];
  }>();
  if (includeOrphanedSubagents) {
    const orphanRows = rows
      .filter((row) => Boolean(row.is_subagent) && Boolean(row.parent_session_id))
      .filter((row) => !rawIdsByScope.get(sessionDeletionScope(row))?.has(row.parent_session_id!))
      .sort((left, right) => left.session_key.localeCompare(right.session_key));
    for (const row of orphanRows) {
      const parentSessionId = row.parent_session_id!;
      const groupKey = `${sessionDeletionScope(row)}\0${parentSessionId}`;
      const group = orphanGroups.get(groupKey) ?? { parentSessionId, rows: [] };
      group.rows.push(row);
      orphanGroups.set(groupKey, group);
      orphanGroupBySessionKey.set(row.session_key, group);
    }
  }

  const roots: Array<{
    root: SessionDeletionRelationRow;
    seeds: SessionDeletionRelationRow[];
    orphanedParentSessionId: string | null;
  }> = [];
  const explicitRootKeys = new Set<string>();
  const explicitOrphanGroups = new Set<{ parentSessionId: string; rows: SessionDeletionRelationRow[] }>();
  for (const sessionKey of requestedSessionKeys) {
    const row = rowsBySessionKey.get(sessionKey);
    if (!row || explicitRootKeys.has(row.session_key)) continue;
    explicitRootKeys.add(row.session_key);
    const orphanGroup = orphanGroupBySessionKey.get(row.session_key);
    if (orphanGroup) {
      roots.push({
        root: row,
        seeds: [row, ...orphanGroup.rows.filter((candidate) => candidate.session_key !== row.session_key)],
        orphanedParentSessionId: orphanGroup.parentSessionId,
      });
      explicitOrphanGroups.add(orphanGroup);
    } else {
      roots.push({ root: row, seeds: [row], orphanedParentSessionId: null });
    }
  }
  if (includeOrphanedSubagents) {
    for (const group of [...orphanGroups.values()].sort((left, right) =>
      left.rows[0].session_key.localeCompare(right.rows[0].session_key))) {
      if (explicitOrphanGroups.has(group)) continue;
      const root = group.rows[0];
      roots.push({ root, seeds: [root, ...group.rows.filter((row) => row !== root)], orphanedParentSessionId: group.parentSessionId });
    }
  }

  const result: SessionDeletionPair[] = [];
  for (const { root, seeds, orphanedParentSessionId } of roots) {
    const ancestorRawIds: string[] = [];
    const visitedAncestorIds = new Set<string>();
    let ancestorRawId = root.parent_session_id;
    while (ancestorRawId && !visitedAncestorIds.has(ancestorRawId)) {
      visitedAncestorIds.add(ancestorRawId);
      ancestorRawIds.push(ancestorRawId);
      ancestorRawId = rowsByScopeAndRawId
        .get(sessionDeletionScope(root))
        ?.get(ancestorRawId)
        ?.parent_session_id ?? null;
    }
    const queue = [...seeds];
    const visited = new Set<string>();
    for (let index = 0; index < queue.length; index += 1) {
      const row = queue[index];
      if (visited.has(row.session_key)) continue;
      visited.add(row.session_key);
      result.push({
        cascadeRootSessionKey: root.session_key,
        sessionKey: row.session_key,
        orphanedParentSessionId,
        ancestorRawIds,
      });
      const children = childrenByScopeAndParent.get(sessionDeletionScope(row))?.get(row.raw_id) ?? [];
      for (const child of children) queue.push(child);
    }
  }
  return result;
}

function readSessionDeletionRelations(
  queryable: Pick<SqliteQueryable, "all">,
  requestedSessionKeys: readonly string[],
  includeOrphanedSubagents: boolean,
): SessionDeletionRelationRow[] {
  if (includeOrphanedSubagents) {
    return queryable.all<SessionDeletionRelationRow>(`
      select session_key, raw_id, source, environment_id, is_subagent, parent_session_id
      from local_sessions
    `);
  }
  if (requestedSessionKeys.length === 0) return [];
  const requestedRows = queryable.all<Pick<SessionDeletionRelationRow, "source" | "environment_id">>(
    `
      select distinct source, environment_id
      from local_sessions
      where session_key in (select value from json_each(?))
    `,
    JSON.stringify(requestedSessionKeys),
  );
  const scopePairs = new Map<string, { source: SessionSource; environmentId: string }>();
  for (const requested of requestedRows) {
    for (const source of sessionDeletionFamilySources(requested.source)) {
      const key = `${source}\0${requested.environment_id}`;
      scopePairs.set(key, { source, environmentId: requested.environment_id });
    }
  }
  if (scopePairs.size === 0) return [];
  const scopes = [...scopePairs.values()].map((scope) => [scope.environmentId, scope.source]);
  return queryable.all<SessionDeletionRelationRow>(
    `
      with requested_scopes as (
        select
          json_extract(value, '$[0]') as environment_id,
          json_extract(value, '$[1]') as source
        from json_each(?)
      )
      select sessions.session_key, sessions.raw_id, sessions.source, sessions.environment_id,
        sessions.is_subagent, sessions.parent_session_id
      from local_sessions sessions
      join requested_scopes
        on requested_scopes.source = sessions.source
        and requested_scopes.environment_id = sessions.environment_id
    `,
    JSON.stringify(scopes),
  );
}

export async function deleteSessionRecord(
  database: SqliteSessionDatabase,
  sessionKey: string,
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const existing = tx.get<{ session_key: string }>(
      "select session_key from local_sessions where session_key = ?",
      sessionKey,
    );
    if (!existing) return false;
    tx.run("delete from sessions where session_key = ? and team_snapshot_key is null", sessionKey);
    tx.run(`
      delete from tags
      where not exists (
        select 1 from session_tags where session_tags.tag_id = tags.id
      )
    `);
    return true;
  });
}

export async function getSessionDeletionTargets(
  database: SqliteSessionDatabase,
  sessionKeys: readonly string[],
  includeOrphanedSubagents = false,
): Promise<SessionBulkDeleteTarget[]> {
  const uniqueKeys = [...new Set(sessionKeys.filter(Boolean))];
  if (uniqueKeys.length === 0 && !includeOrphanedSubagents) return [];
  const relations = readSessionDeletionRelations(database, uniqueKeys, includeOrphanedSubagents);
  const deletionPairs = collectSessionDeletionPairs(
    relations,
    uniqueKeys,
    includeOrphanedSubagents,
  );
  const targetKeys = [...new Set(deletionPairs.map((pair) => pair.sessionKey))];
  if (targetKeys.length === 0) return [];
  const rows = database.all<{
    session_key: string;
    raw_id: string;
    source: SessionSource;
    file_path: string;
    is_subagent: number | boolean;
    parent_session_id: string | null;
    source_available: number | boolean;
    favorited: number | boolean;
    last_activity_at: number | string;
    environment_id: string;
    environment_kind: SessionBulkDeleteTarget["environmentKind"];
  }>(
    `
      select sessions.session_key, sessions.raw_id, sessions.source, sessions.file_path,
        sessions.is_subagent, sessions.parent_session_id,
        sessions.source_available, sessions.favorited, ${SQLITE_SESSION_ACTIVITY_SQL} as last_activity_at,
        sessions.environment_id, environments.kind as environment_kind
      from local_sessions sessions
      join environments on environments.id = sessions.environment_id
      where sessions.session_key in (select value from json_each(?))
    `,
    JSON.stringify(targetKeys),
  );
  const byKey = new Map(rows.map((row) => [row.session_key, row]));
  return deletionPairs.flatMap((pair) => {
    const row = byKey.get(pair.sessionKey);
    return row ? [{
      cascadeRootSessionKey: pair.cascadeRootSessionKey,
      orphanedParentSessionId: pair.orphanedParentSessionId,
      sessionKey: row.session_key,
      rawId: row.raw_id,
      source: row.source,
      filePath: row.file_path,
      isSubagent: Boolean(row.is_subagent),
      parentSessionId: row.parent_session_id,
      ancestorRawIds: pair.ancestorRawIds,
      sourceAvailable: Boolean(row.source_available),
      favorited: Boolean(row.favorited),
      lastActivityAt: timeValue(row.last_activity_at),
      environmentId: row.environment_id,
      environmentKind: row.environment_kind,
    }] : [];
  });
}

export async function deleteSessionRecords(
  database: SqliteSessionDatabase,
  sessionKeys: readonly string[],
  expandDescendants = true,
): Promise<string[]> {
  const uniqueKeys = [...new Set(sessionKeys.filter(Boolean))];
  if (uniqueKeys.length === 0) return [];
  let expandedKeys: string[] = [];
  const deleted = await database.transaction(async (tx) => {
    if (expandDescendants) {
      const relations = readSessionDeletionRelations(tx, uniqueKeys, false);
      expandedKeys = [...new Set(
        collectSessionDeletionPairs(relations, uniqueKeys, false).map((pair) => pair.sessionKey),
      )];
    } else {
      expandedKeys = uniqueKeys;
    }
    if (expandedKeys.length === 0) return [];
    const rows = tx.all<{ session_key: string }>(
      "delete from sessions where team_snapshot_key is null and session_key in (select value from json_each(?)) returning session_key",
      JSON.stringify(expandedKeys),
    );
    tx.run(`
      delete from tags
      where not exists (
        select 1 from session_tags where session_tags.tag_id = tags.id
      )
    `);
    return rows.map((row) => row.session_key);
  });
  const deletedSet = new Set(deleted);
  return expandedKeys.filter((sessionKey) => deletedSet.has(sessionKey));
}

export async function clearSearchIndex(database: SqliteSessionDatabase): Promise<void> {
  await database.transaction(async (tx) => {
    tx.run("delete from ssh_search_messages where session_key in (select session_key from local_sessions)");
    tx.run("delete from session_raw_events where session_key in (select session_key from local_sessions)");
    tx.run("delete from session_message_events where session_key in (select session_key from local_sessions)");
    tx.run("delete from session_turns where session_key in (select session_key from local_sessions)");
    tx.run("delete from token_events where session_key in (select session_key from local_sessions)");
    tx.run(`
      update sessions
      set ssh_search_digest = null, file_mtime_ms = 0,
        file_size = 0,
        content_indexed_mtime_ms = 0,
        content_indexed_size = 0,
        message_count = 0,
        turn_count = 0,
        input_tokens = 0,
        output_tokens = 0,
        cached_input_tokens = 0,
        cache_creation_input_tokens = 0,
        reasoning_output_tokens = 0,
        total_tokens = 0,
        estimated_cost_usd = null,
        model_usage_json = null,
        original_title = '',
        first_question = ''
      where team_snapshot_key is null
    `);
  });
}

export async function deleteSessionsBySource(
  database: SqliteSessionDatabase,
  sources: readonly SessionSource[],
): Promise<void> {
  if (sources.length === 0) return;
  await database.transaction(async (tx) => {
    tx.run(
      "delete from sessions where team_snapshot_key is null and source in (select value from json_each(?))",
      JSON.stringify([...sources]),
    );
    tx.run(`
      delete from tags
      where not exists (
        select 1 from session_tags where session_tags.tag_id = tags.id
      )
    `);
  });
}
