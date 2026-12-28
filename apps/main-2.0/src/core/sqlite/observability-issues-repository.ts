import type { SQLInputValue } from "node:sqlite";
import {
  countToolLoads,
  normalizeHarnessFamily,
  observeCacheLifetimes,
  summarizeSessionPromptCalls,
  toolLoadKey,
  type RawHarnessCallRecord,
} from "../harness-observability";
import {
  classifyToolFailure,
  groupIssues,
  inferCacheLossCause,
  toolCallParts,
  toolFailureText,
  type IssueEvent,
  type IssueStepsTarget,
  type ObservabilityIssueReport,
  type ObservabilityIssueScope,
  type ObservabilityIssueStep,
  type ObservabilityIssueSteps,
} from "../observability-issues";
import type { SessionSource } from "../types";
import type { SqliteDatabase } from "./database";
import { readModelCalls } from "./model-calls";
import { numberValue, sqliteSessionOriginPredicate } from "./session-records";
import { unpackPayload, type StoredPayload } from "./span-payload";

const THIRTY_DAYS_MS = 30 * 86_400_000;
const MAX_MODEL_CALLS = 250_000;
/** Shorter results cost too little to be worth pointing out. */
const MIN_REREAD_CHARS = 200;
const STEPS_BEFORE = 5;
const STEPS_AFTER = 3;
const STEPS_BETWEEN_CALLS = 10;
const STEP_INPUT_CHARS = 200;
const REQUESTED_STEP_CHARS = 2_000;

/** Sources whose loader reports `contextChange`. */
const RECORDS_CONTEXT_CHANGES: ReadonlySet<SessionSource> = new Set(["pi-desktop"]);

const MAIN_SESSIONS = [
  "sessions.is_subagent = 0",
  "sessions.hidden = 0",
  sqliteSessionOriginPredicate("ordinary")!,
];

const SPAN_LOCATION = `
  turns.session_key, turns.id as turn_id, turns.turn_index, sessions.source, spans.id, spans.name,
  coalesce(spans.started_at, turns.started_at, turns.ended_at, sessions.started_at) as at`;

type SpanLocation = {
  session_key: string;
  turn_id: string;
  turn_index: number;
  source: SessionSource;
  id: string;
  name: string;
  at: number;
};

type SpanPayload = {
  name: string;
  recorded_title: string | null;
  input: StoredPayload | null;
  output: StoredPayload | null;
};

type SpanTiming = {
  recorded_ms: number | string | null;
  started_at: number | null;
  ended_at: number | null;
};

const SPAN_PAYLOAD = "spans.name, spans.attributes ->> '$.title' as recorded_title, spans.input, spans.output";
const SPAN_TIMING = "spans.attributes ->> '$.durationMs' as recorded_ms, spans.started_at, spans.ended_at";
/** The partial index of the calls a query needs, and its condition as defined in the schema. */
const FAILED_CALLS = {
  index: "trace_spans_failed_idx",
  condition: `(spans.status = 'failed' or substr(
    case when spans.payload_summary is null then spans.output ->> '$.text' else spans.payload_summary ->> '$.outputPreview' end, 1, 6) = 'Error:')`,
};
const FILE_READS = {
  index: "trace_spans_read_idx",
  condition: "spans.status <> 'failed' and lower(spans.name) in ('read', 'read_file', 'view_file')",
};

function spanDuration({ recorded_ms: recorded, started_at: start, ended_at: end }: SpanTiming): number | null {
  if (recorded !== null) return numberValue(recorded);
  return start !== null && end !== null && end >= start ? end - start : null;
}

/** Loaders wrap plain text as `{ "text": … }`; other payloads keep their recorded JSON. */
function storedText(value: StoredPayload | null): string {
  if (value === null) return "";
  const json = unpackPayload(value);
  const parsed = JSON.parse(json) as Record<string, unknown>;
  return typeof parsed.text === "string" ? parsed.text : json;
}

function firstText(value: unknown, keys: readonly string[]): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of keys) if (typeof record[key] === "string" && record[key]) return record[key];
  return null;
}

const PATH_KEYS = ["file_path", "path", "Path", "filePath", "target_file", "AbsolutePath"] as const;

const DESCRIBING_KEYS = ["command", "CommandLine", "cmd", "query", "url", ...PATH_KEYS] as const;
/** Finds the same fields in arguments that were cut off while they were stored and no longer parse. */
const DESCRIBING_FIELD = new RegExp(`"(?:${DESCRIBING_KEYS.join("|")})"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`, "u");

/** The part of a call's arguments that tells it apart from the calls around it; without one, all of them unless `isBrief`. */
function describeInput(text: string, isBrief = false): string {
  const { input } = toolCallParts(text);
  if (typeof input !== "string") return firstText(input, DESCRIBING_KEYS) ?? (isBrief ? "" : JSON.stringify(input) ?? "");
  const field = DESCRIBING_FIELD.exec(input);
  return field ? JSON.parse(field[1]!) as string : input;
}

/** Some agents record a result apart from its call, without arguments; its title, `read_file · src/a.ts`, still names them. */
function describeCall({ name, recorded_title: title }: SpanPayload, input: string, isBrief = false): string {
  const prefix = `${name} · `;
  return describeInput(input, isBrief) || (title?.startsWith(prefix) ? title.slice(prefix.length) : "");
}

function locateCall(row: SpanLocation & SpanPayload, input: string, cost: number): IssueEvent["occurrence"] {
  return { ...locate(row, cost), subject: (describeCall(row, input, true) || row.name).replace(/\s+/gu, " ").slice(0, STEP_INPUT_CHARS) };
}

function locate(row: SpanLocation, cost: number): IssueEvent["occurrence"] {
  return {
    sessionKey: row.session_key, turnId: row.turn_id, turnIndex: numberValue(row.turn_index), spanId: row.id,
    at: numberValue(row.at), cost,
  };
}

/** Finds the recurring problems of each agent in its ordinary main sessions. */
export class SqliteObservabilityIssuesRepository {
  constructor(private readonly database: SqliteDatabase) {}

  async list(scope: ObservabilityIssueScope, now = Date.now()): Promise<ObservabilityIssueReport> {
    const since = scope === "allTime" ? null : Math.trunc(now - THIRTY_DAYS_MS);
    const issues = groupIssues([...this.failures(since), ...this.rereads(since), ...this.lostCaches(since, Math.trunc(now))]);
    const sessionKeys = new Set(issues.flatMap((issue) => issue.occurrences.map((item) => item.sessionKey)));
    const titles = this.database.all<{ session_key: string; title: string }>(
      `select session_key, coalesce(nullif(trim(custom_title), ''), nullif(trim(original_title), ''), nullif(trim(first_question), ''), raw_id) as title
       from local_sessions where session_key in (select value from json_each(?))`,
      JSON.stringify([...sessionKeys]),
    );
    const sources = this.database.all<{ source: SessionSource }>(
      `select distinct source from local_sessions sessions where ${MAIN_SESSIONS.join(" and ")}`,
    );
    const agents = new Map(sources.map(({ source }) => {
      const { id, label, iconSource } = normalizeHarnessFamily(source);
      return [id, { harnessId: id, label, iconSource }] as const;
    }));
    return {
      issues,
      sessionTitles: Object.fromEntries(titles.map((row) => [row.session_key, row.title])),
      agents: [...agents.values()].sort((a, b) => a.label.localeCompare(b.label)),
    };
  }

  /** The calls around one call of a Turn, or around two consecutive model calls, in order. */
  async steps({ turnId, spanId, around }: IssueStepsTarget): Promise<ObservabilityIssueSteps> {
    const turn = this.database.get<{ session_key: string; turn_index: number; user_text: string; started_at: number | null }>(
      "select session_key, turn_index, user_text, started_at from session_turns where id = ?", turnId,
    );
    const question = { question: turn?.user_text.slice(0, STEP_INPUT_CHARS) ?? "", questionAt: turn?.started_at ?? null };
    if (!turn || (spanId === null && !around)) return { ...question, steps: [], causeSpanIds: [] };
    const { ids, causeIds } = around
      ? this.spansAroundModelCalls({ sessionKey: turn.session_key, turnId, turnIndex: turn.turn_index, spanId }, around)
      : { ids: this.spansAround(turnId, spanId!), causeIds: [] };
    const rows = new Map(this.database.all<SpanPayload & SpanTiming & { id: string; status: string; error: string | null }>(
      `select spans.id, spans.status, spans.error, ${SPAN_PAYLOAD}, ${SPAN_TIMING}
       from trace_spans spans where spans.id in (select value from json_each(?))`, JSON.stringify(ids),
    ).map((row) => [row.id, row]));
    return {
      ...question,
      causeSpanIds: causeIds,
      steps: ids.map((id): ObservabilityIssueStep => {
        const row = rows.get(id)!;
        const isRequested = !around && id === spanId;
        const input = storedText(row.input);
        const output = isRequested || around ? storedText(row.output) : "";
        const failed = row.status === "failed" || output.startsWith("Error:");
        return {
          spanId: id,
          name: row.name,
          startedAt: row.started_at,
          durationMs: spanDuration(row),
          input: describeCall(row, input, Boolean(around)).slice(0, isRequested ? REQUESTED_STEP_CHARS : STEP_INPUT_CHARS),
          result: failed && (isRequested || around)
            ? toolFailureText({ input, output, error: row.error ?? "" }).slice(0, isRequested ? REQUESTED_STEP_CHARS : STEP_INPUT_CHARS)
            : "",
          failed,
        };
      }),
    };
  }

  private spansAround(turnId: string, spanId: string): string[] {
    const near = (condition: string, order: string, limit: number) => this.database.all<{ id: string }>(
      `select spans.id from trace_spans spans
       where spans.turn_id = ? and spans.kind = 'tool'
         and spans.span_index ${condition} (select span_index from trace_spans where id = ? and turn_id = spans.turn_id)
       order by spans.span_index ${order} limit ${limit}`,
      turnId, spanId,
    ).map(({ id }) => id);
    return [...near("<", "desc", STEPS_BEFORE).reverse(), ...near(">=", "asc", STEPS_AFTER + 1)];
  }

  private spansAroundModelCalls(
    { sessionKey, turnId, turnIndex, spanId }: { sessionKey: string; turnId: string; turnIndex: number; spanId: string | null },
    { at, previousAt, isSubagent, callIds, toolNames }: NonNullable<IssueStepsTarget["around"]>,
  ): { ids: string[]; causeIds: string[] } {
    // A subagent's own steps are not indexed; `spanId` is the call that started it.
    if (isSubagent) return { ids: spanId === null ? [] : [spanId], causeIds: [] };
    type Span = { id: string; turn_id: string; name: string; started_at: number };
    const causes = callIds.length === 0 ? [] : this.database.all<Span>(
      `select spans.id, spans.turn_id, spans.name, coalesce(spans.started_at, turns.started_at, 0) as started_at
       from session_turns turns join trace_spans spans on spans.turn_id = turns.id
       where turns.session_key = ? and spans.kind = 'tool' and spans.call_id in (select value from json_each(?))`,
      sessionKey, JSON.stringify(callIds),
    );
    // The previous call can belong to an earlier Turn than this one.
    const spans = this.database.all<Span>(
      `select spans.id, spans.turn_id, spans.name, spans.started_at
       from session_turns turns join trace_spans spans on spans.turn_id = turns.id
       where turns.session_key = ? and turns.turn_index <= ? and spans.kind = 'tool' and spans.started_at is not null
         and turns.turn_index >= coalesce((
           select max(turn_index) from session_turns where session_key = ? and turn_index <= ? and started_at <= ?), 0)
       order by spans.started_at, turns.turn_index, spans.span_index`,
      sessionKey, turnIndex, sessionKey, turnIndex, previousAt,
    );
    const shown = [
      ...spans.filter((span) => span.started_at >= previousAt && span.started_at < at).slice(-STEPS_BETWEEN_CALLS),
      ...spans.filter((span) => span.started_at >= at && span.turn_id === turnId && toolNames.includes(span.name)).slice(0, STEPS_AFTER),
    ];
    const missing = causes.filter((cause) => !shown.some((span) => span.id === cause.id));
    return {
      ids: [...missing, ...shown].sort((a, b) => a.started_at - b.started_at).map((span) => span.id),
      causeIds: causes.map((span) => span.id),
    };
  }

  private spans<T extends Record<string, unknown>>(columns: string, { index, condition }: typeof FAILED_CALLS, since: number | null): Iterable<T> {
    const params: SQLInputValue[] = since === null ? [] : [since];
    return this.database.iterate<T>(
      `select ${columns}
       from session_turns turns
       join local_sessions sessions on sessions.session_key = turns.session_key
       join trace_spans spans indexed by ${index} on spans.turn_id = turns.id
       where spans.kind = 'tool' and ${MAIN_SESSIONS.join(" and ")} and ${condition}
         ${since === null ? "" : "and coalesce(turns.started_at, turns.ended_at, sessions.started_at) >= ?"}
       order by turns.session_key, turns.turn_index, spans.span_index`,
      ...params,
    );
  }

  private *failures(since: number | null): Iterable<IssueEvent> {
    const rows = this.spans<SpanLocation & SpanPayload & SpanTiming & { error: string | null }>(
      `${SPAN_LOCATION}, ${SPAN_PAYLOAD}, spans.error, ${SPAN_TIMING}`, FAILED_CALLS, since,
    );
    for (const row of rows) {
      const input = storedText(row.input);
      const failure = classifyToolFailure(row.name, toolFailureText({
        input, output: storedText(row.output), error: row.error ?? "",
      }));
      if (!failure) continue;
      const cost = failure.kind === "timeout" ? spanDuration(row) ?? 0 : 0;
      yield { harnessId: normalizeHarnessFamily(row.source).id, tool: row.name, ...failure, occurrence: locateCall(row, input, cost) };
    }
  }

  private *rereads(since: number | null): Iterable<IssueEvent> {
    // Equal payloads are stored with equal lengths, so only calls that share both are worth unpacking.
    const candidates = new Map<string, number[]>();
    const reads = this.spans<{ session_key: string; span_rowid: number; input_size: number; output_size: number | null }>(
      "turns.session_key, spans.rowid as span_rowid, length(spans.input) as input_size, length(spans.output) as output_size", FILE_READS, since,
    );
    for (const { session_key: sessionKey, span_rowid: rowid, input_size: inputSize, output_size: outputSize } of reads) {
      const key = JSON.stringify([sessionKey, inputSize, outputSize]);
      const rowids = candidates.get(key);
      if (rowids) rowids.push(rowid);
      else candidates.set(key, [rowid]);
    }
    for (const rowids of candidates.values()) {
      if (rowids.length < 2) continue;
      const seen = new Set<string>();
      for (const rowid of rowids) {
        const row = this.database.get<SpanLocation & SpanPayload>(
          `select ${SPAN_LOCATION}, ${SPAN_PAYLOAD}
           from trace_spans spans
           join session_turns turns on turns.id = spans.turn_id
           join local_sessions sessions on sessions.session_key = turns.session_key
           where spans.rowid = ?`, rowid,
        )!;
        const input = storedText(row.input);
        const parts = toolCallParts(input);
        const recorded = typeof parts.output === "string" ? parts.output : JSON.stringify(parts.output) ?? "";
        const content = storedText(row.output) || recorded;
        if (content.length < MIN_REREAD_CHARS) continue;
        const request = JSON.stringify([input, content]);
        if (!seen.has(request)) {
          seen.add(request);
          continue;
        }
        const occurrence = locateCall(row, input, content.length);
        yield {
          harnessId: normalizeHarnessFamily(row.source).id, kind: "reread", tool: row.name, signature: "",
          message: occurrence.subject!.split(/[\\/]/u).slice(-2).join("/"), occurrence,
        };
      }
    }
  }

  private *lostCaches(since: number | null, now: number): Iterable<IssueEvent> {
    const { calls } = readModelCalls(this.database, { since, until: now, predicates: MAIN_SESSIONS, limit: MAX_MODEL_CALLS });
    const bySession = new Map<string, RawHarnessCallRecord[]>();
    for (const call of calls) {
      const list = bySession.get(call.sessionKey);
      if (list) list.push(call);
      else bySession.set(call.sessionKey, [call]);
    }
    const lifetimes = observeCacheLifetimes(bySession.values());
    const toolLoads = countToolLoads(bySession.values(), lifetimes);
    for (const [sessionKey, sessionCalls] of bySession) {
      const { source } = sessionCalls[0]!;
      const breaks = summarizeSessionPromptCalls(sessionCalls, undefined, lifetimes).cacheBreaks;
      if (breaks.length === 0) continue;
      const recordsChanges = RECORDS_CONTEXT_CHANGES.has(source);
      const turns = this.database.all<{ id: string; turn_index: number; started_at: number | null }>(
        "select id, turn_index, started_at from session_turns where session_key = ? order by turn_index desc", sessionKey,
      );
      const spansByTurn = new Map<string, Array<{ id: string; started_at: number }>>();
      const launchers = new Map<string, { id: string; turn_id: string } | undefined>();
      for (const entry of breaks) {
        const { conversationId } = entry;
        if (conversationId !== null && !launchers.has(conversationId)) {
          // The subagent's own calls are not indexed; the tool call that started it is.
          launchers.set(conversationId, this.database.get<{ id: string; turn_id: string }>(
            `select spans.id, spans.turn_id from session_turns turns join trace_spans spans on spans.turn_id = turns.id
             where turns.session_key = ? and spans.kind = 'tool' and spans.call_id = ?`, sessionKey, conversationId,
          ));
        }
        const launcher = conversationId === null ? undefined : launchers.get(conversationId);
        // Usage records carry only a time: the call belongs to the last Turn that had started by then.
        const turn = turns.find((item) => launcher ? item.id === launcher.turn_id : item.started_at !== null && item.started_at <= entry.occurredAtMs)
          ?? turns.at(-1);
        if (!turn) continue;
        let spans = spansByTurn.get(turn.id);
        if (!spans) {
          spans = this.database.all<{ id: string; started_at: number }>(
            "select id, started_at from trace_spans where turn_id = ? and kind = 'tool' and started_at is not null order by span_index", turn.id,
          );
          spansByTurn.set(turn.id, spans);
        }
        const distance = (span: { started_at: number }) => Math.abs(span.started_at - entry.occurredAtMs);
        const nearest = spans.reduce<(typeof spans)[number] | null>((best, span) => best && distance(best) <= distance(span) ? best : span, null);
        const isIdle = entry.cause === "idle-expired";
        const cause = isIdle ? null : inferCacheLossCause(entry, recordsChanges);
        const loads = cause === "tools" ? toolLoads.get(toolLoadKey(entry.model, entry.contextChange?.route)) : undefined;
        yield {
          harnessId: normalizeHarnessFamily(source).id,
          kind: isIdle ? "cacheIdle" : "cacheLost",
          tool: "", signature: "", message: "",
          occurrence: {
            sessionKey, turnId: turn.id, turnIndex: turn.turn_index, spanId: launcher?.id ?? nearest?.id ?? null, at: entry.occurredAtMs, cost: entry.extraCostUsd,
            modelCall: {
              promptTokens: entry.promptTokens, cachedTokens: entry.cachedTokens, gapMs: entry.gapMs, lifetimeMs: entry.lifetimeMs,
              model: entry.model, previousModel: entry.previousModel, isSubagent: conversationId !== null,
              cause, change: entry.contextChange, removedTokens: entry.removedTokens,
              previousCachedTokens: entry.previousCachedTokens, costUsd: entry.costUsd, previousCostUsd: entry.previousCostUsd,
              ...(loads ? { toolLoads: loads } : {}),
            },
          },
        };
      }
    }
  }
}
