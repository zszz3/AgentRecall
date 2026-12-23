import type { SQLInputValue } from "node:sqlite";

import { isCodexSqliteSession } from "../session-environment";
import type {
  CodexIncrementalState,
  IndexedSession,
  IndexedSessionFileState,
  LoadedSession,
  ProjectQueryOptions,
  ProjectSummary,
  ProjectTagEntry,
  RuntimeInvocationLookup,
  RuntimeInvocationSessionResolution,
  RuntimeInvocationSummary,
  SessionMessage,
  SessionMessageEvent,
  SessionSearchResult,
  SessionSource,
  SessionSourceMetadata,
  SessionTraceEvent,
  SshSearchCheckpoint,
  SshSearchUpdate,
  TagListOptions,
  TokenUsageEvent,
} from "../types";
import { TURN_DERIVATION_VERSION, type DerivedSessionTimeline } from "../turns/derive-turns";
import type { SessionBulkDeleteTarget } from "../session-bulk-delete";
import type { MaterializedAttachment } from "../session-attachments";
import {
  clearSearchIndex,
  deleteSessionRecord,
  deleteSessionRecords,
  deleteSessionsBySource,
  getSessionDeletionTargets,
  type SqliteSessionDatabase,
} from "./session-deletion";
import {
  appendIndexedMessages,
  migrateSessionKeyPreservingUserState,
  upsertIndexedSession,
  upsertIndexedSessionSummary,
} from "./session-persistence";
import { addTagWithTx, listProjects, listTags, listTagsByProject } from "./session-project-catalog";
import {
  hydrateSqliteSession,
  sqliteRelatedSessionSql,
  normalizeProjectPath,
  numberValue,
  sanitizeSessionJsonValue,
  sanitizeSessionText,
  SQLITE_RUNTIME_SESSION_BINDING_MATCH_SQL,
  SQLITE_SESSION_ACTIVITY_SQL,
  SQLITE_SESSION_DETAIL_SELECT_SQL,
  SQLITE_SESSION_SELECT_SQL,
  timeValue,
  type SqliteSessionRow,
} from "./session-records";

function ownerReferenceJsonPath(key: string): string {
  return `$."${key.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

export class SqliteSessionRepository {
  constructor(
    private readonly database: SqliteSessionDatabase,
    private readonly attachmentCacheRoot: string | null = null,
  ) {}

  async appendIndexedMessages(loaded: LoadedSession): Promise<void> {
    return appendIndexedMessages(this.database, loaded);
  }

  async upsertIndexedSession(
    session: IndexedSession,
    messages: readonly SessionMessage[],
    tokenEvents: readonly TokenUsageEvent[] = [],
    traceEvents: readonly SessionTraceEvent[] = [],
    codexIncrementalState?: CodexIncrementalState,
    importedTimeline?: DerivedSessionTimeline,
  ): Promise<void> {
    return upsertIndexedSession(
      this.database,
      this.attachmentCacheRoot,
      session,
      messages,
      tokenEvents,
      traceEvents,
      codexIncrementalState,
      importedTimeline,
    );
  }

  async getAttachmentFile(
    sessionKey: string,
    attachmentId: string,
  ): Promise<(MaterializedAttachment & { cachePath: string }) | null> {
    const row = this.database.get<{
      attachment_id: string;
      file_name: string;
      mime_type: string;
      preview_kind: MaterializedAttachment["previewKind"];
      status: MaterializedAttachment["status"];
      size_bytes: number | string | null;
      cache_path: string | null;
    }>(
      `
        select
          attachment_id, file_name, mime_type, preview_kind,
          status, size_bytes, cache_path
        from session_attachments
        where session_key = ? and attachment_id = ?
      `,
      sessionKey,
      attachmentId,
    );
    if (!row?.cache_path || row.status !== "available") return null;
    return {
      id: row.attachment_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      previewKind: row.preview_kind,
      status: row.status,
      ...(row.size_bytes === null ? {} : { sizeBytes: numberValue(row.size_bytes) }),
      cachePath: row.cache_path,
    };
  }

  async getSshSearchCheckpoint(sessionKey: string): Promise<SshSearchCheckpoint | null> {
    const row = this.database.get<SshSearchCheckpoint>(
      `select ssh_search_digest as digest,
        (select count(*) from ssh_search_messages where session_key = sessions.session_key) as count
       from sessions where session_key = ? and ssh_search_digest is not null`, sessionKey,
    );
    return row ?? null;
  }

  async upsertIndexedSessionSummary(
    session: IndexedSession,
    messageCount: number,
    tokenEvents?: readonly TokenUsageEvent[],
    messageEvents?: readonly SessionMessageEvent[],
    searchUpdate?: SshSearchUpdate | SshSearchCheckpoint,
  ): Promise<void> {
    return upsertIndexedSessionSummary(
      this.database,
      session,
      messageCount,
      tokenEvents,
      messageEvents,
      searchUpdate,
    );
  }

  async isIndexedSessionFresh(session: IndexedSession): Promise<boolean> {
    if (session.fileMtimeMs <= 0 && session.fileSize <= 0) return false;
    const row = this.database.get<{
      raw_id: string;
      source: SessionSource;
      environment_id: string;
      project_path: string;
      file_path: string;
      original_title: string;
      first_question: string;
      started_at: number | string;
      file_mtime_ms: number | string;
      file_size: number | string;
      content_indexed_mtime_ms: number | string;
      content_indexed_size: number | string;
      turn_derivation_current: number | boolean;
      pr_url: string | null;
      pr_number: number | string | null;
      is_subagent: number | boolean;
      parent_session_id: string | null;
      forked_from_id: string | null;
      forked_from_ordinal_exclusive: number | null;
    }>(
      `
        select
          sessions.raw_id,
          sessions.source,
          sessions.environment_id,
          sessions.project_path,
          sessions.file_path,
          sessions.original_title,
          sessions.first_question,
          sessions.started_at,
          sessions.file_mtime_ms,
          sessions.file_size,
          sessions.content_indexed_mtime_ms,
          sessions.content_indexed_size,
          not exists (
            select 1
            from session_turns turns
            where turns.session_key = sessions.session_key
              and turns.derivation_version < ?
          ) as turn_derivation_current,
          sessions.pr_url,
          sessions.pr_number,
          sessions.is_subagent,
          sessions.parent_session_id,
          sessions.forked_from_id,
          sessions.forked_from_ordinal_exclusive
        from local_sessions sessions
        where sessions.session_key = ?
      `,
      TURN_DERIVATION_VERSION,
      session.sessionKey,
    );
    return Boolean(
      row
      && row.raw_id === session.rawId
      && row.source === session.source
      && row.environment_id === (session.environmentId || "local")
      && row.project_path === normalizeProjectPath(session.projectPath)
      && row.file_path === session.filePath
      && row.original_title === session.originalTitle
      && row.first_question === session.firstQuestion
      && timeValue(row.started_at) === session.timestamp
      && Math.abs(numberValue(row.file_mtime_ms) - session.fileMtimeMs) < 0.001
      && numberValue(row.file_size) === session.fileSize
      && Math.abs(numberValue(row.content_indexed_mtime_ms) - session.fileMtimeMs) < 0.001
      && numberValue(row.content_indexed_size) === session.fileSize
      && Boolean(row.turn_derivation_current)
      && (row.pr_url ?? null) === (session.prUrl ?? null)
      && (row.pr_number === null ? null : numberValue(row.pr_number)) === (session.prNumber ?? null)
      && Boolean(row.is_subagent) === Boolean(session.isSubagent)
      && (row.parent_session_id ?? null) === (session.parentSessionId ?? null)
      && row.forked_from_id === (session.forkedFromId ?? null)
      && row.forked_from_ordinal_exclusive === (session.forkedFromOrdinalExclusive ?? null),
    );
  }

  async isSessionContentFresh(
    sessionKey: string,
    fileMtimeMs: number,
    fileSize: number,
  ): Promise<boolean> {
    if (fileMtimeMs <= 0 && fileSize <= 0) return false;
    const row = this.database.get<{
      content_indexed_mtime_ms: number | string;
      content_indexed_size: number | string;
    }>(
      `
        select content_indexed_mtime_ms, content_indexed_size
        from local_sessions
        where session_key = ?
      `,
      sessionKey,
    );
    return Boolean(
      row
      && Math.abs(numberValue(row.content_indexed_mtime_ms) - fileMtimeMs) < 0.001
      && numberValue(row.content_indexed_size) === fileSize,
    );
  }

  async refreshSessionSourceMetadata(updates: readonly SessionSourceMetadata[]): Promise<void> {
    if (updates.length === 0) return;
    await this.database.transaction(async (tx) => {
      const sql = `
        update sessions
        set
          original_title = coalesce(?, nullif(first_question, ''), 'Untitled Session'),
          started_at = ?
        where file_path = ?
          and raw_id = ?
          and source = ?
          and storage_environment_id = 'local'
          and team_snapshot_key is null
          and (
            original_title is not coalesce(?, nullif(first_question, ''), 'Untitled Session')
            or started_at is not ?
          )
      `;
      for (const metadata of updates) {
        const title = metadata.originalTitle === null ? null : sanitizeSessionText(metadata.originalTitle);
        const startedAt = Math.max(0, Math.trunc(numberValue(metadata.timestamp)));
        tx.run(
          sql,
          title,
          startedAt,
          metadata.filePath,
          metadata.rawId,
          metadata.source,
          title,
          startedAt,
        );
      }
    });
  }

  async touchIndexedAtIfMissing(sessionKey: string): Promise<void> {
    const now = Date.now();
    this.database.run(
      `
        update sessions
        set indexed_at = case
              when indexed_at <= 0 then ?
              else indexed_at
            end,
            source_available = 1
        where session_key = ? and team_snapshot_key is null
      `,
      now,
      sessionKey,
    );
  }

  async setSessionSourceAvailable(sessionKey: string, available: boolean): Promise<void> {
    this.database.run(
      "update sessions set source_available = ? where session_key = ? and team_snapshot_key is null",
      available ? 1 : 0,
      sessionKey,
    );
  }

  async listIndexedSessionFiles(
    environmentId = "local",
  ): Promise<IndexedSessionFileState[]> {
    const rows = this.database.all<{
      session_key: string;
      source: SessionSource;
      file_path: string;
      file_mtime_ms: number | string;
      file_size: number | string;
      content_indexed_mtime_ms: number | string;
      content_indexed_size: number | string;
      turn_derivation_current: number | boolean;
      indexed_at: number | string;
    }>(
      `
        select
          sessions.session_key,
          sessions.source,
          sessions.file_path,
          sessions.file_mtime_ms,
          sessions.file_size,
          sessions.content_indexed_mtime_ms,
          sessions.content_indexed_size,
          not exists (
            select 1
            from session_turns turns
            where turns.session_key = sessions.session_key
              and turns.derivation_version < ?
          ) as turn_derivation_current,
          sessions.indexed_at
        from local_sessions sessions
        where sessions.environment_id = ? and sessions.file_path <> ''
        order by sessions.file_path
      `,
      TURN_DERIVATION_VERSION,
      environmentId,
    );
    return rows.map((row) => ({
      sessionKey: row.session_key,
      source: row.source,
      filePath: row.file_path,
      fileMtimeMs: numberValue(row.file_mtime_ms),
      fileSize: numberValue(row.file_size),
      contentIndexedMtimeMs: numberValue(row.content_indexed_mtime_ms),
      contentIndexedSize: numberValue(row.content_indexed_size),
      turnDerivationCurrent: Boolean(row.turn_derivation_current),
      indexedAt: timeValue(row.indexed_at),
    }));
  }

  async getTokenEvents(sessionKey: string): Promise<TokenUsageEvent[]> {
    const rows = this.database.all<{
      occurred_at: number | string;
      dedupe_key: string;
      input_tokens: number | string;
      output_tokens: number | string;
      cached_input_tokens: number | string;
      cache_creation_input_tokens: number | string;
      reasoning_output_tokens: number | string;
      total_tokens: number | string;
      source_turn_id: string | null;
      model: string | null;
      estimated_cost_usd: number | string | null;
    }>(
      `
        select occurred_at, dedupe_key, input_tokens, output_tokens, cached_input_tokens,
               cache_creation_input_tokens, reasoning_output_tokens, total_tokens, source_turn_id,
               model, estimated_cost_usd
        from token_events
        where session_key = ?
        order by occurred_at, dedupe_key
      `,
      sessionKey,
    );
    return rows.map((row) => ({
      timestamp: timeValue(row.occurred_at),
      dedupeKey: row.dedupe_key,
      inputTokens: numberValue(row.input_tokens),
      outputTokens: numberValue(row.output_tokens),
      cachedInputTokens: numberValue(row.cached_input_tokens),
      ...(numberValue(row.cache_creation_input_tokens) > 0
        ? { cacheCreationInputTokens: numberValue(row.cache_creation_input_tokens) }
        : {}),
      reasoningOutputTokens: numberValue(row.reasoning_output_tokens),
      totalTokens: numberValue(row.total_tokens),
      sourceTurnId: row.source_turn_id,
      ...(row.model ? { model: row.model } : {}),
      ...(row.estimated_cost_usd !== null && row.estimated_cost_usd !== undefined
        ? { estimatedCostUsd: numberValue(row.estimated_cost_usd) }
        : {}),
    }));
  }

  async setCustomTitle(sessionKey: string, title: string | null): Promise<void> {
    this.database.run(
      "update sessions set custom_title = ? where session_key = ? and team_snapshot_key is null",
      title?.trim() || null,
      sessionKey,
    );
  }

  async setFavorited(sessionKey: string, favorited: boolean): Promise<void> {
    this.database.run(
      "update sessions set favorited = ? where session_key = ? and team_snapshot_key is null",
      favorited ? 1 : 0,
      sessionKey,
    );
  }

  async setHidden(sessionKey: string, hidden: boolean): Promise<void> {
    this.database.run(
      "update sessions set hidden = ? where session_key = ? and team_snapshot_key is null",
      hidden ? 1 : 0,
      sessionKey,
    );
  }

  async markOpened(sessionKey: string): Promise<void> {
    this.database.run(
      "update sessions set last_opened_at = ? where session_key = ? and team_snapshot_key is null",
      Date.now(),
      sessionKey,
    );
  }

  async markResumed(sessionKey: string): Promise<void> {
    this.database.run(
      "update sessions set last_resumed_at = ? where session_key = ? and team_snapshot_key is null",
      Date.now(),
      sessionKey,
    );
  }

  async addTag(sessionKey: string, tagName: string): Promise<void> {
    const normalized = tagName.trim();
    if (!normalized) return;
    await this.database.transaction(async (tx) => {
      addTagWithTx(tx, sessionKey, normalized);
    });
  }

  async removeTag(sessionKey: string, tagName: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      tx.run(
        `
          delete from session_tags
          where session_key = ?
            and tag_id = (select id from tags where name = ?)
        `,
        sessionKey,
        tagName,
      );
      tx.run(
        `
          delete from tags
          where name = ?
            and not exists (
              select 1 from session_tags where session_tags.tag_id = tags.id
            )
        `,
        tagName,
      );
    });
  }

  async deleteTag(tagName: string): Promise<void> {
    this.database.run("delete from tags where name = ?", tagName.trim());
  }

  async listTags(options: TagListOptions = {}): Promise<string[]> {
    return listTags(this.database, options);
  }

  async listTagsByProject(
    options: { excludeSubagents?: boolean } = {},
  ): Promise<ProjectTagEntry[]> {
    return listTagsByProject(this.database, options);
  }

  async listProjects(options: ProjectQueryOptions = {}): Promise<ProjectSummary[]> {
    return listProjects(this.database, options);
  }

  async deleteSessionRecord(sessionKey: string): Promise<boolean> {
    return deleteSessionRecord(this.database, sessionKey);
  }

  async getSessionDeletionTargets(
    sessionKeys: readonly string[],
    includeOrphanedSubagents = false,
  ): Promise<SessionBulkDeleteTarget[]> {
    return getSessionDeletionTargets(this.database, sessionKeys, includeOrphanedSubagents);
  }

  async deleteSessionRecords(sessionKeys: readonly string[], expandDescendants = true): Promise<string[]> {
    return deleteSessionRecords(this.database, sessionKeys, expandDescendants);
  }

  async migrateSessionKeyPreservingUserState(
    legacyKey: string,
    targetKey: string,
  ): Promise<boolean> {
    return migrateSessionKeyPreservingUserState(this.database, legacyKey, targetKey);
  }

  async listSessionIdentitiesBySource(source: SessionSource): Promise<Array<{
    sessionKey: string;
    rawId: string;
    storageEnvironmentId: string;
  }>> {
    const rows = this.database.all<{
      session_key: string;
      raw_id: string;
      storage_environment_id: string;
    }>(
      `
        select session_key, raw_id, storage_environment_id
        from local_sessions
        where source = ?
        order by session_key
      `,
      source,
    );
    return rows.map((row) => ({
      sessionKey: row.session_key,
      rawId: row.raw_id,
      storageEnvironmentId: row.storage_environment_id,
    }));
  }

  async listSessionKeysByFilePath(
    environmentId: string,
    filePaths: ReadonlySet<string>,
    sessionKeys: ReadonlySet<string> = new Set(),
  ): Promise<string[]> {
    const rows = this.database.all<{
      session_key: string;
      source: SessionSource;
      file_path: string;
      message_count: number | string;
    }>(
      `
        select session_key, source, file_path, message_count
        from local_sessions
        where storage_environment_id = ? and file_path <> ''
      `,
      environmentId,
    );
    return rows
      .filter((row) =>
        !filePaths.has(row.file_path)
        || (isCodexSqliteSession({ source: row.source, filePath: row.file_path }) && !sessionKeys.has(row.session_key))
        || (
          row.source === "cursor-agent"
          && /(^|[\\/])state\.vscdb$/iu.test(row.file_path)
          && (numberValue(row.message_count) === 0 || !sessionKeys.has(row.session_key))
        ))
      .map((row) => row.session_key);
  }

  async getSession(sessionKey: string): Promise<SessionSearchResult | null> {
    const row = this.database.get<SqliteSessionRow>(
      `
        select ${SQLITE_SESSION_DETAIL_SELECT_SQL}
        from local_sessions sessions
        join environments on environments.id = sessions.environment_id
        where sessions.session_key = ?
      `,
      sessionKey,
    );
    return row ? hydrateSqliteSession(row) : null;
  }

  async findByRawId(rawId: string): Promise<SessionSearchResult | null> {
    const row = this.database.get<SqliteSessionRow>(
      `
        select ${SQLITE_SESSION_SELECT_SQL}
        from local_sessions sessions
        join environments on environments.id = sessions.environment_id
        where sessions.raw_id = ?
        order by sessions.file_mtime_ms desc
        limit 1
      `,
      rawId,
    );
    return row ? hydrateSqliteSession(row) : null;
  }

  async findSessionsByRawId(rawId: string, environmentId?: string): Promise<SessionSearchResult[]> {
    const rows = environmentId
      ? this.database.all<SqliteSessionRow>(
          `
            select ${SQLITE_SESSION_SELECT_SQL}
            from local_sessions sessions
            join environments on environments.id = sessions.environment_id
            where sessions.environment_id = ?
              and sessions.raw_id = ?
            order by sessions.file_mtime_ms desc, sessions.session_key
          `,
          environmentId,
          rawId,
        )
      : this.database.all<SqliteSessionRow>(
          `
            select ${SQLITE_SESSION_SELECT_SQL}
            from local_sessions sessions
            join environments on environments.id = sessions.environment_id
            where sessions.raw_id = ?
            order by sessions.file_mtime_ms desc, sessions.session_key
          `,
          rawId,
        );
    return rows.map((row) => hydrateSqliteSession(row));
  }

  async listDescendantSessions(sessionKey: string, options?: { sessionListLimit: number }): Promise<SessionSearchResult[]> {
    const target = this.database.get<{
      session_key: string;
      raw_id: string;
      source: SessionSource;
      environment_id: string;
    }>(
      `
        select session_key, raw_id, source, environment_id
        from local_sessions
        where session_key = ?
      `,
      sessionKey,
    );
    if (!target) return [];
    // Match list ranking before visibility and source filters, including hidden or other-source winners.
    const rankFilter = options ? `and not exists (
      select 1 from local_sessions related
      where ${sqliteRelatedSessionSql("child")} and related.session_key < child.session_key
    )` : "";
    const rows = this.database.all<SqliteSessionRow>(
      `
        with recursive descendants(session_key, raw_id) as (
          select child.session_key, child.raw_id
          from local_sessions child
          where child.environment_id = ?
            and child.source = ?
            and child.parent_session_id = ?
            and child.is_subagent = 1
            and child.hidden = 0
            and child.session_key <> ?
            ${rankFilter}
          union
          select child.session_key, child.raw_id
          from descendants ancestor
          cross join local_sessions child
          where child.environment_id = ?
            and child.source = ?
            and child.parent_session_id = ancestor.raw_id
            and child.is_subagent = 1
            and child.hidden = 0
            and child.session_key <> ?
            ${rankFilter}
          ${options ? 'limit ?' : ''}
        ),
        descendant_keys as materialized (
          select session_key from descendants
        )
        select ${SQLITE_SESSION_SELECT_SQL}
        from descendant_keys
        cross join local_sessions sessions
        join environments on environments.id = sessions.environment_id
        where sessions.session_key = descendant_keys.session_key
        order by ${options ? 'sessions.favorited desc, last_activity_at desc' : 'sessions.started_at asc'}, sessions.session_key asc
      `,
      target.environment_id,
      target.source,
      target.raw_id,
      target.session_key,
      target.environment_id,
      target.source,
      target.session_key,
      ...(options ? [options.sessionListLimit] : []),
    );
    return rows.map((row) => hydrateSqliteSession(row));
  }

  async resolveRuntimeInvocationSession(
    lookup: RuntimeInvocationLookup,
  ): Promise<RuntimeInvocationSessionResolution> {
    if (!lookup.invocationId && Object.keys(lookup.ownerReference ?? {}).length === 0) {
      return { status: "not_recorded" };
    }
    const conditions = ["runtime_invocations.initiator = 'agentrecall'"];
    const parameters: SQLInputValue[] = [];
    if (lookup.invocationId) {
      conditions.push("runtime_invocations.id = ?");
      parameters.push(sanitizeSessionText(lookup.invocationId));
    }
    if (lookup.surface) {
      conditions.push("runtime_invocations.surface = ?");
      parameters.push(lookup.surface);
    }
    if (lookup.role) {
      conditions.push("runtime_invocations.role = ?");
      parameters.push(sanitizeSessionText(lookup.role));
    }
    if (lookup.ownerReference && Object.keys(lookup.ownerReference).length > 0) {
      const sanitizedOwner = sanitizeSessionJsonValue(lookup.ownerReference);
      for (const [key, value] of Object.entries(sanitizedOwner)) {
        const jsonPath = ownerReferenceJsonPath(key);
        if (typeof value === "string" || typeof value === "number") {
          conditions.push("json_extract(runtime_invocations.owner_reference, ?) = ?");
          parameters.push(jsonPath, value);
        } else if (typeof value === "boolean") {
          conditions.push("json_extract(runtime_invocations.owner_reference, ?) = ?");
          parameters.push(jsonPath, value ? 1 : 0);
        } else if (value === null) {
          conditions.push("json_type(runtime_invocations.owner_reference, ?) = 'null'");
          parameters.push(jsonPath);
        } else {
          conditions.push("json(json_extract(runtime_invocations.owner_reference, ?)) = json(?)");
          parameters.push(jsonPath, JSON.stringify(value));
        }
      }
    }
    const invocation = this.database.get<{
      id: string;
      status: RuntimeInvocationSummary["status"];
    }>(
      `
        select runtime_invocations.id, runtime_invocations.status
        from runtime_invocations
        where ${conditions.join("\n          and ")}
        order by ${lookup.invocationId
          ? "runtime_invocations.started_at desc, runtime_invocations.id desc"
          : `
            case when exists (
              select 1
              from runtime_session_bindings candidate_bindings
              where candidate_bindings.invocation_id = runtime_invocations.id
            ) then 0 else 1 end,
            runtime_invocations.started_at desc,
            runtime_invocations.id desc`
        }
        limit 1
      `,
      ...parameters,
    );
    if (!invocation) return { status: "not_recorded" };
    const sessionRow = this.database.get<SqliteSessionRow>(
      `
        select ${SQLITE_SESSION_SELECT_SQL}
        from local_sessions sessions
        join environments on environments.id = sessions.environment_id
        where exists (
          select 1
          from runtime_session_bindings bindings
          join runtime_invocations invocations
            on invocations.id = bindings.invocation_id
          where ${SQLITE_RUNTIME_SESSION_BINDING_MATCH_SQL}
            and invocations.initiator = 'agentrecall'
            and invocations.id = ?
        )
        order by ${SQLITE_SESSION_ACTIVITY_SQL} desc, sessions.session_key
        limit 1
      `,
      invocation.id,
    );
    if (sessionRow) {
      return { status: "found", session: hydrateSqliteSession(sessionRow) };
    }
    const bindingExists = Boolean(this.database.get<{ found: number }>(
      `
        select exists (
          select 1
          from runtime_session_bindings
          where invocation_id = ?
        ) as found
      `,
      invocation.id,
    )?.found);
    if (bindingExists) return { status: "not_indexed", invocationId: invocation.id };
    return {
      status: "no_session_reference",
      invocationId: invocation.id,
      invocationStatus: invocation.status,
    };
  }

  async setAiSummary(sessionKey: string, summary: string, model: string, contentDigest?: string | null): Promise<boolean> {
    const row = this.database.get<{ file_mtime_ms: number | string; summary_content_digest: string | null }>(
      "select file_mtime_ms, summary_content_digest from local_sessions where session_key = ?",
      sessionKey,
    );
    if (!row) return false;
    this.database.run(
      `
        update sessions
        set ai_summary = ?,
          ai_summary_model = ?,
          ai_summary_at = ?,
          ai_summary_basis = ?,
          ai_summary_content_digest = ?
        where session_key = ? and team_snapshot_key is null
      `,
      summary.trim(),
      model.trim(),
      Date.now(),
      numberValue(row.file_mtime_ms),
      contentDigest === undefined ? row.summary_content_digest : contentDigest,
      sessionKey,
    );
    return true;
  }

  async listSessionsNeedingSummary(
    now: number,
    maxAgeMs: number,
    limit: number,
  ): Promise<SessionSearchResult[]> {
    // Hint that most sessions are visible so SQLite scans sessions_mtime_idx instead of sessions_visibility_idx + temp sort.
    const rows = this.database.all<SqliteSessionRow>(
      `
        select ${SQLITE_SESSION_SELECT_SQL}
        from local_sessions sessions
        join environments on environments.id = sessions.environment_id
        where likely(sessions.hidden = 0)
          and sessions.file_mtime_ms >= ?
          and sessions.source <> 'codewiz-cli'
          and (
            sessions.ai_summary is null
            or sessions.summary_content_digest is not sessions.ai_summary_content_digest
          )
        order by sessions.file_mtime_ms desc
        limit ?
      `,
      now - maxAgeMs,
      Math.max(0, limit),
    );
    return rows.map((row) => hydrateSqliteSession(row));
  }

  async clearSearchIndex(): Promise<void> {
    return clearSearchIndex(this.database);
  }

  async deleteSessionsBySource(sources: readonly SessionSource[]): Promise<void> {
    return deleteSessionsBySource(this.database, sources);
  }
}
