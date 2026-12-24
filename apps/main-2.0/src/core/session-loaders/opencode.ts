import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { cleanTitle, isMeaningfulUserMessage } from "../format-adapters";
import type { LoadedSession, SessionMessage, SessionTraceEvent, TokenUsageEvent } from "../types";
import {
  createIndexedSession,
  createSourceTokenUsage,
  extractText,
  messageFromParts,
  normalizeTraceTitle,
  parseJsonText,
  positiveReportedCostUsd,
  readOnlyDatabase,
  roleFromValue,
  sqliteColumns,
  sqliteHasColumns,
  sqliteTableExists,
  timestampMs,
  timestampString,
} from "./alternative-helpers";
import {
  dedupeTraceEvents,
  firstQuestion,
  firstStringField,
  isRecord,
  numberField,
  objectField,
  putTokenEvent,
  safeStat,
  stringField,
  stringifyDetail,
  tokenEvent,
  tokenUsageFromEvents,
  unknownField,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./common";

export const CODEWIZ_SHARE_DIR = path.join(".local", "share", "codewiz");

function openCodeDatabaseStat(dbPath: string): VirtualSessionFileStat {
  const database = safeStat(dbPath);
  const wal = safeStat(`${dbPath}-wal`);
  return {
    mtimeMs: Math.max(database.mtimeMs, wal.mtimeMs),
    size: database.size + wal.size,
  };
}

function resolveOpenCodeDbPath(root: string, shareDir = "opencode"): string {
  const direct = path.join(root, "opencode.db");
  if (fs.existsSync(direct)) return direct;
  return path.join(root, ".local", "share", shareDir, "opencode.db");
}

export function loadOpenCodeSessions(opencodeRoot = path.join(os.homedir(), ".local", "share", "opencode")): LoadedSession[] {
  return loadOpenCodeLikeSessions(opencodeRoot, {
    keyPrefix: "opencode",
    source: "opencode-cli",
    traceSource: "opencode",
  });
}

export function loadCodeWizSessions(codeWizRoot = path.join(os.homedir(), CODEWIZ_SHARE_DIR)): LoadedSession[] {
  return loadOpenCodeLikeSessions(codeWizRoot, {
    keyPrefix: "codewiz",
    source: "codewiz-cli",
    traceSource: "codewiz",
  });
}

function loadOpenCodeLikeSessions(
  opencodeRoot: string,
  sourceOptions: { keyPrefix: "opencode" | "codewiz"; source: "opencode-cli" | "codewiz-cli"; traceSource: "opencode" | "codewiz" },
): LoadedSession[] {
  const dbPath = resolveOpenCodeDbPath(opencodeRoot, sourceOptions.keyPrefix);
  const db = readOnlyDatabase(dbPath);
  if (!db) return [];
  try {
    const hasSessionV2 = sqliteTableExists(db, "session_v2") && sqliteHasColumns(db, "session_v2", ["id", "time_created"]);
    const hasSessionV1 = sqliteTableExists(db, "session") && sqliteHasColumns(db, "session", ["id", "time_created"]);
    if (!hasSessionV2 && !hasSessionV1) return [];
    if (sqliteTableExists(db, "message") && !sqliteHasColumns(db, "message", ["id", "session_id", "data"])) return [];
    if (sqliteTableExists(db, "session_message") && !sqliteHasColumns(db, "session_message", ["id", "session_id", "data"])) {
      return [];
    }
    const stat = openCodeDatabaseStat(dbPath);
    const results: LoadedSession[] = [];
    const seenIds = new Set<string>();
    if (hasSessionV2) {
      const v2Rows = db.prepare("SELECT * FROM session_v2 ORDER BY time_created DESC").all() as Array<Record<string, unknown>>;
      for (const session of v2Rows) {
        const rawId = stringField(session, "id");
        if (!rawId || seenIds.has(rawId)) continue;
        seenIds.add(rawId);
        const loaded = loadOpenCodeSessionRow(db, dbPath, stat, session, sourceOptions, true);
        if (loaded) results.push(loaded);
      }
    }
    if (hasSessionV1) {
      const v1Rows = db.prepare("SELECT * FROM session ORDER BY time_created DESC").all() as Array<Record<string, unknown>>;
      for (const session of v1Rows) {
        const rawId = stringField(session, "id");
        if (!rawId || seenIds.has(rawId)) continue;
        seenIds.add(rawId);
        const loaded = loadOpenCodeSessionRow(db, dbPath, stat, session, sourceOptions, false);
        if (loaded) results.push(loaded);
      }
    }
    return results;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function openCodeToolStatus(value: string): "completed" | "failed" | "running" | "unknown" {
  const normalized = value.toLowerCase();
  if (normalized === "completed" || normalized === "ok" || normalized === "success") return "completed";
  if (normalized === "error" || normalized === "failed") return "failed";
  if (normalized === "running" || normalized === "pending" || normalized === "in_progress") return "running";
  return "unknown";
}

function appendOpenCodeContentBlock(
  block: unknown,
  fallbackId: string | null,
  fallbackTimestamp: string,
  traceSource: "opencode" | "codewiz",
  visibleTexts: string[],
  traceDrafts: TraceEventDraft[],
): boolean {
  if (typeof block === "string") {
    if (block.trim()) visibleTexts.push(block);
    return false;
  }
  if (!isRecord(block)) return false;
  const blockType = stringField(block, "type");
  const blockTime = objectField(block, "time");
  const ts = timestampString(unknownField(blockTime, "created") ?? unknownField(blockTime, "start")) || fallbackTimestamp;
  if (!blockType || blockType === "text") {
    const text = stringField(block, "text") || stringField(block, "content");
    if (text) visibleTexts.push(text);
    return false;
  }
  if (blockType === "reasoning" || blockType === "thinking") {
    const text = stringField(block, "text") || stringField(block, "content");
    if (text) {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Reasoning",
        detail: text,
        timestamp: ts,
        callId: stringField(block, "id") || fallbackId,
        eventType: "reasoning",
        status: "completed",
      });
    }
    return false;
  }
  const isToolResult = blockType === "tool-result" || blockType === "tool_result";
  const isToolCall = blockType === "tool" || blockType === "tool-call" || blockType === "tool_call" || isToolResult;
  const nestedTool = isRecord(block.tool) ? block.tool : null;
  const toolTarget = nestedTool ?? block;
  const state = objectField(toolTarget, "state") ?? objectField(block, "state");
  const toolName = (
    (typeof block.tool === "string" ? block.tool : "")
    || firstStringField(toolTarget, ["name", "toolName", "tool"])
    || firstStringField(block, ["toolName", "name", "type"])
  ).trim();
  const inputSource = unknownField(state, "input")
    ?? unknownField(toolTarget, "arguments")
    ?? unknownField(toolTarget, "input")
    ?? unknownField(block, "arguments")
    ?? unknownField(block, "input");
  const summary = isRecord(inputSource)
    ? firstStringField(inputSource, ["command", "cmd", "path", "file_path", "filePath", "query", "url", "pattern"])
    : firstStringField(toolTarget, ["command", "cmd", "path", "file_path", "filePath", "query", "url"]);
  const statusRaw = firstStringField(state, ["status"]) || firstStringField(toolTarget, ["status"]) || firstStringField(block, ["status"]);
  traceDrafts.push({
    kind: isToolResult ? "tool_result" : isToolCall ? "tool_call" : "event",
    source: traceSource,
    title: normalizeTraceTitle(toolName || blockType, summary),
    detail: stringifyDetail(block),
    timestamp: ts,
    callId: firstStringField(toolTarget, ["callID", "callId", "id"]) || stringField(block, "id") || fallbackId,
    eventType: blockType,
    status: isToolCall ? openCodeToolStatus(statusRaw) : "unknown",
  });
  return isToolCall;
}

function opencodeMessagesFromSessionMessages(
  db: import("node:sqlite").DatabaseSync,
  rawId: string,
  traceSource: "opencode" | "codewiz",
): { messages: SessionMessage[]; traceEvents: SessionTraceEvent[]; tokenEvents: TokenUsageEvent[]; hasToolTrace: boolean } | null {
  if (!sqliteTableExists(db, "session_message")) return null;
  const columns = sqliteColumns(db, "session_message");
  const orderBy = columns.has("seq") ? "seq ASC, time_created ASC, id ASC" : "time_created ASC, id ASC";
  const rows = db
    .prepare(
      `SELECT id, ${columns.has("type") ? "type" : "'' AS type"}, ${columns.has("time_created") ? "time_created" : "0 AS time_created"}, data FROM session_message WHERE session_id = ? ORDER BY ${orderBy}`,
    )
    .all(rawId) as Array<Record<string, unknown>>;
  if (rows.length === 0) return null;

  const partsByMessageId = new Map<string, Array<Record<string, unknown>>>();
  if (sqliteTableExists(db, "session_part") && sqliteHasColumns(db, "session_part", ["id", "message_id", "data"])) {
    const partColumns = sqliteColumns(db, "session_part");
    const partRows = (partColumns.has("session_id")
      ? db.prepare(
          `SELECT id, message_id, ${partColumns.has("time_created") ? "time_created" : "0 AS time_created"}, data FROM session_part WHERE session_id = ? ORDER BY ${partColumns.has("seq") ? "seq ASC, " : ""}time_created ASC, id ASC`,
        ).all(rawId)
      : db.prepare(
          `SELECT p.id, p.message_id, ${partColumns.has("time_created") ? "p.time_created" : "0 AS time_created"}, p.data FROM session_part p INNER JOIN session_message m ON m.id = p.message_id WHERE m.session_id = ? ORDER BY p.time_created ASC, p.id ASC`,
        ).all(rawId)) as Array<Record<string, unknown>>;
    for (const partRow of partRows) {
      const msgId = stringField(partRow, "message_id");
      if (!msgId) continue;
      const list = partsByMessageId.get(msgId) ?? [];
      list.push(partRow);
      partsByMessageId.set(msgId, list);
    }
  }

  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  const tokenEntries = new Map<string, TokenUsageEvent>();
  let hasToolTrace = false;

  for (const row of rows) {
    const rowId = stringField(row, "id");
    const rowType = stringField(row, "type");
    const messageData = parseJsonText(unknownField(row, "data"));
    const messageTime = objectField(messageData, "time");
    const rawCreated = unknownField(messageTime, "created") || unknownField(row, "time_created");
    const ts = timestampString(rawCreated);
    const extraParts = rowId ? (partsByMessageId.get(rowId) ?? []) : [];

    const tokenSource = tokenDataFromOpenCodeRecord(messageData);
    if (tokenSource) {
      const key = `${traceSource}:${rowId || `${rawId}:${tokenEntries.size}`}`;
      const model = (
        firstStringField(messageData, ["modelID", "modelId", "model"])
        || firstStringField(objectField(messageData, "model"), ["modelID", "modelId", "id"])
      ).trim();
      const reportedCost = positiveReportedCostUsd(unknownField(messageData, "cost"));
      putTokenEvent(tokenEntries, {
        ...tokenEvent(timestampMs(rawCreated), key, tokenSource.input, tokenSource.output, tokenSource.cached, tokenSource.reasoning),
        ...(model ? { model } : {}),
        ...(reportedCost !== null ? { estimatedCostUsd: reportedCost } : {}),
      });
    }

    const role = rowType === "user" || rowType === "assistant"
      ? rowType
      : (isRecord(messageData) ? roleFromValue(messageData) : null);

    if (role === "user") {
      const visibleTexts: string[] = [];
      const contentField = isRecord(messageData) ? unknownField(messageData, "content") : undefined;
      if (Array.isArray(contentField)) {
        for (const block of contentField) {
          if (appendOpenCodeContentBlock(block, rowId || null, ts, traceSource, visibleTexts, traceDrafts)) hasToolTrace = true;
        }
      }
      for (const partRow of extraParts) {
        const partTs = timestampString(unknownField(partRow, "time_created")) || ts;
        if (appendOpenCodeContentBlock(parseJsonText(unknownField(partRow, "data")), stringField(partRow, "id") || rowId || null, partTs, traceSource, visibleTexts, traceDrafts)) {
          hasToolTrace = true;
        }
      }
      const text = visibleTexts.join("\n").trim()
        || (isRecord(messageData) ? stringField(messageData, "text") || extractText(contentField) : "");
      if (text && isMeaningfulUserMessage(text)) {
        messages.push(messageFromParts("user", text, ts, messages.length));
      }
      continue;
    }

    if (role === "assistant") {
      const visibleTexts: string[] = [];
      const contentField = isRecord(messageData) ? unknownField(messageData, "content") : undefined;
      if (Array.isArray(contentField)) {
        for (const block of contentField) {
          if (appendOpenCodeContentBlock(block, rowId || null, ts, traceSource, visibleTexts, traceDrafts)) hasToolTrace = true;
        }
      } else if (isRecord(messageData)) {
        const directText = stringField(messageData, "text");
        if (directText) visibleTexts.push(directText);
      }
      for (const partRow of extraParts) {
        const partTs = timestampString(unknownField(partRow, "time_created")) || ts;
        if (appendOpenCodeContentBlock(parseJsonText(unknownField(partRow, "data")), stringField(partRow, "id") || rowId || null, partTs, traceSource, visibleTexts, traceDrafts)) {
          hasToolTrace = true;
        }
      }
      const text = visibleTexts.join("\n").trim();
      if (text) messages.push(messageFromParts("assistant", text, ts, messages.length));
      continue;
    }

    if (rowType === "model-switched" || rowType === "idle" || rowType === "agent-switched") {
      continue;
    }

    if (isRecord(messageData)) {
      const syntheticBlock = stringField(messageData, "type") ? messageData : { type: rowType || "event", ...messageData };
      if (appendOpenCodeContentBlock(syntheticBlock, rowId || null, ts, traceSource, [], traceDrafts)) {
        hasToolTrace = true;
      }
    }
  }

  return {
    messages,
    traceEvents: dedupeTraceEvents(traceDrafts),
    tokenEvents: Array.from(tokenEntries.values()),
    hasToolTrace,
  };
}

function opencodeMessagesFromParts(
  db: import("node:sqlite").DatabaseSync,
  rawId: string,
  traceSource: "opencode" | "codewiz" = "opencode",
): { messages: SessionMessage[]; traceEvents: SessionTraceEvent[]; tokenEvents: TokenUsageEvent[] } {
  if (!sqliteTableExists(db, "message")) return { messages: [], traceEvents: [], tokenEvents: [] };
  const messageColumns = sqliteColumns(db, "message");
  const partColumns = sqliteColumns(db, "part");
  const hasPart = sqliteTableExists(db, "part") && partColumns.has("data");
  const messageTypeSelect = messageColumns.has("type") ? "message.type" : "'' AS type";
  const rows = hasPart
    ? (db
        .prepare(
          `
          SELECT message.id, ${messageTypeSelect}, message.time_created, message.data AS message_data,
            part.id AS part_id, part.time_created AS part_time_created, part.data AS part_data
          FROM message
          LEFT JOIN part ON part.message_id = message.id
          WHERE message.session_id = ?
          ORDER BY message.time_created, part.time_created, part.id
        `,
        )
        .all(rawId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `
          SELECT id, type, ${messageColumns.has("time_created") ? "time_created" : "0 AS time_created"}, data AS message_data
          FROM message
          WHERE session_id = ?
          ORDER BY time_created, id
        `,
        )
        .all(rawId) as Array<Record<string, unknown>>);

  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  const tokenEntries = new Map<string, TokenUsageEvent>();
  for (const row of rows) {
    const messageData = parseJsonText(unknownField(row, "message_data"));
    const partData = parseJsonText(unknownField(row, "part_data"));
    const ts = timestampString(unknownField(row, "part_time_created") || unknownField(row, "time_created"));
    const tokenSource = tokenDataFromOpenCodeRecord(partData) || tokenDataFromOpenCodeRecord(messageData);
    if (tokenSource) {
      const rawKey = stringField(row, "id") || stringField(row, "part_id") || `${rawId}:${tokenEntries.size}`;
      const key = `${traceSource}:${rawKey}`;
      const model = (
        firstStringField(partData, ["modelID", "modelId", "model"])
        || firstStringField(messageData, ["modelID", "modelId", "model"])
        || firstStringField(objectField(messageData, "model"), ["modelID", "modelId", "id"])
      ).trim();
      const reportedCost = positiveReportedCostUsd(unknownField(partData, "cost"))
        ?? positiveReportedCostUsd(unknownField(messageData, "cost"));
      putTokenEvent(tokenEntries, {
        ...tokenEvent(timestampMs(unknownField(row, "part_time_created") || unknownField(row, "time_created")), key, tokenSource.input, tokenSource.output, tokenSource.cached, tokenSource.reasoning),
        ...(model ? { model } : {}),
        ...(reportedCost !== null ? { estimatedCostUsd: reportedCost } : {}),
      });
    }
    const role = (isRecord(messageData) && roleFromValue(messageData)) || roleFromValue(row);
    const content = extractText(partData) || (isRecord(messageData) ? extractText(messageData) : "");
    if (role && content && isMeaningfulUserMessage(content)) {
      messages.push(messageFromParts(role, content, ts, messages.length));
      continue;
    }
    if (content || isRecord(partData)) {
      const name = isRecord(partData) ? firstStringField(partData, ["tool", "toolName", "name", "type"]) : stringField(row, "type");
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: normalizeTraceTitle(name || "part", firstStringField(partData, ["command", "path", "file_path", "query"])),
        detail: stringifyDetail(partData || messageData),
        timestamp: ts,
        callId: stringField(row, "part_id") || stringField(row, "id") || null,
        eventType: stringField(row, "type") || null,
        status: "unknown",
      });
    }
  }
  return { messages, traceEvents: dedupeTraceEvents(traceDrafts), tokenEvents: Array.from(tokenEntries.values()) };
}

function tokenDataFromOpenCodeRecord(value: unknown): { input: number; output: number; cached: number; reasoning: number } | null {
  if (!isRecord(value)) return null;
  const tokens = unknownField(value, "tokens");
  if (!isRecord(tokens)) return null;
  const cache = unknownField(tokens, "cache");
  const cached = isRecord(cache) ? numberField(cache, "read") + numberField(cache, "write") : numberField(tokens, "cached") + numberField(tokens, "cache_read") + numberField(tokens, "cache_write");
  const input = numberField(tokens, "input");
  const output = numberField(tokens, "output");
  const reasoning = numberField(tokens, "reasoning");
  if (input <= 0 && output <= 0 && cached <= 0 && reasoning <= 0) return null;
  return { input, output, cached, reasoning };
}

function loadOpenCodeSessionRow(
  db: import("node:sqlite").DatabaseSync,
  dbPath: string,
  stat: VirtualSessionFileStat,
  session: Record<string, unknown>,
  sourceOptions: { keyPrefix: "opencode" | "codewiz"; source: "opencode-cli" | "codewiz-cli"; traceSource: "opencode" | "codewiz" } = {
    keyPrefix: "opencode",
    source: "opencode-cli",
    traceSource: "opencode",
  },
  fromSessionV2 = false,
): LoadedSession | null {
  const rawId = stringField(session, "id");
  if (!rawId) return null;
  const v2Messages = opencodeMessagesFromSessionMessages(db, rawId, sourceOptions.traceSource);
  const { messages, traceEvents, tokenEvents } = v2Messages ?? opencodeMessagesFromParts(db, rawId, sourceOptions.traceSource);
  const usage = tokenEvents.length
    ? tokenUsageFromEvents(tokenEvents)
    : createSourceTokenUsage(
        numberField(session, "tokens_input"),
        numberField(session, "tokens_output"),
        numberField(session, "tokens_cache_read") + numberField(session, "tokens_cache_write"),
        numberField(session, "tokens_reasoning"),
      );
  if (fromSessionV2 && messages.length === 0 && !v2Messages?.hasToolTrace && tokenEvents.length === 0 && usage.totalTokens === 0) {
    return null;
  }
  const question = firstQuestion(messages);
  const parentSessionId = stringField(session, "parent_id") || null;
  return {
    session: createIndexedSession({
      keyPrefix: sourceOptions.keyPrefix,
      rawId,
      source: sourceOptions.source,
      projectPath: stringField(session, "directory") || stringField(session, "path"),
      filePath: dbPath,
      originalTitle: stringField(session, "title") || cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: timestampMs(unknownField(session, "time_updated")) || timestampMs(unknownField(session, "time_created")) || stat.mtimeMs,
      tokenUsage: usage,
      stat,
      isSubagent: parentSessionId !== null,
      parentSessionId,
    }),
    messages,
    tokenEvents,
    traceEvents,
  };
}
