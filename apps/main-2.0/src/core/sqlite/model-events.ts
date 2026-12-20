import type { SessionStats } from "../types";

export const TOKEN_DEDUPE_ORDER_SQL = `
  events.total_tokens desc,
  case sessions.source
    when 'codex-cli' then 1
    when 'claude-cli' then 1
    when 'codex-app' then 2
    when 'claude-app' then 2
    else 9
  end,
  events.occurred_at
`;

/** Apply the time window before deduplication. Filtering by model first could promote a losing copy. */
export function rankedModelEvents(
  range: SessionStats["range"],
  projection: "usage" | "sessions",
  predicates: readonly string[] = [],
) {
  const where = [
    "events.model is not null",
    "trim(events.model) <> ''",
    ...(range.since === null ? [] : ["events.occurred_at between ? and ?"]),
    ...predicates,
  ];
  const sql = `
    select events.model, events.session_key,
      ${projection === "usage" ? `
        sessions.is_subagent, events.input_tokens, events.output_tokens, events.cached_input_tokens,
        events.cache_creation_input_tokens, events.reasoning_output_tokens, events.total_tokens,
        events.estimated_cost_usd,` : ""}
      row_number() over (
        partition by events.dedupe_key order by ${TOKEN_DEDUPE_ORDER_SQL}
      ) as row_rank
    from token_events events
    join local_sessions sessions on sessions.session_key = events.session_key
    where ${where.join(" and ")}
  `;
  return { sql, params: range.since === null ? [] : [Math.trunc(range.since), Math.trunc(range.until)] };
}
