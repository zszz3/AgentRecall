import * as fs from "node:fs";
import * as path from "node:path";

import { cleanTitle, isMeaningfulUserMessage } from "../format-adapters";
import type { LoadedSession, SessionTraceEvent, TokenUsage, TokenUsageEvent } from "../types";
import { createIndexedSession, positiveReportedCostUsd } from "./alternative-helpers";
import {
  createTokenUsage,
  extractMessages,
  firstStringField,
  isRecord,
  numberField,
  objectField,
  parseMaybeJson,
  readJsonl,
  safeStat,
  shouldSkipFile,
  stringField,
  stringifyDetail,
  titleWithSummary,
  tokenUsageFromEvents,
  unknownField,
  walkJsonlFiles,
  type SessionLoadOptions,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./common";

export const PI_SESSIONS_DIR = path.join(".pi", "agent", "sessions");

export const OMP_SESSIONS_DIR = path.join(".omp", "agent", "sessions");

function parseValidPiTimestampMs(value: unknown): number | null {
  const timestamp = typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string"
      ? new Date(value).getTime()
      : Number.NaN;
  return Number.isFinite(timestamp) && Number.isFinite(new Date(timestamp).getTime())
    ? timestamp
    : null;
}

function piActiveRows(rows: unknown[]): unknown[] | null {
  const header = rows[0];
  if (!isRecord(header) || header.type !== "session" || !stringField(header, "id").trim()) return null;
  const rawVersion = unknownField(header, "version");
  const version = rawVersion === undefined || rawVersion === null ? 1 : rawVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 3) return null;
  if (version < 2) return rows.slice(1);

  const nodes = new Map<string, Record<string, unknown>>();
  let current: Record<string, unknown> | null = null;
  for (const row of rows.slice(1)) {
    if (!isRecord(row)) continue;
    const id = stringField(row, "id");
    if (!id) continue;
    if (nodes.has(id)) return null;
    nodes.set(id, row);
    current = row;
  }
  if (!current) return null;

  const activeRows: unknown[] = [];
  const visited = new Set<string>();
  while (current) {
    const id = stringField(current, "id");
    if (!id || visited.has(id)) return null;
    visited.add(id);
    activeRows.push(current);

    const parentId = unknownField(current, "parentId");
    if (parentId === null) break;
    if (typeof parentId !== "string" || !parentId) return null;
    const parent = nodes.get(parentId);
    if (!parent) return null;
    current = parent;
  }

  return activeRows.reverse();
}

function piTokenUsage(usage: Record<string, unknown>): TokenUsage {
  return createTokenUsage(
    numberField(usage, "input"),
    Math.max(0, numberField(usage, "output") - numberField(usage, "reasoning")),
    numberField(usage, "cacheRead") + numberField(usage, "cacheWrite"),
    numberField(usage, "reasoning"),
  );
}

function piTokenEvents(rows: unknown[], keyPrefix: PiFamilyKeyPrefix): TokenUsageEvent[] {
  const events: TokenUsageEvent[] = [];
  rows.forEach((row, index) => {
    if (!isRecord(row)) return;
    const dedupeKey = `${keyPrefix}:${stringField(row, "id") || index}`;
    // omp journals side-channel model calls (titles, recaps, compaction) as
    // `model_usage` entries; they are billed usage but not transcript messages.
    if (row.type === "model_usage") {
      const usage = objectField(row, "usage");
      if (!usage) return;
      const model = (firstStringField(row, ["model", "modelId"]) || stringField(usage, "model")).trim();
      const reportedCost = positiveReportedCostUsd(unknownField(objectField(usage, "cost"), "total"))
        ?? positiveReportedCostUsd(unknownField(row, "cost"));
      events.push({
        ...piTokenUsage(usage),
        timestamp: parseValidPiTimestampMs(row.timestamp) ?? 0,
        dedupeKey,
        ...(model ? { model } : {}),
        ...(reportedCost !== null ? { estimatedCostUsd: reportedCost } : {}),
      });
      return;
    }
    if (row.type !== "message") return;
    const message = objectField(row, "message");
    if (stringField(message, "role") !== "assistant") return;
    const usage = objectField(message, "usage");
    if (!usage) return;
    const innerTimestamp = parseValidPiTimestampMs(unknownField(message, "timestamp"));
    const model = (firstStringField(message, ["model", "modelId"]) || stringField(row, "model")).trim();
    const reportedCost = positiveReportedCostUsd(unknownField(objectField(usage, "cost"), "total"))
      ?? positiveReportedCostUsd(unknownField(message, "cost"));
    events.push({
      ...piTokenUsage(usage),
      timestamp: innerTimestamp ?? parseValidPiTimestampMs(row.timestamp) ?? 0,
      dedupeKey,
      ...(model ? { model } : {}),
      ...(reportedCost !== null ? { estimatedCostUsd: reportedCost } : {}),
    });
  });
  return events;
}

const ASK_CANCELLED_TEXT = "Ask input was cancelled";

/** Status and answers of an omp `ask` result; a form the user dismissed is an interruption, not a tool error. */
function ompAskResult(message: unknown): Pick<TraceEventDraft, "status" | "attributes"> {
  const content = unknownField(message, "content");
  const cancelled = Array.isArray(content)
    && content.some((block) => stringField(block, "text").trim() === ASK_CANCELLED_TEXT);
  if (cancelled) return { status: "aborted" };
  const answers = unknownField(objectField(message, "details"), "answers");
  if (!Array.isArray(answers)) return {};
  return {
    attributes: {
      output: {
        answers: answers.map((answer) => ({
          question: stringField(answer, "question") || stringField(answer, "name"),
          answer: stringField(answer, "answer"),
        })),
      },
    },
  };
}

function piTraceEvents(rows: unknown[]): SessionTraceEvent[] {
  const events: TraceEventDraft[] = [];
  // An aborted reply ends its Turn only when no later reply follows before the next user message.
  let abortedReply: TraceEventDraft | null = null;

  for (const row of rows) {
    if (!isRecord(row) || row.type !== "message") continue;
    const message = objectField(row, "message");
    const role = stringField(message, "role");
    const innerTimestamp = parseValidPiTimestampMs(unknownField(message, "timestamp"));
    const timestamp = innerTimestamp !== null
      ? new Date(innerTimestamp).toISOString()
      : stringField(row, "timestamp");
    if (role === "user" && abortedReply) {
      events.push(abortedReply);
      abortedReply = null;
    }
    if (role === "assistant") {
      const abortReason = stringField(message, "errorMessage");
      abortedReply = stringField(message, "stopReason") === "aborted"
        ? {
            kind: "event",
            source: "pi",
            title: "Turn aborted",
            detail: abortReason,
            timestamp,
            callId: null,
            eventType: "pi.turn.aborted",
            status: "aborted",
            attributes: {
              // The message carries its start time; the row is written when the reply ends.
              endedAt: stringField(row, "timestamp") || timestamp,
              ...(abortReason ? { abortReason } : {}),
            },
          }
        : null;
      const content = unknownField(message, "content");
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        const args = unknownField(block, "arguments");
        const name = stringField(block, "name") || "tool";
        events.push({
          kind: "tool_call",
          source: "pi",
          title: titleWithSummary(name, firstStringField(args, ["command", "cmd", "file_path", "path", "query", "url"])),
          detail: stringifyDetail(args),
          timestamp,
          callId: stringField(block, "id") || null,
          eventType: null,
          status: "unknown",
          // The form markup is shown as the question, so it must survive the detail length limit.
          ...(name === "ask" && isRecord(args) ? { attributes: { input: args } } : {}),
        });
      }
      continue;
    }

    if (role !== "toolResult") continue;
    const isError = unknownField(message, "isError");
    events.push({
      kind: "tool_result",
      source: "pi",
      title: titleWithSummary(stringField(message, "toolName") || "tool", "result"),
      detail: stringifyDetail(unknownField(message, "content")),
      timestamp,
      callId: stringField(message, "toolCallId") || null,
      eventType: null,
      status: typeof isError === "boolean" ? (isError ? "failed" : "completed") : "unknown",
      ...(stringField(message, "toolName") === "ask" ? ompAskResult(message) : {}),
    });
  }
  if (abortedReply) events.push(abortedReply);

  return events.map((event, index) => ({ ...event, index }));
}

type PiFamilyKeyPrefix = "pi" | "omp";

interface PiFamilyVariant {
  keyPrefix: PiFamilyKeyPrefix;
  source: "pi-cli" | "omp-cli";
}

const PI_VARIANT: PiFamilyVariant = { keyPrefix: "pi", source: "pi-cli" };

const OMP_VARIANT: PiFamilyVariant = { keyPrefix: "omp", source: "omp-cli" };

/**
 * Current omp files start with a fixed-width `title` slot before the session
 * header; its value is the authoritative current title. Pi files start with
 * the header directly.
 */
function splitPiTitleSlot(rows: unknown[]): { titleSlot: string; rows: unknown[] } {
  const first = rows[0];
  if (!isRecord(first) || first.type !== "title") return { titleSlot: "", rows };
  return { titleSlot: stringField(first, "title").trim(), rows: rows.slice(1) };
}

/** Parses one omp transcript fetched as text, e.g. from an SSH host or WSL distro. */
export function loadOmpSessionRows(
  filePath: string,
  fileRows: unknown[],
  stat: VirtualSessionFileStat,
  parentSessionId: string | null = null,
): LoadedSession | null {
  return loadPiFamilySessionRows(filePath, fileRows, OMP_VARIANT, stat, parentSessionId);
}

function loadPiFamilySessionRows(
  filePath: string,
  fileRows: unknown[],
  variant: PiFamilyVariant,
  stat: VirtualSessionFileStat,
  parentSessionId: string | null,
): LoadedSession | null {
  const { titleSlot, rows } = splitPiTitleSlot(fileRows);
  const header = rows[0];
  if (!isRecord(header)) return null;
  const rawId = stringField(header, "id").trim();
  const projectPath = stringField(header, "cwd").trim();
  const timestamp = parseValidPiTimestampMs(header.timestamp);
  if (!rawId || !projectPath || timestamp === null) return null;
  const activeRows = piActiveRows(rows);
  if (!activeRows) return null;

  const messages = extractMessages(activeRows, "pi");
  if (messages.length === 0) return null;
  let question = "";
  for (const row of activeRows) {
    if (!isRecord(row) || row.type !== "message") continue;
    const message = objectField(row, "message");
    if (stringField(message, "role") !== "user") continue;
    const content = unknownField(message, "content");
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
          .filter((block) => isRecord(block) && block.type === "text")
          .map((block) => stringField(block, "text"))
          .filter(Boolean)
          .join("\n")
        : "";
    if (!isMeaningfulUserMessage(text)) continue;
    question = cleanTitle(text);
    break;
  }
  // Pi renames through `session_info`; omp through `title_change`, with the
  // header title as the fallback for files written before the title slot.
  let latestName = titleSlot;
  if (!latestName) {
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (row.type === "session_info") latestName = stringField(row, "name").trim();
      else if (row.type === "title_change") latestName = stringField(row, "title").trim();
    }
  }
  if (!latestName) latestName = stringField(header, "title").trim();
  const tokenEvents = piTokenEvents(rows, variant.keyPrefix);
  const traceEvents = piTraceEvents(activeRows);
  const session = createIndexedSession({
    keyPrefix: variant.keyPrefix,
    rawId,
    source: variant.source,
    projectPath,
    filePath,
    originalTitle: latestName || question,
    firstQuestion: question,
    timestamp,
    tokenUsage: tokenUsageFromEvents(tokenEvents),
    stat,
    isSubagent: parentSessionId !== null,
    parentSessionId,
  });
  return { session, messages, tokenEvents, traceEvents };
}

export function* loadPiSessionsIterator(
  piSessionsDir: string,
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  for (const filePath of walkJsonlFiles(piSessionsDir)) {
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat, 0, PI_VARIANT.source)) continue;
    const loaded = loadPiFamilySessionRows(filePath, readJsonl(filePath), PI_VARIANT, stat, null);
    if (loaded) yield loaded;
  }
}

const OMP_HEADER_SCAN_BYTES = 64 * 1024;

/** Reads only the title slot and header line; omp parents can be large transcripts. */
function readOmpSessionId(filePath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    // A parent removed between discovery and linking leaves the child unlinked until the next scan.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(OMP_HEADER_SCAN_BYTES);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 2);
    // A header cut by the byte limit fails to parse and leaves the child unlinked rather than misattributed.
    for (const line of lines) {
      const row = parseMaybeJson(line.trim());
      if (isRecord(row) && row.type === "session") return stringField(row, "id").trim() || null;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * omp stores Task subagent transcripts next to their parent as
 * `<parent-stem>/<AgentId>.jsonl`, nesting further spawns the same way, so the
 * parent of any transcript is the sibling `<directory>.jsonl` when it exists.
 */
export function* loadOmpSessionsIterator(
  ompSessionsDir: string,
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const sessionIds = new Map<string, string | null>();
  const sessionIdFor = (filePath: string): string | null => {
    if (!sessionIds.has(filePath)) sessionIds.set(filePath, readOmpSessionId(filePath));
    return sessionIds.get(filePath) ?? null;
  };
  for (const filePath of walkJsonlFiles(ompSessionsDir)) {
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat, 0, OMP_VARIANT.source)) continue;
    const parentFile = `${path.dirname(filePath)}.jsonl`;
    const parentSessionId = fs.existsSync(parentFile) ? sessionIdFor(parentFile) : null;
    const loaded = loadPiFamilySessionRows(filePath, readJsonl(filePath), OMP_VARIANT, stat, parentSessionId);
    if (loaded) yield loaded;
  }
}
