import type { SQLInputValue } from "node:sqlite";
import {
  analyzeHarnessObservability,
  normalizeHarnessFamily,
  summarizeSessionPromptCalls,
  type RawHarnessCallRecord,
  type RawHarnessTurnHealthRecord,
} from "../harness-observability";
import { canonicalModelName, estimateTokenCostBreakdown } from "../model-pricing";
import type {
  AgentObservabilityDetail,
  HarnessObservabilityCard,
  ObservabilitySessionRow,
  ObservabilityToolStat,
  RecentAgentObservability,
  SessionDailyTokenUsage,
  SessionPeriodModelStats,
  SessionSource,
  SessionTraceSpan,
  SessionStats,
  SessionStatsOptions,
  SessionStatsPeriod,
  SessionStatsSummary,
  SessionStatsTrend,
  SessionStatsTrendBucket,
  SessionStatsTrendGranularity,
} from "../types";
import { diagnoseTurns, type DiagnosticTurn } from "../session-observability";
import { diagnosticColumns, diagnosticFeatures, type DiagnosticColumns } from "./diagnostic-features";
import type { SqliteDatabase } from "./database";
import { TOKEN_DEDUPE_ORDER_SQL } from "./model-events";
import {
  nullableIsoValue,
  normalizedTokenUsage,
  numberValue,
  sqliteReportedContextWindowSql,
  sqliteSessionOriginPredicate,
  timeValue,
} from "./session-records";

/** The observability page reads far more calls than the Workbench cards; the page reports when this cap is hit. */
const MAX_OBSERVABILITY_PAGE_EVENTS = 250_000;

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Extracts the MCP server from `mcp__server__tool` (Claude Code, Codex) or `server:tool` names. */
function parseMcpServerName(toolName: string): string | null {
  if (toolName.startsWith("mcp__")) {
    const server = toolName.slice(5).split("__")[0];
    return server ? server : null;
  }
  const colon = toolName.indexOf(":");
  return colon > 0 ? toolName.slice(0, colon) : null;
}

function tokenSourceDedupePriority(source: SessionSource): number {
  if (source === "codex-cli" || source === "claude-cli") return 1;
  if (source === "codex-app" || source === "claude-app") return 2;
  return 9;
}

interface StatsRange {
  period: SessionStatsPeriod;
  since: number | null;
  until: number;
}

interface StatsTrendWindow {
  since: number;
  until: number;
  granularity: SessionStatsTrendGranularity;
  buckets: SessionStatsTrendBucket[];
}

function resolveStatsRange(options: SessionStatsOptions, now: number): StatsRange {
  const period = options.period ?? "today";
  if (period === "allTime") return { period, since: null, until: now };
  if (period === "today") {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    return { period, since: date.getTime(), until: now };
  }
  const days = period === "thirtyDay" ? 30 : 7;
  return { period, since: now - days * 24 * 60 * 60 * 1000, until: now };
}

function resolvePreviousStatsRange(range: StatsRange): StatsRange | null {
  if (range.period === "allTime" || range.since === null) return null;
  if (range.period === "today") {
    const since = new Date(range.since);
    since.setDate(since.getDate() - 1);
    const until = new Date(range.until);
    until.setDate(until.getDate() - 1);
    return { period: range.period, since: since.getTime(), until: until.getTime() };
  }
  const until = range.since - 1;
  return {
    period: range.period,
    since: until - (range.until - range.since),
    until,
  };
}

function resolveStatsTrendWindow(
  period: SessionStatsPeriod,
  now: number,
): StatsTrendWindow | null {
  if (period === "allTime") return null;
  const granularity: SessionStatsTrendGranularity = period === "today"
    ? "day"
    : period === "sevenDay"
      ? "week"
      : "month";
  const currentStart = startOfTrendBucket(now, granularity);
  const firstStart = addTrendBuckets(currentStart, granularity, -29);
  const buckets = Array.from({ length: 30 }, (_, index) => {
    const start = addTrendBuckets(firstStart, granularity, index);
    return {
      start,
      end: addTrendBuckets(start, granularity, 1) - 1,
      label: formatTrendBucketLabel(start, granularity),
      totalTokens: 0,
    };
  });
  return {
    since: buckets[0]?.start ?? currentStart,
    until: now,
    granularity,
    buckets,
  };
}

function startOfTrendBucket(
  timestamp: number,
  granularity: SessionStatsTrendGranularity,
): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  if (granularity === "week") {
    const day = date.getDay();
    date.setDate(date.getDate() + (day === 0 ? -6 : 1 - day));
  } else if (granularity === "month") {
    date.setDate(1);
  }
  return date.getTime();
}

function addTrendBuckets(
  timestamp: number,
  granularity: SessionStatsTrendGranularity,
  amount: number,
): number {
  const date = new Date(timestamp);
  if (granularity === "day") date.setDate(date.getDate() + amount);
  else if (granularity === "week") date.setDate(date.getDate() + amount * 7);
  else date.setMonth(date.getMonth() + amount);
  return date.getTime();
}

function formatTrendBucketLabel(
  timestamp: number,
  granularity: SessionStatsTrendGranularity,
): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  if (granularity === "month") return `${date.getFullYear()}-${month}`;
  return `${month}-${String(date.getDate()).padStart(2, "0")}`;
}

interface DailyRangeBucket extends Pick<SessionDailyTokenUsage, "dayStart" | "dayEndExclusive"> {
  dayKey: string;
}

interface DailyUsageAggregateRow extends Record<string, unknown> {
  day_key: string;
  input_tokens: number | string;
  output_tokens: number | string;
  cached_input_tokens: number | string;
  cache_creation_input_tokens: number | string;
  reasoning_output_tokens: number | string;
  total_tokens: number | string;
}

interface ModelTokenAggregateRow extends Record<string, unknown> {
  model: string;
  session_key: string;
  is_subagent: number | boolean;
  call_count: number | string;
  input_tokens: number | string;
  output_tokens: number | string;
  cached_input_tokens: number | string;
  cache_creation_input_tokens: number | string;
  reasoning_output_tokens: number | string;
  total_tokens: number | string;
  reported_cost_usd: number | string;
  unpriced_input_tokens: number | string;
  unpriced_output_tokens: number | string;
  unpriced_cached_input_tokens: number | string;
  unpriced_cache_creation_input_tokens: number | string;
  unpriced_reasoning_output_tokens: number | string;
}

const DAILY_ROLLUP_TZ_META_KEY = "tz_signature";
const MAX_INCREMENTAL_DIRTY_DAYS = 31;

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function localDayRange(dayKey: string): { start: number; endExclusive: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dayKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const start = new Date(year, month, day, 0, 0, 0, 0);
  const end = new Date(year, month, day + 1, 0, 0, 0, 0);
  return { start: start.getTime(), endExclusive: end.getTime() };
}

function localTimezoneSignature(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  const jan = new Date(2026, 0, 1).getTimezoneOffset();
  const jul = new Date(2026, 6, 1).getTimezoneOffset();
  return `${tz}:${jan}:${jul}`;
}

function dailyRanges(now: number, count: number): DailyRangeBucket[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return Array.from({ length: count }, (_, index) => {
    const start = new Date(today);
    start.setDate(today.getDate() - (count - 1 - index));
    const end = new Date(start);
    end.setDate(start.getDate() + 1);
    return {
      dayKey: localDayKey(start),
      dayStart: start.getTime(),
      dayEndExclusive: end.getTime(),
    };
  });
}

function emptyStatsSummary(): SessionStatsSummary {
  return {
    sessionCount: 0,
    messageCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  };
}

export class SqliteSessionStatsRepository {
  constructor(private readonly database: SqliteDatabase) {}

  async getStats(
    options: SessionStatsOptions = {},
    now = Date.now(),
  ): Promise<SessionStats> {
    const range = resolveStatsRange(options, now);
    const originPredicate = sqliteSessionOriginPredicate(options.origin);
    // Subagent sessions stay out of session and message counts, but their model
    // calls were billed, so token totals always include them. Calls a subagent
    // repeated from its parent share the parent's dedupe key and count once.
    const tokenPredicates = originPredicate ? [originPredicate] : [];
    const sessionPredicates = [
      ...(options.excludeSubagents ? ["sessions.is_subagent = 0"] : []),
      ...tokenPredicates,
    ];
    const excludeSubagentSessions = Boolean(options.excludeSubagents);
    const { total, bySource, modelTokenRows } = this.aggregateStatsAndModelTokensForRange(
      range,
      sessionPredicates,
      tokenPredicates,
      excludeSubagentSessions,
      true,
    );
    const byModel = this.buildModelStatsFromTokenRows(range, tokenPredicates, modelTokenRows);
    let byHarness: HarnessObservabilityCard[] | undefined;
    let observability: AgentObservabilityDetail | undefined;
    if (options.includeObservability) {
      const harnessResult = this.aggregateHarnessStatsForRange(
        range,
        tokenPredicates,
        MAX_OBSERVABILITY_PAGE_EVENTS,
      );
      byHarness = harnessResult.byHarness;
      observability = this.aggregateObservabilityDetailForRange(
        range,
        tokenPredicates,
        harnessResult.calls,
        harnessResult.callLimitReached,
      );
    }
    const tokenAnd = tokenPredicates.map((predicate) => `and ${predicate}`).join(" ");

    const historyDays = options.dailyHistoryDays === 30
      || options.dailyHistoryDays === 90
      || options.dailyHistoryDays === 180
      || options.dailyHistoryDays === 365
      ? options.dailyHistoryDays
      : 7;
    const days = dailyRanges(now, historyDays);
    const dailyRows = this.queryDailyUsageRows(days, Math.trunc(now), tokenAnd);

    const dailyTotals = new Map(days.map((day) => [day.dayKey, normalizedTokenUsage()]));
    for (const row of dailyRows) {
      const usage = dailyTotals.get(row.day_key);
      if (!usage) continue;
      usage.inputTokens += numberValue(row.input_tokens);
      usage.outputTokens += numberValue(row.output_tokens);
      usage.cachedInputTokens += numberValue(row.cached_input_tokens);
      const cacheCreated = numberValue(row.cache_creation_input_tokens);
      if (cacheCreated > 0) usage.cacheCreationInputTokens = (usage.cacheCreationInputTokens ?? 0) + cacheCreated;
      usage.reasoningOutputTokens += numberValue(row.reasoning_output_tokens);
      usage.totalTokens += numberValue(row.total_tokens);
    }
    const dailyTokenUsage = days.map<SessionDailyTokenUsage>((day) => ({
      dayStart: day.dayStart,
      dayEndExclusive: day.dayEndExclusive,
      ...dailyTotals.get(day.dayKey)!,
    }));

    const previousRange = resolvePreviousStatsRange(range);
    const previousTotal = previousRange
      ? this.aggregateStatsAndModelTokensForRange(
          previousRange,
          sessionPredicates,
          tokenPredicates,
          excludeSubagentSessions,
          false,
        ).total
      : null;

    return {
      total,
      bySource,
      byModel,
      ...(byHarness ? { byHarness } : {}),
      ...(observability ? { observability } : {}),
      dailyTokenUsage,
      range,
      previousTotal,
    };
  }

  /**
   * Reads the latest `sessionsPerAgent` main sessions of each of the `maxAgents` most recently used
   * agents. Each agent's calls are analysed from the start of its oldest selected session, so tool
   * statistics may also include other sessions of that agent active in the same window.
   */
  async getRecentAgentObservability(
    { sessionsPerAgent, minTurns, maxAgents }: { sessionsPerAgent: number; minTurns: number; maxAgents: number },
    now = Date.now(),
  ): Promise<RecentAgentObservability> {
    const sessionRows = this.database.all<{
      session_key: string;
      raw_id: string;
      source: SessionSource;
      started_at: number | string | null;
      last_active: number | string | null;
    }>(
      `
        select session_key, raw_id, source, started_at, coalesce(file_mtime_ms, started_at) as last_active
        from local_sessions
        where is_subagent = 0 and hidden = 0 and total_tokens > 0 and turn_count >= ?
        order by coalesce(file_mtime_ms, started_at) desc
      `,
      minTurns,
    );
    const byHarness = new Map<string, { sources: Set<SessionSource>; sessionKeys: string[]; rawIds: string[]; since: number }>();
    for (const row of sessionRows) {
      const harnessId = normalizeHarnessFamily(row.source).id;
      let entry = byHarness.get(harnessId);
      if (!entry) {
        if (byHarness.size >= maxAgents) continue;
        entry = { sources: new Set(), sessionKeys: [], rawIds: [], since: Number.POSITIVE_INFINITY };
        byHarness.set(harnessId, entry);
      }
      if (entry.sessionKeys.length >= sessionsPerAgent) continue;
      entry.sources.add(row.source);
      entry.sessionKeys.push(row.session_key);
      entry.rawIds.push(row.raw_id);
      const startedAt = timeValue(row.started_at ?? row.last_active);
      if (startedAt > 0) entry.since = Math.min(entry.since, startedAt);
    }

    const agents: RecentAgentObservability["agents"] = [];
    for (const [harnessId, entry] of byHarness) {
      // Resolve subagent session_keys upfront via sessions_subagent_parent_idx so downstream
      // token_events, session_turns, and trace_spans queries drive from a single indexed
      // `session_key IN (...)` list instead of an OR predicate that forces multi-month scans.
      const list = (values: Iterable<string>) => [...values].map(sqlStringLiteral).join(", ");
      const subagentRows = this.database.all<{ session_key: string }>(
        `
          select session_key
          from local_sessions
          where is_subagent = 1
            and parent_session_id is not null
            and parent_session_id in (${list(entry.rawIds)})
            and source in (${list(entry.sources)})
        `,
      );
      const scopedSessionKeys = [
        ...entry.sessionKeys,
        ...subagentRows.map((row) => row.session_key),
      ];
      const predicates = [`sessions.session_key in (${list(scopedSessionKeys)})`];
      const range: StatsRange = {
        period: "allTime",
        since: Number.isFinite(entry.since) ? entry.since : null,
        until: now,
      };
      const { calls, callLimitReached } = this.aggregateHarnessStatsForRange(
        range,
        predicates,
        MAX_OBSERVABILITY_PAGE_EVENTS,
        scopedSessionKeys,
      );
      agents.push({
        harnessId,
        sessionKeys: entry.sessionKeys,
        detail: this.aggregateObservabilityDetailForRange(
          range,
          predicates,
          calls,
          callLimitReached,
          scopedSessionKeys,
        ),
      });
    }
    return { agents };
  }

  private queryDailyUsageRows(
    days: readonly DailyRangeBucket[],
    untilMs: number,
    tokenAnd: string,
  ): DailyUsageAggregateRow[] {
    if (days.length === 0) return [];
    if (!tokenAnd && this.syncDailyTokenUsage()) {
      const rows: DailyUsageAggregateRow[] = [];
      if (days.length > 1) {
        const firstPastKey = days[0].dayKey;
        const lastPastKey = days[days.length - 2].dayKey;
        rows.push(
          ...this.database.all<DailyUsageAggregateRow>(
            `
              select
                day_key,
                input_tokens,
                output_tokens,
                cached_input_tokens,
                cache_creation_input_tokens,
                reasoning_output_tokens,
                total_tokens
              from daily_token_usage
              where day_key >= ? and day_key <= ?
            `,
            firstPastKey,
            lastPastKey,
          ),
        );
      }
      // Always compute the partial "today" bucket directly up to `untilMs` so
      // historical `now` cutoffs and in-flight writes stay exact.
      const todayBucket = days[days.length - 1];
      if (untilMs >= todayBucket.dayStart) {
        rows.push(...this.aggregateDailyUsageRange(todayBucket.dayStart, untilMs, "", { dedupeAcrossHistory: true }));
      }
      return rows;
    }
    return this.aggregateDailyUsageRange(days[0].dayStart, untilMs, tokenAnd);
  }

  private aggregateDailyUsageRange(
    sinceMs: number,
    untilMs: number,
    tokenAnd: string,
    options: { dedupeAcrossHistory?: boolean } = {},
  ): DailyUsageAggregateRow[] {
    if (options.dedupeAcrossHistory) {
      return this.database.all<DailyUsageAggregateRow>(
        `
          with target_keys as (
            select distinct events.dedupe_key
            from token_events events
            join local_sessions sessions on sessions.session_key = events.session_key
            where events.occurred_at >= ? and events.occurred_at <= ?
              ${tokenAnd}
          ),
          ranked as (
            select
              events.occurred_at,
              date(events.occurred_at / 1000, 'unixepoch', 'localtime') as day_key,
              events.input_tokens,
              events.output_tokens,
              events.cached_input_tokens,
              events.cache_creation_input_tokens,
              events.reasoning_output_tokens,
              events.total_tokens,
              row_number() over (
                partition by events.dedupe_key
                order by ${TOKEN_DEDUPE_ORDER_SQL}
              ) as row_rank
            from target_keys keys
            join token_events events on events.dedupe_key = keys.dedupe_key
            join local_sessions sessions on sessions.session_key = events.session_key
            where events.occurred_at <= ?
              ${tokenAnd}
          )
          select
            day_key,
            sum(input_tokens) as input_tokens,
            sum(output_tokens) as output_tokens,
            sum(cached_input_tokens) as cached_input_tokens,
            sum(max(cache_creation_input_tokens, 0)) as cache_creation_input_tokens,
            sum(reasoning_output_tokens) as reasoning_output_tokens,
            sum(total_tokens) as total_tokens
          from ranked
          where row_rank = 1
            and occurred_at >= ? and occurred_at <= ?
          group by day_key
        `,
        sinceMs,
        untilMs,
        untilMs,
        sinceMs,
        untilMs,
      );
    }
    return this.database.all<DailyUsageAggregateRow>(
      `
        with ranked as (
          select
            date(events.occurred_at / 1000, 'unixepoch', 'localtime') as day_key,
            events.input_tokens,
            events.output_tokens,
            events.cached_input_tokens,
            events.cache_creation_input_tokens,
            events.reasoning_output_tokens,
            events.total_tokens,
            row_number() over (
              partition by events.dedupe_key
              order by ${TOKEN_DEDUPE_ORDER_SQL}
            ) as row_rank
          from token_events events
          join local_sessions sessions on sessions.session_key = events.session_key
          where events.occurred_at >= ? and events.occurred_at <= ?
            ${tokenAnd}
        )
        select
          day_key,
          sum(input_tokens) as input_tokens,
          sum(output_tokens) as output_tokens,
          sum(cached_input_tokens) as cached_input_tokens,
          sum(max(cache_creation_input_tokens, 0)) as cache_creation_input_tokens,
          sum(reasoning_output_tokens) as reasoning_output_tokens,
          sum(total_tokens) as total_tokens
        from ranked
        where row_rank = 1
        group by day_key
      `,
      sinceMs,
      untilMs,
    );
  }

  private syncDailyTokenUsage(): boolean {
    const currentTz = localTimezoneSignature();
    const meta = this.database.get<{ value: string }>(
      "select value from daily_token_usage_meta where key = ?",
      DAILY_ROLLUP_TZ_META_KEY,
    );
    const tzMatched = meta?.value === currentTz;
    if (tzMatched) {
      const dirtyCheck = this.database.get<{ day_key: string }>(
        "select day_key from daily_token_usage_dirty limit 1",
      );
      if (!dirtyCheck) return true;
    }

    try {
      this.database.transactionSync((tx) => {
        const innerMeta = tx.get<{ value: string }>(
          "select value from daily_token_usage_meta where key = ?",
          DAILY_ROLLUP_TZ_META_KEY,
        );
        const dirtyRows = innerMeta?.value === currentTz
          ? tx.all<{ day_key: string }>("select day_key from daily_token_usage_dirty")
          : null;

        if (dirtyRows && dirtyRows.length === 0) return;

        if (!dirtyRows || dirtyRows.length > MAX_INCREMENTAL_DIRTY_DAYS) {
          tx.run("delete from daily_token_usage");
          tx.run("delete from daily_token_usage_dirty");
          tx.run(`
            with ranked as (
              select
                date(events.occurred_at / 1000, 'unixepoch', 'localtime') as day_key,
                events.input_tokens,
                events.output_tokens,
                events.cached_input_tokens,
                events.cache_creation_input_tokens,
                events.reasoning_output_tokens,
                events.total_tokens,
                row_number() over (
                  partition by events.dedupe_key
                  order by ${TOKEN_DEDUPE_ORDER_SQL}
                ) as row_rank
              from token_events events
              join local_sessions sessions on sessions.session_key = events.session_key
            )
            insert into daily_token_usage (
              day_key, input_tokens, output_tokens, cached_input_tokens,
              cache_creation_input_tokens, reasoning_output_tokens, total_tokens
            )
            select
              day_key,
              sum(input_tokens),
              sum(output_tokens),
              sum(cached_input_tokens),
              sum(max(cache_creation_input_tokens, 0)),
              sum(reasoning_output_tokens),
              sum(total_tokens)
            from ranked
            where row_rank = 1
            group by day_key
          `);
          tx.run(
            `insert into daily_token_usage_meta (key, value) values (?, ?)
             on conflict (key) do update set value = excluded.value`,
            DAILY_ROLLUP_TZ_META_KEY,
            currentTz,
          );
          return;
        }

        // Expand dirty days to include any sibling day sharing a dedupe_key so
        // cross-midnight duplicates never double-count or drift from full rebuilds.
        const affectedDayKeys = new Set(dirtyRows.map((row) => row.day_key));
        for (const { day_key: dayKey } of dirtyRows) {
          const dayRange = localDayRange(dayKey);
          if (!dayRange) continue;
          const siblingDays = tx.all<{ day_key: string }>(
            `
              with day_keys as (
                select distinct events.dedupe_key
                from token_events events
                join local_sessions sessions on sessions.session_key = events.session_key
                where events.occurred_at >= ? and events.occurred_at < ?
              )
              select distinct date(events.occurred_at / 1000, 'unixepoch', 'localtime') as day_key
              from day_keys keys
              join token_events events on events.dedupe_key = keys.dedupe_key
              join local_sessions sessions on sessions.session_key = events.session_key
            `,
            dayRange.start,
            dayRange.endExclusive,
          );
          for (const sibling of siblingDays) {
            affectedDayKeys.add(sibling.day_key);
          }
        }

        for (const dayKey of affectedDayKeys) {
          const dayRange = localDayRange(dayKey);
          if (dayRange) {
            const aggregate = tx.get<DailyUsageAggregateRow & { event_count: number | string }>(
              `
                with day_keys as (
                  select distinct events.dedupe_key
                  from token_events events
                  join local_sessions sessions on sessions.session_key = events.session_key
                  where events.occurred_at >= ? and events.occurred_at < ?
                ),
                ranked as (
                  select
                    events.occurred_at,
                    events.input_tokens,
                    events.output_tokens,
                    events.cached_input_tokens,
                    events.cache_creation_input_tokens,
                    events.reasoning_output_tokens,
                    events.total_tokens,
                    row_number() over (
                      partition by events.dedupe_key
                      order by ${TOKEN_DEDUPE_ORDER_SQL}
                    ) as row_rank
                  from day_keys keys
                  join token_events events on events.dedupe_key = keys.dedupe_key
                  join local_sessions sessions on sessions.session_key = events.session_key
                )
                select
                  count(*) as event_count,
                  coalesce(sum(input_tokens), 0) as input_tokens,
                  coalesce(sum(output_tokens), 0) as output_tokens,
                  coalesce(sum(cached_input_tokens), 0) as cached_input_tokens,
                  coalesce(sum(max(cache_creation_input_tokens, 0)), 0) as cache_creation_input_tokens,
                  coalesce(sum(reasoning_output_tokens), 0) as reasoning_output_tokens,
                  coalesce(sum(total_tokens), 0) as total_tokens
                from ranked
                where row_rank = 1
                  and occurred_at >= ? and occurred_at < ?
              `,
              dayRange.start,
              dayRange.endExclusive,
              dayRange.start,
              dayRange.endExclusive,
            );
            if (aggregate && numberValue(aggregate.event_count) > 0) {
              tx.run(
                `
                  insert into daily_token_usage (
                    day_key, input_tokens, output_tokens, cached_input_tokens,
                    cache_creation_input_tokens, reasoning_output_tokens, total_tokens
                  )
                  values (?, ?, ?, ?, ?, ?, ?)
                  on conflict (day_key) do update set
                    input_tokens = excluded.input_tokens,
                    output_tokens = excluded.output_tokens,
                    cached_input_tokens = excluded.cached_input_tokens,
                    cache_creation_input_tokens = excluded.cache_creation_input_tokens,
                    reasoning_output_tokens = excluded.reasoning_output_tokens,
                    total_tokens = excluded.total_tokens
                `,
                dayKey,
                numberValue(aggregate.input_tokens),
                numberValue(aggregate.output_tokens),
                numberValue(aggregate.cached_input_tokens),
                numberValue(aggregate.cache_creation_input_tokens),
                numberValue(aggregate.reasoning_output_tokens),
                numberValue(aggregate.total_tokens),
              );
            } else {
              tx.run("delete from daily_token_usage where day_key = ?", dayKey);
            }
          }
          tx.run("delete from daily_token_usage_dirty where day_key = ?", dayKey);
        }
      });
      return true;
    } catch (error) {
      // Read-only handles and transient writer contention (SQLITE_BUSY/locked) cannot
      // materialize rollups synchronously; fall back to non-blocking WAL reads.
      if (error instanceof Error && /readonly|busy|locked/iu.test(error.message)) return false;
      throw error;
    }
  }

  private aggregateStatsAndModelTokensForRange(
    range: StatsRange,
    sessionPredicates: readonly string[],
    tokenPredicates: readonly string[],
    excludeSubagentSessions: boolean,
    includeModelBreakdown: boolean,
  ): Pick<SessionStats, "total" | "bySource"> & { modelTokenRows: ModelTokenAggregateRow[] } {
    const sessionWhere = sessionPredicates.length > 0
      ? `where ${sessionPredicates.join(" and ")}`
      : "";
    const sessionAnd = sessionPredicates.map((predicate) => `and ${predicate}`).join(" ");
    const since = range.since === null ? null : Math.trunc(range.since);
    const until = Math.trunc(range.until);

    const summaries = new Map<SessionSource, SessionStatsSummary>();
    const getSummary = (source: SessionSource) => {
      const existing = summaries.get(source);
      if (existing) return existing;
      const created = emptyStatsSummary();
      summaries.set(source, created);
      return created;
    };

    const activeSessionsBySource = new Map<SessionSource, Set<string>>();
    const markActiveSession = (source: SessionSource, sessionKey: string) => {
      let set = activeSessionsBySource.get(source);
      if (!set) {
        set = new Set<string>();
        activeSessionsBySource.set(source, set);
      }
      set.add(sessionKey);
    };

    if (since === null) {
      const sessionAndMsgRows = this.database.all<{
        source: SessionSource;
        session_count: number | string;
        message_count: number | string;
      }>(
        `
          select
            source,
            count(*) as session_count,
            coalesce(sum(message_count), 0) as message_count
          from local_sessions sessions
          ${sessionWhere}
          group by source
        `,
      );
      for (const row of sessionAndMsgRows) {
        const summary = getSummary(row.source);
        summary.sessionCount = numberValue(row.session_count);
        summary.messageCount = numberValue(row.message_count);
      }
    } else {
      const msgBySessionRows = this.database.all<{
        source: SessionSource;
        session_key: string;
        message_count: number | string;
      }>(
        `
          select
            sessions.source as source,
            events.session_key as session_key,
            count(*) as message_count
          from session_message_events events
          join local_sessions sessions on sessions.session_key = events.session_key
          where events.occurred_at >= ? and events.occurred_at <= ? ${sessionAnd}
          group by sessions.source, events.session_key
        `,
        since,
        until,
      );
      for (const row of msgBySessionRows) {
        getSummary(row.source).messageCount += numberValue(row.message_count);
        markActiveSession(row.source, row.session_key);
      }
    }

    const tokenWhere = [
      ...(since === null ? [] : ["events.occurred_at >= ? and events.occurred_at <= ?"]),
      ...tokenPredicates,
    ];
    const tokenParams: SQLInputValue[] = since === null ? [] : [since, until];
    const modelTokenRows: ModelTokenAggregateRow[] = [];
    let hasAnyRankedTokenRow = false;

    if (includeModelBreakdown) {
      const combinedRows = this.database.all<ModelTokenAggregateRow & {
        source: SessionSource;
        raw_cache_creation_input_tokens: number | string;
      }>(
        `
          with ranked as (
            select
              sessions.source as source,
              events.session_key as session_key,
              sessions.is_subagent as is_subagent,
              case
                when events.model is not null and trim(events.model) <> '' then events.model
                else ''
              end as model,
              events.input_tokens as input_tokens,
              events.output_tokens as output_tokens,
              events.cached_input_tokens as cached_input_tokens,
              events.cache_creation_input_tokens as cache_creation_input_tokens,
              events.reasoning_output_tokens as reasoning_output_tokens,
              events.total_tokens as total_tokens,
              events.estimated_cost_usd as estimated_cost_usd,
              row_number() over (
                partition by events.dedupe_key
                order by ${TOKEN_DEDUPE_ORDER_SQL}
              ) as row_rank
            from token_events events
            join local_sessions sessions on sessions.session_key = events.session_key
            ${tokenWhere.length > 0 ? `where ${tokenWhere.join(" and ")}` : ""}
          )
          select
            source,
            session_key,
            max(is_subagent) as is_subagent,
            case when row_rank = 1 then model else '__dup__' end as model,
            count(*) as call_count,
            coalesce(sum(case when row_rank = 1 then input_tokens else 0 end), 0) as input_tokens,
            coalesce(sum(case when row_rank = 1 then output_tokens else 0 end), 0) as output_tokens,
            coalesce(sum(case when row_rank = 1 then cached_input_tokens else 0 end), 0) as cached_input_tokens,
            coalesce(sum(case when row_rank = 1 then cache_creation_input_tokens else 0 end), 0) as raw_cache_creation_input_tokens,
            coalesce(sum(case when row_rank = 1 then max(cache_creation_input_tokens, 0) else 0 end), 0) as cache_creation_input_tokens,
            coalesce(sum(case when row_rank = 1 then reasoning_output_tokens else 0 end), 0) as reasoning_output_tokens,
            coalesce(sum(case when row_rank = 1 then total_tokens else 0 end), 0) as total_tokens,
            coalesce(sum(case when row_rank = 1 and estimated_cost_usd is not null then estimated_cost_usd else 0 end), 0) as reported_cost_usd,
            coalesce(sum(case when row_rank = 1 and estimated_cost_usd is null then input_tokens else 0 end), 0) as unpriced_input_tokens,
            coalesce(sum(case when row_rank = 1 and estimated_cost_usd is null then output_tokens else 0 end), 0) as unpriced_output_tokens,
            coalesce(sum(case when row_rank = 1 and estimated_cost_usd is null then cached_input_tokens else 0 end), 0) as unpriced_cached_input_tokens,
            coalesce(sum(case when row_rank = 1 and estimated_cost_usd is null then max(cache_creation_input_tokens, 0) else 0 end), 0) as unpriced_cache_creation_input_tokens,
            coalesce(sum(case when row_rank = 1 and estimated_cost_usd is null then reasoning_output_tokens else 0 end), 0) as unpriced_reasoning_output_tokens
          from ranked
          group by source, session_key, case when row_rank = 1 then model else '__dup__' end
        `,
        ...tokenParams,
      );

      for (const row of combinedRows) {
        const isSub = row.is_subagent === true || numberValue(row.is_subagent) === 1;
        if (since !== null && (!excludeSubagentSessions || !isSub)) {
          markActiveSession(row.source, row.session_key);
        }
        if (row.model === "__dup__") continue;
        hasAnyRankedTokenRow = true;
        const summary = getSummary(row.source);
        summary.inputTokens += numberValue(row.input_tokens);
        summary.outputTokens += numberValue(row.output_tokens);
        summary.cachedInputTokens += numberValue(row.cached_input_tokens);
        const rawCacheCreated = numberValue(row.raw_cache_creation_input_tokens);
        if (rawCacheCreated !== 0) {
          const nextCacheCreated = (summary.cacheCreationInputTokens ?? 0) + rawCacheCreated;
          if (nextCacheCreated > 0) summary.cacheCreationInputTokens = nextCacheCreated;
          else delete summary.cacheCreationInputTokens;
        }
        summary.reasoningOutputTokens += numberValue(row.reasoning_output_tokens);
        summary.totalTokens += numberValue(row.total_tokens);
        if (row.model !== "") {
          modelTokenRows.push(row);
        }
      }
    } else {
      const sourceTokenRows = this.database.all<{
        source: SessionSource;
        session_key: string;
        is_subagent: number | boolean;
        has_ranked: number | string;
        input_tokens: number | string;
        output_tokens: number | string;
        cached_input_tokens: number | string;
        cache_creation_input_tokens: number | string;
        reasoning_output_tokens: number | string;
        total_tokens: number | string;
      }>(
        `
          with ranked as (
            select
              sessions.source as source,
              events.session_key as session_key,
              sessions.is_subagent as is_subagent,
              events.input_tokens as input_tokens,
              events.output_tokens as output_tokens,
              events.cached_input_tokens as cached_input_tokens,
              events.cache_creation_input_tokens as cache_creation_input_tokens,
              events.reasoning_output_tokens as reasoning_output_tokens,
              events.total_tokens as total_tokens,
              row_number() over (
                partition by events.dedupe_key
                order by ${TOKEN_DEDUPE_ORDER_SQL}
              ) as row_rank
            from token_events events
            join local_sessions sessions on sessions.session_key = events.session_key
            ${tokenWhere.length > 0 ? `where ${tokenWhere.join(" and ")}` : ""}
          )
          select
            source,
            session_key,
            max(is_subagent) as is_subagent,
            max(case when row_rank = 1 then 1 else 0 end) as has_ranked,
            coalesce(sum(case when row_rank = 1 then input_tokens else 0 end), 0) as input_tokens,
            coalesce(sum(case when row_rank = 1 then output_tokens else 0 end), 0) as output_tokens,
            coalesce(sum(case when row_rank = 1 then cached_input_tokens else 0 end), 0) as cached_input_tokens,
            coalesce(sum(case when row_rank = 1 then cache_creation_input_tokens else 0 end), 0) as cache_creation_input_tokens,
            coalesce(sum(case when row_rank = 1 then reasoning_output_tokens else 0 end), 0) as reasoning_output_tokens,
            coalesce(sum(case when row_rank = 1 then total_tokens else 0 end), 0) as total_tokens
          from ranked
          group by source, session_key
        `,
        ...tokenParams,
      );

      for (const row of sourceTokenRows) {
        const isSub = row.is_subagent === true || numberValue(row.is_subagent) === 1;
        if (since !== null && (!excludeSubagentSessions || !isSub)) {
          markActiveSession(row.source, row.session_key);
        }
        if (numberValue(row.has_ranked) <= 0) continue;
        hasAnyRankedTokenRow = true;
        const summary = getSummary(row.source);
        summary.inputTokens += numberValue(row.input_tokens);
        summary.outputTokens += numberValue(row.output_tokens);
        summary.cachedInputTokens += numberValue(row.cached_input_tokens);
        const rawCacheCreated = numberValue(row.cache_creation_input_tokens);
        if (rawCacheCreated !== 0) {
          const nextCacheCreated = (summary.cacheCreationInputTokens ?? 0) + rawCacheCreated;
          if (nextCacheCreated > 0) summary.cacheCreationInputTokens = nextCacheCreated;
          else delete summary.cacheCreationInputTokens;
        }
        summary.reasoningOutputTokens += numberValue(row.reasoning_output_tokens);
        summary.totalTokens += numberValue(row.total_tokens);
      }
    }

    if (since !== null) {
      for (const [source, keys] of activeSessionsBySource) {
        getSummary(source).sessionCount = keys.size;
      }
    }

    if (since === null && !hasAnyRankedTokenRow) {
      const fallbackTokenRows = this.database.all<{
        source: SessionSource;
        input_tokens: number | string;
        output_tokens: number | string;
        cached_input_tokens: number | string;
        cache_creation_input_tokens: number | string;
        reasoning_output_tokens: number | string;
        total_tokens: number | string;
      }>(
        `
          select
            source,
            coalesce(sum(input_tokens), 0) as input_tokens,
            coalesce(sum(output_tokens), 0) as output_tokens,
            coalesce(sum(cached_input_tokens), 0) as cached_input_tokens,
            coalesce(sum(cache_creation_input_tokens), 0) as cache_creation_input_tokens,
            coalesce(sum(reasoning_output_tokens), 0) as reasoning_output_tokens,
            coalesce(sum(total_tokens), 0) as total_tokens
          from local_sessions sessions
          ${tokenPredicates.length > 0 ? `where ${tokenPredicates.join(" and ")}` : ""}
          group by source
        `,
      );
      for (const row of fallbackTokenRows) {
        const summary = getSummary(row.source);
        summary.inputTokens = numberValue(row.input_tokens);
        summary.outputTokens = numberValue(row.output_tokens);
        summary.cachedInputTokens = numberValue(row.cached_input_tokens);
        if (numberValue(row.cache_creation_input_tokens) > 0) {
          summary.cacheCreationInputTokens = numberValue(row.cache_creation_input_tokens);
        }
        summary.reasoningOutputTokens = numberValue(row.reasoning_output_tokens);
        summary.totalTokens = numberValue(row.total_tokens);
      }
    }

    const bySource = [...summaries.entries()]
      .map(([source, summary]) => ({ source, ...summary }))
      .filter((summary) => summary.sessionCount > 0 || summary.messageCount > 0 || summary.totalTokens > 0)
      .sort((left, right) => left.source.localeCompare(right.source));
    const total = bySource.reduce<SessionStatsSummary>(
      (summary, source) => ({
        sessionCount: summary.sessionCount + source.sessionCount,
        messageCount: summary.messageCount + source.messageCount,
        inputTokens: summary.inputTokens + source.inputTokens,
        outputTokens: summary.outputTokens + source.outputTokens,
        cachedInputTokens: summary.cachedInputTokens + source.cachedInputTokens,
        ...((summary.cacheCreationInputTokens ?? 0) + (source.cacheCreationInputTokens ?? 0) > 0
          ? { cacheCreationInputTokens: (summary.cacheCreationInputTokens ?? 0) + (source.cacheCreationInputTokens ?? 0) }
          : {}),
        reasoningOutputTokens: summary.reasoningOutputTokens + source.reasoningOutputTokens,
        totalTokens: summary.totalTokens + source.totalTokens,
      }),
      emptyStatsSummary(),
    );
    return { total, bySource, modelTokenRows };
  }

  private buildModelStatsFromTokenRows(
    range: StatsRange,
    tokenPredicates: readonly string[],
    rows: readonly ModelTokenAggregateRow[],
  ): SessionPeriodModelStats[] {
    if (rows.length === 0) return [];
    const since = range.since === null ? null : Math.trunc(range.since);
    const until = Math.trunc(range.until);
    const params: SQLInputValue[] = since === null ? [] : [since, until];
    const tokenAnd = tokenPredicates.map((predicate) => `and ${predicate}`).join(" ");

    // Count real user prompts (`session_turns` with `synthetic = 0` on non-subagent sessions)
    // and aggregate behavioral engineering efficiency metrics per canonical model.
    // Splitting `started_at IS NOT NULL` from `started_at IS NULL` lets SQLite seek directly
    // into `session_turns_model_health_idx` as a covering index without reading turn text pages
    // or running per-turn subqueries on `trace_spans`.
    const promptCountByModel = new Map<string, number>();
    const turnHealthByModel = new Map<string, {
      evaluatedTurns: number;
      cleanTurns: number;
      toolCalls: number;
      durationSumMs: number;
      durationCount: number;
    }>();
    const sessionsWithTurnModels = new Set<string>();
    const turnProjectionSql = `
      turns.session_key as session_key,
      turns.models as models_json,
      turns.status as status,
      turns.error_count as error_count,
      case
        when turns.duration_ms is not null and turns.duration_ms > 0 then turns.duration_ms
        when turns.started_at is not null and turns.ended_at is not null and turns.ended_at > turns.started_at
          then (turns.ended_at - turns.started_at)
        else null
      end as resolved_duration_ms,
      turns.span_count as tool_span_count
    `;
    const turnRows = since === null
      ? this.database.all<{
          session_key: string;
          models_json: string;
          status: string;
          error_count: number | string;
          resolved_duration_ms: number | string | null;
          tool_span_count: number | string;
        }>(
          `
            select ${turnProjectionSql}
            from session_turns turns
            join local_sessions sessions on sessions.session_key = turns.session_key
            where turns.synthetic = 0
              and turns.models is not null
              and sessions.is_subagent = 0
              ${tokenAnd}
          `,
        )
      : this.database.all<{
          session_key: string;
          models_json: string;
          status: string;
          error_count: number | string;
          resolved_duration_ms: number | string | null;
          tool_span_count: number | string;
        }>(
          `
            select ${turnProjectionSql}
            from session_turns turns
            join local_sessions sessions on sessions.session_key = turns.session_key
            where turns.synthetic = 0
              and turns.models is not null
              and turns.started_at >= ? and turns.started_at <= ?
              and sessions.is_subagent = 0
              ${tokenAnd}
            union all
            select ${turnProjectionSql}
            from session_turns turns
            join local_sessions sessions on sessions.session_key = turns.session_key
            where turns.synthetic = 0
              and turns.models is not null
              and turns.started_at is null
              and coalesce(turns.ended_at, sessions.started_at) >= ?
              and coalesce(turns.ended_at, sessions.started_at) <= ?
              and sessions.is_subagent = 0
              ${tokenAnd}
          `,
          since,
          until,
          since,
          until,
        );
    for (const turnRow of turnRows) {
      sessionsWithTurnModels.add(turnRow.session_key);
      let parsedModels: unknown;
      try {
        parsedModels = JSON.parse(turnRow.models_json);
      } catch {
        continue;
      }
      if (!Array.isArray(parsedModels)) continue;
      const canonicalInTurn = new Set<string>();
      for (const rawModel of parsedModels) {
        const canonical = typeof rawModel === "string" ? canonicalModelName(rawModel) : null;
        if (canonical) canonicalInTurn.add(canonical);
      }
      const isCleanTurn = turnRow.status !== "failed" && numberValue(turnRow.error_count) === 0;
      const toolSpans = numberValue(turnRow.tool_span_count);
      const rawDur = turnRow.resolved_duration_ms === null ? 0 : numberValue(turnRow.resolved_duration_ms);
      const validDurMs = rawDur > 0 && rawDur <= 3_600_000 ? rawDur : 0;

      for (const model of canonicalInTurn) {
        promptCountByModel.set(model, (promptCountByModel.get(model) ?? 0) + 1);
        const health = turnHealthByModel.get(model) ?? {
          evaluatedTurns: 0,
          cleanTurns: 0,
          toolCalls: 0,
          durationSumMs: 0,
          durationCount: 0,
        };
        health.evaluatedTurns += 1;
        if (isCleanTurn) health.cleanTurns += 1;
        health.toolCalls += toolSpans;
        if (validDurMs > 0) {
          health.durationSumMs += validDurMs;
          health.durationCount += 1;
        }
        turnHealthByModel.set(model, health);
      }
    }

    // Fallback for any active non-subagent session whose turns have not had `models` populated yet or lack `session_turns` rows.
    const fallbackSessionKeys = new Set<string>();
    for (const row of rows) {
      const isSub = row.is_subagent === true || numberValue(row.is_subagent) === 1;
      if (!isSub && !sessionsWithTurnModels.has(row.session_key)) {
        fallbackSessionKeys.add(row.session_key);
      }
    }
    if (fallbackSessionKeys.size > 0) {
      const keysJson = JSON.stringify([...fallbackSessionKeys]);
      const fallbackTurnsBySession = new Map<
        string,
        Array<{ id: string; startedAt: number | null; sourceTurnId: string | null }>
      >();
      const rawFallbackTurns = this.database.all<{
        id: string;
        session_key: string;
        started_at: number | string | null;
        source_turn_id: string | null;
      }>(
        `
          select id, session_key, started_at, source_turn_id
          from session_turns
          where synthetic = 0 and session_key in (select value from json_each(?))
          order by session_key, coalesce(started_at, 0), turn_index
        `,
        keysJson,
      );
      for (const t of rawFallbackTurns) {
        const list = fallbackTurnsBySession.get(t.session_key) ?? [];
        list.push({
          id: t.id,
          startedAt: t.started_at === null ? null : timeValue(t.started_at),
          sourceTurnId: t.source_turn_id,
        });
        fallbackTurnsBySession.set(t.session_key, list);
      }

      const fallbackEventWhere = [
        "events.session_key in (select value from json_each(?))",
        "events.model is not null",
        "trim(events.model) <> ''",
        ...(since === null ? [] : ["events.occurred_at >= ? and events.occurred_at <= ?"]),
      ];
      const fallbackEvents = this.database.all<{
        session_key: string;
        model: string;
        occurred_at: number | string;
        source_turn_id: string | null;
      }>(
        `
          select events.session_key, events.model, events.occurred_at, events.source_turn_id
          from token_events events
          where ${fallbackEventWhere.join(" and ")}
        `,
        keysJson,
        ...params,
      );
      const matchedTurnsByModel = new Map<string, Set<string>>();
      const summaryOnlyModelsBySession = new Map<string, Set<string>>();
      for (const ev of fallbackEvents) {
        const model = canonicalModelName(ev.model);
        if (!model) continue;
        const sessionTurns = fallbackTurnsBySession.get(ev.session_key);
        if (!sessionTurns || sessionTurns.length === 0) {
          const set = summaryOnlyModelsBySession.get(ev.session_key) ?? new Set<string>();
          set.add(model);
          summaryOnlyModelsBySession.set(ev.session_key, set);
          continue;
        }
        const occurredAt = timeValue(ev.occurred_at);
        let owner = ev.source_turn_id
          ? sessionTurns.find((t) => t.sourceTurnId === ev.source_turn_id)
          : undefined;
        if (!owner) {
          for (let i = sessionTurns.length - 1; i >= 0; i -= 1) {
            const candidate = sessionTurns[i]!;
            if (candidate.startedAt === null || candidate.startedAt <= occurredAt) {
              owner = candidate;
              break;
            }
          }
        }
        owner ??= sessionTurns[0];
        if (owner) {
          const set = matchedTurnsByModel.get(model) ?? new Set<string>();
          set.add(owner.id);
          matchedTurnsByModel.set(model, set);
        }
      }
      for (const [model, turnSet] of matchedTurnsByModel) {
        promptCountByModel.set(model, (promptCountByModel.get(model) ?? 0) + turnSet.size);
      }
      if (summaryOnlyModelsBySession.size > 0) {
        const summaryKeysJson = JSON.stringify([...summaryOnlyModelsBySession.keys()]);
        const msgRows = since === null
          ? this.database.all<{ session_key: string; msg_count: number | string }>(
              `select session_key, message_count as msg_count from local_sessions where session_key in (select value from json_each(?))`,
              summaryKeysJson,
            )
          : this.database.all<{ session_key: string; msg_count: number | string }>(
              `select session_key, count(*) as msg_count from session_message_events where session_key in (select value from json_each(?)) and occurred_at >= ? and occurred_at <= ? group by session_key`,
              summaryKeysJson,
              since,
              until,
            );
        const msgCountBySession = new Map(msgRows.map((r) => [r.session_key, numberValue(r.msg_count)]));
        for (const [sessionKey, modelsInSession] of summaryOnlyModelsBySession) {
          const msgCount = msgCountBySession.get(sessionKey) ?? 0;
          const estimatedPrompts = Math.max(1, Math.ceil(msgCount / 2));
          for (const model of modelsInSession) {
            promptCountByModel.set(model, (promptCountByModel.get(model) ?? 0) + estimatedPrompts);
          }
        }
      }
    }

    const grouped = new Map<string, {
      userSessions: Set<string>;
      allSessions: Set<string>;
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens: number;
      cacheCreationInputTokens: number;
      reasoningOutputTokens: number;
      totalTokens: number;
      reportedCostUsd: number;
      unpricedInputTokens: number;
      unpricedOutputTokens: number;
      unpricedCachedInputTokens: number;
      unpricedCacheCreationInputTokens: number;
      unpricedReasoningOutputTokens: number;
    }>();

    for (const row of rows) {
      const model = canonicalModelName(row.model);
      if (!model) continue;
      let bucket = grouped.get(model);
      if (!bucket) {
        bucket = {
          userSessions: new Set<string>(),
          allSessions: new Set<string>(),
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
          reportedCostUsd: 0,
          unpricedInputTokens: 0,
          unpricedOutputTokens: 0,
          unpricedCachedInputTokens: 0,
          unpricedCacheCreationInputTokens: 0,
          unpricedReasoningOutputTokens: 0,
        };
        grouped.set(model, bucket);
      }
      const isSub = row.is_subagent === true || numberValue(row.is_subagent) === 1;
      bucket.allSessions.add(row.session_key);
      if (!isSub) bucket.userSessions.add(row.session_key);
      bucket.inputTokens += numberValue(row.input_tokens);
      bucket.outputTokens += numberValue(row.output_tokens);
      bucket.cachedInputTokens += numberValue(row.cached_input_tokens);
      bucket.cacheCreationInputTokens += numberValue(row.cache_creation_input_tokens);
      bucket.reasoningOutputTokens += numberValue(row.reasoning_output_tokens);
      bucket.totalTokens += numberValue(row.total_tokens);
      bucket.reportedCostUsd += numberValue(row.reported_cost_usd);
      bucket.unpricedInputTokens += numberValue(row.unpriced_input_tokens);
      bucket.unpricedOutputTokens += numberValue(row.unpriced_output_tokens);
      bucket.unpricedCachedInputTokens += numberValue(row.unpriced_cached_input_tokens);
      bucket.unpricedCacheCreationInputTokens += numberValue(row.unpriced_cache_creation_input_tokens);
      bucket.unpricedReasoningOutputTokens += numberValue(row.unpriced_reasoning_output_tokens);
    }

    const roundUsd = (val: number) => Math.round(val * 1_000_000) / 1_000_000;
    return [...grouped.entries()]
      .map(([model, bucket]): SessionPeriodModelStats => {
        const unpricedBreakdown = estimateTokenCostBreakdown({
          inputTokens: bucket.unpricedInputTokens,
          outputTokens: bucket.unpricedOutputTokens,
          cachedInputTokens: bucket.unpricedCachedInputTokens,
          cacheCreationInputTokens: bucket.unpricedCacheCreationInputTokens,
          reasoningOutputTokens: bucket.unpricedReasoningOutputTokens,
        }, model);
        const totalBreakdown = estimateTokenCostBreakdown({
          inputTokens: bucket.inputTokens,
          outputTokens: bucket.outputTokens,
          cachedInputTokens: bucket.cachedInputTokens,
          cacheCreationInputTokens: bucket.cacheCreationInputTokens,
          reasoningOutputTokens: bucket.reasoningOutputTokens,
        }, model);
        const estimatedCostUsd = roundUsd(bucket.reportedCostUsd + (unpricedBreakdown?.totalUsd ?? 0));
        const cacheSavingsUsd = roundUsd(totalBreakdown?.cacheSavingsUsd ?? 0);
        const promptCount = promptCountByModel.get(model) ?? (bucket.userSessions.size > 0 ? bucket.userSessions.size : 0);
        const health = turnHealthByModel.get(model);
        return {
          model,
          sessionCount: bucket.userSessions.size > 0 ? bucket.userSessions.size : bucket.allSessions.size,
          callCount: promptCount,
          inputTokens: bucket.inputTokens,
          outputTokens: bucket.outputTokens,
          cachedInputTokens: bucket.cachedInputTokens,
          ...(bucket.cacheCreationInputTokens > 0 ? { cacheCreationInputTokens: bucket.cacheCreationInputTokens } : {}),
          reasoningOutputTokens: bucket.reasoningOutputTokens,
          totalTokens: bucket.totalTokens,
          estimatedCostUsd,
          cacheSavingsUsd,
          ...(health
            ? {
                toolCallCount: health.toolCalls,
                cleanTurnCount: health.cleanTurns,
                evaluatedTurnCount: health.evaluatedTurns,
                avgTurnDurationMs: health.durationCount > 0
                  ? Math.round(health.durationSumMs / health.durationCount)
                  : null,
              }
            : {}),
        };
      })
      .sort((left, right) =>
        right.estimatedCostUsd - left.estimatedCostUsd
        || right.totalTokens - left.totalTokens
        || left.model.localeCompare(right.model),
      );
  }

  private aggregateHarnessStatsForRange(
    range: StatsRange,
    tokenPredicates: readonly string[],
    callLimit: number,
    scopedSessionKeys?: readonly string[],
  ): { byHarness: HarnessObservabilityCard[]; calls: RawHarnessCallRecord[]; callLimitReached: boolean } {
    const since = range.since === null ? null : Math.trunc(range.since);
    const until = Math.trunc(range.until);
    const scopedKeysSql = scopedSessionKeys && scopedSessionKeys.length > 0
      ? `events.session_key in (${scopedSessionKeys.map(sqlStringLiteral).join(", ")})`
      : null;
    const whereClauses = [
      ...(scopedKeysSql ? [scopedKeysSql] : []),
      ...(since === null ? [] : ["events.occurred_at >= ? and events.occurred_at <= ?"]),
      ...tokenPredicates,
    ];
    const params: SQLInputValue[] = since === null ? [] : [since, until];
    // When restricted to a handful of sessions (such as Recent Agents), `+events.occurred_at`
    // prevents SQLite's ORDER BY ... LIMIT heuristic from scanning months of `token_events_time_idx`
    // backwards across all sessions instead of seeking `token_events_session_time_idx`.
    const orderBySql = scopedKeysSql ? "+events.occurred_at desc" : "events.occurred_at desc";

    const rawRows = this.database.all<{
      source: SessionSource;
      reported_window: number | null;
      session_key: string;
      dedupe_key: string | null;
      occurred_at: number | string;
      model: string | null;
      input_tokens: number | string;
      cached_input_tokens: number | string;
      cache_creation_input_tokens: number | string;
      output_tokens: number | string;
      total_tokens: number | string;
      is_subagent: number | boolean;
    }>(
      `
        select
          sessions.source as source,
          events.session_key as session_key,
          events.dedupe_key as dedupe_key,
          events.occurred_at as occurred_at,
          events.model as model,
          ${sqliteReportedContextWindowSql("events")} as reported_window,
          events.input_tokens as input_tokens,
          events.cached_input_tokens as cached_input_tokens,
          max(events.cache_creation_input_tokens, 0) as cache_creation_input_tokens,
          events.output_tokens as output_tokens,
          events.total_tokens as total_tokens,
          sessions.is_subagent as is_subagent
        from token_events events
        join local_sessions sessions on sessions.session_key = events.session_key
        ${whereClauses.length > 0 ? `where ${whereClauses.join(" and ")}` : ""}
        order by ${orderBySql}
        limit ${callLimit}
      `,
      ...params,
    );
    if (rawRows.length === 0) return { byHarness: [], calls: [], callLimitReached: false };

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
          reportedWindow: row.reported_window,
          inputTokens: numberValue(row.input_tokens),
          cachedInputTokens: numberValue(row.cached_input_tokens),
          cacheCreationInputTokens: numberValue(row.cache_creation_input_tokens),
          outputTokens: numberValue(row.output_tokens),
          isSubagent: row.is_subagent === true || numberValue(row.is_subagent) === 1,
        },
        totalTokens,
        priority,
      });
    }

    const scopedTurnsSql = scopedSessionKeys && scopedSessionKeys.length > 0
      ? `turns.session_key in (${scopedSessionKeys.map(sqlStringLiteral).join(", ")})`
      : null;
    const turnWhere = [
      scopedTurnsSql ? "+turns.synthetic = 0" : "turns.synthetic = 0",
      ...(scopedTurnsSql ? [scopedTurnsSql] : []),
      "sessions.is_subagent = 0",
      ...(since === null
        ? []
        : [
            "coalesce(turns.started_at, turns.ended_at, sessions.started_at) >= ? and coalesce(turns.started_at, turns.ended_at, sessions.started_at) <= ?",
          ]),
      ...tokenPredicates,
    ];
    const turnHealthRows = this.database.all<{
      source: SessionSource;
      evaluated_turns: number | string;
      failed_turns: number | string;
    }>(
      `
        select
          sessions.source as source,
          count(*) as evaluated_turns,
          coalesce(sum(case when turns.status = 'failed' or coalesce(turns.error_count, 0) > 0 then 1 else 0 end), 0) as failed_turns
        from session_turns turns
        join local_sessions sessions on sessions.session_key = turns.session_key
        where ${turnWhere.join(" and ")}
        group by sessions.source
      `,
      ...params,
    );

    const turnHealthRecords: RawHarnessTurnHealthRecord[] = turnHealthRows.map((row) => ({
      source: row.source,
      evaluatedTurns: numberValue(row.evaluated_turns),
      failedOrErroredTurns: numberValue(row.failed_turns),
    }));

    const calls = [...deduped.values()].map((entry) => entry.record);
    return {
      byHarness: analyzeHarnessObservability(calls, turnHealthRecords),
      calls,
      callLimitReached: rawRows.length >= callLimit,
    };
  }

  private aggregateObservabilityDetailForRange(
    range: StatsRange,
    tokenPredicates: readonly string[],
    calls: readonly RawHarnessCallRecord[],
    callLimitReached: boolean,
    scopedSessionKeys?: readonly string[],
  ): AgentObservabilityDetail {
    const since = range.since === null ? null : Math.trunc(range.since);
    const until = Math.trunc(range.until);
    const params: SQLInputValue[] = since === null ? [] : [since, until];
    const turnTimePredicates = since === null
      ? []
      : ["coalesce(turns.started_at, turns.ended_at, sessions.started_at) >= ? and coalesce(turns.started_at, turns.ended_at, sessions.started_at) <= ?"];

    const mainCallsBySession = new Map<string, RawHarnessCallRecord[]>();
    const subagentCallsBySession = new Map<string, RawHarnessCallRecord[]>();
    for (const call of calls) {
      const targetMap = call.isSubagent ? subagentCallsBySession : mainCallsBySession;
      const list = targetMap.get(call.sessionKey);
      if (list) list.push(call);
      else targetMap.set(call.sessionKey, [call]);
    }

    const sessions: ObservabilitySessionRow[] = [];
    const mainKeys = [...mainCallsBySession.keys()];
    const mainKeySet = new Set<string>();
    if (mainKeys.length > 0) {
      const inlineMainKeys = mainKeys.length <= 200
        ? mainKeys.map(sqlStringLiteral).join(", ")
        : null;
      const keysJson = inlineMainKeys === null ? JSON.stringify(mainKeys) : null;
      const sessionKeyInSql = (column: string) =>
        inlineMainKeys !== null
          ? `${column} in (${inlineMainKeys})`
          : `${column} in (select value from json_each(?))`;
      const keyParams: SQLInputValue[] = keysJson !== null ? [keysJson] : [];

      const metaRows = this.database.all<{
        session_key: string;
        raw_id: string;
        source: SessionSource;
        project_path: string;
        custom_title: string | null;
        original_title: string;
        first_question: string;
        started_at: number | string;
        file_mtime_ms: number | string;
      }>(
        `
          select session_key, raw_id, source, project_path, custom_title, original_title,
            first_question, started_at, file_mtime_ms
          from local_sessions
          where +is_subagent = 0
            and +hidden = 0
            and ${sessionKeyInSql("session_key")}
        `,
        ...keyParams,
      );

      const turnAggRows = this.database.all<{
        session_key: string;
        turn_count: number | string;
        failed_turns: number | string;
        aborted_turns: number | string;
      }>(
        `
          select
            turns.session_key as session_key,
            count(*) as turn_count,
            coalesce(sum(case when turns.status = 'failed' then 1 else 0 end), 0) as failed_turns,
            coalesce(sum(case when turns.status = 'aborted' then 1 else 0 end), 0) as aborted_turns
          from session_turns turns
          join local_sessions sessions on sessions.session_key = turns.session_key
          where ${["+turns.synthetic = 0", sessionKeyInSql("turns.session_key"), ...turnTimePredicates].join(" and ")}
          group by turns.session_key
        `,
        ...keyParams,
        ...params,
      );
      const turnAggBySession = new Map(turnAggRows.map((row) => [row.session_key, row]));

      const parentRawIds = metaRows.map((row) => row.raw_id);
      const subRows = parentRawIds.length === 0
        ? []
        : parentRawIds.length <= 200
          ? this.database.all<{
              session_key: string;
              parent_session_id: string;
              total_tokens: number | string;
            }>(
              `
                select session_key, parent_session_id, total_tokens
                from local_sessions
                where is_subagent = 1
                  and parent_session_id is not null
                  and parent_session_id in (${parentRawIds.map(sqlStringLiteral).join(", ")})
              `,
            )
          : this.database.all<{
              session_key: string;
              parent_session_id: string;
              total_tokens: number | string;
            }>(
              `
                select session_key, parent_session_id, total_tokens
                from local_sessions
                where is_subagent = 1
                  and parent_session_id is not null
                  and parent_session_id in (select value from json_each(?))
              `,
              JSON.stringify(parentRawIds),
            );
      const subagentsByParentRawId = new Map<string, typeof subRows>();
      for (const sub of subRows) {
        const list = subagentsByParentRawId.get(sub.parent_session_id);
        if (list) list.push(sub);
        else subagentsByParentRawId.set(sub.parent_session_id, [sub]);
      }

      for (const meta of metaRows) {
        const summary = summarizeSessionPromptCalls(mainCallsBySession.get(meta.session_key) ?? []);
        if (summary.peakPromptTokens <= 0) continue;
        mainKeySet.add(meta.session_key);
        const family = normalizeHarnessFamily(meta.source);
        const costByModel = new Map(summary.costByModel);
        let subagentCount = 0;
        let subagentTotalTokens = 0;
        let subagentCostUsd = 0;
        for (const sub of subagentsByParentRawId.get(meta.raw_id) ?? []) {
          const subCalls = subagentCallsBySession.get(sub.session_key);
          // Subagents launched before the period still exist but spent nothing in it.
          if (!subCalls) continue;
          subagentCount += 1;
          subagentTotalTokens += numberValue(sub.total_tokens);
          const subSummary = summarizeSessionPromptCalls(subCalls, 4);
          subagentCostUsd += subSummary.estimatedCostUsd;
          for (const [model, cost] of subSummary.costByModel) {
            costByModel.set(model, (costByModel.get(model) ?? 0) + cost);
          }
        }
        const turnAgg = turnAggBySession.get(meta.session_key);
        sessions.push({
          sessionKey: meta.session_key,
          rawId: meta.raw_id,
          source: meta.source,
          harnessId: family.id,
          harnessLabel: family.label,
          iconSource: family.iconSource,
          title:
            meta.custom_title?.trim()
            || meta.original_title?.trim()
            || meta.first_question?.trim()
            || meta.raw_id.slice(0, 12),
          projectPath: meta.project_path,
          lastActivityAt: Math.max(
            summary.lastCallAtMs,
            timeValue(meta.started_at),
            Math.trunc(numberValue(meta.file_mtime_ms)),
          ),
          primaryModel: summary.primaryModel,
          windowTokens: summary.windowTokens,
          baselinePromptTokens: summary.baselinePromptTokens,
          medianGrowthTokens: summary.medianGrowthTokens,
          peakPromptTokens: summary.peakPromptTokens,
          latestPromptTokens: summary.latestPromptTokens,
          peakFillPercent: summary.peakFillPercent,
          callCount: summary.callCount,
          compactionCount: summary.compactionCount,
          steadyCacheHitPercent: summary.steadyCacheHitPercent,
          promptTokens: summary.promptTokens,
          cachedPromptTokens: summary.cachedPromptTokens,
          cacheBreaks: summary.cacheBreaks,
          estimatedCostUsd: roundUsd(summary.estimatedCostUsd),
          costByModel: [...costByModel.entries()]
            .map(([model, costUsd]) => ({ model, costUsd: roundUsd(costUsd) }))
            .sort((a, b) => b.costUsd - a.costUsd),
          turnCount: numberValue(turnAgg?.turn_count ?? 0),
          errorTurnCount: numberValue(turnAgg?.failed_turns ?? 0),
          interruptedTurnCount: numberValue(turnAgg?.aborted_turns ?? 0),
          toolCallCount: 0,
          toolErrorCount: 0,
          repeatedToolCallCount: 0,
          subagentCount,
          subagentTotalTokens,
          subagentCostUsd: roundUsd(subagentCostUsd),
          points: summary.points,
        });
      }
      sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    }

    // Tool spans from every session in the period, including subagents, so tool and MCP
    // rankings reflect all executions; per-session counts only use main sessions.
    const scopedSpanTurnsSql = scopedSessionKeys && scopedSessionKeys.length > 0
      ? `turns.session_key in (${scopedSessionKeys.map(sqlStringLiteral).join(", ")})`
      : null;
    const spanRows = this.database.iterate<DiagnosticColumns & {
      session_key: string;
      source: SessionSource;
      tool_name: string;
      failed: number | string;
      duration_ms: number | string | null;
      turn_id: string;
      turn_index: number;
      turn_start: number | null;
      id: string;
      span_index: number;
      status: SessionTraceSpan["status"];
      started_at: number | null;
      ended_at: number | null;
      event_type: string | null;
      execution: string | null;
    }>(
      `
        select
          turns.session_key as session_key,
          sessions.source as source,
          trim(spans.name) as tool_name,
          case when spans.status = 'failed' or (spans.error is not null and trim(spans.error) <> '') then 1 else 0 end as failed,
          case
            when spans.started_at is not null and spans.ended_at is not null and spans.ended_at >= spans.started_at
              then spans.ended_at - spans.started_at
            else null
          end as duration_ms,
          turns.id as turn_id, turns.turn_index,
          coalesce(turns.started_at, turns.ended_at, sessions.started_at) as turn_start,
          spans.id, spans.span_index, spans.status, spans.started_at, spans.ended_at,
          spans.attributes ->> '$.eventType' as event_type,
          spans.attributes ->> '$.tool.executionEvidence' as execution,
          ${diagnosticColumns}
        from session_turns turns
        join local_sessions sessions on sessions.session_key = turns.session_key
        join trace_spans spans on spans.turn_id = turns.id
        where ${[
          scopedSpanTurnsSql ? "+turns.synthetic = 0" : "turns.synthetic = 0",
          ...(scopedSpanTurnsSql ? [scopedSpanTurnsSql] : []),
          "spans.kind = 'tool'",
          "trim(spans.name) <> ''",
          ...turnTimePredicates,
          ...tokenPredicates,
        ].join(" and ")}
        order by turns.session_key, turns.turn_index, spans.span_index
      `,
      ...params,
    );

    const sessionByKey = new Map(sessions.map((row) => [row.sessionKey, row]));
    const toolBuckets = new Map<string, {
      scope: string;
      name: string;
      callCount: number;
      errorCount: number;
      durations: number[];
      outputChars: number;
    }>();
    const addToBucket = (scope: string, name: string, failed: boolean, duration: number | null, outputChars: number) => {
      const key = `${scope}\u0000${name}`;
      let bucket = toolBuckets.get(key);
      if (!bucket) {
        bucket = { scope, name, callCount: 0, errorCount: 0, durations: [], outputChars: 0 };
        toolBuckets.set(key, bucket);
      }
      bucket.callCount += 1;
      if (failed) bucket.errorCount += 1;
      if (duration !== null) bucket.durations.push(duration);
      bucket.outputChars += outputChars;
    };
    // Stream in trajectory order and retain comparison features for only one session.
    let current: ObservabilitySessionRow | undefined;
    let turns: DiagnosticTurn[] = [];
    const finishSession = () => {
      if (!current) return;
      const { diagnostics, largeOutputs } = diagnoseTurns(turns);
      current.diagnostics = diagnostics;
      current.largeOutputs = largeOutputs;
      current.repeatedToolCallCount = current.diagnostics.reduce(
        (total, finding) => total + (finding.rule === "repeat" ? finding.count - 1 : 0), 0,
      );
      turns = [];
    };
    for (const row of spanRows) {
      const failed = numberValue(row.failed) > 0;
      const rawDuration = row.duration_ms === null ? null : numberValue(row.duration_ms);
      // Spans longer than 30 minutes are unfinished records, not real tool latency.
      const duration = rawDuration !== null && rawDuration <= 1_800_000 ? rawDuration : null;
      const outputChars = Math.max(0, numberValue(row.output_chars));
      addToBucket("all", row.tool_name, failed, duration, outputChars);
      addToBucket(normalizeHarnessFamily(row.source).id, row.tool_name, failed, duration, outputChars);
      const sessionRow = mainKeySet.has(row.session_key) ? sessionByKey.get(row.session_key) : undefined;
      if (sessionRow) {
        if (current !== sessionRow) {
          finishSession();
          current = sessionRow;
        }
        let turn = turns.at(-1);
        if (!turn || turn.id !== row.turn_id) {
          turn = {
            id: row.turn_id, turnIndex: row.turn_index, startedAt: nullableIsoValue(row.turn_start),
            spans: [],
          };
          turns.push(turn);
        }
        turn.spans.push({
          id: row.id, kind: "tool", name: row.tool_name, spanIndex: row.span_index, status: row.status,
          startedAt: nullableIsoValue(row.started_at), endedAt: nullableIsoValue(row.ended_at),
          attributes: { eventType: row.event_type, tool: { executionEvidence: row.execution } },
          input: null, output: null, error: row.error, callId: null, parentSpanId: null,
          diagnostics: diagnosticFeatures(row),
        });
        sessionRow.toolCallCount += 1;
        if (failed) sessionRow.toolErrorCount += 1;
      }
    }

    finishSession();
    const quantileMs = (sorted: readonly number[], q: number): number | null =>
      sorted.length === 0
        ? null
        : Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!);
    const tools: ObservabilityToolStat[] = [...toolBuckets.values()].map((bucket) => {
      const sorted = bucket.durations.sort((a, b) => a - b);
      return {
        scope: bucket.scope,
        name: bucket.name,
        mcpServer: parseMcpServerName(bucket.name),
        callCount: bucket.callCount,
        errorCount: bucket.errorCount,
        timedCallCount: sorted.length,
        p50DurationMs: quantileMs(sorted, 0.5),
        p95DurationMs: quantileMs(sorted, 0.95),
        estimatedOutputTokens: Math.round(bucket.outputChars / 3.8),
      };
    });
    tools.sort((a, b) => b.callCount - a.callCount);

    return { sessions, tools, callLimitReached };
  }

  async getStatsTrend(
    options: SessionStatsOptions = {},
    now = Date.now(),
  ): Promise<SessionStatsTrend> {
    const period = options.period ?? "today";
    const window = resolveStatsTrendWindow(period, now);
    if (!window) return { period, granularity: null, buckets: [] };
    const originPredicate = sqliteSessionOriginPredicate(options.origin);
    // Token totals include subagent calls regardless of excludeSubagents; see getStats.
    const tokenAnd = originPredicate ? `and ${originPredicate}` : "";

    const totals = new Map<number, number>();
    if (!tokenAnd && this.syncDailyTokenUsage()) {
      const sinceDayKey = localDayKey(new Date(window.since));
      const untilDate = new Date(window.until);
      const todayKey = localDayKey(untilDate);
      const todayStart = new Date(untilDate);
      todayStart.setHours(0, 0, 0, 0);

      const pastRows = this.database.all<{ day_key: string; total_tokens: number | string }>(
        `
          select day_key, total_tokens
          from daily_token_usage
          where day_key >= ? and day_key < ?
        `,
        sinceDayKey,
        todayKey,
      );
      for (const row of pastRows) {
        const range = localDayRange(row.day_key);
        if (!range) continue;
        const bucketStart = startOfTrendBucket(range.start, window.granularity);
        totals.set(bucketStart, (totals.get(bucketStart) ?? 0) + numberValue(row.total_tokens));
      }
      const liveStartMs = Math.max(Math.trunc(window.since), todayStart.getTime());
      const liveEndMs = Math.trunc(window.until);
      if (liveEndMs >= liveStartMs) {
        for (const row of this.aggregateDailyUsageRange(liveStartMs, liveEndMs, "", { dedupeAcrossHistory: true })) {
          const range = localDayRange(row.day_key);
          if (!range) continue;
          const bucketStart = startOfTrendBucket(range.start, window.granularity);
          totals.set(bucketStart, (totals.get(bucketStart) ?? 0) + numberValue(row.total_tokens));
        }
      }
    } else {
      const rows = this.database.all<{
        occurred_at: number | string;
        total_tokens: number | string;
      }>(
        `
          with ranked as (
            select
              events.occurred_at,
              events.total_tokens,
              row_number() over (
                partition by events.dedupe_key
                order by
                  events.total_tokens desc,
                  case sessions.source
                    when 'codex-cli' then 1
                    when 'claude-cli' then 1
                    when 'codex-app' then 2
                    when 'claude-app' then 2
                    else 9
                  end,
                  events.occurred_at
              ) as row_rank
            from token_events events
            join local_sessions sessions on sessions.session_key = events.session_key
            where events.occurred_at >= ?
              and events.occurred_at <= ?
              ${tokenAnd}
          )
          select occurred_at, total_tokens
          from ranked
          where row_rank = 1
        `,
        Math.trunc(window.since),
        Math.trunc(window.until),
      );
      for (const row of rows) {
        const bucketStart = startOfTrendBucket(
          timeValue(row.occurred_at),
          window.granularity,
        );
        totals.set(
          bucketStart,
          (totals.get(bucketStart) ?? 0) + numberValue(row.total_tokens),
        );
      }
    }

    const buckets = window.buckets.map((bucket) => ({
      ...bucket,
      totalTokens: totals.get(bucket.start) ?? 0,
    }));
    const firstNonZero = buckets.findIndex((bucket) => bucket.totalTokens > 0);
    return {
      period,
      granularity: window.granularity,
      buckets: firstNonZero === -1 ? [] : buckets.slice(firstNonZero),
    };
  }
}

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
