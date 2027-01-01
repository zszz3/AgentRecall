import type { SQLInputValue } from "node:sqlite";
import type { RawHarnessCallRecord } from "../harness-observability";
import type { ModelCallChange, SessionSource } from "../types";
import type { SqliteDatabase } from "./database";
import { numberValue, timeValue } from "./session-records";

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function tokenSourceDedupePriority(source: SessionSource): number {
  if (source === "codex-cli" || source === "claude-cli") return 1;
  if (source === "codex-app" || source === "claude-app") return 2;
  return 9;
}

/**
 * Reads the latest model calls of the matching sessions, counting a call that several sessions
 * recorded once. Predicates refer to `events` and `sessions`.
 */
export function readModelCalls(
  database: SqliteDatabase,
  { since, until, predicates, limit, sessionKeys }: {
    since: number | null;
    until: number;
    predicates: readonly string[];
    limit: number;
    sessionKeys?: readonly string[];
  },
): RawHarnessCallRecord[] {
  const scopedKeysSql = sessionKeys && sessionKeys.length > 0
    ? `events.session_key in (${sessionKeys.map(sqlStringLiteral).join(", ")})`
    : null;
  const whereClauses = [
    ...(scopedKeysSql ? [scopedKeysSql] : []),
    ...(since === null ? [] : ["events.occurred_at >= ? and events.occurred_at <= ?"]),
    ...predicates,
  ];
  const params: SQLInputValue[] = since === null ? [] : [since, until];
  // When restricted to a handful of sessions (such as Recent Agents), `+events.occurred_at`
  // prevents SQLite's ORDER BY ... LIMIT heuristic from scanning months of `token_events_time_idx`
  // backwards across all sessions instead of seeking `token_events_session_time_idx`.
  const orderBySql = scopedKeysSql ? "+events.occurred_at desc" : "events.occurred_at desc";

  const rawRows = database.all<{
    source: SessionSource;
    session_key: string;
    dedupe_key: string | null;
    occurred_at: number | string;
    model: string | null;
    conversation_id: string | null;
    context_change: string | null;
    input_tokens: number | string;
    cached_input_tokens: number | string;
    cache_creation_input_tokens: number | string;
    output_tokens: number | string;
    reasoning_output_tokens: number | string;
    total_tokens: number | string;
    estimated_cost_usd: number | string | null;
    is_subagent: number | boolean;
  }>(
    `
      select
        sessions.source as source,
        events.session_key as session_key,
        events.dedupe_key as dedupe_key,
        events.occurred_at as occurred_at,
        events.model as model,
        events.conversation_id as conversation_id,
        events.context_change as context_change,
        events.input_tokens as input_tokens,
        events.cached_input_tokens as cached_input_tokens,
        max(events.cache_creation_input_tokens, 0) as cache_creation_input_tokens,
        events.output_tokens as output_tokens,
        events.reasoning_output_tokens as reasoning_output_tokens,
        events.total_tokens as total_tokens,
        events.estimated_cost_usd as estimated_cost_usd,
        sessions.is_subagent as is_subagent
      from token_events events
      join local_sessions sessions on sessions.session_key = events.session_key
      ${whereClauses.length > 0 ? `where ${whereClauses.join(" and ")}` : ""}
      order by ${orderBySql}
      limit ${limit}
    `,
    ...params,
  );
  const deduped = new Map<
    string,
    {
      record: RawHarnessCallRecord;
      totalTokens: number;
      priority: number;
    }
  >();

  for (let index = 0; index < rawRows.length; index += 1) {
    const row = rawRows[index]!;
    const key = row.dedupe_key && row.dedupe_key.length > 0 ? row.dedupe_key : `__row_${index}`;
    const occurredAtMs = timeValue(row.occurred_at);
    const totalTokens = numberValue(row.total_tokens);
    const priority = tokenSourceDedupePriority(row.source);
    const existing = deduped.get(key);
    if (existing) {
      const beatsExisting =
        totalTokens > existing.totalTokens
        || (totalTokens === existing.totalTokens
          && (priority < existing.priority
            || (priority === existing.priority && occurredAtMs < existing.record.occurredAtMs)));
      if (!beatsExisting) continue;
    }
    deduped.set(key, {
      record: {
        source: row.source,
        sessionKey: row.session_key,
        occurredAtMs,
        model: row.model,
        conversationId: row.conversation_id,
        contextChange: row.context_change === null ? null : JSON.parse(row.context_change) as ModelCallChange,
        inputTokens: numberValue(row.input_tokens),
        cachedInputTokens: numberValue(row.cached_input_tokens),
        cacheCreationInputTokens: numberValue(row.cache_creation_input_tokens),
        outputTokens: numberValue(row.output_tokens),
        reasoningOutputTokens: numberValue(row.reasoning_output_tokens),
        totalTokens,
        ...(row.estimated_cost_usd !== null ? { estimatedCostUsd: numberValue(row.estimated_cost_usd) } : {}),
        isSubagent: row.is_subagent === true || numberValue(row.is_subagent) === 1,
      },
      totalTokens,
      priority,
    });
  }

  return [...deduped.values()].map((entry) => entry.record);
}
