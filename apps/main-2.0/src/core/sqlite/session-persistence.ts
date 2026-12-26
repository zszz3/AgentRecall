import { createHash } from "node:crypto";

import {
  canonicalModelName,
  estimateTokenUsageCostUsd,
  sumEstimatedCostUsd,
  summarizeModelUsage,
} from "../model-pricing";
import type {
  CodexIncrementalState,
  IndexedSession,
  LoadedSession,
  SessionMessage,
  SessionMessageEvent,
  SessionTraceEvent,
  SshSearchCheckpoint,
  SshSearchUpdate,
  TokenUsageEvent,
} from "../types";
import {
  deriveSessionTimeline,
  type DerivedRawEvent,
  type DerivedSessionTimeline,
  type DerivedSessionTurn,
} from "../turns/derive-turns";
import {
  materializeSessionAttachment,
  MAX_SESSION_ATTACHMENT_BYTES,
  type MaterializedAttachment,
} from "../session-attachments";
import type { SqliteQueryable } from "./database";
import type { SqliteSessionDatabase } from "./session-deletion";
import { addTagWithTx } from "./session-project-catalog";
import {
  normalizedProjectPathSql,
  normalizeProjectPath,
  numberValue,
  optionalTimeMs,
  sanitizeSessionJsonValue,
  sanitizeSessionText,
  tokenUsageFromEvents,
} from "./session-records";
import { packSpanPayload, packTracePayload } from "./span-payload";

function branchTagName(branch: string | null | undefined): string | null {
  const normalized = branch?.trim();
  return normalized ? `branch:${normalized}` : null;
}

function insertRawEvents(
  tx: SqliteQueryable,
  sessionKey: string,
  events: readonly (DerivedRawEvent & { indexFingerprint: string })[],
): void {
  const sql = `
    insert into session_raw_events (
      session_key, event_index, event_id, kind, role, occurred_at, payload, index_fingerprint
    )
    values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (session_key, event_index) do update set
      event_id = excluded.event_id,
      kind = excluded.kind,
      role = excluded.role,
      occurred_at = excluded.occurred_at,
      payload = excluded.payload,
      index_fingerprint = excluded.index_fingerprint
    where session_raw_events.event_id is not excluded.event_id
      or session_raw_events.kind is not excluded.kind
      or session_raw_events.role is not excluded.role
      or session_raw_events.occurred_at is not excluded.occurred_at
      or session_raw_events.payload is not excluded.payload
      or session_raw_events.index_fingerprint is not excluded.index_fingerprint
  `;
  for (const rawEvent of events) {
    const event = sanitizeSessionJsonValue(rawEvent);
    const payload = JSON.stringify(event.payload);
    tx.run(
      sql,
      sessionKey,
      event.eventIndex,
      event.eventId ?? null,
      event.kind,
      event.role ?? null,
      optionalTimeMs(event.occurredAt),
      event.kind === "trace" ? packTracePayload(payload, event.payload.eventType) : payload,
      event.indexFingerprint,
    );
  }
}

function normalizePersistedTokenEvent(
  event: TokenUsageEvent,
): TokenUsageEvent & { model: string | null; estimatedCostUsd: number | null } {
  const model = event.model ? sanitizeSessionText(event.model).trim() || null : null;
  const sanitized = sanitizeSessionJsonValue({
    ...event,
    dedupeKey: sanitizeSessionText(event.dedupeKey),
    sourceTurnId: event.sourceTurnId ? sanitizeSessionText(event.sourceTurnId).trim() || null : null,
    model,
  });
  return {
    ...sanitized,
    model,
    estimatedCostUsd: estimateTokenUsageCostUsd(sanitized),
  };
}

function sessionEstimatedCostUsd(
  events: readonly TokenUsageEvent[],
  fallback?: IndexedSession["tokenUsage"],
): number | null {
  if (events.length > 0) return sumEstimatedCostUsd(events);
  const candidate = fallback?.estimatedCostUsd;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : null;
}

function summaryContentDigest(db: SqliteQueryable, sessionKey: string): string {
  const messages = db.all<{ role: string; content: string }>(`
    select messages.role, messages.content
    from session_turns turns
    join turn_messages messages on messages.turn_id = turns.id
    where turns.session_key = ? and messages.role in ('user', 'assistant')
    order by messages.source_message_index, turns.turn_index, messages.message_index
  `, sessionKey);
  const hash = createHash("sha256");
  for (const { role, content } of messages) {
    const text = content.trim();
    if (text) hash.update(JSON.stringify([role, text]));
  }
  return hash.digest("hex");
}

function previousSummaryDigest(tx: SqliteQueryable, sessionKey: string): string | null {
  const row = tx.get<{ summary_content_digest: string | null; ai_summary: string | null }>(
    "select summary_content_digest, ai_summary from local_sessions where session_key = ?",
    sessionKey,
  );
  // Existing summaries lack a digest. Use the already indexed transcript as their baseline.
  return row?.ai_summary && row.summary_content_digest === null ? summaryContentDigest(tx, sessionKey) : null;
}

function updateSummaryContentDigest(tx: SqliteQueryable, sessionKey: string, previous: string | null): void {
  tx.run(`
    update sessions set summary_content_digest = ?,
      ai_summary_content_digest = coalesce(ai_summary_content_digest, ?)
    where session_key = ? and team_snapshot_key is null
  `, summaryContentDigest(tx, sessionKey), previous, sessionKey);
}

function serializeModelUsageJson(
  events: readonly TokenUsageEvent[],
  turns?: readonly Pick<DerivedSessionTurn, "synthetic" | "models">[],
): string | null {
  const summary = summarizeModelUsage(events);
  if (summary.length === 0) return null;
  if (!turns) return JSON.stringify(summary);
  const promptTurns = turns.filter((turn) => !turn.synthetic);
  if (promptTurns.length === 0) return JSON.stringify(summary);
  const promptCounts = new Map<string, number>();
  for (const turn of promptTurns) {
    const turnModels = new Set(
      turn.models
        .map((model) => canonicalModelName(model))
        .filter((model): model is string => Boolean(model)),
    );
    for (const model of turnModels) {
      promptCounts.set(model, (promptCounts.get(model) ?? 0) + 1);
    }
  }
  if (promptCounts.size === 0) return JSON.stringify(summary);
  return JSON.stringify(
    summary.map((entry) => ({
      ...entry,
      calls: promptCounts.get(entry.model) ?? entry.calls,
    })),
  );
}

function insertTurns(
  tx: SqliteQueryable,
  sessionKey: string,
  turns: readonly (DerivedSessionTurn & { indexFingerprint: string })[],
): void {
  const turnSql = `
    insert into session_turns (
      id, session_key, turn_index, source_message_index, source_turn_id, synthetic, status,
      started_at, ended_at, duration_ms, time_to_first_token_ms, abort_reason,
      user_text, assistant_text, search_text,
      input_tokens, output_tokens, cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens,
      total_tokens, estimated_cost_usd, models, error_count, tool_names, derivation_version, index_fingerprint
    )
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const messageSql = `
    insert into turn_messages (
      turn_id, message_index, source_message_index, role, content, occurred_at, metadata
    )
    values (?, ?, ?, ?, ?, ?, ?)
  `;
  const spanSql = `
    insert into trace_spans (
      id, turn_id, parent_span_id, span_index, kind, name, status,
      started_at, ended_at, call_id, input, output, error, attributes, payload_summary
    )
    values (?, ?, null, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
  const spanParentSql = "update trace_spans set parent_span_id = ? where id = ?";
  const spanParents: Array<{ id: string; parentSpanId: string }> = [];

  for (const turn of turns) {
    tx.run(
      turnSql,
      turn.id,
      sessionKey,
      turn.turnIndex,
      turn.sourceMessageIndex ?? null,
      turn.sourceTurnId ?? null,
      turn.synthetic ? 1 : 0,
      turn.status,
      optionalTimeMs(turn.startedAt),
      optionalTimeMs(turn.endedAt),
      turn.durationMs ?? null,
      turn.timeToFirstTokenMs ?? null,
      turn.abortReason ?? null,
      turn.userText,
      turn.assistantText,
      turn.searchText,
      turn.inputTokens,
      turn.outputTokens,
      turn.cachedInputTokens,
      turn.cacheCreationInputTokens ?? 0,
      turn.reasoningOutputTokens,
      turn.totalTokens,
      turn.estimatedCostUsd ?? null,
      turn.models.length > 0 ? JSON.stringify(turn.models) : null,
      turn.errorCount,
      JSON.stringify(turn.toolNames),
      turn.derivationVersion,
      turn.indexFingerprint,
    );
    for (const message of turn.messages) {
      tx.run(
        messageSql,
        turn.id,
        message.messageIndex,
        message.sourceMessageIndex ?? null,
        message.role,
        message.content,
        optionalTimeMs(message.occurredAt),
        JSON.stringify(message.metadata),
      );
    }
    for (const span of turn.spans) {
      if (span.parentSpanId) {
        spanParents.push({ id: span.id, parentSpanId: span.parentSpanId });
      }
      const payload = packSpanPayload(span.input ?? null, span.output ?? null, span.error ?? null);
      tx.run(
        spanSql,
        span.id,
        turn.id,
        span.spanIndex,
        span.kind,
        span.name,
        span.status,
        optionalTimeMs(span.startedAt),
        optionalTimeMs(span.endedAt),
        span.callId ?? null,
        payload.input,
        payload.output,
        span.error ?? null,
        JSON.stringify(span.attributes),
        payload.summary,
      );
    }
  }
  for (const link of spanParents) {
    tx.run(spanParentSql, link.parentSpanId, link.id);
  }
}

export async function appendIndexedMessages(
  database: SqliteSessionDatabase,
  loaded: LoadedSession,
): Promise<void> {
  const { session, messageAppend, codexIncrementalState } = loaded;
  if (!messageAppend || !loaded.messages.length) throw new Error("Missing message append checkpoint");
  const messages = loaded.messages.map((message) => sanitizeSessionJsonValue({
    ...message,
    content: sanitizeSessionText(message.content),
  }));
  const timeline = deriveSessionTimeline({ sessionKey: session.sessionKey, messages, codexIncrementalState });
  const turns = timeline.turns.map((turn) => {
    const indexed = { ...turn, turnIndex: turn.turnIndex + messageAppend.turnIndex };
    return { ...indexed, indexFingerprint: createHash("sha256").update(JSON.stringify(indexed)).digest("hex") };
  });
  const events = timeline.rawEvents.map((event) => {
    const indexed = { ...event, eventIndex: event.eventIndex + messageAppend.rawEventIndex };
    return { ...indexed, indexFingerprint: createHash("sha256").update(JSON.stringify(indexed)).digest("hex") };
  });
  const now = Date.now();
  await database.transaction(async (tx) => {
    const previous = tx.get<{ file_path: string; content_indexed_size: number | string; content_indexed_mtime_ms: number | string }>(
      "select file_path, content_indexed_size, content_indexed_mtime_ms from local_sessions where session_key = ?",
      session.sessionKey,
    );
    if (
      !previous
      || previous.file_path !== session.filePath
      || numberValue(previous.content_indexed_size) !== messageAppend.expectedSize
      || numberValue(previous.content_indexed_mtime_ms) !== messageAppend.expectedMtimeMs
    ) {
      throw new Error("Session changed while indexing; retry the update");
    }
    const previousDigest = previousSummaryDigest(tx, session.sessionKey);
    tx.run(
      "delete from session_turns where session_key = ? and turn_index >= ?",
      session.sessionKey,
      messageAppend.turnIndex,
    );
    insertTurns(tx, session.sessionKey, turns);
    insertRawEvents(tx, session.sessionKey, events);
    const messageEventSql = `
      insert into session_message_events (session_key, message_index, occurred_at)
      values (?, ?, ?)
      on conflict (session_key, message_index) do update set
        occurred_at = excluded.occurred_at
      where session_message_events.occurred_at is not excluded.occurred_at
    `;
    for (const message of messages) {
      const occurredAt = Date.parse(message.timestamp);
      tx.run(
        messageEventSql,
        session.sessionKey,
        message.index,
        Number.isFinite(occurredAt) && occurredAt >= 0 ? occurredAt : 0,
      );
    }
    updateSummaryContentDigest(tx, session.sessionKey, previousDigest);
    tx.run(
      `
        update sessions set
          file_mtime_ms = ?, file_size = ?, content_indexed_mtime_ms = ?, content_indexed_size = ?,
          message_count = ?, turn_count = ?, original_title = ?, started_at = ?,
          forked_from_id = ?, forked_from_ordinal_exclusive = ?,
          indexed_at = ?, source_available = 1
        where session_key = ? and team_snapshot_key is null
      `,
      session.fileMtimeMs,
      session.fileSize,
      session.fileMtimeMs,
      session.fileSize,
      messages.at(-1)!.index + 1,
      messageAppend.turnIndex + turns.length,
      sanitizeSessionText(session.originalTitle),
      Math.max(0, Math.trunc(numberValue(session.timestamp))),
      session.forkedFromId ?? null,
      session.forkedFromOrdinalExclusive ?? null,
      now,
      session.sessionKey,
    );
  });
}

export async function upsertIndexedSession(
  database: SqliteSessionDatabase,
  attachmentCacheRoot: string | null,
  session: IndexedSession,
  messages: readonly SessionMessage[],
  tokenEvents: readonly TokenUsageEvent[] = [],
  traceEvents: readonly SessionTraceEvent[] = [],
  codexIncrementalState?: CodexIncrementalState,
  importedTimeline?: DerivedSessionTimeline,
): Promise<void> {
  if (!session.sessionKey || session.sessionKey.includes("\0")) {
    throw new Error("Invalid session key: empty or contains NUL byte (0x00).");
  }
  let remainingAttachmentBytes = MAX_SESSION_ATTACHMENT_BYTES;
  const attachmentRows: Array<MaterializedAttachment & { messageIndex: number }> = [];
  const persistedMessages = messages.map((message) => {
    const attachments = message.attachments?.map((attachment, attachmentIndex) => {
      const attachmentId = `${message.index}-${attachmentIndex}-${attachment.id}`;
      const materialized = materializeSessionAttachment(attachment, {
        cacheRoot: attachmentCacheRoot,
        sessionFilePath: session.filePath,
        allowFileSource: (session.storageEnvironmentId ?? session.environmentId ?? "local") === "local",
        allowOmpBlob: session.source === "omp-cli"
          && (session.environmentKind ?? "local") === "local"
          && (session.environmentId ?? "local") === "local"
          && (session.storageEnvironmentId ?? "local") === "local",
        attachmentId,
        remainingSessionBytes: remainingAttachmentBytes,
      });
      if (materialized.status === "available") {
        remainingAttachmentBytes = Math.max(
          0,
          remainingAttachmentBytes - (materialized.sizeBytes ?? 0),
        );
      }
      attachmentRows.push(sanitizeSessionJsonValue({ ...materialized, messageIndex: message.index }));
      const { cachePath: _cachePath, ...publicAttachment } = materialized;
      return publicAttachment;
    });
    return sanitizeSessionJsonValue({
      ...message,
      content: sanitizeSessionText(message.content),
      ...(attachments?.length ? { attachments } : {}),
    });
  });
  const persistedTokenEvents = tokenEvents.map(normalizePersistedTokenEvent);
  const persistedTraceEvents = traceEvents.map((event) => sanitizeSessionJsonValue({
    ...event,
    title: sanitizeSessionText(event.title),
    detail: sanitizeSessionText(event.detail),
    ...(event.callId ? { callId: sanitizeSessionText(event.callId) } : {}),
    ...(event.eventType ? { eventType: sanitizeSessionText(event.eventType) } : {}),
  }));
  const timeline = importedTimeline ? sanitizeSessionJsonValue(importedTimeline) : deriveSessionTimeline({
    sessionKey: session.sessionKey,
    messages: persistedMessages,
    tokenEvents: persistedTokenEvents,
    traceEvents: persistedTraceEvents,
    codexIncrementalState,
  });
  const tokenUsage = tokenUsageFromEvents(persistedTokenEvents, session.tokenUsage);
  const estimatedCostUsd = sessionEstimatedCostUsd(persistedTokenEvents, session.tokenUsage);
  const modelUsageJson = serializeModelUsageJson(persistedTokenEvents, timeline.turns);
  const environmentId = session.environmentId || "local";
  const startedAt = Math.max(0, Math.trunc(numberValue(session.timestamp)));
  const now = Date.now();

  await database.transaction(async (tx) => {
    tx.run(
      `
        insert or ignore into environments (
          id, kind, label, auth_mode, enabled, sync_state, created_at, updated_at
        )
        values (?, ?, ?, 'none', 1, 'idle', ?, ?)
      `,
      environmentId,
      session.environmentKind || (environmentId === "local" ? "local" : "ssh"),
      sanitizeSessionText(session.environmentLabel || (environmentId === "local" ? "This Mac" : environmentId)),
      now,
      now,
    );
    tx.run(
      `
        insert into sessions (
          session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
          original_title, first_question, started_at, file_mtime_ms, file_size,
          pr_url, pr_number, message_count, turn_count, input_tokens, output_tokens,
          cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, total_tokens, estimated_cost_usd, model_usage_json, indexed_at,
          content_indexed_mtime_ms, content_indexed_size, is_subagent, parent_session_id,
          forked_from_id, forked_from_ordinal_exclusive,
          codex_history_mode, codex_tool_call_state
        )
        values (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        on conflict (session_key) do update set
          raw_id = excluded.raw_id,
          source = excluded.source,
          environment_id = excluded.environment_id,
          storage_environment_id = excluded.storage_environment_id,
          project_path = excluded.project_path,
          file_path = excluded.file_path,
          original_title = excluded.original_title,
          first_question = excluded.first_question,
          started_at = excluded.started_at,
          file_mtime_ms = excluded.file_mtime_ms,
          file_size = excluded.file_size,
          pr_url = excluded.pr_url,
          pr_number = excluded.pr_number,
          message_count = excluded.message_count,
          turn_count = excluded.turn_count,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cached_input_tokens = excluded.cached_input_tokens,
          cache_creation_input_tokens = excluded.cache_creation_input_tokens,
          reasoning_output_tokens = excluded.reasoning_output_tokens,
          total_tokens = excluded.total_tokens,
          estimated_cost_usd = excluded.estimated_cost_usd,
          model_usage_json = excluded.model_usage_json,
          indexed_at = excluded.indexed_at,
          content_indexed_mtime_ms = excluded.content_indexed_mtime_ms,
          content_indexed_size = excluded.content_indexed_size,
          is_subagent = excluded.is_subagent,
          parent_session_id = excluded.parent_session_id,
          forked_from_id = excluded.forked_from_id,
          forked_from_ordinal_exclusive = excluded.forked_from_ordinal_exclusive,
          codex_history_mode = excluded.codex_history_mode,
          codex_tool_call_state = excluded.codex_tool_call_state,
          source_available = 1
      `,
      session.sessionKey,
      session.rawId,
      session.source,
      environmentId,
      session.storageEnvironmentId || environmentId,
      normalizeProjectPath(session.projectPath),
      session.filePath,
      sanitizeSessionText(session.originalTitle),
      sanitizeSessionText(session.firstQuestion),
      startedAt,
      session.fileMtimeMs,
      session.fileSize,
      session.prUrl,
      session.prNumber,
      persistedMessages.length,
      timeline.turns.length,
      tokenUsage.inputTokens,
      tokenUsage.outputTokens,
      tokenUsage.cachedInputTokens,
      tokenUsage.cacheCreationInputTokens ?? 0,
      tokenUsage.reasoningOutputTokens,
      tokenUsage.totalTokens,
      estimatedCostUsd,
      modelUsageJson,
      now,
      session.fileMtimeMs,
      session.fileSize,
      session.isSubagent ? 1 : 0,
      session.parentSessionId ?? null,
      session.forkedFromId ?? null,
      session.forkedFromOrdinalExclusive ?? null,
      codexIncrementalState?.historyMode ?? null,
      codexIncrementalState?.toolCallState
        ? JSON.stringify(sanitizeSessionJsonValue(codexIncrementalState.toolCallState))
        : null,
    );

    const previousTurns = tx.all<{ id: string; index_fingerprint: string | null }>(
      "select id, index_fingerprint from session_turns where session_key = ?",
      session.sessionKey,
    );
    const previousFingerprints = new Map(previousTurns.map((turn) => [turn.id, turn.index_fingerprint]));
    const nextTurns = timeline.turns.map((turn) => ({
      ...turn,
      indexFingerprint: createHash("sha256").update(JSON.stringify(turn)).digest("hex"),
    }));
    const changedTurns = nextTurns.filter((turn) => previousFingerprints.get(turn.id) !== turn.indexFingerprint);
    const retainedTurnIds = new Set(nextTurns
      .filter((turn) => previousFingerprints.get(turn.id) === turn.indexFingerprint)
      .map((turn) => turn.id));
    const replacedTurnIds = previousTurns.filter((turn) => !retainedTurnIds.has(turn.id)).map((turn) => turn.id);
    const transcriptMayHaveChanged = replacedTurnIds.length > 0 || changedTurns.length > 0;
    const previousDigest = transcriptMayHaveChanged ? previousSummaryDigest(tx, session.sessionKey) : null;
    if (replacedTurnIds.length > 0) {
      tx.run(
        "delete from session_turns where session_key = ? and id in (select value from json_each(?))",
        session.sessionKey,
        JSON.stringify(replacedTurnIds),
      );
    }
    tx.run(
      "delete from session_raw_events where session_key = ? and event_index not in (select value from json_each(?))",
      session.sessionKey,
      JSON.stringify(timeline.rawEvents.map((event) => event.eventIndex)),
    );
    tx.run(
      "delete from session_message_events where session_key = ? and message_index not in (select value from json_each(?))",
      session.sessionKey,
      JSON.stringify(persistedMessages.map((message) => message.index)),
    );
    tx.run(
      "delete from session_attachments where session_key = ? and attachment_id not in (select value from json_each(?))",
      session.sessionKey,
      JSON.stringify(attachmentRows.map((attachment) => attachment.id)),
    );
    tx.run(
      "delete from token_events where session_key = ? and dedupe_key not in (select value from json_each(?))",
      session.sessionKey,
      JSON.stringify(persistedTokenEvents.map((event) => event.dedupeKey)),
    );

    const previousEvents = tx.all<{ event_index: number; index_fingerprint: string | null }>(
      "select event_index, index_fingerprint from session_raw_events where session_key = ?",
      session.sessionKey,
    );
    const eventFingerprints = new Map(previousEvents.map((event) => [Number(event.event_index), event.index_fingerprint]));
    const changedEvents = timeline.rawEvents
      .map((event) => ({
        ...event,
        indexFingerprint: createHash("sha256").update(JSON.stringify(event)).digest("hex"),
      }))
      .filter((event) => eventFingerprints.get(event.eventIndex) !== event.indexFingerprint);
    insertRawEvents(tx, session.sessionKey, changedEvents);

    const messageEventSql = `
      insert into session_message_events (session_key, message_index, occurred_at)
      values (?, ?, ?)
      on conflict (session_key, message_index) do update set
        occurred_at = excluded.occurred_at
      where session_message_events.occurred_at is not excluded.occurred_at
    `;
    for (const message of persistedMessages) {
      const occurredAt = Date.parse(message.timestamp);
      tx.run(
        messageEventSql,
        session.sessionKey,
        message.index,
        Number.isFinite(occurredAt) && occurredAt >= 0 ? occurredAt : 0,
      );
    }

    insertTurns(tx, session.sessionKey, changedTurns);
    if (transcriptMayHaveChanged) updateSummaryContentDigest(tx, session.sessionKey, previousDigest);

    const attachmentSql = `
      insert into session_attachments (
        session_key, attachment_id, message_index, file_name, mime_type,
        preview_kind, status, size_bytes, cache_path
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (session_key, attachment_id) do update set
        message_index = excluded.message_index,
        file_name = excluded.file_name,
        mime_type = excluded.mime_type,
        preview_kind = excluded.preview_kind,
        status = excluded.status,
        size_bytes = excluded.size_bytes,
        cache_path = excluded.cache_path
      where session_attachments.message_index is not excluded.message_index
        or session_attachments.file_name is not excluded.file_name
        or session_attachments.mime_type is not excluded.mime_type
        or session_attachments.preview_kind is not excluded.preview_kind
        or session_attachments.status is not excluded.status
        or session_attachments.size_bytes is not excluded.size_bytes
        or session_attachments.cache_path is not excluded.cache_path
    `;
    for (const attachment of attachmentRows) {
      tx.run(
        attachmentSql,
        session.sessionKey,
        attachment.id,
        attachment.messageIndex,
        attachment.fileName,
        attachment.mimeType,
        attachment.previewKind,
        attachment.status,
        attachment.sizeBytes ?? null,
        attachment.cachePath,
      );
    }

    const tokenEventSql = `
      insert into token_events (
        session_key, dedupe_key, occurred_at, input_tokens, output_tokens,
        cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, total_tokens,
        source_turn_id, model, estimated_cost_usd, conversation_id, context_change
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (session_key, dedupe_key) do update set
        occurred_at = excluded.occurred_at,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_creation_input_tokens = excluded.cache_creation_input_tokens,
        reasoning_output_tokens = excluded.reasoning_output_tokens,
        total_tokens = excluded.total_tokens,
        source_turn_id = excluded.source_turn_id,
        model = excluded.model,
        estimated_cost_usd = excluded.estimated_cost_usd,
        conversation_id = excluded.conversation_id,
        context_change = excluded.context_change
      where token_events.occurred_at is not excluded.occurred_at
        or token_events.input_tokens is not excluded.input_tokens
        or token_events.output_tokens is not excluded.output_tokens
        or token_events.cached_input_tokens is not excluded.cached_input_tokens
        or token_events.cache_creation_input_tokens is not excluded.cache_creation_input_tokens
        or token_events.reasoning_output_tokens is not excluded.reasoning_output_tokens
        or token_events.total_tokens is not excluded.total_tokens
        or token_events.source_turn_id is not excluded.source_turn_id
        or token_events.model is not excluded.model
        or token_events.estimated_cost_usd is not excluded.estimated_cost_usd
        or token_events.conversation_id is not excluded.conversation_id
        or token_events.context_change is not excluded.context_change
    `;
    for (const event of persistedTokenEvents) {
      tx.run(
        tokenEventSql,
        session.sessionKey,
        event.dedupeKey,
        Math.max(0, Math.trunc(event.timestamp)),
        event.inputTokens,
        event.outputTokens,
        event.cachedInputTokens,
        event.cacheCreationInputTokens ?? 0,
        event.reasoningOutputTokens,
        event.totalTokens,
        event.sourceTurnId ?? null,
        event.model,
        event.estimatedCostUsd,
        event.conversationId ?? null,
        event.contextChange ? JSON.stringify(event.contextChange) : null,
      );
    }

    const branchTag = branchTagName(session.gitBranch);
    if (branchTag) addTagWithTx(tx, session.sessionKey, branchTag);
  });
}

export async function upsertIndexedSessionSummary(
  database: SqliteSessionDatabase,
  session: IndexedSession,
  messageCount: number,
  tokenEvents?: readonly TokenUsageEvent[],
  messageEvents?: readonly SessionMessageEvent[],
  searchUpdate?: SshSearchUpdate | SshSearchCheckpoint,
): Promise<void> {
  const persistedTokenEvents = tokenEvents?.map(normalizePersistedTokenEvent);
  const tokenUsage = tokenUsageFromEvents(persistedTokenEvents ?? [], session.tokenUsage);
  const estimatedCostUsd = sessionEstimatedCostUsd(persistedTokenEvents ?? [], session.tokenUsage);
  const modelUsageJson = serializeModelUsageJson(persistedTokenEvents ?? []);
  const environmentId = session.environmentId || "local";
  const now = Date.now();
  await database.transaction(async (tx) => {
    tx.run(
      `
        insert or ignore into environments (
          id, kind, label, auth_mode, enabled, sync_state, created_at, updated_at
        )
        values (?, ?, ?, 'none', 1, 'idle', ?, ?)
      `,
      environmentId,
      session.environmentKind || (environmentId === "local" ? "local" : "ssh"),
      session.environmentLabel || (environmentId === "local" ? "Local" : environmentId),
      now,
      now,
    );
    tx.run(
      `
        insert into sessions (
          session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
          original_title, first_question, started_at, file_mtime_ms, file_size,
          pr_url, pr_number, message_count, turn_count, input_tokens, output_tokens,
          cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, total_tokens, estimated_cost_usd, model_usage_json, indexed_at,
          content_indexed_mtime_ms, content_indexed_size, is_subagent, parent_session_id,
          forked_from_id, forked_from_ordinal_exclusive
        )
        values (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, 0, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?
        )
        on conflict (session_key) do update set
          raw_id = excluded.raw_id,
          source = excluded.source,
          environment_id = excluded.environment_id,
          storage_environment_id = excluded.storage_environment_id,
          project_path = excluded.project_path,
          file_path = excluded.file_path,
          original_title = excluded.original_title,
          first_question = excluded.first_question,
          started_at = excluded.started_at,
          file_mtime_ms = excluded.file_mtime_ms,
          file_size = excluded.file_size,
          pr_url = excluded.pr_url,
          pr_number = excluded.pr_number,
          message_count = excluded.message_count,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cached_input_tokens = excluded.cached_input_tokens,
          cache_creation_input_tokens = excluded.cache_creation_input_tokens,
          reasoning_output_tokens = excluded.reasoning_output_tokens,
          total_tokens = excluded.total_tokens,
          estimated_cost_usd = excluded.estimated_cost_usd,
          model_usage_json = excluded.model_usage_json,
          indexed_at = excluded.indexed_at,
          is_subagent = excluded.is_subagent,
          parent_session_id = excluded.parent_session_id,
          forked_from_id = excluded.forked_from_id,
          forked_from_ordinal_exclusive = excluded.forked_from_ordinal_exclusive,
          source_available = 1
      `,
      session.sessionKey,
      session.rawId,
      session.source,
      environmentId,
      session.storageEnvironmentId || environmentId,
      normalizeProjectPath(session.projectPath),
      session.filePath,
      session.originalTitle,
      session.firstQuestion,
      Math.max(0, Math.trunc(session.timestamp)),
      session.fileMtimeMs,
      session.fileSize,
      session.prUrl,
      session.prNumber,
      Math.max(0, Math.floor(messageCount)),
      tokenUsage.inputTokens,
      tokenUsage.outputTokens,
      tokenUsage.cachedInputTokens,
      tokenUsage.cacheCreationInputTokens ?? 0,
      tokenUsage.reasoningOutputTokens,
      tokenUsage.totalTokens,
      estimatedCostUsd,
      modelUsageJson,
      now,
      session.isSubagent ? 1 : 0,
      session.parentSessionId ?? null,
      session.forkedFromId ?? null,
      session.forkedFromOrdinalExclusive ?? null,
    );

    if (searchUpdate) {
      const current = tx.get<{ digest: string | null }>(
        "select ssh_search_digest as digest from sessions where session_key = ?", session.sessionKey,
      );
      const expected = "previousDigest" in searchUpdate ? searchUpdate.previousDigest : searchUpdate.digest;
      if ((current?.digest ?? null) !== expected) {
        throw new Error("Another SSH index update committed first. Sync again.");
      }
    }
    if (searchUpdate && "messages" in searchUpdate) {
      tx.run("delete from ssh_search_messages where session_key = ? and message_index >= ?", session.sessionKey, searchUpdate.offset);
      for (const [index, message] of searchUpdate.messages.entries()) {
        tx.run("insert into ssh_search_messages(session_key, message_index, role, content) values (?, ?, ?, ?)",
          session.sessionKey, searchUpdate.offset + index, message.role, message.content);
      }
      tx.run(`update sessions set ssh_search_digest = ?,
        content_indexed_mtime_ms = case when ssh_search_digest is not null then 0 else content_indexed_mtime_ms end
        where session_key = ?`, searchUpdate.digest, session.sessionKey);
    }

    if (persistedTokenEvents !== undefined) {
      tx.run("delete from token_events where session_key = ?", session.sessionKey);
      for (const event of persistedTokenEvents) {
        tx.run(
          `
            insert into token_events (
              session_key, dedupe_key, occurred_at, input_tokens, output_tokens,
              cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens, total_tokens,
              source_turn_id, model, estimated_cost_usd, conversation_id, context_change
            )
            values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          session.sessionKey,
          event.dedupeKey,
          Math.max(0, Math.trunc(event.timestamp)),
          event.inputTokens,
          event.outputTokens,
          event.cachedInputTokens,
          event.cacheCreationInputTokens ?? 0,
          event.reasoningOutputTokens,
          event.totalTokens,
          event.sourceTurnId ?? null,
          event.model,
          event.estimatedCostUsd,
          event.conversationId ?? null,
          event.contextChange ? JSON.stringify(event.contextChange) : null,
        );
      }
    }
    if (messageEvents !== undefined) {
      tx.run("delete from session_message_events where session_key = ?", session.sessionKey);
      for (const event of messageEvents) {
        tx.run(
          `
            insert into session_message_events (
              session_key, message_index, occurred_at
            )
            values (?, ?, ?)
          `,
          session.sessionKey,
          event.index,
          Math.max(0, Math.trunc(event.timestamp)),
        );
      }
    }
    const branchTag = branchTagName(session.gitBranch);
    if (branchTag) addTagWithTx(tx, session.sessionKey, branchTag);
  });
}

export async function migrateSessionKeyPreservingUserState(
  database: SqliteSessionDatabase,
  legacyKey: string,
  targetKey: string,
): Promise<boolean> {
  if (!legacyKey || !targetKey || legacyKey === targetKey) return false;
  return database.transaction(async (tx) => {
    const legacy = tx.get<{
      custom_title: string | null;
      favorited: number | boolean;
      hidden: number | boolean;
      last_opened_at: number | null;
      last_resumed_at: number | null;
      ai_summary: string | null;
      ai_summary_model: string | null;
      ai_summary_at: number | null;
      ai_summary_basis: number | string | null;
      ai_summary_content_digest: string | null;
      codex_history_mode: string | null;
      codex_tool_call_state: string | null;
    }>(
      `
        select custom_title, favorited, hidden, last_opened_at, last_resumed_at,
          ai_summary, ai_summary_model, ai_summary_at, ai_summary_basis,
          ai_summary_content_digest,
          codex_history_mode, codex_tool_call_state
        from local_sessions
        where session_key = ?
      `,
      legacyKey,
    );
    if (!legacy) return false;
    const target = tx.get<{ session_key: string }>(
      "select session_key from local_sessions where session_key = ?",
      targetKey,
    );

    if (!target) {
      tx.run(
        `
          insert into sessions (
            session_key, raw_id, source, environment_id, storage_environment_id, project_path, file_path,
            original_title, first_question, started_at, file_mtime_ms, file_size,
            pr_url, pr_number, custom_title, favorited, hidden,
            last_opened_at, last_resumed_at, message_count, turn_count,
            input_tokens, output_tokens, cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens,
            total_tokens, estimated_cost_usd, model_usage_json, indexed_at, is_subagent, parent_session_id,
            ai_summary, ai_summary_model, ai_summary_at, ai_summary_basis,
            summary_content_digest, ai_summary_content_digest,
            codex_history_mode, codex_tool_call_state
          )
          select
            ?, raw_id, source, environment_id, storage_environment_id, ${normalizedProjectPathSql("sessions.project_path")}, file_path,
            original_title, first_question, started_at, file_mtime_ms, file_size,
            pr_url, pr_number, custom_title, favorited, hidden,
            last_opened_at, last_resumed_at, message_count, turn_count,
            input_tokens, output_tokens, cached_input_tokens, cache_creation_input_tokens, reasoning_output_tokens,
            total_tokens, estimated_cost_usd, model_usage_json, indexed_at, is_subagent, parent_session_id,
            ai_summary, ai_summary_model, ai_summary_at, ai_summary_basis,
            summary_content_digest, ai_summary_content_digest,
            codex_history_mode, codex_tool_call_state
          from local_sessions sessions
          where session_key = ?
        `,
        targetKey,
        legacyKey,
      );
      for (const table of [
        "session_raw_events",
        "session_message_events",
        "session_turns",
        "token_events",
        "session_tags",
      ]) {
        tx.run(
          `update ${table} set session_key = ? where session_key = ?`,
          targetKey,
          legacyKey,
        );
      }
    } else {
      const legacyOpened = legacy.last_opened_at;
      const legacyResumed = legacy.last_resumed_at;
      tx.run(
        `
          update sessions
          set
            custom_title = coalesce(custom_title, ?),
            favorited = case when favorited = 1 or ? = 1 then 1 else 0 end,
            hidden = case when hidden = 1 or ? = 1 then 1 else 0 end,
            last_opened_at = case
              when last_opened_at is null then ?
              when ? is null then last_opened_at
              when last_opened_at >= ? then last_opened_at
              else ?
            end,
            last_resumed_at = case
              when last_resumed_at is null then ?
              when ? is null then last_resumed_at
              when last_resumed_at >= ? then last_resumed_at
              else ?
            end,
            ai_summary = coalesce(ai_summary, ?),
            ai_summary_model = case when ai_summary is null then ? else ai_summary_model end,
            ai_summary_at = case when ai_summary is null then ? else ai_summary_at end,
            ai_summary_basis = case when ai_summary is null then ? else ai_summary_basis end,
            ai_summary_content_digest = case when ai_summary is null then ? else ai_summary_content_digest end,
            codex_history_mode = coalesce(codex_history_mode, ?),
            codex_tool_call_state = coalesce(codex_tool_call_state, ?)
          where session_key = ? and team_snapshot_key is null
        `,
        legacy.custom_title,
        legacy.favorited ? 1 : 0,
        legacy.hidden ? 1 : 0,
        legacyOpened,
        legacyOpened,
        legacyOpened,
        legacyOpened,
        legacyResumed,
        legacyResumed,
        legacyResumed,
        legacyResumed,
        legacy.ai_summary,
        legacy.ai_summary_model,
        legacy.ai_summary_at,
        legacy.ai_summary_basis === null ? null : numberValue(legacy.ai_summary_basis),
        legacy.ai_summary_content_digest,
        legacy.codex_history_mode,
        legacy.codex_tool_call_state,
        targetKey,
      );
      tx.run(
        `
          insert or ignore into session_tags (session_key, tag_id)
          select ?, tag_id
          from session_tags
          where session_key = ?
        `,
        targetKey,
        legacyKey,
      );
    }
    tx.run(
      `
        update session_migrations
        set source_session_key = ?
        where source_session_key = ?
      `,
      targetKey,
      legacyKey,
    );
    tx.run(
      `
        update session_sync_bindings
        set local_session_key = ?
        where local_session_key = ?
          and not exists (
            select 1
            from session_sync_bindings as target_binding
            where target_binding.local_session_key = ?
          )
      `,
      targetKey,
      legacyKey,
      targetKey,
    );
    tx.run("delete from session_sync_bindings where local_session_key = ?", legacyKey);
    tx.run("delete from sessions where session_key = ? and team_snapshot_key is null", legacyKey);
    return true;
  });
}
