import * as fs from "node:fs";
import { createRequire } from "node:module";

import type {
  IndexedSession,
  SessionAttachment,
  SessionFormat,
  SessionMessage,
  SessionTraceEvent,
  SessionTraceKind,
  TokenUsage,
} from "../types";
import {
  createIndexedSession as createRawIndexedSession,
  createTokenUsage,
  dedupeTraceEvents,
  extractMessages,
  firstStringField,
  isRecord,
  objectField,
  stringField,
  stringifyDetail,
  titleWithSummary,
  unknownField,
  type TraceEventDraft,
} from "./common";

const require = createRequire(import.meta.url);

export const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => import("node:sqlite").DatabaseSync;
};

export function normalizeProjectPath(projectPath: string): string {
  return /^[a-z]:(?=[\\/])/u.test(projectPath)
    ? `${projectPath[0].toUpperCase()}${projectPath.slice(1)}`
    : projectPath;
}

/**
 * Decodes a `file://` URI into a local path across macOS, Linux, and Windows.
 * Unlike `node:url`'s `fileURLToPath`, this handles cross-OS fixtures (e.g. a
 * POSIX `file:///Users/...` URI decoded on Windows, or a Windows `file:///c%3A/...`
 * URI decoded on macOS), normalizes drive letters to uppercase (`C:\...`), and
 * returns `""` for malformed URIs or bare host-only IDs without a share segment.
 */
export function decodeFileUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return "";
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return "";
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      // A Windows UNC path requires a non-empty share segment (\\host\share...),
      // whereas opaque older-build IDs like `file://folder-id` parse with pathname "/".
      if (!/^\/[^/]+/.test(decodedPathname)) return "";
      return normalizeProjectPath(`\\\\${parsed.hostname}${decodedPathname.replace(/\//g, "\\")}`);
    }
    const driveMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(decodedPathname);
    if (driveMatch) {
      return `${driveMatch[1].toUpperCase()}:${(driveMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return decodedPathname;
  } catch {
    // Malformed `file://` URL or invalid percent-encoding: let callers fall back
    // to secondary metadata or the transcript path.
    return "";
  }
}

export function createIndexedSession(input: Parameters<typeof createRawIndexedSession>[0]): IndexedSession {
  const session = createRawIndexedSession(input);
  return {
    ...session,
    projectPath: normalizeProjectPath(session.projectPath),
  };
}

export function readOnlyDatabase(dbPath: string): import("node:sqlite").DatabaseSync | null {
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

export function sqliteTableExists(db: import("node:sqlite").DatabaseSync, tableName: string): boolean {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(tableName) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

export function sqliteColumns(db: import("node:sqlite").DatabaseSync, tableName: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map((row) => row.name));
  } catch {
    return new Set();
  }
}

export function sqliteHasColumns(db: import("node:sqlite").DatabaseSync, tableName: string, columns: string[]): boolean {
  const available = sqliteColumns(db, tableName);
  return columns.every((column) => available.has(column));
}

export function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function timestampString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  return new Date(value < 10_000_000_000 ? value * 1000 : value).toISOString();
}

export function timestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  if (typeof value !== "string") return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function messageFromParts(
  role: "user" | "assistant",
  content: string,
  timestamp: string,
  index: number,
  attachments?: SessionAttachment[],
): SessionMessage {
  return {
    role,
    content,
    timestamp,
    index,
    ...(attachments?.length ? { attachments } : {}),
  };
}

export function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join("\n");
  if (!isRecord(value)) return "";
  const direct = firstStringField(value, ["text", "content", "message", "summary", "input", "output"]);
  if (direct) return direct;
  const nested = unknownField(value, "content") ?? unknownField(value, "text");
  if (nested !== value) return extractText(nested);
  return "";
}

export function roleFromValue(value: unknown): "user" | "assistant" | null {
  if (!isRecord(value)) return null;
  const message = objectField(value, "message");
  const role = unknownField(value, "role") ?? unknownField(value, "type") ?? unknownField(message, "role");
  return role === "user" || role === "assistant" ? role : null;
}

export function sourceMessages(rows: unknown[], format: SessionFormat): SessionMessage[] {
  return extractMessages(rows, format);
}

export function normalizeTraceTitle(name: string, summary: string): string {
  return titleWithSummary(name || "event", summary);
}

export function traceEventsFromRows(rows: unknown[], format: SessionFormat): SessionTraceEvent[] {
  const events: TraceEventDraft[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rowType = stringField(row, "type");
    if (!rowType || rowType === "session" || rowType === "message" || rowType === "user" || rowType === "assistant") continue;

    const data = unknownField(row, "data") ?? unknownField(row, "arguments") ?? unknownField(row, "input") ?? row;
    const parsedData = parseJsonText(data);
    const eventName = stringField(row, "customType") || stringField(row, "name") || stringField(row, "tool_name") || rowType;
    const summary =
      firstStringField(parsedData, ["command", "cmd", "path", "file_path", "query", "url"]) ||
      firstStringField(row, ["command", "cmd", "path", "file_path", "query", "url"]);
    const kind: SessionTraceKind = rowType === "tool_call" || eventName.includes("tool_call") ? "tool_call" : rowType === "tool_result" ? "tool_result" : "event";
    events.push({
      kind,
      source: format,
      title: normalizeTraceTitle(eventName, summary),
      detail: stringifyDetail(parsedData),
      timestamp: timestampString(unknownField(row, "timestamp") ?? unknownField(row, "time")),
      callId: stringField(row, "call_id") || stringField(row, "id") || null,
      eventType: rowType,
      status: "unknown",
    });
  }
  return dedupeTraceEvents(events);
}

export function positiveReportedCostUsd(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function createSourceTokenUsage(
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number,
  reasoningOutputTokens: number,
  cacheCreationInputTokens = 0,
): TokenUsage {
  return createTokenUsage(
    Math.max(0, inputTokens),
    Math.max(0, outputTokens),
    Math.max(0, cachedInputTokens),
    Math.max(0, reasoningOutputTokens),
    Math.max(0, cacheCreationInputTokens),
  );
}
