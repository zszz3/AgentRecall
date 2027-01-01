import type { ModelCallChange, ObservabilityCacheBreak, SessionSource } from "./types";

/**
 * Browser-safe rules of the Observability problem list: which recorded calls count as a problem,
 * which of them are the same problem, and how a problem reads over a period.
 */

export type IssueKind =
  | "cacheLost"
  | "cacheIdle"
  | "reread"
  | "permission"
  | "timeout"
  | "editUnread"
  | "editNoMatch"
  | "editEmpty"
  | "taskMissing"
  | "fileMissing"
  | "pathDenied"
  | "appClosed"
  | "pageClosed"
  | "pageHidden"
  | "pageAmbiguous"
  | "searchEmpty"
  | "compactFailed"
  | "arguments"
  | "other";

/** What `IssueOccurrence.cost` measures: extra US dollars, waited milliseconds or characters read again. */
export type IssueCostUnit = "usd" | "ms" | "chars";

/**
 * Why a model call paid for its context again although its cache should still have been there.
 * `server` and `start` both mean that not even the unchanging start of the request was reused;
 * only agents that record their own changes let the two be told apart.
 */
export type CacheLossCause = "model" | "provider" | "tools" | "toolset" | "instructions" | "settings" | "history" | "server" | "start" | "unknown";

export interface IssueModelCall {
  promptTokens: number;
  cachedTokens: number;
  gapMs: number;
  lifetimeMs: number;
  model: string | null;
  previousModel: string | null;
  /** The call was made by a subagent recorded inside this session. */
  isSubagent: boolean;
  /** Null when the cache simply outlived its time. */
  cause: CacheLossCause | null;
  change: ModelCallChange | null;
  removedTokens: number;
  previousCachedTokens: number;
  /** 0 for a model without a known price, like `previousCostUsd`. */
  costUsd: number;
  previousCostUsd: number;
  /** How often this model and provider lost the cache when tools were loaded; only when that is the cause. */
  toolLoads?: { total: number; lost: number };
}

export interface IssueOccurrence {
  sessionKey: string;
  turnId: string;
  turnIndex: number;
  /** The tool call to show; null when the Turn made none. */
  spanId: string | null;
  at: number;
  cost: number;
  /** The command, path or query the tool call was about, or the tool when its arguments name none. Not set on model calls. */
  subject?: string;
  /** The model call that paid for its context again; only on cache problems. */
  modelCall?: IssueModelCall;
}

export interface IssueEvent {
  harnessId: string;
  kind: IssueKind;
  tool: string;
  signature: string;
  message: string;
  occurrence: IssueOccurrence;
}

export interface ObservabilityIssue {
  key: string;
  harnessId: string;
  kind: IssueKind;
  /** Set only for `other`, whose title is the tool name. */
  tool: string | null;
  /** Recorded text of the latest occurrence; empty for problems that have none. */
  message: string;
  /** Chronological. */
  occurrences: IssueOccurrence[];
}

export interface ObservabilityIssueReport {
  issues: ObservabilityIssue[];
  /** Titles of the sessions the occurrences refer to. */
  sessionTitles: Record<string, string>;
  /** Every agent with a main session, whether or not it has problems. */
  agents: Array<{ harnessId: string; label: string; iconSource: SessionSource }>;
}

export type ObservabilityIssueScope = "thirtyDay" | "allTime";

export interface IssueStepsTarget {
  turnId: string;
  spanId: string | null;
  /** Asks for what ran between two consecutive model calls instead of around `spanId`. */
  around?: {
    at: number;
    previousAt: number;
    isSubagent: boolean;
    /** Recorded ids of tool calls that caused the change, wherever they ran in the session. */
    callIds: string[];
    /** Tools loaded for the later call, whose first uses after it show what they were good for. */
    toolNames: string[];
  };
}

export interface ObservabilityIssueStep {
  spanId: string;
  name: string;
  startedAt: number | null;
  durationMs: number | null;
  input: string;
  /** What the tool answered; filled for the requested call, and for failed ones around model calls. */
  result: string;
  failed: boolean;
}

export interface ObservabilityIssueSteps {
  question: string;
  questionAt: number | null;
  /** The steps asked for by `callIds`. */
  causeSpanIds: string[];
  steps: ObservabilityIssueStep[];
}

export function issueCostUnit(kind: IssueKind): IssueCostUnit | null {
  if (kind === "cacheLost" || kind === "cacheIdle") return "usd";
  if (kind === "timeout") return "ms";
  return kind === "reread" ? "chars" : null;
}

const ERROR_KINDS: ReadonlyArray<readonly [RegExp, IssueKind]> = [
  [/needs approval|permission mode|haven't granted|permission to use .+ denied/iu, "permission"],
  [/(?<!operation )timed out after|TOOL_TIMEOUT/iu, "timeout"],
  [/anchors reference lines never displayed|edit anchors to lines .+ never displayed|has not been read yet/iu, "editUnread"],
  [/target content not found|(?:old_string|string to replace).*not found/iu, "editNoMatch"],
  [/no edits were applied/iu, "editEmpty"],
  [/\btask not found|teammate .*not found/iu, "taskMissing"],
  [/file does not exist|^file not found|^path '.+' not found|no such file|path does not exist|cannot read .*not found/iu, "fileMissing"],
  [/path outside allowed|file access denied/iu, "pathDenied"],
  [/AgentRecall is not running/u, "appClosed"],
  [/no browser page is connected|browser guest is not available|no native browser tab/iu, "pageClosed"],
  [/on screen; switch|sidebar is showing conversation/iu, "pageHidden"],
  [/matched \d+ elements/iu, "pageAmbiguous"],
  [/no summary returned/iu, "searchEmpty"],
  [/compression failed/iu, "compactFailed"],
  [/invalid arguments|validation failed|ops required|needs "|requires "|must be non-empty|invalid justification|sandbox escalation/iu, "arguments"],
];

/** The user or the agent ended the call, or a command reported only its exit code. */
const NOT_A_PROBLEM =
  /^skipped because|\baborted\b|\bcancell?ed\b|\binterrupted\b|^exit code:? ?\d+\.?$|user (?:has )?(?:rejected|denied|declined)|user doesn't want/iu;

const SHELL_TOOL = /^(?:bash|shell|exec|exec_command|local_shell|powershell|run_command|run_shell_command|terminal|unified_exec)$/iu;
/** A command prints these about its own files, so they say nothing about how the agent uses the tool. */
const PRINTED_BY_COMMANDS: ReadonlySet<IssueKind> = new Set(["fileMissing", "other"]);

const MESSAGE_LIMIT = 300;
const SIGNATURE_LIMIT = 60;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Most recorded results are plain text rather than JSON.
    return undefined;
  }
}

/** The first text block of an MCP-style result that was cut off after it. */
const CUT_CONTENT = /^\s*(?:\{\s*"content"\s*:\s*)?\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*("(?:[^"\\]|\\.)*")/u;

/** The text of an MCP-style result, a list of `{ "type": "text", "text": … }` blocks. */
function contentText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.map((block) => {
    const { type, text } = (block ?? {}) as Record<string, unknown>;
    return type === "text" && typeof text === "string" ? text : "";
  }).filter(Boolean).join("\n");
}

function readable(value: unknown): string {
  if (typeof value === "string") {
    if (!/^\s*[[{"]/u.test(value)) return value;
    const parsed = parseJson(value);
    if (Array.isArray(parsed)) return contentText(parsed) || value;
    if (parsed !== undefined) return readable(parsed);
    const cut = CUT_CONTENT.exec(value);
    if (cut) return readable(parseJson(cut[1]!));
    // An object or block list that no longer parses was cut off while it was stored.
    return /^\s*(?:\{|\[\s*\{\s*"type"\s*:)/u.test(value) ? "" : value;
  }
  if (!value || typeof value !== "object") return "";
  if (Array.isArray(value)) return contentText(value);
  const { error, message, stderr, content, preview } = value as Record<string, unknown>;
  // Codex keeps the start of a long result as text in `preview`.
  return readable(error) || readable(message) || readable(stderr) || contentText(content) || readable(preview);
}

/** Codex records some calls as `input:` and `output:` sections in one text. */
function resultSection(text: string): string {
  if (!text.startsWith("input:\n")) return text;
  const marker = "\n\noutput:\n";
  const start = text.indexOf(marker);
  return start < 0 ? "" : text.slice(start + marker.length);
}

/** The call's own arguments, for agents that record a call and its result as one object. */
export function toolCallParts(input: string): { input: unknown; output: unknown } {
  const parsed = parseJson(input);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "input" in parsed) {
    const record = parsed as Record<string, unknown>;
    return { input: record.input, output: record.output };
  }
  return { input: parsed ?? input, output: undefined };
}

/** What a failed tool reported, or an empty string when only its arguments were recorded. */
export function toolFailureText({ input, output, error }: { input: string; output: string; error: string }): string {
  const recorded = readable(toolCallParts(input).output) || readable(resultSection(output));
  if (recorded) return recorded;
  const result = resultSection(error);
  if (!/^\s*\{/u.test(result) || parseJson(result) !== undefined) return readable(result);
  // The arguments come first and may quote an error themselves, so the last marker is the tool's.
  const marker = result.lastIndexOf("\nError: ");
  return marker >= 0 ? result.slice(marker + "\nError: ".length) : readable(result);
}

/** What bridges and agents put in front of the message; `Session backend` and `MCP bridge` are AgentRecall's own. */
const MESSAGE_WRAPPERS = /^(?:Error:\s*|tool call error:\s*|tool call failed for `[^`]*`\s*Caused by:\s*|Mcp error:\s*-?\d+:\s*|rpc error -?\d+:\s*|MCP tool returned an error:\s*|MCP bridge request failed with \d+:\s*|Session backend HTTP \d+:\s*)+/u;

/** The list a schema check returns: one entry for each argument that is wrong. */
function schemaIssues(issues: readonly unknown[]): string {
  return issues.map((issue) => {
    const { path, message } = (issue ?? {}) as Record<string, unknown>;
    if (typeof message !== "string") return "";
    return Array.isArray(path) && path.length > 0 ? `${path.join(".")}: ${message}` : message;
  }).filter(Boolean).join("; ");
}

/** The message itself when it was sent as JSON, possibly inside another such message. */
function unwrapMessage(text: string): string {
  const message = text.trim().replace(MESSAGE_WRAPPERS, "");
  const start = message.search(/[[{]/u);
  if (start < 0) return message;
  const parsed = parseJson(message.slice(start));
  const inner = Array.isArray(parsed) ? schemaIssues(parsed) : readable(parsed);
  return inner ? message.slice(0, start) + unwrapMessage(inner) : message;
}

export function classifyToolFailure(tool: string, text: string): Pick<IssueEvent, "kind" | "message" | "signature"> | null {
  // Terminal colors.
  const message = unwrapMessage(text.replace(/\u001b\[[0-9;]*m/gu, "").replace(/<\/?tool_use_error>/gu, ""))
    .split("\n")
    .map((line) => line.trim().replace(MESSAGE_WRAPPERS, ""))
    .find((line) => /[\p{L}\p{N}]/u.test(line) && !/^#+ Error$/u.test(line));
  if (!message || NOT_A_PROBLEM.test(message)) return null;
  const kind = ERROR_KINDS.find(([pattern]) => pattern.test(message))?.[1] ?? "other";
  if (SHELL_TOOL.test(tool) && PRINTED_BY_COMMANDS.has(kind)) return null;
  const signature = kind === "other"
    ? message
        .replace(/"[^"]*"/gu, "\"\"")
        .replace(/[0-9a-f]{8}-[0-9a-f-]{20,}/giu, "#")
        .replace(/(?:\/[^\s/:"]+){2,}/gu, "/…")
        .replace(/\d+/gu, "#")
        .slice(0, SIGNATURE_LIMIT)
    : "";
  return { kind, message: message.slice(0, MESSAGE_LIMIT), signature };
}

/** Something that happened once or twice in a single session is an incident, not a problem of the agent. */
const MIN_SESSIONS = 2;
const MIN_OCCURRENCES = 3;

export function groupIssues(events: readonly IssueEvent[]): ObservabilityIssue[] {
  const groups = new Map<string, ObservabilityIssue>();
  for (const event of [...events].sort((a, b) => a.occurrence.at - b.occurrence.at)) {
    const tool = event.kind === "other" ? event.tool : null;
    const key = JSON.stringify([event.harnessId, event.kind, ...(tool === null ? [] : [tool, event.signature])]);
    let issue = groups.get(key);
    if (!issue) {
      issue = { key, harnessId: event.harnessId, kind: event.kind, tool, message: "", occurrences: [] };
      groups.set(key, issue);
    }
    issue.message = event.message;
    issue.occurrences.push(event.occurrence);
  }
  return [...groups.values()].filter(({ occurrences }) =>
    occurrences.length >= MIN_OCCURRENCES || new Set(occurrences.map((item) => item.sessionKey)).size >= MIN_SESSIONS);
}

export function inferCacheLossCause(
  { cause, contextChange, cachedTokens, removedTokens }: Pick<ObservabilityCacheBreak, "cause" | "contextChange" | "cachedTokens" | "removedTokens">,
  recordsChanges: boolean,
): CacheLossCause {
  if (cause === "model-switch") return "model";
  if (contextChange?.provider) return "provider";
  // Tool definitions come first in a request; `tool_activation` is PI-Desktop's list of usable tools.
  if (contextChange?.toolsAdded && !contextChange.toolsUpdated) return "tools";
  if (contextChange?.toolsUpdated || contextChange?.toolsRemoved || contextChange?.sections?.includes("tool_activation")) return "toolset";
  if (contextChange?.sections?.length) return contextChange.edits?.some(({ part }) => part === "file") ? "instructions" : "settings";
  if (cachedTokens > 0) return removedTokens > 0 ? "history" : "unknown";
  return recordsChanges ? "server" : "start";
}

export function summarizeCacheLossCauses(occurrences: readonly IssueOccurrence[]): Array<{ cause: CacheLossCause; count: number; cost: number }> {
  const causes = new Map<CacheLossCause, { cause: CacheLossCause; count: number; cost: number }>();
  for (const { modelCall, cost } of occurrences) {
    if (!modelCall?.cause) continue;
    const entry = causes.get(modelCall.cause) ?? { cause: modelCall.cause, count: 0, cost: 0 };
    entry.count += 1;
    entry.cost += cost;
    causes.set(modelCall.cause, entry);
  }
  return [...causes.values()].sort((a, b) => b.count - a.count || b.cost - a.cost);
}

const DAY_MS = 86_400_000;
export const ISSUE_TREND_DAYS = 30;
const TREND_WINDOW_DAYS = 7;
const TREND_MIN_COUNT = 5;
const TREND_RATIO = 1.5;

export interface IssueSummary {
  issue: ObservabilityIssue;
  /** Occurrences in the chosen range, chronological. */
  occurrences: IssueOccurrence[];
  count: number;
  sessionCount: number;
  cost: number;
  lastAt: number;
  /** Occurrences on each of the last 30 days, oldest first, whatever the range. */
  daily: number[];
  /** Null when the last seven days look like the seven before them. */
  trend: "new" | "more" | "less" | null;
}

/** Null when the problem did not occur in the range; `since` null means the whole record. */
export function summarizeIssue(issue: ObservabilityIssue, since: number | null, now: number): IssueSummary | null {
  const occurrences = issue.occurrences.filter((item) => since === null || item.at >= since);
  if (occurrences.length === 0) return null;
  const daily = Array.from({ length: ISSUE_TREND_DAYS }, () => 0);
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayMidnight = todayStart.getTime();
  let lastWeekCount = 0;
  let previousWeekCount = 0;
  for (const { at } of issue.occurrences) {
    const occurrenceDay = new Date(at);
    occurrenceDay.setHours(0, 0, 0, 0);
    // Use Math.round so DST 23h/25h days map to the exact local calendar day bucket.
    const daysAgo = Math.max(0, Math.round((todayMidnight - occurrenceDay.getTime()) / DAY_MS));
    if (daysAgo < ISSUE_TREND_DAYS) daily[ISSUE_TREND_DAYS - 1 - daysAgo]! += 1;
    if (daysAgo < TREND_WINDOW_DAYS) lastWeekCount += 1;
    else if (daysAgo < TREND_WINDOW_DAYS * 2) previousWeekCount += 1;
  }
  const isNew = now - issue.occurrences[0]!.at < TREND_WINDOW_DAYS * DAY_MS;
  return {
    issue,
    occurrences,
    count: occurrences.length,
    sessionCount: new Set(occurrences.map((item) => item.sessionKey)).size,
    cost: occurrences.reduce((sum, item) => sum + item.cost, 0),
    lastAt: occurrences.at(-1)!.at,
    daily,
    trend: isNew ? "new"
      : lastWeekCount >= TREND_MIN_COUNT && lastWeekCount > previousWeekCount * TREND_RATIO ? "more"
        : previousWeekCount >= TREND_MIN_COUNT && lastWeekCount * TREND_RATIO < previousWeekCount ? "less"
          : null,
  };
}
