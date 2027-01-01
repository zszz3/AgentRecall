import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type {
  SearchOptions,
  SessionMatchHit,
  SessionModelFilter,
  SessionMessage,
  SessionSearchPage,
  SessionSearchResult,
  SessionSourceFilter,
} from "../types";
import { AGENT_RECALL_INVOCATION_SURFACES } from "../../shared/runtime-invocation";
import { LIVE_SESSION_INACTIVITY_TIMEOUT_MS } from "../refresh-policy";
import { escapeLike, parseSearchClauses } from "../session-search-query";
import { isSessionSource, SESSION_SOURCE_DESCRIPTORS } from "../session-sources";
import { canonicalModelName } from "../model-pricing";
import { rankedModelEvents } from "./model-events";
import type { SqliteDatabase } from "./database";
import {
  SQLITE_AGENTRECALL_CREATED_SESSION_SQL,
  SQLITE_RUNTIME_SESSION_BINDING_MATCH_SQL,
  SQLITE_SESSION_ACTIVITY_SQL,
  SQLITE_SESSION_SELECT_SQL,
  agentProjectMatcher,
  canUseFts5Trigram,
  fts5TrigramQuery,
  hydrateSqliteSession,
  isoValue,
  normalizedProjectPathSql,
  numberValue,
  projectPathMatchVariants,
  searchSnippet,
  searchTerms,
  sqliteAutomaticTaskSql,
  sqliteAvailableSourcesSql,
  sqliteSessionOriginPredicate,
  type SqliteSessionRow,
} from "./session-records";

const MAX_TURN_HITS = 3;
// Between a phrase in the title and a body match. After about two and a half months of age decay, a
// scattered title match no longer outranks a new body match.
const TITLE_TERMS_SCORE = 400;

const LIVE_SESSION_KEY_SQL = `
  case
    when sessions.source = 'claude-internal' then 'claude:' || sessions.raw_id
    when sessions.source = 'codex-internal' then 'codex:' || sessions.raw_id
${SESSION_SOURCE_DESCRIPTORS
  .filter((descriptor) => descriptor.liveFamily !== null)
  .map((descriptor) => `    when sessions.source = '${descriptor.id}' then '${descriptor.liveFamily}:' || sessions.raw_id`)
  .join("\n")}
    else null
  end
`;

function agentRecallCreatedSurfaceSql(): string {
  return `
    exists (
      select 1
      from runtime_session_bindings bindings
      join runtime_invocations invocations
        on invocations.id = bindings.invocation_id
      where ${SQLITE_RUNTIME_SESSION_BINDING_MATCH_SQL}
        and bindings.relation = 'created'
        and invocations.initiator = 'agentrecall'
        and invocations.surface = ?
    )
  `;
}

// Keep one entry per (clause, turn). Repeated IDs give the best-turn score on the
// requested page, while distinct clauses can cover a session across several turns.
function buildTurnMatchesCte(clauses: readonly string[]): { sql: string; params: SQLInputValue[] } {
  if (clauses.length === 0) return { sql: "", params: [] };
  const params: SQLInputValue[] = [];
  const matches = clauses.map((clause, index) => {
    const columns = `turns.session_key, turns.id, ${index} as term`;
    if (/^\p{Script=Han}{1,2}$/u.test(clause)) {
      // Pending turns have no postings. Include them in the same read snapshot.
      params.push(clause, clause);
      return `select ${columns}
        from session_turns_han
        join session_turns turns on turns.rowid = session_turns_han.rowid
        where session_turns_han match ?
        union all
        select ${columns}
        from session_turns_han_pending pending
        cross join session_turns turns on turns.rowid = pending.turn_rowid
        where instr(turns.search_text, ?) > 0`;
    }
    if (canUseFts5Trigram(clause)) {
      params.push(fts5TrigramQuery(clause));
      return `select ${columns}
        from session_turns_fts
        join session_turns turns on turns.rowid = session_turns_fts.rowid
        where session_turns_fts match ?`;
    }
    params.push(`%${escapeLike(clause)}%`);
    return `select ${columns} from session_turns turns where turns.search_text like ? escape '\\'`;
  });
  return {
    sql: `turn_matches as materialized (
      select session_key, json_group_array(id) as turn_ids
      from (${matches.join(" union all ")})
      group by session_key
      ${clauses.length > 1 ? `having count(distinct term) = ${clauses.length}` : ""}
    ),`,
    params,
  };
}

function titleHasEveryTerm(clauses: readonly string[], title: string): string {
  return `(${clauses.map(() => `${title} like ? escape '\\'`).join(" and ")})`;
}

// Rank before LIMIT so an older exact match cannot fall out of the agent's response.
// Each term contributes its turn ID once, so only IDs repeated for all terms need message reads.
function agentMatchRank(clauses: readonly string[], title: string, params: SQLInputValue[]): string {
  if (clauses.length === 1) {
    const [term] = clauses;
    // Skip ordinary lowercase words. Only compare ASCII token boundaries for code-like terms.
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(term) || !/[A-Z0-9_]/u.test(term)) return "";
    // A GLOB starting with a character class after '*' tries every character. Accept
    // whitespace-delimited hits and reject embedded prefixes before paying that cost.
    const suffix = `${term.toLowerCase()}[^a-z0-9_]*`;
    const pattern = `*[^a-z0-9_]${suffix}`;
    params.push(pattern, `% ${escapeLike(term)} %`, `*${suffix}`, pattern);
    return `(' ' || ${title} || ' ') glob ? or exists (
      select 1 from json_each(candidates.turn_ids) hits
      cross join turn_messages m on m.turn_id = hits.value
      where m.role in ('user', 'assistant') and (
        (' ' || m.content || ' ') like ? escape '\\'
        or ((lower(m.content) || ' ') glob ? and (' ' || lower(m.content) || ' ') glob ?)
      )
    )`;
  }
  const phrase = clauses.join(" ");
  const everyTerm = clauses.map(term => `%${escapeLike(term)}%`);
  params.push(`%${escapeLike(phrase)}%`, fts5TrigramQuery(phrase), ...everyTerm, ...everyTerm);
  return `case when ${title} like ? escape '\\' or (candidates.turn_ids is not null and sessions.session_key in (
    select turns.session_key from session_turns_fts
    join session_turns turns on turns.rowid = session_turns_fts.rowid
    where session_turns_fts match ?
  )) then 3 else (
    with hits as materialized (
      select value from json_each(candidates.turn_ids)
      group by value having count(*) = ${clauses.length}
    )
    select case when ${titleHasEveryTerm(clauses, title)} or exists (
      select 1 from hits cross join turn_messages m on m.turn_id = hits.value
      where m.role in ('user', 'assistant') and ${clauses.map(() => "m.content like ? escape '\\'").join(" and ")}
    ) then 2 when exists (select 1 from hits) then 1 else 0 end
  ) end`;
}

/** The `source` filter value a row answers to: app and CLI copies of Claude Code or Codex share one value. */
function sourceFilterValueSql(column: string): string {
  return `
    case
      when ${column} in ('claude-cli', 'claude-app') then 'claude'
      when ${column} in ('codex-cli', 'codex-app') then 'codex'
      else ${column}
    end
  `;
}

/**
 * Local (non team-cache) Session rows joined to their environment. Related copies of one Session within a
 * source family are ranked so that only one of them has `source_rank = 1`; the list reads that row only.
 */
function rankedSessionRowsSql(
  excludeEmptyCodexSessions: boolean | undefined,
  includeAvailableSources: boolean,
  scope = "",
): string {
  return `
    from (
      select
        base_sessions.rowid as session_rowid,
        ${includeAvailableSources ? `${sqliteAvailableSourcesSql("base_sessions")} as base_available_sources,` : ""}
        row_number() over (
          partition by
            base_sessions.environment_id,
            base_sessions.raw_id,
            ${normalizedProjectPathSql("base_sessions.project_path")},
            base_sessions.is_subagent,
            base_sessions.parent_session_id,
            ${sourceFilterValueSql("base_sessions.source")}
          order by base_sessions.session_key
        ) as source_rank
      from sessions base_sessions
      where base_sessions.team_snapshot_key is null
      ${scope}
      ${excludeEmptyCodexSessions
        ? "and (base_sessions.message_count > 0 or base_sessions.source not in ('codex-cli', 'codex-app', 'tcodex-cli'))"
        : ""}
    ) ranked
    join sessions on sessions.rowid = ranked.session_rowid
    join environments on environments.id = sessions.environment_id
  `;
}

function sessionVisibilityFilters(options: Pick<SearchOptions, "visibility" | "excludeSubagents">): string[] {
  const filters = [
    options.visibility === "hidden"
      ? "sessions.hidden = 1"
      : options.visibility === "favorites"
        ? "sessions.hidden = 0 and sessions.favorited = 1"
        : "sessions.hidden = 0",
  ];
  if (options.excludeSubagents) filters.push("sessions.is_subagent = 0");
  return filters;
}

export class SqliteSessionSearchRepository {
  constructor(private readonly database: SqliteDatabase) {}

  /** The overview includes every environment. Hook lookups only need local source families. */
  async listSyncCandidates(rawId?: string, transcriptPath?: string | null): Promise<SessionSearchResult[]> {
    const params: SQLInputValue[] = [];
    let scope = "";
    if (rawId !== undefined) {
      // Rank the whole family even when the transcript belongs to a non-representative copy.
      const ids = transcriptPath
        ? "select ? union select raw_id from local_sessions where file_path in (?, ?)"
        : "?";
      scope = `and base_sessions.environment_id = 'local' and base_sessions.raw_id in (${ids})`;
      params.push(rawId);
      if (transcriptPath) params.push(transcriptPath, path.resolve(transcriptPath));
    }
    const rows = this.database.all<SqliteSessionRow>(`
      select ${SQLITE_SESSION_SELECT_SQL}
      ${rankedSessionRowsSql(false, false, scope)}
      where ranked.source_rank = 1 and sessions.hidden = 0
      order by sessions.favorited desc, last_activity_at desc, sessions.session_key
    `, ...params);
    return rows.map((row) => hydrateSqliteSession(row));
  }

  async searchSessions(options: SearchOptions = {}): Promise<SessionSearchResult[]> {
    return this.searchRows(options, "list").sessions;
  }

  /**
   * Lists the `source` filter values for which the default Sessions list returns at least one Session. It
   * reads the same ranked rows and visibility predicates as {@link searchSessionPage}, so a listed value
   * never filters to an empty list and a value with Sessions is never left out. Project, environment, tag,
   * date and query filters are not applied: the result describes what the index holds, not the current view.
   */
  async listDetectedSources(
    options: Pick<SearchOptions, "origin" | "excludeSubagents" | "excludeEmptyCodexSessions"> = {},
  ): Promise<SessionSourceFilter[]> {
    const filters = sessionVisibilityFilters(options);
    const originFilter = sqliteSessionOriginPredicate(options.origin);
    if (originFilter) filters.push(originFilter);
    const rows = this.database.all<{ source_filter: string }>(`
      select distinct ${sourceFilterValueSql("sessions.source")} as source_filter
      ${rankedSessionRowsSql(options.excludeEmptyCodexSessions, false)}
      where ranked.source_rank = 1
        and ${filters.join(" and ")}
    `);
    // Rows of a source this build no longer recognizes cannot be chosen as a filter value.
    return [
      ...new Set(
        rows.flatMap(({ source_filter: value }): SessionSourceFilter[] =>
          value === "qoder-ide"
            ? ["qoder"]
            : value === "claude" || value === "codex" || isSessionSource(value)
              ? [value]
              : []),
      ),
    ];
  }

  private modelSessionKeys({ model, range }: SessionModelFilter): string[] {
    const { sql, params } = rankedModelEvents(range, "sessions");
    const rows = this.database.all<{ session_key: string; model: string }>(
      `select distinct session_key, model from (${sql}) where row_rank = 1`, ...params,
    );
    const keys = new Set<string>();
    for (const row of rows) {
      if (canonicalModelName(row.model) === model) keys.add(row.session_key);
    }
    return [...keys];
  }

  private searchPlan(options: SearchOptions) {
    const query = options.query?.trim() || "";
    const clauses = parseSearchClauses(query);
    const terms = searchTerms(clauses);
    const nowMs = Date.now();

    const baseFilters = sessionVisibilityFilters(options);
    const baseFilterParams: SQLInputValue[] = [];

    // Environment partitions source families, so restrict the window input before ranking.
    let scope = "";
    if (options.environmentId && options.environmentId !== "all") {
      scope = "and base_sessions.environment_id = ?";
      baseFilterParams.push(options.environmentId);
    }

    if (options.modelUsage) {
      // The desktop lists main sessions only. UNION folds shared ancestors and stops parent cycles.
      const matches = options.excludeSubagents ? `
        with recursive owners(session_key) as (
          select value from json_each(?)
          union
          select parent.session_key
          from owners
          join local_sessions child on child.session_key = owners.session_key
          join local_sessions parent on parent.environment_id = child.environment_id
            and parent.source = child.source and parent.raw_id = child.parent_session_id
          where child.is_subagent = 1 and child.hidden = 0
        )
        select session_key from owners
      ` : "select value from json_each(?)";
      baseFilters.push(`sessions.session_key in (${matches})`);
      baseFilterParams.push(JSON.stringify(this.modelSessionKeys(options.modelUsage)));
    }

    if (options.projectPath === "") {
      baseFilters.push("trim(sessions.project_path) = ''");
    } else if (options.projectPath) {
      const matches = options.agentSearch ? agentProjectMatcher(options.projectPath) : null;
      const variants = matches
        ? this.database.all<{ project_path: string }>("select distinct project_path from sessions")
          .map((row) => row.project_path).filter(matches)
        : projectPathMatchVariants(options.projectPath);
      if (variants.length === 1) {
        baseFilters.push("sessions.project_path = ?");
        baseFilterParams.push(variants[0]);
      } else {
        baseFilters.push("sessions.project_path in (select value from json_each(?))");
        baseFilterParams.push(JSON.stringify(variants));
      }
    }

    if (options.source && options.source !== "all") {
      if (options.source === "claude") {
        baseFilters.push("exists (select 1 from json_each(ranked.base_available_sources) where value in ('claude-cli', 'claude-app'))");
      } else if (options.source === "codex") {
        baseFilters.push("exists (select 1 from json_each(ranked.base_available_sources) where value in ('codex-cli', 'codex-app'))");
      } else if (options.source === "qoder") {
        // The Qoder filter also covers sessions from the legacy Qoder IDE layout.
        baseFilters.push("exists (select 1 from json_each(ranked.base_available_sources) where value in ('qoder', 'qoder-ide'))");
      } else {
        baseFilters.push("exists (select 1 from json_each(ranked.base_available_sources) where value = ?)");
        baseFilterParams.push(options.source);
      }
    }

    const hasDateFrom = Number.isFinite(options.dateFrom);
    const hasDateTo = Number.isFinite(options.dateTo);
    if (hasDateFrom || hasDateTo) {
      const activityConds: string[] = [];
      const activityParams: SQLInputValue[] = [];
      const tokenConds: string[] = [];
      const tokenParams: SQLInputValue[] = [];
      if (hasDateFrom) {
        const fromMs = Math.trunc(options.dateFrom as number);
        activityConds.push(`${SQLITE_SESSION_ACTIVITY_SQL} >= ?`);
        activityParams.push(fromMs);
        tokenConds.push("te.occurred_at >= ?");
        tokenParams.push(fromMs);
      }
      if (hasDateTo) {
        const toMs = Math.trunc(options.dateTo as number);
        activityConds.push(`${SQLITE_SESSION_ACTIVITY_SQL} <= ?`);
        activityParams.push(toMs);
        tokenConds.push("te.occurred_at <= ?");
        tokenParams.push(toMs);
      }
      const childClause = options.excludeSubagents
        ? ` or exists (
            select 1
            from sessions child
            join token_events te on te.session_key = child.session_key
            where child.environment_id = sessions.environment_id
              and child.source = sessions.source
              and child.parent_session_id = sessions.raw_id
              and child.is_subagent = 1
              and child.hidden = 0
              and ${tokenConds.join(" and ")}
          )`
        : "";
      baseFilters.push(`(
        (${activityConds.join(" and ")})
        or exists (
          select 1 from token_events te
          where te.session_key = sessions.session_key
            and ${tokenConds.join(" and ")}
        )${childClause}
      )`);
      baseFilterParams.push(...activityParams, ...tokenParams);
      if (options.excludeSubagents) baseFilterParams.push(...tokenParams);
    }

    if (options.tag) {
      baseFilters.push(`
        exists (
          select 1
          from session_tags filter_session_tags
          join tags filter_tags on filter_tags.id = filter_session_tags.tag_id
          where filter_session_tags.session_key = sessions.session_key
            and filter_tags.name = ?
        )
      `);
      baseFilterParams.push(options.tag);
    }

    const callerIds = options.callerSessionIds?.length ? JSON.stringify(options.callerSessionIds) : null;
    const liveKeys = [...new Set(options.liveSessionKeys ?? [])].filter(Boolean);
    if (options.liveStatus) {
      if (liveKeys.length === 0 && options.liveStatus === "open") {
        baseFilters.push("0");
      } else if (liveKeys.length > 0) {
        const placeholders = liveKeys.map(() => "?").join(", ");
        const activeAfter = nowMs - LIVE_SESSION_INACTIVITY_TIMEOUT_MS;
        baseFilters.push(
          options.liveStatus === "open"
            ? `(${LIVE_SESSION_KEY_SQL} in (${placeholders}) and ${SQLITE_SESSION_ACTIVITY_SQL} > ?)`
            : `(${LIVE_SESSION_KEY_SQL} is null or ${LIVE_SESSION_KEY_SQL} not in (${placeholders}) or ${SQLITE_SESSION_ACTIVITY_SQL} <= ?)`,
        );
        baseFilterParams.push(...liveKeys, activeAfter);
      }
    }

    const turnMatchesCte = buildTurnMatchesCte(clauses);
    const turnMatchesJoin = clauses.length > 0
      ? `left join turn_matches on turn_matches.session_key = sessions.session_key
          and (sessions.ssh_search_digest is null or (sessions.content_indexed_mtime_ms = sessions.file_mtime_ms
            and sessions.content_indexed_size = sessions.file_size))`
      : "";

    if (clauses.length > 0) {
      const metadataText = `
        concat_ws(
          ' ',
          sessions.custom_title,
          sessions.original_title,
          sessions.first_question,
          sessions.project_path,
          sessions.raw_id,
          sessions.ai_summary
        )
      `;
      const metadataPredicates = clauses.map((clause) => {
        if (canUseFts5Trigram(clause)) {
          baseFilterParams.push(fts5TrigramQuery(clause));
          baseFilterParams.push(fts5TrigramQuery(clause));
          return `(ranked.session_rowid in (select rowid from sessions_fts where sessions_fts match ?)
            or sessions.session_key in (select body.session_key from ssh_search_fts
              join ssh_search_messages body on body.rowid = ssh_search_fts.rowid where ssh_search_fts match ?))`;
        }
        baseFilterParams.push(`%${escapeLike(clause)}%`);
        baseFilterParams.push(`%${escapeLike(clause)}%`);
        return `(${metadataText} like ? escape '\\' or sessions.session_key in
          (select session_key from ssh_search_messages where content like ? escape '\\'))`;
      });
      baseFilters.push(`(turn_matches.turn_ids is not null or (${metadataPredicates.join(" and ")}))`);
    }

    const pageFilters: string[] = [];
    const pageParams: SQLInputValue[] = [];
    if (options.invocationSurface && options.invocationSurface !== "all") {
      if (!AGENT_RECALL_INVOCATION_SURFACES.includes(options.invocationSurface)) {
        throw new Error(`Unsupported Runtime invocation surface: ${options.invocationSurface}`);
      }
      pageFilters.push(agentRecallCreatedSurfaceSql());
      pageParams.push(options.invocationSurface);
    }
    const originFilter = sqliteSessionOriginPredicate(options.origin);
    if (originFilter) pageFilters.push(originFilter);
    if (options.excludeAutomatic && options.origin !== "automatic") {
      pageFilters.push(`not (${sqliteAutomaticTaskSql} and not (${SQLITE_AGENTRECALL_CREATED_SESSION_SQL}))`);
    }

    const sortBy = options.sortBy ?? "smart";
    let rankingColumns = "";
    let agentRank = "";
    const rankingParams: SQLInputValue[] = [];
    if (sortBy !== "created" && clauses.length > 0) {
      const smartQuery = clauses.join(" ").toLocaleLowerCase();
      const exactQuery = smartQuery;
      const prefixQuery = `${escapeLike(smartQuery)}%`;
      const containsQuery = `%${escapeLike(smartQuery)}%`;
      const titleText = "lower(coalesce(nullif(sessions.custom_title, ''), nullif(sessions.original_title, ''), nullif(sessions.first_question, ''), ''))";
      const relevanceSql = `
        case
          when ${titleText} = ? then 1000
          when ${titleText} like ? escape '\\' then 700
          when ${titleText} like ? escape '\\' then 500
          ${clauses.length > 1 ? `when ${titleHasEveryTerm(clauses, titleText)} then ${TITLE_TERMS_SCORE}` : ""}
          else 0
        end
        + case when lower(sessions.first_question) like ? escape '\\' then 300 else 0 end
        + case when candidates.turn_ids is not null then 120 else 0 end
        + case when (
            lower(sessions.project_path) like ? escape '\\'
            or lower(sessions.raw_id) like ? escape '\\'
          ) then 50 else 0 end
        + case when sessions.favorited = 1 then 25 else 0 end
      `;
      const relevanceValues: SQLInputValue[] = [
        exactQuery,
        prefixQuery,
        containsQuery,
        ...(clauses.length > 1 ? clauses.map((clause) => `%${escapeLike(clause)}%`) : []),
        containsQuery,
        containsQuery,
        containsQuery,
      ];
      if (sortBy === "smart") {
        if (options.agentSearch) agentRank = agentMatchRank(clauses, titleText, rankingParams);
        rankingColumns = `
          ${agentRank ? `(${agentRank}) as agent_rank,` : ""}
          (
            (${relevanceSql})
            * (
              0.08
              + 0.92 * power(
                0.5,
                max(
                  0.0,
                  (? - (${SQLITE_SESSION_ACTIVITY_SQL})) / 86400000.0
                ) / 30.0
              )
            )
            * case when sessions.favorited = 1 then 1.2 else 1.0 end
          ) as smart_score,
        `;
        rankingParams.push(...relevanceValues, nowMs);
      } else {
        rankingColumns = `(${relevanceSql}) as relevance_score,`;
        rankingParams.push(...relevanceValues);
      }
    }

    const favoriteOrder = options.prioritizeFavorites === false
      || sortBy === "created"
      || clauses.length > 0
      ? ""
      : "sessions.favorited desc,";
    const liveOrderParams: SQLInputValue[] = [];
    const callerOrder = callerIds ? "sessions.raw_id in (select value from json_each(?))," : "";
    if (callerIds) liveOrderParams.push(callerIds);
    const liveOrder = !options.liveStatus && clauses.length === 0 && liveKeys.length > 0
      ? `case when ${LIVE_SESSION_KEY_SQL} in (${liveKeys.map((key) => {
          liveOrderParams.push(key);
          return "?";
        }).join(", ")}) then 0 else 1 end,`
      : "";

    const limit = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit as number)) : 200;
    const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset as number)) : 0;

    const primarySort = sortBy === "created"
      ? "sessions.started_at asc"
      : sortBy === "activity"
        ? clauses.length > 0
          ? "relevance_score desc, last_activity_at desc"
          : "last_activity_at desc"
        : clauses.length > 0
          ? `${agentRank ? "agent_rank desc, " : ""}smart_score desc, last_activity_at desc`
          : "last_activity_at desc";

    const needsAvailableSources = Boolean(options.source && options.source !== "all");
    const baseSql = `
      ${rankedSessionRowsSql(options.excludeEmptyCodexSessions, needsAvailableSources, scope)}
      ${turnMatchesJoin}
      where ranked.source_rank = 1
        and ${baseFilters.join(" and ")}
    `;

    return { baseSql, baseFilterParams, pageFilter: pageFilters.join(" and "), pageParams, turnMatchesCte,
      rankingColumns, callerOrder, liveOrder, favoriteOrder, primarySort, rankingParams, liveOrderParams,
      limit, offset, terms, clauses, query };
  }

  localQuestionScope(options: SearchOptions) {
    const { baseSql, baseFilterParams, pageFilter, pageParams } = this.searchPlan({
      ...options, query: "", environmentId: "local", excludeSubagents: true, excludeEmptyCodexSessions: true,
    });
    return { sql: pageFilter ? `${baseSql} and ${pageFilter}` : baseSql, params: [...baseFilterParams, ...pageParams] };
  }

  private searchRows(options: SearchOptions, mode: "list" | "page") {
    const { baseSql, baseFilterParams, pageFilter, pageParams, turnMatchesCte,
      rankingColumns, callerOrder, liveOrder, favoriteOrder, primarySort, rankingParams, liveOrderParams,
      limit, offset, terms, clauses, query } = this.searchPlan(options);

    const withTurns = clauses.length > 0;
    const candidateJoin = "from candidates join sessions on sessions.rowid = candidates.session_rowid";
    const counts = mode === "page" ? `
      counts as (
        select
          count(*) ${pageFilter ? `filter (where ${pageFilter})` : ""} as total_count,
          count(*) filter (where ${sqliteSessionOriginPredicate("automatic")}) as automatic_count,
          count(*) filter (where ${SQLITE_AGENTRECALL_CREATED_SESSION_SQL}) as agentrecall_count,
          count(*) as all_count,
          ${AGENT_RECALL_INVOCATION_SURFACES.map((surface) =>
            `count(*) filter (where ${agentRecallCreatedSurfaceSql()}) as ${surface}_count`).join(",\n          ")}
        ${candidateJoin}
      ),` : "";
    // Limit before loading turn bodies, tags and invocation history. The counts
    // row survives an empty page, including offsets beyond the last match.
    const rows = this.database.all<SqliteSessionRow & { turn_ids?: string | null }>(
      `
        with ${turnMatchesCte.sql}
        candidates as ${mode === "page" ? "materialized" : ""} (
          select ranked.session_rowid ${withTurns ? ", turn_matches.turn_ids" : ""}
          ${baseSql}
        ),
        ${counts}
        selected as (
          select candidates.*,
            ${rankingColumns}
            ${SQLITE_SESSION_ACTIVITY_SQL} as last_activity_at
          ${candidateJoin}
          ${pageFilter ? `where ${pageFilter}` : ""}
          order by ${callerOrder}${liveOrder} ${favoriteOrder} ${primarySort}, sessions.session_key
          limit ? offset ?
        ),
        page as (
          select selected.*, row_number() over () as position from selected
        )
        select
          ${mode === "page" ? "counts.*," : ""}
          ${withTurns ? `
            page.turn_ids,
            best_turn.id as best_turn_id,
            best_turn.turn_index as best_turn_index,
            best_turn.source_message_index as best_source_message_index,
            best_turn.started_at as best_turn_started_at,
            best_turn.search_text as best_turn_search_text,
            (select count(distinct value) from json_each(page.turn_ids)) as turn_match_count,` : ""}
          ${SQLITE_SESSION_SELECT_SQL}
        from ${mode === "page" ? "counts left join page on true left join" : "page join"}
          sessions on sessions.rowid = page.session_rowid
        left join environments on environments.id = sessions.environment_id
        ${withTurns ? `left join session_turns best_turn on best_turn.id = (
          select turns.id
          from (select value, count(*) as score from json_each(page.turn_ids) group by value) hits
          join session_turns turns on turns.id = hits.value
          order by hits.score desc, (turns.user_text like ? escape '\\') desc, turns.turn_index desc
          limit 1
        )` : ""}
        order by page.position
      `,
      ...turnMatchesCte.params,
      ...baseFilterParams,
      ...(mode === "page" ? [...pageParams, ...AGENT_RECALL_INVOCATION_SURFACES] : []),
      ...rankingParams,
      ...pageParams,
      ...liveOrderParams,
      limit,
      offset,
      ...(withTurns ? [`%${escapeLike(clauses[0])}%`] : []),
    );

    const pageRows = rows.filter((row) => row.session_key !== null);
    const sessions = pageRows.map((row) => hydrateSqliteSession(row, terms));
    if (withTurns) {
      const turnIds = pageRows.flatMap((row) => row.turn_ids ? JSON.parse(row.turn_ids) as string[] : []);
      this.attachMessageHits(sessions, turnIds, clauses, terms, query, options.agentSearch);
    }
    return { sessions, offset, countsRow: rows[0] };
  }

  async searchSessionPage(options: SearchOptions = {}): Promise<SessionSearchPage> {
    const { sessions, offset, countsRow } = this.searchRows(options, "page");
    const all = numberValue(countsRow.all_count);
    const agentRecall = numberValue(countsRow.agentrecall_count);
    const automatic = numberValue(countsRow.automatic_count);
    const originCounts = { all, agentRecall, automatic, ordinary: all - agentRecall - automatic };
    const totalCount = numberValue(countsRow.total_count);

    return {
      sessions,
      totalCount,
      hasMore: offset + sessions.length < totalCount,
      originCounts,
      invocationSurfaceCounts: {
        workflow: numberValue(countsRow.workflow_count),
        evaluation: numberValue(countsRow.evaluation_count),
        team_chat: numberValue(countsRow.team_chat_count),
        agent: numberValue(countsRow.agent_count),
        skill: numberValue(countsRow.skill_count),
        system: numberValue(countsRow.system_count),
        all: numberValue(countsRow.agentrecall_count),
      },
    };
  }

  private attachMessageHits(
    sessions: SessionSearchResult[],
    turnIds: readonly string[],
    clauses: readonly string[],
    terms: readonly string[],
    query: string,
    agentSearch = false,
  ): void {
    const sshSessions = sessions.filter((session) => session.environmentKind === "ssh" && !session.bestTurn);
    if (turnIds.length === 0 && sshSessions.length === 0) return;

    const params: SQLInputValue[] = [JSON.stringify(turnIds)];
    const messagePredicates = clauses.map((clause) => {
      params.push(`%${escapeLike(clause)}%`);
      return "messages.content like ? escape '\\'";
    });

    const rows = this.database.all<MessageRow>(
      `
        select
          turns.session_key,
          turns.id as turn_id,
          turns.turn_index,
          messages.source_message_index as source_message_index,
          messages.role,
          messages.content,
          messages.occurred_at
        from session_turns turns
        join turn_messages messages on messages.turn_id = turns.id
        where turns.id in (select value from json_each(?))
          and messages.role in ('user', 'assistant')
          and (${messagePredicates.join(" or ")})
        union all
        select messages.session_key, null, null, messages.message_index, messages.role, messages.content, events.occurred_at
        from ssh_search_messages messages
        left join session_message_events events on events.session_key = messages.session_key and events.message_index = messages.message_index
        where messages.session_key in (select value from json_each(?)) and (${messagePredicates.join(" or ")})
        order by session_key, turn_index, source_message_index
      `,
      ...params,
      JSON.stringify(sshSessions.map((session) => session.sessionKey)),
      ...clauses.map((clause) => `%${escapeLike(clause)}%`),
    );

    const sessionsByKey = new Map(sessions.map((session) => [session.sessionKey, session]));
    const phrase = query
      .replace(/"/gu, "")
      .replace(/\bAND\b/giu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .toLocaleLowerCase();
    const evidenceTerms = agentSearch ? [...new Set(terms)] : terms;
    const rowsBySession = new Map<string, RankedMessage[]>();
    for (const row of rows) {
      const normalized = row.content.replace(/\s+/gu, " ").trim().toLocaleLowerCase();
      const matchedTerms = evidenceTerms.filter((term) => normalized.includes(term));
      if (matchedTerms.length === 0) continue;
      const phraseMatched = phrase.length > 0 && normalized.includes(phrase);
      const ranked = {
        ...row,
        matchedTerms: phraseMatched
          ? [phrase, ...matchedTerms.filter((term) => term !== phrase)]
          : matchedTerms,
        rank: phraseMatched ? 3 : matchedTerms.length === evidenceTerms.length ? 2 : 1,
      };
      const group = rowsBySession.get(row.session_key);
      if (group) group.push(ranked);
      else rowsBySession.set(row.session_key, [ranked]);
    }

    for (const [sessionKey, sessionRows] of rowsBySession) {
      const session = sessionsByKey.get(sessionKey);
      if (!session) continue;
      session.messageMatchCount = sessionRows.length;
      const pairedTurn = agentSearch && session.bestTurn && session.bestTurn.matchedTerms.length > 1
        ? session.bestTurn.turnId : undefined;
      sessionRows.sort((left, right) =>
        right.rank - left.rank
        || right.matchedTerms.length - left.matchedTerms.length
        || Number(right.turn_id === pairedTurn) - Number(left.turn_id === pairedTurn)
        || numberValue(left.source_message_index) - numberValue(right.source_message_index));
      const shown = agentSearch && evidenceTerms.length > 1
        ? agentEvidence(sessionRows, evidenceTerms, phrase)
        : turnEvidence(sessionRows, phrase, agentSearch);
      for (const row of shown) {
        const hit: SessionMatchHit = {
          messageIndex: numberValue(row.source_message_index),
          role: row.role,
          timestamp: isoValue(row.occurred_at),
          snippet: row.snippet,
          matchedTerms: row.matchedTerms,
          ...(row.turn_id ? { turnId: row.turn_id, turnIndex: numberValue(row.turn_index) } : {}),
        };
        session.matchHits?.push(hit);
      }
      session.matchSnippet ??= session.matchHits?.[0]?.snippet ?? null;
    }
  }
}

type MessageRow = {
  session_key: string;
  turn_id: string | null;
  turn_index: number | string | null;
  source_message_index: number | string;
  role: SessionMessage["role"];
  content: string;
  occurred_at: number | string | null;
};
type RankedMessage = MessageRow & { matchedTerms: string[]; rank: number };
type Evidence = RankedMessage & { snippet: string };

function turnEvidence(rows: RankedMessage[], phrase: string, deduplicate: boolean) {
  const seenTurnIds = new Set<string>();
  const bestPerTurn: Evidence[] = [];
  for (const row of rows) {
    if (row.turn_id && seenTurnIds.has(row.turn_id)) continue;
    const snippet = searchSnippet(row.content, [phrase, ...row.matchedTerms].filter(Boolean));
    if (deduplicate && bestPerTurn.some(hit => hit.snippet === snippet)) continue;
    if (row.turn_id) seenTurnIds.add(row.turn_id);
    bestPerTurn.push({ ...row, snippet });
    if (bestPerTurn.length >= MAX_TURN_HITS) break;
  }
  return bestPerTurn.sort((left, right) => numberValue(left.source_message_index) - numberValue(right.source_message_index));
}

// Agent callers get at most three excerpts. Count terms actually visible in each
// excerpt, so a distant match in the same message can still earn a second excerpt.
function agentEvidence(rows: RankedMessage[], terms: readonly string[], phrase: string) {
  const missing = new Set(terms);
  const shown: Evidence[] = [];
  while (shown.length < MAX_TURN_HITS && missing.size > 0) {
    let best: Evidence | undefined;
    let score = -1;
    for (const row of rows) {
      const targets = row.matchedTerms.filter(term => missing.has(term));
      if (!targets.length || targets.length <= score) continue;
      const snippet = searchSnippet(row.content, row.rank === 3 && !shown.length ? [phrase] : targets);
      if (shown.some(hit => hit.snippet === snippet)) continue;
      const lower = snippet.toLocaleLowerCase();
      const matchedTerms = row.matchedTerms.filter(term => lower.includes(term));
      const gain = matchedTerms.filter(term => missing.has(term)).length;
      if (gain <= score) continue;
      best = { ...row, snippet, matchedTerms };
      score = gain;
      if (score === missing.size) break;
    }
    if (!best || (score === 0 && shown.length > 0)) break;
    shown.push(best);
    for (const term of best.matchedTerms) missing.delete(term);
  }
  return shown;
}
