import { parseSearchClauses } from "../session-search-query";
import type { SearchOptions, SessionMatchHit, SessionMessage, SessionSearchResult } from "../types";
import type { SqliteDatabase } from "./database";
import {
  SESSION_METADATA_TEXT_SQL,
  SQLITE_SESSION_SELECT_SQL,
  hydrateSqliteSession,
  isoValue,
  searchSnippet,
  turnsContainingSql,
  type SqliteSessionRow,
} from "./session-records";

/** With this many sessions that contain every word, the others are not needed. */
const ENOUGH_FULL_MATCHES = 5;
const MAX_RESULTS = 10;
/** Share of the query's weight a session must contain. Below it only common words match. */
const MIN_COVERAGE = 0.4;
/** Bounds the work for a pasted text. */
const MAX_PIECES = 32;
const MAX_HITS = 3;

/**
 * Words and Han character pairs of the query. Agents join words ("上传到workspace") or coin
 * compounds, so a clause that occurs nowhere as a whole can still point at the right session.
 */
function queryPieces(clauses: readonly string[]): string[] {
  const pieces = new Set<string>();
  for (const [run] of clauses.join(" ").toLowerCase().matchAll(/\p{Script=Han}+|[a-z0-9_]+/gu)) {
    const chars = [...run];
    if (!/^\p{Script=Han}/u.test(run)) {
      if (run.length > 1) pieces.add(run);
    } else if (chars.length < 3) pieces.add(run);
    else for (let index = 1; index < chars.length; index++) pieces.add(chars[index - 1] + chars[index]);
  }
  return [...pieces].slice(0, MAX_PIECES);
}

/** The longest parts of the query that the text contains, for highlighting. */
function matchedParts(clauses: readonly string[], text: string): string[] {
  const parts = new Set<string>();
  for (const [run] of clauses.join(" ").toLowerCase().matchAll(/\p{Script=Han}+|[a-z0-9_]+/gu)) {
    const chars = [...run];
    if (!/^\p{Script=Han}/u.test(run)) {
      if (run.length > 1 && text.includes(run)) parts.add(run);
      continue;
    }
    for (let start = 0; start < chars.length;) {
      let end = start;
      while (end < chars.length && text.includes(chars.slice(start, end + 1).join(""))) end++;
      if (end - start > 1 || (end > start && chars.length === 1)) parts.add(chars.slice(start, end).join(""));
      start = Math.max(end, start + 1);
    }
  }
  return [...parts];
}

/**
 * Finds the closest sessions when few contain every word, best first, each with the words it lacks.
 * A rare word counts more than a common one, and words found in one turn count twice. A single word
 * is not relaxed, and neither is a query that uses quotes or AND to ask for exact matches.
 */
export function partialSessionMatches(
  db: SqliteDatabase,
  options: SearchOptions,
  full: readonly SessionSearchResult[],
  filterScope: () => { sql: string; params: Parameters<SqliteDatabase["all"]>[1][] },
): SessionSearchResult[] {
  const query = options.query ?? "";
  const clauses = parseSearchClauses(query);
  const limit = Math.min(options.limit ?? MAX_RESULTS, MAX_RESULTS) - full.length;
  if (clauses.length < 2 || /"|(?:^|\s)AND(?:\s|$)/u.test(query) || full.length >= ENOUGH_FULL_MATCHES || limit <= 0) return [];
  const pieces = queryPieces(clauses);
  if (!pieces.length) return [];

  const turnMatches = pieces.map(turnsContainingSql);
  const scope = filterScope();
  const ranked = db.all<{ session_key: string; turn_ids: string; turn_count: number; weights: string }>(`
    with hits as materialized (
      ${turnMatches.map(({ sql }) => sql).join(" union all ")}
      union all
      select metadata.session_key, null, pieces.key
      from (select sessions.session_key, lower(${SESSION_METADATA_TEXT_SQL}) as text from sessions) metadata
      join json_each(?) pieces on instr(metadata.text, pieces.value) > 0
    ),
    size as materialized (select count(*) + 1.0 as sessions from sessions),
    weights as materialized (
      -- A word found nowhere cannot tell sessions apart, so it weighs no more than one found once.
      select pieces.key as term, max(0, ln(size.sessions / (max(count(distinct hits.session_key), 1) + 0.5))) as weight
      from json_each(?) pieces cross join size left join hits on hits.term = pieces.key
      group by pieces.key
    ),
    turns as materialized (
      select session_key, id, sum(weight) as score from hits join weights using (term)
      where id is not null group by session_key, id
    ),
    best_turns as materialized (select session_key, max(score) as score, count(*) as turn_count from turns group by session_key),
    covered as materialized (
      select session_key, sum(weight) as score
      from (select distinct session_key, term from hits) join weights using (term)
      group by session_key
      having sum(weight) >= ? * (select sum(weight) from weights) and sum(weight) > 0
    )
    select covered.session_key, coalesce(best_turns.turn_count, 0) as turn_count,
      (select json_group_array(id) from (
        select id from turns where turns.session_key = covered.session_key order by score desc, id limit ${MAX_HITS}
      )) as turn_ids,
      (select json_group_object(term, weight) from weights) as weights
    from covered
    left join best_turns on best_turns.session_key = covered.session_key
    join sessions activity on activity.session_key = covered.session_key
    where covered.session_key in (select sessions.session_key ${scope.sql})
      and covered.session_key not in (select value from json_each(?))
      and activity.raw_id not in (select value from json_each(?))
    order by (covered.score + coalesce(best_turns.score, 0))
      * (0.9 + 0.1 * power(0.5, max(0.0, ? - activity.last_activity_at) / 86400000.0 / 30.0)) desc, covered.session_key
    limit ?
  `,
  ...turnMatches.flatMap(({ params }) => params), JSON.stringify(pieces), JSON.stringify(pieces), MIN_COVERAGE,
  ...scope.params, JSON.stringify(full.map((session) => session.sessionKey)), JSON.stringify(options.callerSessionIds ?? []),
  Date.now(), limit);

  return ranked.map(({ session_key: sessionKey, turn_ids: turnIds, turn_count: turnCount, weights }) => {
    const row = db.get<SqliteSessionRow>(`select ${SQLITE_SESSION_SELECT_SQL}
      from sessions join environments on environments.id = sessions.environment_id where sessions.session_key = ?`, sessionKey)!;
    const session = hydrateSqliteSession(row);
    const matchHits = turnHits(db, JSON.parse(turnIds) as string[], clauses, pieces, JSON.parse(weights) as Record<string, number>);
    return {
      ...session, matchHits, matchSnippet: matchHits[0]?.snippet ?? null, messageMatchCount: matchHits.length,
      turnMatchCount: turnCount, missingTerms: missingTerms(db, sessionKey, clauses),
    };
  });
}

/** One excerpt per turn, cut around the rarest word of its best message. */
function turnHits(
  db: SqliteDatabase, turnIds: readonly string[], clauses: readonly string[], pieces: readonly string[], weights: Record<string, number>,
): SessionMatchHit[] {
  return turnIds.flatMap((turnId): SessionMatchHit[] => {
    const messages = db.all<{ turn_index: number; message_index: number; role: SessionMessage["role"]; content: string; occurred_at: number | null }>(`
      select turns.turn_index, messages.source_message_index as message_index, messages.role, messages.content, messages.occurred_at
      from session_turns turns join turn_messages messages on messages.turn_id = turns.id
      where turns.id = ? and messages.role in ('user', 'assistant') order by messages.source_message_index
    `, turnId);
    let best: { message: typeof messages[number]; score: number; rarest: string } | undefined;
    for (const message of messages) {
      const text = message.content.toLowerCase();
      const found = pieces.flatMap((piece, term) => text.includes(piece) ? [{ piece, weight: weights[term] }] : []);
      if (!found.length) continue;
      const score = found.reduce((sum, { weight }) => sum + weight, 0);
      if (score > (best?.score ?? -1)) {
        best = { message, score, rarest: found.reduce((left, right) => right.weight > left.weight ? right : left).piece };
      }
    }
    if (!best) return [];
    const snippet = searchSnippet(best.message.content, [best.rarest]);
    return [{
      turnId, turnIndex: best.message.turn_index, messageIndex: best.message.message_index, role: best.message.role,
      timestamp: isoValue(best.message.occurred_at), snippet, matchedTerms: matchedParts(clauses, snippet.toLowerCase()),
    }];
  });
}

function missingTerms(db: SqliteDatabase, sessionKey: string, clauses: readonly string[]): string[] {
  return db.all<{ value: string }>(`
    select clauses.value from json_each(?) clauses join sessions on sessions.session_key = ?
    where instr(lower(${SESSION_METADATA_TEXT_SQL}), lower(clauses.value)) = 0 and not exists (
      select 1 from session_turns turns
      where turns.session_key = sessions.session_key and instr(lower(turns.search_text), lower(clauses.value)) > 0
    ) order by clauses.key
  `, JSON.stringify(clauses), sessionKey).map(({ value }) => value);
}
