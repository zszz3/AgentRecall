import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  cleanTitle,
  cursorTimestampFromRow,
  extractAntigravityAttachments,
  extractAntigravityUserRequest,
  extractCursorUserQuery,
  isMeaningfulUserMessage,
} from "../format-adapters";
import {
  DEEPSEEK_HARNESS_DIR,
  DEEPSEEK_HARNESS_LOG_NAMES,
  parseDeepSeekSessionLog,
  projectDeepSeekSession,
} from "../deepseek-harness";
import type {
  IndexedSession,
  LoadedSession,
  SessionAttachment,
  SessionFormat,
  SessionMessage,
  SessionSource,
  SessionTraceEvent,
  SessionTraceKind,
  TokenUsage,
  TokenUsageEvent,
} from "../types";
import { loadClaudeCliSessionRows } from "./claude-cli";
import {
  createIndexedSession as createRawIndexedSession,
  createTokenUsage,
  dedupeTraceEvents,
  extractMessages,
  firstQuestion,
  firstStringField,
  isRecord,
  joinNonEmpty,
  numberField,
  objectField,
  parseMaybeJson,
  putTokenEvent,
  readJsonl,
  safeStat,
  shouldSkipFile,
  stringifyDetail,
  stringField,
  titleWithSummary,
  tokenEvent,
  tokenUsageFromEvents,
  unknownField,
  walkJsonlFiles,
  type SessionLoadOptions,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./common";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean },
  ) => import("node:sqlite").DatabaseSync;
};

export const CODEWIZ_SHARE_DIR = path.join(".local", "share", "codewiz");
export const PI_SESSIONS_DIR = path.join(".pi", "agent", "sessions");
export const OMP_SESSIONS_DIR = path.join(".omp", "agent", "sessions");
export const QODER_DIR = ".qoder";
export const TRAE_DIR_NAMES = [".trae", ".trae-cn"] as const;
export const KIMI_CODE_DIR = ".kimi-code";
export const KIMI_LEGACY_DIR = ".kimi";

export function normalizeProjectPath(projectPath: string): string {
  return /^[a-z]:(?=[\\/])/u.test(projectPath)
    ? `${projectPath[0].toUpperCase()}${projectPath.slice(1)}`
    : projectPath;
}

function createIndexedSession(input: Parameters<typeof createRawIndexedSession>[0]): IndexedSession {
  const session = createRawIndexedSession(input);
  return {
    ...session,
    projectPath: normalizeProjectPath(session.projectPath),
  };
}

function readOnlyDatabase(dbPath: string): import("node:sqlite").DatabaseSync | null {
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}
function sqliteTableExists(db: import("node:sqlite").DatabaseSync, tableName: string): boolean {
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(tableName) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

function sqliteColumns(db: import("node:sqlite").DatabaseSync, tableName: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map((row) => row.name));
  } catch {
    return new Set();
  }
}

function sqliteHasColumns(db: import("node:sqlite").DatabaseSync, tableName: string, columns: string[]): boolean {
  const available = sqliteColumns(db, tableName);
  return columns.every((column) => available.has(column));
}

function parseJsonText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function timestampString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  return new Date(value < 10_000_000_000 ? value * 1000 : value).toISOString();
}

function timestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  if (typeof value !== "string") return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function messageFromParts(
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

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractText).filter(Boolean).join("\n");
  if (!isRecord(value)) return "";
  const direct = firstStringField(value, ["text", "content", "message", "summary", "input", "output"]);
  if (direct) return direct;
  const nested = unknownField(value, "content") ?? unknownField(value, "text");
  if (nested !== value) return extractText(nested);
  return "";
}

function roleFromValue(value: unknown): "user" | "assistant" | null {
  if (!isRecord(value)) return null;
  const message = objectField(value, "message");
  const role = unknownField(value, "role") ?? unknownField(value, "type") ?? unknownField(message, "role");
  return role === "user" || role === "assistant" ? role : null;
}

function sourceMessages(rows: unknown[], format: SessionFormat): SessionMessage[] {
  return extractMessages(rows, format);
}

function normalizeTraceTitle(name: string, summary: string): string {
  return titleWithSummary(name || "event", summary);
}

function traceEventsFromRows(rows: unknown[], format: SessionFormat): SessionTraceEvent[] {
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

function positiveReportedCostUsd(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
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

function piTraceEvents(rows: unknown[]): SessionTraceEvent[] {
  const events: TraceEventDraft[] = [];

  for (const row of rows) {
    if (!isRecord(row) || row.type !== "message") continue;
    const message = objectField(row, "message");
    const role = stringField(message, "role");
    const innerTimestamp = parseValidPiTimestampMs(unknownField(message, "timestamp"));
    const timestamp = innerTimestamp !== null
      ? new Date(innerTimestamp).toISOString()
      : stringField(row, "timestamp");
    if (role === "assistant") {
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
    });
  }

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
    if (shouldSkipFile(options, filePath, stat)) continue;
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
    if (shouldSkipFile(options, filePath, stat)) continue;
    const parentFile = `${path.dirname(filePath)}.jsonl`;
    const parentSessionId = fs.existsSync(parentFile) ? sessionIdFor(parentFile) : null;
    const loaded = loadPiFamilySessionRows(filePath, readJsonl(filePath), OMP_VARIANT, stat, parentSessionId);
    if (loaded) yield loaded;
  }
}

function loadKimiProjectPaths(root: string): { dependencyMtimeMs: number; paths: Map<string, string> } {
  const metadataPath = path.join(root, "kimi.json");
  const metadataStat = safeStat(metadataPath);
  const paths = new Map<string, string>();
  try {
    const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as unknown;
    if (!isRecord(metadata) || !Array.isArray(metadata.work_dirs)) return { dependencyMtimeMs: metadataStat.mtimeMs, paths };
    for (const item of metadata.work_dirs) {
      if (!isRecord(item)) continue;
      const projectPath = stringField(item, "path");
      if (!projectPath) continue;
      paths.set(createHash("md5").update(projectPath, "utf8").digest("hex"), projectPath);
    }
  } catch {
    // Missing or malformed metadata should not prevent session discovery.
  }
  return { dependencyMtimeMs: metadataStat.mtimeMs, paths };
}

function legacyKimiSessionRawId(filePath: string, root: string): string {
  const relativeParts = path.relative(root, filePath).split(/[\\/]+/u);
  const sessionsIndex = relativeParts.indexOf("sessions");
  const sessionParts = sessionsIndex >= 0 ? relativeParts.slice(sessionsIndex + 1) : [];
  const fileName = path.basename(filePath).toLowerCase();
  if (/^(?:context|wire)\.jsonl$/u.test(fileName)) return sessionParts.slice(0, -1).filter(Boolean).join("/");
  return [...sessionParts.slice(0, -1), path.basename(filePath, ".jsonl")].filter(Boolean).join("/");
}

function legacyKimiSessionId(filePath: string): string {
  return /^(?:context|wire)\.jsonl$/iu.test(path.basename(filePath))
    ? path.basename(path.dirname(filePath))
    : path.basename(filePath, ".jsonl");
}

function legacyKimiStatePath(filePath: string): string | null {
  return /^(?:context|wire)\.jsonl$/iu.test(path.basename(filePath))
    ? path.join(path.dirname(filePath), "state.json")
    : null;
}

function loadLegacyKimiSessionFile(filePath: string, root: string, projectPaths: ReadonlyMap<string, string>, stat = safeStat(filePath)): LoadedSession | null {
  const rows = readJsonl(filePath);
  if (rows.length === 0) return null;
  const messages = sourceMessages(rows, "kimi");
  if (messages.length === 0) return null;
  const meta = rows.find((row): row is Record<string, unknown> => isRecord(row) && (stringField(row, "type") === "session" || stringField(row, "type") === "session_info"));
  const relativeParts = path.relative(root, filePath).split(/[\\/]+/u);
  const sessionsIndex = relativeParts.indexOf("sessions");
  const sessionParts = sessionsIndex >= 0 ? relativeParts.slice(sessionsIndex + 1) : [];
  const rawId = legacyKimiSessionRawId(filePath, root) || stringField(meta, "id") || path.basename(path.dirname(filePath)) || path.basename(filePath, ".jsonl");
  const workDirKey = sessionParts[0] ?? "";
  const mappedProjectPath = [...projectPaths].find(([hash]) => workDirKey === hash || workDirKey.endsWith(`_${hash}`))?.[1] ?? "";
  const projectPath = stringField(meta, "cwd") || stringField(meta, "workDir") || stringField(meta, "work_dir") || mappedProjectPath;
  const question = firstQuestion(messages);
  const statePath = legacyKimiStatePath(filePath);
  const state = statePath ? readJsonObject(statePath) : null;
  const title = stringField(state, "custom_title") || cleanTitle(question) || rawId;
  return {
    session: createIndexedSession({
      keyPrefix: "kimi",
      rawId,
      source: "kimi-cli",
      projectPath,
      filePath,
      originalTitle: title,
      firstQuestion: cleanTitle(question),
      timestamp: stat.mtimeMs,
      stat,
    }),
    messages,
    traceEvents: traceEventsFromRows(rows, "kimi"),
  };
}

interface KimiCodeIndexEntry {
  sessionId: string;
  sessionDir: string;
  workDir: string;
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isRecord(parsed) && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readKimiCodeSessionIndex(root: string): Map<string, KimiCodeIndexEntry> {
  const sessionsRoot = path.join(root, "sessions");
  const entries = new Map<string, KimiCodeIndexEntry>();
  for (const row of readJsonl(path.join(root, "session_index.jsonl"))) {
    if (!isRecord(row)) continue;
    const sessionId = stringField(row, "sessionId");
    if (!sessionId) continue;
    if (row.deleted === true) {
      entries.delete(sessionId);
      continue;
    }
    const sessionDir = stringField(row, "sessionDir");
    const workDir = stringField(row, "workDir");
    if (!path.isAbsolute(sessionDir) || path.basename(sessionDir) !== sessionId || !isPathInside(sessionsRoot, sessionDir)) continue;
    entries.set(sessionId, { sessionId, sessionDir: path.resolve(sessionDir), workDir });
  }
  return entries;
}

function kimiCodeContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => isRecord(part) && stringField(part, "type") === "text" ? stringField(part, "text") : "")
    .filter(Boolean)
    .join("\n");
}

function kimiCodeMessages(rows: unknown[]): SessionMessage[] {
  const drafts: Array<{ role: "user" | "assistant"; parts: string[]; timestamp: string }> = [];
  const openSteps = new Map<string, (typeof drafts)[number]>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const recordType = stringField(row, "type");
    if (recordType === "context.append_message") {
      const message = objectField(row, "message");
      const role = stringField(message, "role");
      if (role !== "user" && role !== "assistant") continue;
      const text = kimiCodeContentText(message?.content);
      if (!text || (role === "user" && !isMeaningfulUserMessage(text))) continue;
      drafts.push({ role, parts: [text], timestamp: timestampString(row.time) });
      continue;
    }
    if (recordType !== "context.append_loop_event") continue;
    const event = objectField(row, "event");
    const eventType = stringField(event, "type");
    if (eventType === "step.begin") {
      const stepId = stringField(event, "uuid");
      if (!stepId) continue;
      const draft = { role: "assistant" as const, parts: [], timestamp: timestampString(row.time) };
      drafts.push(draft);
      openSteps.set(stepId, draft);
      continue;
    }
    if (eventType === "content.part") {
      const draft = openSteps.get(stringField(event, "stepUuid"));
      const part = objectField(event, "part");
      if (draft && stringField(part, "type") === "text") {
        const text = stringField(part, "text");
        if (text) draft.parts.push(text);
      }
      continue;
    }
    if (eventType === "step.end") openSteps.delete(stringField(event, "uuid"));
  }
  return drafts
    .map((draft) => ({ ...draft, content: draft.parts.join("\n") }))
    .filter((draft) => Boolean(draft.content))
    .map((draft, index) => messageFromParts(draft.role, draft.content, draft.timestamp, index));
}

interface KimiCodeWireIdentity {
  sessionId: string;
  sessionDir: string;
  agentId: string;
}

function kimiCodeWireIdentity(filePath: string, root: string): KimiCodeWireIdentity | null {
  const parts = path.relative(root, filePath).split(/[\\/]+/u);
  if (
    parts.length !== 6
    || parts[0] !== "sessions"
    || parts[3] !== "agents"
    || !parts[2]
    || !parts[4]
    || parts[5] !== "wire.jsonl"
  ) return null;
  return {
    sessionId: parts[2],
    sessionDir: path.dirname(path.dirname(path.dirname(filePath))),
    agentId: parts[4],
  };
}

function kimiCodeAgentRawId(sessionId: string, agentId: string): string {
  return agentId === "main" ? sessionId : `${sessionId}:subagent:${agentId}`;
}

function kimiCodeParentAgentId(agentMeta: Record<string, unknown>): string {
  return stringField(objectField(agentMeta, "labels"), "parentAgentId")
    || stringField(agentMeta, "parentAgentId");
}

function kimiCodeSubagentParentSessionId(
  state: Record<string, unknown>,
  sessionId: string,
  agentId: string,
): string | null {
  const agents = objectField(state, "agents");
  const visited = new Set([agentId]);
  let currentAgentId = agentId;
  let directParentAgentId = "";
  while (currentAgentId !== "main") {
    const agentMeta = objectField(agents, currentAgentId);
    if (!agentMeta) return null;
    const parentAgentId = kimiCodeParentAgentId(agentMeta);
    if ((stringField(agentMeta, "type") !== "sub" && !parentAgentId) || !parentAgentId || visited.has(parentAgentId)) {
      return null;
    }
    if (!directParentAgentId) directParentAgentId = parentAgentId;
    visited.add(parentAgentId);
    currentAgentId = parentAgentId;
  }
  return kimiCodeAgentRawId(sessionId, directParentAgentId);
}

function kimiCodeTitle(state: Record<string, unknown>, question: string, rawId: string): string {
  const title = stringField(state, "title");
  if (typeof state.isCustomTitle === "boolean" && title) return title;
  return stringField(state, "customTitle") || title || stringField(state, "lastPrompt") || question || rawId;
}

function loadKimiCodeSessionFile(
  filePath: string,
  identity: KimiCodeWireIdentity,
  indexEntry: KimiCodeIndexEntry | undefined,
  state: Record<string, unknown>,
  stat: VirtualSessionFileStat,
  parentSessionId: string | null,
): LoadedSession | null {
  const isSubagent = identity.agentId !== "main";
  if (isSubagent && !parentSessionId) return null;
  const rows = readJsonl(filePath);
  const messages = kimiCodeMessages(rows);
  if (messages.length === 0) return null;
  const question = cleanTitle(firstQuestion(messages));
  const projectPath = stringField(state, "cwd") || stringField(state, "workDir") || indexEntry?.workDir || "";
  const timestamp = isSubagent
    ? stat.mtimeMs
    : timestampMs(state.updatedAt) || timestampMs(state.createdAt) || stat.mtimeMs;
  const rawId = kimiCodeAgentRawId(identity.sessionId, identity.agentId);
  return {
    session: createIndexedSession({
      keyPrefix: "kimi",
      rawId,
      source: "kimi-cli",
      projectPath,
      filePath,
      originalTitle: isSubagent ? question || identity.agentId : kimiCodeTitle(state, question, identity.sessionId),
      firstQuestion: question,
      timestamp,
      stat,
      isSubagent,
      parentSessionId,
    }),
    messages,
  };
}

export function* loadKimiSessionsIterator(
  legacyRoot: string,
  codeRoot: string,
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const seen = new Set<string>();
  const legacySessionIds = new Set<string>();
  const projectMetadata = loadKimiProjectPaths(legacyRoot);
  const filesBySessionDir = new Map<string, string[]>();
  for (const filePath of walkJsonlFiles(legacyRoot)) {
    const relativeParts = path.relative(legacyRoot, filePath).split(/[\\/]+/u);
    if (relativeParts.some((part) => part === "agents" || part === "subagents")) continue;
    const sessionsIndex = relativeParts.indexOf("sessions");
    const sessionParts = sessionsIndex >= 0 ? relativeParts.slice(sessionsIndex + 1) : [];
    const isDirectorySession = /^(?:context|wire)\.jsonl$/iu.test(path.basename(filePath));
    const isFlatSession = sessionParts.length === 2 && path.extname(filePath).toLowerCase() === ".jsonl";
    if (!isDirectorySession && !isFlatSession) continue;
    const sessionDir = isDirectorySession ? path.dirname(filePath) : filePath;
    const files = filesBySessionDir.get(sessionDir) ?? [];
    files.push(filePath);
    filesBySessionDir.set(sessionDir, files);
  }
  const representativeFiles = [...filesBySessionDir.values()]
    .map((files) => files.sort((left, right) => {
      const leftPriority = path.basename(left).toLowerCase() === "context.jsonl" ? 0 : 1;
      const rightPriority = path.basename(right).toLowerCase() === "context.jsonl" ? 0 : 1;
      return leftPriority - rightPriority || left.localeCompare(right);
    })[0])
    .sort((left, right) => left.localeCompare(right));
  for (const filePath of representativeFiles) {
    const rawId = legacyKimiSessionRawId(filePath, legacyRoot);
    const seenKey = rawId || filePath;
    if (seen.has(seenKey)) continue;
    seen.add(seenKey);
    legacySessionIds.add(legacyKimiSessionId(filePath));
    const stat = safeStat(filePath);
    const statePath = legacyKimiStatePath(filePath);
    const dependencyMtimeMs = Math.max(projectMetadata.dependencyMtimeMs, statePath ? safeStat(statePath).mtimeMs : 0);
    if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs)) continue;
    const loaded = loadLegacyKimiSessionFile(filePath, legacyRoot, projectMetadata.paths, stat);
    if (loaded) yield loaded;
  }

  const indexPath = path.join(codeRoot, "session_index.jsonl");
  const sessionIndex = readKimiCodeSessionIndex(codeRoot);
  const candidates = new Map<string, {
    sessionId: string;
    sessionDir: string;
    agentWirePaths: Map<string, string>;
  }>();
  for (const entry of sessionIndex.values()) {
    const filePath = path.join(entry.sessionDir, "agents", "main", "wire.jsonl");
    if (fs.existsSync(filePath)) {
      candidates.set(path.resolve(entry.sessionDir), {
        sessionId: entry.sessionId,
        sessionDir: entry.sessionDir,
        agentWirePaths: new Map([["main", filePath]]),
      });
    }
  }
  for (const filePath of walkJsonlFiles(path.join(codeRoot, "sessions"))) {
    const identity = kimiCodeWireIdentity(filePath, codeRoot);
    if (!identity) continue;
    const candidateKey = path.resolve(identity.sessionDir);
    const candidate = candidates.get(candidateKey) ?? {
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      agentWirePaths: new Map<string, string>(),
    };
    candidate.agentWirePaths.set(identity.agentId, filePath);
    candidates.set(candidateKey, candidate);
  }
  for (const candidate of [...candidates.values()].sort((left, right) => left.sessionDir.localeCompare(right.sessionDir))) {
    if (!candidate.agentWirePaths.has("main")) continue;
    const statePath = path.join(candidate.sessionDir, "state.json");
    const state = readJsonObject(statePath) ?? {};
    const custom = objectField(state, "custom");
    const importedLegacyId = stringField(custom, "kimi_cli_session_id");
    if (importedLegacyId && legacySessionIds.has(importedLegacyId)) continue;
    const dependencyMtimeMs = Math.max(safeStat(indexPath).mtimeMs, safeStat(statePath).mtimeMs);
    const indexed = sessionIndex.get(candidate.sessionId);
    const indexEntry = indexed && path.resolve(indexed.sessionDir) === path.resolve(candidate.sessionDir) ? indexed : undefined;
    const agentWires = [...candidate.agentWirePaths]
      .sort(([left], [right]) => {
        if (left === "main") return right === "main" ? 0 : -1;
        if (right === "main") return 1;
        return left.localeCompare(right);
      });
    for (const [agentId, filePath] of agentWires) {
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs)) continue;
      const identity = kimiCodeWireIdentity(filePath, codeRoot);
      if (!identity) continue;
      const loaded = loadKimiCodeSessionFile(
        filePath,
        identity,
        indexEntry,
        state,
        stat,
        agentId === "main"
          ? null
          : kimiCodeSubagentParentSessionId(state, candidate.sessionId, agentId),
      );
      if (loaded) yield loaded;
    }
  }
}

export const GEMINI_DIR = ".gemini";

function geminiContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        if (part) parts.push(part);
        continue;
      }
      if (!isRecord(part) || Array.isArray(part)) continue;
      const text = stringField(part, "text");
      if (text) parts.push(text);
    }
    return parts.filter(Boolean).join("\n");
  }
  if (isRecord(content)) return geminiContentText([content]);
  return "";
}

function geminiVisibleContent(row: Record<string, unknown>): string {
  return geminiContentText(unknownField(row, "displayContent") || unknownField(row, "content"));
}

function geminiToolStatus(value: string): "completed" | "failed" | "aborted" | "unknown" {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return "unknown";
  if (normalized.includes("ok") || normalized.includes("success") || normalized.includes("complete")) return "completed";
  if (normalized.includes("cancel")) return "aborted";
  if (normalized.includes("error") || normalized.includes("fail")) return "failed";
  return "unknown";
}

// Gemini CLI persists enriched re-emissions under the same message id (tokens, tool
// results), so records must be replayed into an id-keyed log before projection.
function geminiSessionRows(filePath: string): Record<string, unknown>[] {
  if (filePath.endsWith(".json")) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!isRecord(parsed)) return [];
      const messageRows = Array.isArray(parsed.messages) ? parsed.messages.filter(isRecord) : [];
      const { messages: _messages, ...meta } = parsed;
      return [meta, ...messageRows];
    } catch {
      return [];
    }
  }
  return readJsonl(filePath).filter(isRecord);
}

function loadGeminiCliSessionFile(
  filePath: string,
  projectPath: string,
  stat: VirtualSessionFileStat,
  parentSessionId: string | null,
): LoadedSession | null {
  const rows = geminiSessionRows(filePath);
  if (!rows.length) return null;
  const header = rows.find((row) => typeof row.sessionId === "string") ?? rows[0];
  const rawId = stringField(header, "sessionId") || path.basename(filePath, path.extname(filePath));
  const activeRows: Array<{ id: string; row: Record<string, unknown> }> = [];
  const activeIndex = new Map<string, number>();
  let summary = stringField(header, "summary");
  const createdMs = timestampMs(unknownField(header, "startTime"));

  const upsert = (row: Record<string, unknown>): void => {
    const type = stringField(row, "type");
    if (type !== "user" && type !== "gemini") return;
    const id = stringField(row, "id");
    if (!id) return;
    const existing = activeIndex.get(id);
    if (existing !== undefined) {
      activeRows[existing] = { id, row: { ...activeRows[existing].row, ...row } };
      return;
    }
    activeIndex.set(id, activeRows.length);
    activeRows.push({ id, row });
  };

  for (const row of rows) {
    if (row === header) continue;
    const setPatch = objectField(row, "$set");
    if (setPatch) {
      if ("summary" in setPatch) summary = stringField(setPatch, "summary");
      const checkpointMessages = unknownField(setPatch, "messages");
      if (Array.isArray(checkpointMessages)) {
        activeRows.length = 0;
        activeIndex.clear();
        for (const checkpointRow of checkpointMessages) {
          if (isRecord(checkpointRow)) upsert(checkpointRow);
        }
      }
      continue;
    }
    const rewindTo = stringField(row, "$rewindTo");
    if (rewindTo) {
      const index = activeIndex.get(rewindTo);
      if (index === undefined) {
        activeRows.length = 0;
        activeIndex.clear();
      } else {
        for (let cut = activeRows.length - 1; cut >= index; cut -= 1) activeIndex.delete(activeRows[cut].id);
        activeRows.length = index;
      }
      continue;
    }
    upsert(row);
  }

  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  const tokenEntries = new Map<string, TokenUsageEvent>();
  for (const { row } of activeRows) {
    const type = stringField(row, "type");
    const timestamp = timestampMs(row.timestamp);
    if (type === "user") {
      const content = geminiVisibleContent(row);
      if (!isMeaningfulUserMessage(content)) continue;
      messages.push(messageFromParts("user", content, timestampString(timestamp), messages.length));
      continue;
    }
    const messageId = stringField(row, "id");
    const tokens = objectField(row, "tokens");
    if (tokens && messageId) {
      // Gemini 的 input 已包含 cached,权威总量为 input + output + tool + thoughts。
      const rawInput = numberField(tokens, "input");
      const cached = Math.min(numberField(tokens, "cached"), rawInput);
      const inputTokens = Math.max(0, rawInput - cached);
      const outputTokens = numberField(tokens, "output") + numberField(tokens, "tool");
      const reasoningOutputTokens = numberField(tokens, "thoughts");
      if (rawInput > 0 || outputTokens > 0 || cached > 0 || reasoningOutputTokens > 0) {
        const model = stringField(row, "model").trim();
        putTokenEvent(tokenEntries, {
          ...tokenEvent(timestamp, `gemini:${messageId}`, inputTokens, outputTokens, cached, reasoningOutputTokens),
          ...(model ? { model } : {}),
        });
      }
    }
    const thoughts = unknownField(row, "thoughts");
    if (Array.isArray(thoughts)) {
      for (const thought of thoughts) {
        let subject = "";
        let description = "";
        let thoughtTimestamp = timestamp;
        if (typeof thought === "string") {
          description = thought;
        } else if (isRecord(thought)) {
          subject = stringField(thought, "subject");
          description = stringField(thought, "description");
          thoughtTimestamp = timestampMs(thought.timestamp) || timestamp;
        }
        if (!subject && !description.trim()) continue;
        traceDrafts.push({
          kind: "event",
          source: "gemini",
          title: normalizeTraceTitle(subject || "thought", ""),
          detail: stringifyDetail(description),
          timestamp: timestampString(thoughtTimestamp),
          callId: null,
          eventType: "gemini.thought",
          status: "unknown",
        });
      }
    }
    const calls = unknownField(row, "toolCalls");
    if (Array.isArray(calls)) {
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const name = stringField(call, "displayName") || stringField(call, "name");
        if (!name) continue;
        const callId = stringField(call, "id") || null;
        const callTimestamp = timestampMs(unknownField(call, "timestamp")) || timestamp;
        const title = normalizeTraceTitle(name, firstStringField(call, ["description"]));
        traceDrafts.push({
          kind: "tool_call",
          source: "gemini",
          title,
          detail: stringifyDetail(unknownField(call, "args")),
          timestamp: timestampString(callTimestamp),
          callId,
          eventType: "gemini.toolCall",
          status: "running",
        });
        // Gemini 的 toolCall 自带结果与终态,补配对 result 事件供 timeline 派生层闭合 span。
        traceDrafts.push({
          kind: "tool_result",
          source: "gemini",
          title,
          detail: stringifyDetail(unknownField(call, "result")),
          timestamp: timestampString(callTimestamp),
          callId,
          eventType: "gemini.toolResult",
          status: geminiToolStatus(stringField(call, "status")),
        });
      }
    }
    const content = geminiVisibleContent(row);
    if (!content) continue;
    messages.push(messageFromParts("assistant", content, timestampString(timestamp), messages.length));
  }

  if (!messages.length) return null;
  const question = firstQuestion(messages);
  return {
    session: createIndexedSession({
      keyPrefix: "gemini",
      rawId,
      source: "gemini-cli",
      projectPath: projectPath || filePath,
      filePath,
      originalTitle: summary || cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: createdMs || stat.mtimeMs,
      tokenUsage: tokenUsageFromEvents([...tokenEntries.values()]),
      stat,
      isSubagent: parentSessionId !== null,
      parentSessionId,
    }),
    messages,
    tokenEvents: [...tokenEntries.values()],
    traceEvents: dedupeTraceEvents(traceDrafts),
  };
}

function geminiChatFileNameUsable(name: string): boolean {
  if (name.includes(".tmp-") || name.includes(".unreadable-")) return false;
  return name.endsWith(".jsonl") || name.endsWith(".json");
}

function walkGeminiChatFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // A missing or inaccessible subagent directory must not hide other sessions.
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkGeminiChatFiles(fullPath));
    else if (geminiChatFileNameUsable(entry.name)) files.push(fullPath);
  }
  return files;
}

export function* loadGeminiCliSessionsIterator(root: string, options: SessionLoadOptions): Generator<LoadedSession> {
  const tmpRoot = path.join(root, "tmp");
  let projectDirs: string[] = [];
  try {
    projectDirs = fs.readdirSync(tmpRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => path.join(tmpRoot, entry.name));
  } catch {
    return;
  }
  for (const projectDir of projectDirs) {
    let projectPath = "";
    try {
      projectPath = fs.readFileSync(path.join(projectDir, ".project_root"), "utf8").trim();
    } catch {
      projectPath = "";
    }
    const dependencyMtimeMs = safeStat(path.join(projectDir, ".project_root")).mtimeMs;
    const chats = path.join(projectDir, "chats");
    let chatEntries: fs.Dirent[] = [];
    try {
      chatEntries = fs.readdirSync(chats, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of chatEntries) {
      if (entry.name.startsWith(".")) continue;
      const childPath = path.join(chats, entry.name);
      if (entry.isDirectory()) {
        for (const filePath of walkGeminiChatFiles(childPath)) {
          const stat = safeStat(filePath);
          if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs, "gemini-cli")) continue;
          const loaded = loadGeminiCliSessionFile(filePath, projectPath, stat, entry.name);
          if (loaded) yield loaded;
        }
      } else if (entry.isFile() && geminiChatFileNameUsable(entry.name)) {
        const stat = safeStat(childPath);
        if (shouldSkipFile(options, childPath, stat, dependencyMtimeMs, "gemini-cli")) continue;
        const loaded = loadGeminiCliSessionFile(childPath, projectPath, stat, null);
        if (loaded) yield loaded;
      }
    }
  }
}

export const ANTIGRAVITY_DIR = "antigravity";
// The `agy` CLI stores the same layout under its own sibling directory.
export const ANTIGRAVITY_CLI_DIR = "antigravity-cli";

// Antigravity appends transcript entries when a step finishes writing, so a tool
// result can precede the planner response that requested it in file order.
// step_index is the only reliable conversation order.
function antigravityTranscriptPath(logsDir: string): string | null {
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = path.join(logsDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function antigravityReadVarint(buffer: Buffer, offset: number): [number, number] | null {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index];
    index += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, index];
    shift += 7;
    if (shift > 63) return null;
  }
  return null;
}

interface AntigravityProtoField {
  field: number;
  varint: number;
  bytes: Buffer | null;
}

// The conversation metadata blob is protobuf, but only a few scalars are used
// (workspace URI, branch, creation time). Decoding the wire format directly
// avoids pinning a generated schema that Google never published.
function antigravityProtoFields(buffer: Buffer): AntigravityProtoField[] {
  const fields: AntigravityProtoField[] = [];
  let index = 0;
  while (index < buffer.length) {
    const tag = antigravityReadVarint(buffer, index);
    if (!tag) return fields;
    index = tag[1];
    const field = Math.floor(tag[0] / 8);
    const wire = tag[0] % 8;
    if (wire === 0) {
      const value = antigravityReadVarint(buffer, index);
      if (!value) return fields;
      index = value[1];
      fields.push({ field, varint: value[0], bytes: null });
      continue;
    }
    if (wire === 2) {
      const length = antigravityReadVarint(buffer, index);
      if (!length) return fields;
      const end = length[1] + length[0];
      if (end > buffer.length) return fields;
      fields.push({ field, varint: 0, bytes: buffer.subarray(length[1], end) });
      index = end;
      continue;
    }
    if (wire === 5) {
      index += 4;
      continue;
    }
    if (wire === 1) {
      index += 8;
      continue;
    }
    // Groups are not part of this format; stop instead of guessing lengths.
    return fields;
  }
  return fields;
}

function antigravityFieldText(fields: AntigravityProtoField[], field: number): string {
  return fields.find((entry) => entry.field === field && entry.bytes)?.bytes?.toString("utf8").trim() ?? "";
}

function antigravityFolderUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return "";
  try {
    return fileURLToPath(new URL(uri));
  } catch {
    // A malformed or non-URL folder id from an older build: the caller falls back
    // to the transcript path, which is a usable project identity.
    return "";
  }
}

interface AntigravityTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

interface AntigravityFailedCall {
  callId: string;
  status: "failed" | "aborted" | "unknown";
  detail: string;
  timestampMs: number;
}

interface AntigravityConversationDb {
  projectPath: string;
  gitBranch: string | null;
  createdAtMs: number;
  title: string;
  /** Raw field 5: the conversation that spawned this one, when present. */
  ownerConversationId: string;
  agentName: string;
  /** Planner step index -> token usage of that model call (payload field 5.9). */
  usageByStep: Map<number, AntigravityTokenUsage>;
  /** Planner step index -> real tool call ids in call order (payload field 20.7.1). */
  toolCallIdsByStep: Map<number, string[]>;
  /** Result step index -> real tool call id it belongs to (payload field 5.4.1). */
  resultCallIdsByStep: Map<number, string>;
  /** Failed or aborted tool steps, which the transcript does not contain. */
  failedCalls: AntigravityFailedCall[];
}

function antigravityFieldBytes(fields: AntigravityProtoField[], field: number): Buffer | null {
  return fields.find((entry) => entry.field === field && entry.bytes)?.bytes ?? null;
}

function antigravityFieldVarint(fields: AntigravityProtoField[], field: number): number {
  return fields.find((entry) => entry.field === field && !entry.bytes)?.varint ?? 0;
}

function antigravityStepTimestampMs(metaFields: AntigravityProtoField[]): number {
  const stamp = antigravityFieldBytes(metaFields, 1);
  if (!stamp) return 0;
  const seconds = antigravityFieldVarint(antigravityProtoFields(stamp), 1);
  return seconds > 0 ? seconds * 1000 : 0;
}

function antigravityToolCallIdentity(message: Buffer | null): string {
  if (!message) return "";
  return antigravityFieldText(antigravityProtoFields(message), 1);
}

function antigravityErrorText(errorDetails: Uint8Array | undefined): string {
  if (!errorDetails) return "";
  const fields = antigravityProtoFields(Buffer.from(errorDetails));
  return antigravityFieldText(fields, 1)
    || antigravityFieldText(fields, 2)
    || antigravityFieldText(fields, 3);
}

function readAntigravityMetadataFromDb(db: import("node:sqlite").DatabaseSync): {
  projectPath: string;
  gitBranch: string | null;
  createdAtMs: number;
  ownerConversationId: string;
  agentName: string;
} | null {
  const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as
    | { data?: Uint8Array }
    | undefined;
  if (!row?.data) return null;
  const outer = antigravityProtoFields(Buffer.from(row.data));
  const workspace = antigravityFieldBytes(outer, 1);
  const createdAt = antigravityFieldBytes(outer, 2);
  const projectPath = workspace
    ? antigravityFolderUriToPath(antigravityFieldText(antigravityProtoFields(workspace), 1))
      || antigravityFolderUriToPath(antigravityFieldText(outer, 7))
    : "";
  const gitBranch = workspace ? antigravityFieldText(antigravityProtoFields(workspace), 4) || null : null;
  const seconds = createdAt ? antigravityFieldVarint(antigravityProtoFields(createdAt), 1) : 0;
  // Field 5 names the conversation that spawned this one. It is absent for
  // user-started conversations; a subagent run carries the parent in both
  // field 5 and field 6, so callers compare it with the conversation id.
  const ownerConversationId = antigravityFieldText(outer, 5);
  const agent = antigravityFieldBytes(outer, 4);
  const agentName = agent ? antigravityFieldText(antigravityProtoFields(agent), 1) : "";
  if (!projectPath && !gitBranch && seconds <= 0 && !ownerConversationId && !agentName) return null;
  return {
    projectPath,
    gitBranch,
    createdAtMs: seconds > 0 ? seconds * 1000 : 0,
    ownerConversationId,
    agentName,
  };
}

// The steps table carries what the display transcript drops: failed tool results,
// per-call token usage, and the conversation title. Field numbers were verified
// against the transcript of the same step (see the design note).
function readAntigravityStepsFromDb(db: import("node:sqlite").DatabaseSync): Pick<
  AntigravityConversationDb,
  "title" | "usageByStep" | "toolCallIdsByStep" | "resultCallIdsByStep" | "failedCalls"
> {
  // Only 15 (model step), 23 (title) and 132 (tool result) carry anything this
  // reader uses; tool result payloads are large, so filter before decoding.
  const rows = db.prepare(
    "SELECT idx, step_type, status, step_payload, error_details FROM steps WHERE step_type IN (15, 23, 132) ORDER BY idx",
  ).all() as Array<{
    idx: number;
    step_type: number;
    status: number;
    step_payload?: Uint8Array;
    error_details?: Uint8Array;
  }>;
  const usageByStep = new Map<number, AntigravityTokenUsage>();
  const toolCallIdsByStep = new Map<number, string[]>();
  const resultCallIdsByStep = new Map<number, string>();
  const failedCalls: AntigravityFailedCall[] = [];
  let title = "";
  for (const row of rows) {
    if (!row.step_payload) continue;
    const payload = antigravityProtoFields(Buffer.from(row.step_payload));
    const meta = antigravityFieldBytes(payload, 5);
    const metaFields = meta ? antigravityProtoFields(meta) : [];
    if (row.step_type === 15) {
      const usageMessage = antigravityFieldBytes(metaFields, 9);
      if (usageMessage) {
        const usageFields = antigravityProtoFields(usageMessage);
        const usage: AntigravityTokenUsage = {
          inputTokens: antigravityFieldVarint(usageFields, 2),
          cachedInputTokens: antigravityFieldVarint(usageFields, 5),
          outputTokens: antigravityFieldVarint(usageFields, 10),
          reasoningOutputTokens: antigravityFieldVarint(usageFields, 9),
        };
        if (usage.inputTokens || usage.cachedInputTokens || usage.outputTokens || usage.reasoningOutputTokens) {
          usageByStep.set(row.idx, usage);
        }
      }
      const textMessage = antigravityFieldBytes(payload, 20);
      if (textMessage) {
        const callIds = antigravityProtoFields(textMessage)
          .filter((field) => field.field === 7 && field.bytes)
          .map((field) => antigravityToolCallIdentity(field.bytes ?? null))
          .filter(Boolean);
        if (callIds.length) toolCallIdsByStep.set(row.idx, callIds);
      }
      continue;
    }
    if (row.step_type === 23) {
      const titleMessage = antigravityFieldBytes(payload, 30);
      const value = titleMessage ? antigravityFieldText(antigravityProtoFields(titleMessage), 4) : "";
      if (value) title = value;
      continue;
    }
    if (row.step_type === 132) {
      const callId = antigravityToolCallIdentity(antigravityFieldBytes(metaFields, 4));
      if (callId) resultCallIdsByStep.set(row.idx, callId);
      if (row.status === 3 || !callId) continue;
      const toolError = antigravityFieldBytes(payload, 31);
      const output = antigravityFieldBytes(payload, 140);
      failedCalls.push({
        callId,
        status: row.status === 6 ? "aborted" : row.status === 7 ? "failed" : "unknown",
        detail: (toolError ? antigravityFieldText(antigravityProtoFields(toolError), 2) : "")
          || antigravityErrorText(row.error_details)
          || (output ? antigravityFieldText(antigravityProtoFields(output), 2) : ""),
        timestampMs: antigravityStepTimestampMs(metaFields),
      });
    }
  }
  return { title, usageByStep, toolCallIdsByStep, resultCallIdsByStep, failedCalls };
}

function readAntigravityConversationDb(dbPath: string): AntigravityConversationDb | null {
  const db = readOnlyDatabase(dbPath);
  if (!db) return null;
  try {
    // Metadata, steps, and their readings are independent: a version change in
    // one table must not discard the other's contribution.
    let metadata: ReturnType<typeof readAntigravityMetadataFromDb> = null;
    try {
      metadata = readAntigravityMetadataFromDb(db);
    } catch {
      // Keep the transcript-only fallbacks for workspace and creation time.
    }
    let steps: ReturnType<typeof readAntigravityStepsFromDb> = {
      title: "",
      usageByStep: new Map(),
      toolCallIdsByStep: new Map(),
      resultCallIdsByStep: new Map(),
      failedCalls: [],
    };
    try {
      steps = readAntigravityStepsFromDb(db);
    } catch {
      // The steps table can be absent or carry a schema this version does not know.
    }
    if (!metadata && !steps.title && !steps.usageByStep.size && !steps.failedCalls.length) return null;
    return {
      projectPath: metadata?.projectPath ?? "",
      gitBranch: metadata?.gitBranch ?? null,
      createdAtMs: metadata?.createdAtMs ?? 0,
      ownerConversationId: metadata?.ownerConversationId ?? "",
      agentName: metadata?.agentName ?? "",
      ...steps,
    };
  } catch {
    // A read that fails after a successful open means the file is being rewritten
    // or the schema is beyond this reader; the transcript alone still yields a
    // usable session, so the enrichment is dropped instead of failing the load.
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // Closing a read-only handle has no recovery path; the file lock is released on process exit.
    }
  }
}

function antigravityUnescapeProtoText(value: string): string {
  return value.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gu, (match, escape: string) => {
    if (escape === "n") return "\n";
    if (escape === "r") return "\r";
    if (escape === "t") return "\t";
    if (escape === '"' || escape === "'" || escape === "\\") return escape;
    if (escape.startsWith("u") || escape.startsWith("x")) {
      const code = Number.parseInt(escape.slice(1), 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : match;
    }
    return match;
  });
}

function readAntigravityAnnotationTitle(annotationPath: string): string {
  let text = "";
  try {
    text = fs.readFileSync(annotationPath, "utf8");
  } catch {
    // Most conversations have no annotation file, and a deleted one is expected
    // too; the caller falls back to the database title or the first question.
    return "";
  }
  const raw = /(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/u.exec(text)?.[1] ?? "";
  return raw ? antigravityUnescapeProtoText(raw).trim() : "";
}

const MAX_ANTIGRAVITY_SUMMARY_CODE_POINTS = 160;

function normalizeAntigravitySummaryText(value: string): string {
  const firstLine = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  const points = Array.from(firstLine);
  if (points.length <= MAX_ANTIGRAVITY_SUMMARY_CODE_POINTS) return firstLine;
  return `${points.slice(0, MAX_ANTIGRAVITY_SUMMARY_CODE_POINTS).join("")}…`;
}

function antigravityToolCallSummary(rawArgs: unknown): string {
  const parsed = parseMaybeJson(rawArgs);
  if (!isRecord(parsed)) return "";
  const explicit = firstStringField(parsed, ["toolSummary", "toolAction"]);
  if (explicit) return normalizeAntigravitySummaryText(explicit);

  const commandOrPath = firstStringField(parsed, [
    "CommandLine",
    "Command",
    "command",
    "cmd",
    "Path",
    "path",
    "file_path",
    "AbsolutePath",
    "TargetFile",
    "File",
    "DirectoryPath",
    "SearchPath",
    "SearchDirectory",
  ]);
  if (commandOrPath) return normalizeAntigravitySummaryText(commandOrPath);

  const searchOrUrl = firstStringField(parsed, [
    "Query",
    "query",
    "SearchTerm",
    "Pattern",
    "Url",
    "url",
    "domain",
  ]);
  if (searchOrUrl) return normalizeAntigravitySummaryText(searchOrUrl);

  const queries = unknownField(parsed, "queries");
  if (Array.isArray(queries)) {
    const joined = queries
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .join(", ");
    if (joined) return normalizeAntigravitySummaryText(joined);
  }

  const upperAction = stringField(parsed, "Action").trim();
  const upperTaskId = firstStringField(parsed, ["TaskId", "CommandId"]);
  if (upperAction && upperTaskId) return normalizeAntigravitySummaryText(`${upperAction} ${upperTaskId}`);

  const lowerAction = stringField(parsed, "action").trim();
  const lowerName = stringField(parsed, "name").trim();
  if (lowerAction && lowerName) return normalizeAntigravitySummaryText(`${lowerAction} ${lowerName}`);

  const structuredMeta = firstStringField(parsed, [
    "Role",
    "Name",
    "TypeName",
    "TaskName",
    "Recipient",
    "TaskId",
    "CommandId",
    "Action",
    "action",
    "title",
    "name",
    "CronExpression",
  ]);
  if (structuredMeta) return normalizeAntigravitySummaryText(structuredMeta);

  const questions = unknownField(parsed, "questions");
  if (Array.isArray(questions) && isRecord(questions[0])) {
    const firstQuestionText = stringField(questions[0], "question").trim();
    if (firstQuestionText) return normalizeAntigravitySummaryText(firstQuestionText);
  }

  const fallbackText = firstStringField(parsed, ["Description", "Task", "Prompt", "Message", "brief", "plan"]);
  return fallbackText ? normalizeAntigravitySummaryText(fallbackText) : "";
}

function antigravitySystemMessageBody(content: string): string {
  // The preamble names the tag before the real block, so anchor on the closing
  // tag and take the nearest preceding opening tag.
  const close = content.lastIndexOf("</SYSTEM_MESSAGE>");
  const open = close >= 0 ? content.lastIndexOf("<SYSTEM_MESSAGE>", close) : -1;
  if (open >= 0 && close > open) return content.slice(open + "<SYSTEM_MESSAGE>".length, close).trim();
  return content.trim();
}

// Tool results prefix Created At/Completed At lines before the payload.
function antigravityToolResultBody(content: string): string {
  return content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/u, "").trim();
}

function loadAntigravitySessionFile(
  filePath: string,
  conversationId: string,
  root: string,
  stat: VirtualSessionFileStat,
  source: SessionSource = "antigravity",
): LoadedSession | null {
  const traceSource: SessionFormat = source === "antigravity-cli" ? "antigravity-cli" : "antigravity";
  const rows = readJsonl(filePath).filter(isRecord);
  if (!rows.length) return null;
  const entries = rows
    .map((row, arrival) => ({ row, arrival }))
    .sort((left, right) => {
      const stepDelta = numberField(left.row, "step_index") - numberField(right.row, "step_index");
      return stepDelta !== 0 ? stepDelta : left.arrival - right.arrival;
    });

  const conversationDb = readAntigravityConversationDb(
    path.join(root, "conversations", `${conversationId}.db`),
  );
  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  const tokenEntries = new Map<string, TokenUsageEvent>();
  // Step numbers restart in every conversation, so usage keys carry the
  // conversation; usage totals keep one row per key across all Sessions.
  const usageKey = (stepIndex: number) => `antigravity:${conversationId}:${stepIndex}`;
  const pendingCalls: Array<{ callId: string; title: string }> = [];
  const createdAtByStep = new Map<number, string>();
  const modelByStep = new Map<number, string>();
  const transcriptCallsByRealId = new Map<string, { callId: string; title: string; timestamp: string }>();
  const pairedRealIds = new Set<string>();
  let firstUserQuestion = "";
  let firstMs = 0;
  let lastMs = 0;
  for (const { row } of entries) {
    const timestamp = stringField(row, "created_at");
    const createdMs = timestampMs(timestamp);
    if (createdMs > 0) {
      firstMs ||= createdMs;
      lastMs = createdMs;
    }
    const stepIndex = numberField(row, "step_index");
    if (timestamp) createdAtByStep.set(stepIndex, timestamp);
    const stepModel = (stringField(row, "model") || stringField(row, "model_name")).trim();
    if (stepModel) modelByStep.set(stepIndex, stepModel);
    const type = stringField(row, "type");
    const content = stringField(row, "content");
    const thinking = stringField(row, "thinking");
    const attachments = extractAntigravityAttachments(unknownField(row, "media"));
    // The CLI transcript reports its own usage; the desktop transcript omits it
    // and the database supplies it instead. Prefer whichever has the step.
    if (numberField(row, "input_tokens") || numberField(row, "output_tokens") || numberField(row, "cache_read_tokens")) {
      putTokenEvent(tokenEntries, {
        ...tokenEvent(
          timestampMs(timestamp),
          usageKey(stepIndex),
          numberField(row, "input_tokens"),
          numberField(row, "output_tokens"),
          numberField(row, "cache_read_tokens"),
          0,
        ),
        ...(stepModel ? { model: stepModel } : {}),
      });
    }
    if (thinking.trim()) {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Thinking",
        detail: stringifyDetail(thinking),
        timestamp,
        callId: null,
        eventType: "antigravity.thought",
        status: "unknown",
      });
    }
    const toolCalls = unknownField(row, "tool_calls");
    if (Array.isArray(toolCalls)) {
      toolCalls.forEach((call, position) => {
        if (!isRecord(call)) return;
        const name = stringField(call, "name") || "tool";
        const rawArgs = parseMaybeJson(unknownField(call, "args"));
        const callId = `antigravity:${stepIndex}:${position}`;
        const title = normalizeTraceTitle(name, antigravityToolCallSummary(rawArgs));
        traceDrafts.push({
          kind: "tool_call",
          source: traceSource,
          title,
          detail: stringifyDetail(rawArgs),
          timestamp,
          callId,
          eventType: "antigravity.toolCall",
          status: "running",
        });
        pendingCalls.push({ callId, title });
        const realId = conversationDb?.toolCallIdsByStep.get(stepIndex)?.[position];
        if (realId) transcriptCallsByRealId.set(realId, { callId, title, timestamp });
      });
    }
    if (type === "USER_INPUT") {
      const request = extractAntigravityUserRequest(content);
      if (isMeaningfulUserMessage(request)) {
        if (!firstUserQuestion) firstUserQuestion = request;
        messages.push(messageFromParts("user", request, timestamp, messages.length, attachments));
      } else if (attachments.length > 0) {
        messages.push(messageFromParts("user", "[Attachment]", timestamp, messages.length, attachments));
      }
      continue;
    }
    if (type === "GENERIC") {
      // Generic model steps carry tool output. Failed result steps are absent
      // from the transcript, so sequential pairing alone would attach results
      // to the wrong calls; the database knows each result's real call id.
      const realResultId = conversationDb?.resultCallIdsByStep.get(stepIndex);
      const exactCallId = realResultId ? transcriptCallsByRealId.get(realResultId)?.callId ?? null : null;
      const exactIndex = exactCallId ? pendingCalls.findIndex((entry) => entry.callId === exactCallId) : -1;
      const pending = exactIndex >= 0 ? pendingCalls.splice(exactIndex, 1)[0] : pendingCalls.shift() ?? null;
      if (realResultId) pairedRealIds.add(realResultId);
      const body = antigravityToolResultBody(content);
      const errorText = stringField(row, "error");
      if (pending) {
        // The CLI transcript keeps a failed step and its message in the entry
        // itself, so the outcome comes from the transcript rather than the DB.
        traceDrafts.push({
          kind: "tool_result",
          source: traceSource,
          title: pending.title,
          detail: stringifyDetail(errorText || body),
          timestamp,
          callId: pending.callId,
          eventType: "antigravity.toolResult",
          status: errorText || stringField(row, "status") === "ERROR" ? "failed" : "completed",
        });
        continue;
      }
      if (body) messages.push(messageFromParts("assistant", body, timestamp, messages.length));
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const assistantContent = content.trim() ? content : (attachments.length > 0 ? "[Attachment]" : "");
      if (assistantContent) {
        messages.push(messageFromParts("assistant", assistantContent, timestamp, messages.length, attachments));
      }
      continue;
    }
    if (!content.trim()) continue;
    if (type === "CHECKPOINT") {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Context checkpoint",
        detail: stringifyDetail(content),
        timestamp,
        callId: null,
        eventType: "antigravity.context.compaction",
        status: "completed",
      });
      continue;
    }
    if (type === "ERROR_MESSAGE") {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Error",
        detail: stringifyDetail(content),
        timestamp,
        callId: null,
        eventType: "antigravity.error",
        status: "failed",
      });
      continue;
    }
    if (type === "SYSTEM_MESSAGE") {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Agent message",
        detail: stringifyDetail(antigravitySystemMessageBody(content)),
        timestamp,
        callId: null,
        eventType: "antigravity.collaboration.message",
        status: "unknown",
      });
    }
    // Unknown entry types are ignored so a format change cannot fail the batch.
  }

  // Failed and aborted tool steps never reach the transcript; the database holds
  // their result and the error the user saw.
  for (const failed of conversationDb?.failedCalls ?? []) {
    if (pairedRealIds.has(failed.callId)) continue;
    const call = transcriptCallsByRealId.get(failed.callId);
    if (!call) continue;
    traceDrafts.push({
      kind: "tool_result",
      source: traceSource,
      title: call.title,
      detail: stringifyDetail(failed.detail),
      timestamp: failed.timestampMs > 0 ? timestampString(failed.timestampMs) : call.timestamp,
      callId: call.callId,
      eventType: "antigravity.toolResult",
      status: failed.status,
    });
  }
  for (const [stepIndex, usage] of conversationDb?.usageByStep ?? []) {
    // A transcript that already reported this step's usage is authoritative.
    if (tokenEntries.has(usageKey(stepIndex))) continue;
    const timestamp = createdAtByStep.get(stepIndex);
    if (!timestamp) continue;
    const stepModel = modelByStep.get(stepIndex);
    putTokenEvent(tokenEntries, {
      ...tokenEvent(
        timestampMs(timestamp),
        usageKey(stepIndex),
        usage.inputTokens,
        usage.outputTokens,
        usage.cachedInputTokens,
        usage.reasoningOutputTokens,
      ),
      ...(stepModel ? { model: stepModel } : {}),
    });
  }

  if (!messages.length) return null;
  const question = firstUserQuestion;
  // A subagent run stores its spawning conversation as owner; a self-reference
  // (an older build wrote the conversation id here) is not a parent.
  const ownerId = conversationDb?.ownerConversationId ?? "";
  const parentConversationId = ownerId && ownerId !== conversationId ? ownerId : null;
  const annotationTitle = readAntigravityAnnotationTitle(
    path.join(root, "annotations", `${conversationId}.pbtxt`),
  );
  return {
    session: createIndexedSession({
      keyPrefix: source === "antigravity-cli" ? "antigravity-cli" : "antigravity",
      rawId: conversationId,
      source,
      projectPath: conversationDb?.projectPath || filePath,
      filePath,
      originalTitle: annotationTitle || conversationDb?.title || cleanTitle(question) || conversationId,
      firstQuestion: cleanTitle(question),
      gitBranch: conversationDb?.gitBranch ?? null,
      timestamp: conversationDb?.createdAtMs || firstMs || lastMs || stat.mtimeMs,
      tokenUsage: tokenUsageFromEvents([...tokenEntries.values()]),
      stat,
      isSubagent: parentConversationId != null,
      parentSessionId: parentConversationId,
    }),
    messages,
    tokenEvents: [...tokenEntries.values()],
    traceEvents: dedupeTraceEvents(traceDrafts),
  };
}

// Desktop Antigravity and the `agy` CLI share the same brain layout, transcript
// format, and step database; only the root directory and source id differ.
export function* loadAntigravitySessionsIterator(root: string, options: SessionLoadOptions): Generator<LoadedSession> {
  const source: SessionSource = path.basename(root) === ANTIGRAVITY_CLI_DIR ? "antigravity-cli" : "antigravity";
  const brainRoot = path.join(root, "brain");
  let conversationDirs: fs.Dirent[];
  try {
    conversationDirs = fs.readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    // An absent brain directory means this Antigravity install (desktop or CLI)
    // has never recorded a conversation, which is an empty source, not a failure.
    return;
  }
  for (const entry of conversationDirs) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const logsDir = path.join(brainRoot, entry.name, ".system_generated", "logs");
    const transcriptPath = antigravityTranscriptPath(logsDir);
    if (!transcriptPath) continue;
    const stat = safeStat(transcriptPath);
    const conversationDb = path.join(root, "conversations", `${entry.name}.db`);
    // Workspace and title live in sibling metadata files, so their mtimes join
    // the change check; a file that never was indexed still passes it. The
    // database stays in WAL mode while Antigravity is open, and a commit then
    // lands in the sidecar and leaves the database mtime untouched, so that file
    // joins the check as well.
    const dependencyMtimeMs = Math.max(
      safeStat(conversationDb).mtimeMs,
      safeStat(`${conversationDb}-wal`).mtimeMs,
      safeStat(path.join(root, "annotations", `${entry.name}.pbtxt`)).mtimeMs,
    );
    if (shouldSkipFile(options, transcriptPath, stat, dependencyMtimeMs, source)) continue;
    const loaded = loadAntigravitySessionFile(transcriptPath, entry.name, root, stat, source);
    if (loaded) yield loaded;
  }
}

export const QWEN_DIR = ".qwen";

function qwenRows(filePath: string): unknown[] {
  let text = "";
  try { text = fs.readFileSync(filePath, "utf8"); } catch { return []; }
  const rows: unknown[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim(); if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed)); continue; } catch { /* a malformed or glued line may still contain valid objects */ }
    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = 0; index < trimmed.length; index += 1) {
      const character = trimmed[index];
      if (start < 0) {
        if (character === "{") { start = index; depth = 1; }
        continue;
      }
      if (escaped) { escaped = false; continue; }
      if (inString && character === "\\") { escaped = true; continue; }
      if (character === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) {
        try { rows.push(JSON.parse(trimmed.slice(start, index + 1))); } catch { /* malformed object */ }
        start = -1;
      }
    }
  }
  return rows;
}

function qwenToolResultCallId(row: Record<string, unknown>, parts: Record<string, unknown>[]): string | null {
  const functionResponse = parts.map((part) => objectField(part, "functionResponse")).find(Boolean);
  const toolCallResult = objectField(row, "toolCallResult");
  return stringField(functionResponse, "id") || stringField(toolCallResult, "callId") || stringField(toolCallResult, "id") || stringField(row, "uuid") || null;
}

const QWEN_ARTIFACT_SUBTYPES = new Set(["session_artifact_event", "session_artifact_snapshot"]);
const QWEN_CONVERSATION_TYPES = new Set(["user", "assistant", "tool_result", "system"]);

function qwenConversationLeaf(rows: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return [...rows].reverse().find((row) => {
    const type = stringField(row, "type");
    return QWEN_CONVERSATION_TYPES.has(type)
      && Boolean(stringField(row, "uuid"))
      && !(type === "system" && QWEN_ARTIFACT_SUBTYPES.has(stringField(row, "subtype")));
  });
}

function qwenTokenBuckets(
  usage: Record<string, unknown>,
): Pick<TokenUsage, "inputTokens" | "outputTokens" | "cachedInputTokens" | "reasoningOutputTokens"> {
  const promptTokens = Math.max(0, numberField(usage, "promptTokenCount"));
  const candidateTokens = Math.max(0, numberField(usage, "candidatesTokenCount"));
  const thoughtTokens = Math.max(0, numberField(usage, "thoughtsTokenCount"));
  const rawTotalTokens = usage.totalTokenCount;
  const hasAuthoritativeTotal = typeof rawTotalTokens === "number" && Number.isFinite(rawTotalTokens) && rawTotalTokens >= 0;
  const cachedInputTokens = Math.min(Math.max(0, numberField(usage, "cachedContentTokenCount")), promptTokens);
  const inputTokens = promptTokens - cachedInputTokens;
  if (!hasAuthoritativeTotal) {
    return { inputTokens, outputTokens: candidateTokens, cachedInputTokens, reasoningOutputTokens: thoughtTokens };
  }
  const targetTotalTokens = rawTotalTokens;
  const boundedCachedInputTokens = Math.min(cachedInputTokens, targetTotalTokens);
  const boundedInputTokens = Math.min(inputTokens, targetTotalTokens - boundedCachedInputTokens);
  const outputBudget = targetTotalTokens - boundedInputTokens - boundedCachedInputTokens;
  const reasoningOutputTokens = Math.min(thoughtTokens, outputBudget);
  return { inputTokens: boundedInputTokens, outputTokens: outputBudget - reasoningOutputTokens, cachedInputTokens: boundedCachedInputTokens, reasoningOutputTokens };
}

function qwenTraces(rows: Record<string, unknown>[]): SessionTraceEvent[] {
  const events: TraceEventDraft[] = [];
  for (const row of rows) {
    const rawParts = objectField(row, "message")?.parts;
    const parts = Array.isArray(rawParts) ? rawParts : [];
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const call = objectField(part, "functionCall"); const result = objectField(part, "functionResponse");
      if (row.type === "tool_result" && result) continue;
      if (!call && !result && part.thought !== true) continue;
      events.push({ kind: call ? "tool_call" : result ? "tool_result" : "event", source: "qwen", title: call ? `function: ${stringField(call, "name") || "call"}` : result ? `function result: ${stringField(result, "name") || "result"}` : "reasoning", detail: stringifyDetail(call || result || part), timestamp: timestampString(unknownField(row, "timestamp")), callId: stringField(call || result, "id") || null, eventType: call ? "qwen.functionCall" : result ? "qwen.functionResponse" : "qwen.thought", status: call ? "running" : result ? "completed" : "unknown" });
    }
    if (row.type === "tool_result") {
      events.push({ kind: "tool_result", source: "qwen", title: "tool result", detail: stringifyDetail(row.toolCallResult || row.message || row), timestamp: timestampString(unknownField(row, "timestamp")), callId: qwenToolResultCallId(row, parts.filter(isRecord)), eventType: "qwen.tool_result", status: "completed" });
    }
  }
  return dedupeTraceEvents(events);
}

function loadQwenFile(filePath: string, projectPath: string, stat = safeStat(filePath)): LoadedSession | null {
  const rows = qwenRows(filePath).filter(isRecord); const byId = new Map<string, Record<string, unknown>>(); let chainInvalid = false;
  for (const row of rows) { const uuid = stringField(row, "uuid"); if (!uuid) continue; if (byId.has(uuid)) chainInvalid = true; byId.set(uuid, row); }
  const leaf = qwenConversationLeaf(rows); if (!leaf) return null;
  const chain: Record<string, unknown>[] = []; const visited = new Set<string>(); let current: Record<string, unknown> | undefined = leaf;
  while (current) { const uuid = stringField(current, "uuid"); if (!uuid || visited.has(uuid)) { chainInvalid = true; break; } visited.add(uuid); chain.push(current); const parentValue = unknownField(current, "parentUuid"); if (parentValue === null || parentValue === undefined || parentValue === "") { current = undefined; continue; } if (typeof parentValue !== "string") { chainInvalid = true; break; } current = byId.get(parentValue); if (!current) chainInvalid = true; }
  const activeRows = chainInvalid ? rows : chain.reverse(); const messages = sourceMessages(activeRows, "qwen");
  if (!messages.length) return null;
  const tokenEntries = new Map<string, TokenUsageEvent>();
  for (const row of activeRows) {
    const usage = objectField(row, "usageMetadata");
    if (!usage) continue;
    const { inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens } = qwenTokenBuckets(usage);
    const dedupeKey = stringField(row, "uuid");
    if (!dedupeKey) continue;
    const model = stringField(row, "model").trim();
    putTokenEvent(tokenEntries, {
      ...tokenEvent(timestampMs(unknownField(row, "timestamp")), dedupeKey, inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens),
      ...(model ? { model } : {}),
    });
  }
  const tokenEvents = [...tokenEntries.values()];
  const rawId = path.basename(filePath, ".jsonl"); const question = cleanTitle(firstQuestion(messages));
  const titleRecord = [...rows].reverse().find((row) => row.subtype === "custom_title" && typeof objectField(row, "systemPayload")?.customTitle === "string");
  const title = stringField(objectField(titleRecord, "systemPayload"), "customTitle") || question || rawId;
  const chainTimestamp = activeRows.map((row) => timestampMs(unknownField(row, "timestamp"))).find((timestamp) => timestamp > 0) || stat.mtimeMs;
  const gitBranch = [...activeRows].reverse().map((row) => stringField(row, "gitBranch")).find(Boolean) || null;
  return { session: createIndexedSession({ keyPrefix: "qwen", rawId, source: "qwen-code", projectPath: stringField(leaf, "cwd") || projectPath, filePath, originalTitle: title, firstQuestion: question, timestamp: chainTimestamp, gitBranch, tokenUsage: tokenUsageFromEvents(tokenEvents), stat }), messages, tokenEvents, traceEvents: qwenTraces(activeRows) };
}

export function* loadQwenCodeSessionsIterator(root: string, options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsRoot = path.join(root, "projects"); let projects: string[] = [];
  try { projects = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(projectsRoot, entry.name)); } catch { return; }
  for (const project of projects) {
    const chats = path.join(project, "chats");
    const activeIds = new Set<string>();
    for (const filePath of walkJsonlFiles(chats)) { if (path.relative(chats, filePath).split(/[\\/]+/u).includes("archive")) continue; activeIds.add(path.basename(filePath, ".jsonl")); const stat = safeStat(filePath); if (shouldSkipFile(options, filePath, stat, 0, "qwen-code")) continue; const loaded = loadQwenFile(filePath, project, stat); if (loaded) yield loaded; }
    for (const filePath of walkJsonlFiles(path.join(chats, "archive"))) { const stat = safeStat(filePath); if (shouldSkipFile(options, filePath, stat, 0, "qwen-code")) continue; const loaded = loadQwenFile(filePath, project, stat); if (loaded && !activeIds.has(loaded.session.rawId)) yield loaded; }
  }
}

function loadOpenClawSessionFile(filePath: string, stat = safeStat(filePath)): LoadedSession | null {
  const rows = readJsonl(filePath);
  if (rows.length === 0) return null;

  const fallbackRawId = path.basename(filePath, ".jsonl");
  const meta = rows.find((row): row is Record<string, unknown> => isRecord(row) && stringField(row, "type") === "session");
  const rawId = stringField(meta, "id") || fallbackRawId;
  const projectPath = stringField(meta, "cwd") || rows.map((row) => (isRecord(row) ? stringField(row, "cwd") : "")).find(Boolean) || "";
  const messages = sourceMessages(rows, "openclaw");
  const traceEvents = traceEventsFromRows(rows, "openclaw");
  const question = firstQuestion(messages);

  return {
    session: createIndexedSession({
      keyPrefix: "openclaw",
      rawId,
      source: "openclaw",
      projectPath,
      filePath,
      originalTitle: cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: timestampMs(meta && unknownField(meta, "timestamp")) || stat.mtimeMs,
      stat,
    }),
    messages,
    traceEvents,
  };
}

export function loadOpenClawSessions(openClawDir = path.join(os.homedir(), ".openclaw")): LoadedSession[] {
  return [...loadOpenClawSessionsIterator(openClawDir)];
}

export function* loadOpenClawSessionsIterator(
  openClawDir = path.join(os.homedir(), ".openclaw"),
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const agentsDir = path.join(openClawDir, "agents");
  if (!fs.existsSync(agentsDir)) return;
  for (const filePath of walkJsonlFiles(agentsDir)) {
    if (filePath.endsWith(".trajectory.jsonl")) continue;
    if (!filePath.includes(`${path.sep}sessions${path.sep}`)) continue;
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat)) continue;
    const loaded = loadOpenClawSessionFile(filePath, stat);
    if (loaded) yield loaded;
  }
}

function decodeTraeProjectDir(value: string): string {
  if (!value) return "";
  if (!value.startsWith("-")) return value;

  const decoded = value.replace(/-/g, "/");
  if (fs.existsSync(decoded)) return decoded;

  // Trae's legacy directory encoding is lossy: "/" and "_" both become "-".
  // Prefer a candidate that exists on disk when the session has no raw cwd.
  const slashIndexes: number[] = [];
  for (let index = 1; index < decoded.length; index += 1) {
    if (decoded[index] === "/") slashIndexes.push(index);
  }

  const maxCandidates = 4096;
  let attempts = 0;
  const chars = decoded.split("");
  const findExistingCandidate = (index: number): string | null => {
    if (attempts >= maxCandidates) return null;
    if (index >= slashIndexes.length) {
      attempts += 1;
      const candidate = chars.join("");
      return fs.existsSync(candidate) ? candidate : null;
    }

    const slashIndex = slashIndexes[index];
    const slashCandidate = findExistingCandidate(index + 1);
    if (slashCandidate) return slashCandidate;

    chars[slashIndex] = "_";
    const underscoreCandidate = findExistingCandidate(index + 1);
    chars[slashIndex] = "/";
    return underscoreCandidate;
  };

  const existingCandidate = findExistingCandidate(0);
  if (existingCandidate) {
    return existingCandidate;
  }

  return decoded;
}

function traeAssistantSummary(row: Record<string, unknown>): string {
  const parts = [
    stringField(row, "outcome"),
    Array.isArray(row.actions) && row.actions.length > 0 ? `Actions:\n${row.actions.map((item) => `- ${String(item)}`).join("\n")}` : "",
    Array.isArray(row.learned) && row.learned.length > 0 ? `Learned:\n${row.learned.map((item) => `- ${String(item)}`).join("\n")}` : "",
  ];
  return joinNonEmpty(parts);
}

function loadTraeMemoryFile(filePath: string, stat = safeStat(filePath)): LoadedSession | null {
  const rows = readJsonl(filePath).filter(isRecord);
  if (rows.length === 0) return null;
  const rawId = path.basename(filePath, ".jsonl");
  const projectMarker = `${path.sep}memory${path.sep}projects${path.sep}`;
  const projectSegment = filePath.includes(projectMarker) ? filePath.split(projectMarker)[1]?.split(path.sep)[0] || "" : "";
  const projectPath = firstStringField(rows[0], ["projectPath", "project_path", "cwd"]) || decodeTraeProjectDir(projectSegment);
  const messages: SessionMessage[] = [];
  for (const row of rows) {
    const ts = timestampString(stringField(row, "message_summary_time") || stringField(row, "timestamp"));
    const intent = stringField(row, "intent");
    if (intent && isMeaningfulUserMessage(intent)) messages.push(messageFromParts("user", intent, ts, messages.length));
    const assistant = traeAssistantSummary(row);
    if (assistant) messages.push(messageFromParts("assistant", assistant, ts, messages.length));
  }
  const question = firstQuestion(messages);
  return {
    session: createIndexedSession({
      keyPrefix: "trae",
      rawId,
      source: "trae",
      projectPath,
      filePath,
      originalTitle: cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: timestampMs(stringField(rows[0], "message_summary_time") || stringField(rows[0], "timestamp")) || stat.mtimeMs,
      stat,
    }),
    messages,
  };
}

export function loadTraeSessions(traeDir = path.join(os.homedir(), ".trae")): LoadedSession[] {
  return [...loadTraeSessionsIterator(traeDir)];
}

export function* loadTraeSessionsIterator(traeDir = path.join(os.homedir(), ".trae"), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const memoryDir = path.join(traeDir, "memory", "projects");
  if (!fs.existsSync(memoryDir)) return;
  for (const filePath of walkJsonlFiles(memoryDir)) {
    if (!path.basename(filePath).startsWith("session_memory_")) continue;
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat)) continue;
    const loaded = loadTraeMemoryFile(filePath, stat);
    if (loaded) yield loaded;
  }
}

export function loadQoderSessions(qoderDir = path.join(os.homedir(), QODER_DIR)): LoadedSession[] {
  return [...loadQoderSessionsIterator(qoderDir)];
}

/**
 * The new Qoder stores transcripts under `projects/<slug>/`, either directly or
 * inside a `transcript/` subdirectory; both layouts are written concurrently,
 * so walk the tree instead of hardcoding either shape.
 */
export function* loadQoderSessionsIterator(qoderDir = path.join(os.homedir(), QODER_DIR), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsDir = path.join(qoderDir, "projects");
  if (!fs.existsSync(projectsDir)) return;
  const loaded: LoadedSession[] = [];
  for (const filePath of walkJsonlFiles(projectsDir)) {
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat)) continue;
    const rows = readJsonl(filePath);
    if (!isQoderProjectsTranscript(rows)) continue;
    const session = loadClaudeCliSessionRows(filePath, rows, { source: "qoder", keyPrefix: "qoder", stat });
    if (session?.messages.length) {
      loaded.push({
        ...session,
        session: {
          ...session.session,
          projectPath: normalizeProjectPath(session.session.projectPath),
        },
      });
    }
  }
  yield* dedupeQoderExecutionTranscripts(loaded);
}

export function loadQoderIdeSessions(qoderDir = path.join(os.homedir(), QODER_DIR)): LoadedSession[] {
  return [...loadQoderIdeSessionsIterator(qoderDir)];
}

/**
 * The legacy Qoder IDE stored conversations under
 * `cache/projects/<slug>/conversation-history`. Installing the new Qoder copies
 * them into `projects`; the two trees are indexed as separate sources, so
 * conversations that were skipped or only partially migrated stay visible.
 */
export function* loadQoderIdeSessionsIterator(qoderDir = path.join(os.homedir(), QODER_DIR), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsDir = path.join(qoderDir, "cache", "projects");
  if (!fs.existsSync(projectsDir)) return;
  for (const projectEntry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    const slug = projectEntry.name;
    const conversationDir = path.join(projectsDir, slug, "conversation-history");
    if (!fs.existsSync(conversationDir)) continue;
    for (const filePath of walkJsonlFiles(conversationDir)) {
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat)) continue;
      const loaded = loadQoderConversationFile(filePath, slug, stat);
      if (loaded) yield loaded;
    }
  }
}

/**
 * A long-running Qoder task can exist twice in the `projects` layout: the
 * canonical session file and a `*.session.execution.jsonl` run transcript.
 * The copies share no id, so match them on first question, project path and
 * start second; drop transcripts that duplicate a canonical session while
 * keeping transcripts of runs that have no session file.
 */
function dedupeQoderExecutionTranscripts(sessions: LoadedSession[]): LoadedSession[] {
  const canonicalKeys = new Set<string>();
  for (const session of sessions) {
    if (!isQoderExecutionTranscript(session.session.filePath)) canonicalKeys.add(qoderSessionDedupeKey(session));
  }
  return sessions.filter(
    (session) => !isQoderExecutionTranscript(session.session.filePath) || !canonicalKeys.has(qoderSessionDedupeKey(session)),
  );
}

function isQoderExecutionTranscript(filePath: string): boolean {
  return filePath.endsWith(".session.execution.jsonl");
}

function qoderSessionDedupeKey(session: LoadedSession): string {
  const start = (session.messages[0]?.timestamp ?? "").slice(0, 19);
  return `${session.session.firstQuestion}\u0000${session.session.projectPath}\u0000${start}`;
}

/**
 * Transcripts in the `projects` layout are Claude-Code-shaped: conversation
 * turns are typed rows carrying a nested `message`. The legacy Qoder IDE wrote
 * `{ role, message }` without a `type`, so requiring both fields keeps the
 * two formats apart.
 */
function isQoderProjectsTranscript(rows: unknown[]): boolean {
  return rows.some((row) => isRecord(row) && (row.type === "user" || row.type === "assistant") && isRecord(row.message));
}

function stripQoderSlugHash(slug: string): string {
  return slug.replace(/-[0-9a-f]{8}$/, "") || slug;
}

function qoderContentFromRow(row: Record<string, unknown>): string {
  const message = row.message;
  if (!isRecord(message)) return "";
  const content = message.content;
  if (!Array.isArray(content)) return "";
  const raw = content
    .filter((item): item is Record<string, unknown> => isRecord(item) && stringField(item, "type") === "text")
    .map((item) => stringField(item, "text"))
    .filter(Boolean)
    .join("\n");
  return stripQoderWrapperTags(raw);
}

function stripQoderWrapperTags(text: string): string {
  const withoutSystemReminder = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/giu, "");
  const withoutAttachedFiles = withoutSystemReminder.replace(/<attached_files>[\s\S]*?<\/attached_files>/giu, "");
  const userQueryMatch = withoutAttachedFiles.match(/<user_query>([\s\S]*?)<\/user_query>/iu);
  return (userQueryMatch?.[1] ?? withoutAttachedFiles).trim();
}

function loadQoderConversationFile(filePath: string, slug: string, stat: VirtualSessionFileStat): LoadedSession | null {
  return loadQoderSessionRows(filePath, readJsonl(filePath), { stat, slug, source: "qoder-ide" });
}

function extractQoderSlugFromPath(filePath: string): string {
  const match = filePath.match(/projects\/([^/]+)\/conversation-history\//);
  return match?.[1] ?? path.basename(filePath);
}

export function loadQoderSessionRows(
  filePath: string,
  rows: unknown[],
  options: { stat: VirtualSessionFileStat; slug?: string; source?: SessionSource },
): LoadedSession | null {
  const filteredRows = rows.filter(isRecord);
  if (filteredRows.length === 0) return null;
  const slug = options.slug ?? extractQoderSlugFromPath(filePath);
  const taskId = path.basename(filePath, ".jsonl");
  const rawId = `${slug}/${taskId}`;
  const projectPath = stripQoderSlugHash(slug);
  const messages: SessionMessage[] = [];
  for (const row of filteredRows) {
    const role = stringField(row, "role");
    if (role !== "user" && role !== "assistant") continue;
    const content = qoderContentFromRow(row);
    if (!content) continue;
    messages.push(messageFromParts(role, content, "", messages.length));
  }
  if (messages.length === 0) return null;
  const source = options.source ?? "qoder";
  const question = firstQuestion(messages);
  return {
    session: createIndexedSession({
      keyPrefix: source === "qoder-ide" ? "qoder-ide" : "qoder",
      rawId,
      source,
      projectPath,
      filePath,
      originalTitle: cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: options.stat.mtimeMs,
      stat: options.stat,
    }),
    messages,
  };
}

function extractProjectPathFromJson(value: unknown): string {
  const parsed = parseJsonText(value);
  if (!isRecord(parsed)) return "";
  return firstStringField(parsed, ["cwd", "directory", "projectPath", "project_path", "workdir", "workspacePath", "workspace_path"]);
}

function createSourceTokenUsage(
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

export function loadDeepSeekCliSessionFile(filePath: string, stat: VirtualSessionFileStat): LoadedSession | null {
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  const log = parseDeepSeekSessionLog(buffer, filePath);
  if (!log) return null;
  const view = projectDeepSeekSession(log);
  if (view.messages.length === 0) return null;
  const question = firstQuestion(view.messages);
  const usage = createSourceTokenUsage(
    view.usage.inputTokens,
    view.usage.outputTokens,
    view.usage.cacheReadTokens,
    view.usage.reasoningTokens,
    view.usage.cacheWriteTokens,
  );
  return {
    session: createIndexedSession({
      keyPrefix: "deepseek",
      rawId: log.header.id,
      source: "deepseek-cli",
      projectPath: log.header.cwd || "",
      filePath,
      originalTitle: view.title || cleanTitle(question) || log.header.id,
      firstQuestion: cleanTitle(question),
      timestamp: log.header.createdAt || stat.mtimeMs,
      tokenUsage: usage,
      isSubagent: log.header.delegationDepth > 0,
      parentSessionId: log.header.parentSession ?? null,
      stat,
    }),
    messages: view.messages,
    tokenEvents: view.tokenEvents,
    traceEvents: view.traceEvents,
  };
}

export function loadDeepSeekCliSessions(deepSeekDir?: string): LoadedSession[] {
  return [...loadDeepSeekCliSessionsIterator(deepSeekDir)];
}

export function* loadDeepSeekCliSessionsIterator(
  deepSeekDir = process.env.DSH_HOME?.trim() || path.join(os.homedir(), DEEPSEEK_HARNESS_DIR),
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const sessionsDir = path.join(deepSeekDir, "sessions");
  let projectEntries: fs.Dirent[];
  try {
    projectEntries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue;
    const projectDir = path.join(sessionsDir, projectEntry.name);
    let sessionEntries: fs.Dirent[];
    try {
      sessionEntries = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionDir = path.join(projectDir, sessionEntry.name);
      let logEntries: fs.Dirent[];
      try {
        logEntries = fs.readdirSync(sessionDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const logName = DEEPSEEK_HARNESS_LOG_NAMES.find((name) => logEntries.some((entry) => entry.name === name && entry.isFile()));
      if (!logName) continue;
      const filePath = path.join(sessionDir, logName);
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat)) continue;
      const loaded = loadDeepSeekCliSessionFile(filePath, stat);
      if (loaded) yield loaded;
    }
  }
}

export function loadHermesSessions(hermesDir = path.join(os.homedir(), ".hermes")): LoadedSession[] {
  const dbPath = path.join(hermesDir, "state.db");
  const db = readOnlyDatabase(dbPath);
  if (!db) return [];
  try {
    if (!sqliteTableExists(db, "sessions") || !sqliteTableExists(db, "messages")) return [];
    if (!sqliteHasColumns(db, "sessions", ["id", "started_at"]) || !sqliteHasColumns(db, "messages", ["id", "session_id", "timestamp"])) {
      return [];
    }
    const sessions = db.prepare("SELECT * FROM sessions ORDER BY started_at DESC").all() as Array<Record<string, unknown>>;
    return sessions.map((session) => loadHermesSessionRow(db, dbPath, session)).filter((item): item is LoadedSession => Boolean(item));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function loadHermesSessionRow(db: import("node:sqlite").DatabaseSync, dbPath: string, session: Record<string, unknown>): LoadedSession | null {
  const rawId = stringField(session, "id");
  if (!rawId) return null;
  const rows = db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp, id").all(rawId) as Array<Record<string, unknown>>;
  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  for (const row of rows) {
    const role = roleFromValue(row);
    const content = stringField(row, "content");
    const ts = timestampString(unknownField(row, "timestamp"));
    if (role && content && isMeaningfulUserMessage(content)) messages.push(messageFromParts(role, content, ts, messages.length));
    const toolName = stringField(row, "tool_name");
    const toolCalls = stringField(row, "tool_calls");
    if (toolName || toolCalls) {
      traceDrafts.push({
        kind: "tool_call",
        source: "hermes",
        title: toolName || "tool_call",
        detail: stringifyDetail(parseJsonText(toolCalls || toolName)),
        timestamp: ts,
        callId: stringField(row, "tool_call_id") || null,
        eventType: null,
        status: "unknown",
      });
    }
  }
  const usage = createSourceTokenUsage(
    numberField(session, "input_tokens"),
    numberField(session, "output_tokens"),
    numberField(session, "cache_read_tokens") + numberField(session, "cached_input_tokens"),
    numberField(session, "reasoning_tokens") + numberField(session, "reasoning_output_tokens"),
  );
  const question = firstQuestion(messages);
  const stat = safeStat(dbPath);
  const title = stringField(session, "title");
  const modelConfig = parseJsonText(unknownField(session, "model_config"));
  const delegateFrom = isRecord(modelConfig) ? stringField(modelConfig, "_delegate_from") || null : null;
  const parentSessionId = delegateFrom
    ? stringField(session, "parent_session_id") || delegateFrom
    : null;
  return {
    session: createIndexedSession({
      keyPrefix: "hermes",
      rawId,
      source: "hermes",
      projectPath:
        stringField(session, "cwd") ||
        extractProjectPathFromJson(unknownField(session, "model_config")),
      filePath: dbPath,
      originalTitle: title || cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: timestampMs(unknownField(session, "started_at")) || stat.mtimeMs,
      tokenUsage: usage,
      stat,
      isSubagent: parentSessionId !== null,
      parentSessionId,
    }),
    messages,
    traceEvents: dedupeTraceEvents(traceDrafts),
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
    if (!sqliteTableExists(db, "session")) return [];
    if (!sqliteHasColumns(db, "session", ["id", "time_created"])) return [];
    if (sqliteTableExists(db, "message") && !sqliteHasColumns(db, "message", ["id", "session_id", "data"])) return [];
    const sessions = db.prepare("SELECT * FROM session ORDER BY time_created DESC").all() as Array<Record<string, unknown>>;
    return sessions.map((session) => loadOpenCodeSessionRow(db, dbPath, session, sourceOptions)).filter((item): item is LoadedSession => Boolean(item));
  } catch {
    return [];
  } finally {
    db.close();
  }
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
  session: Record<string, unknown>,
  sourceOptions: { keyPrefix: "opencode" | "codewiz"; source: "opencode-cli" | "codewiz-cli"; traceSource: "opencode" | "codewiz" } = {
    keyPrefix: "opencode",
    source: "opencode-cli",
    traceSource: "opencode",
  },
): LoadedSession | null {
  const rawId = stringField(session, "id");
  if (!rawId) return null;
  const { messages, traceEvents, tokenEvents } = opencodeMessagesFromParts(db, rawId, sourceOptions.traceSource);
  const question = firstQuestion(messages);
  const stat = safeStat(dbPath);
  const parentSessionId = stringField(session, "parent_id") || null;
  const usage = tokenEvents.length
    ? tokenUsageFromEvents(tokenEvents)
    : createSourceTokenUsage(
        numberField(session, "tokens_input"),
        numberField(session, "tokens_output"),
        numberField(session, "tokens_cache_read") + numberField(session, "tokens_cache_write"),
        numberField(session, "tokens_reasoning"),
      );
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

function zcodeDatabaseStat(dbPath: string): VirtualSessionFileStat {
  const database = safeStat(dbPath);
  const wal = safeStat(`${dbPath}-wal`);
  return {
    mtimeMs: Math.max(database.mtimeMs, wal.mtimeMs),
    size: database.size + wal.size,
  };
}

function zcodeToolStatus(value: string): "completed" | "failed" | "unknown" {
  if (value === "completed") return "completed";
  if (value === "error") return "failed";
  return "unknown";
}

function zcodeMessagesFromParts(
  db: import("node:sqlite").DatabaseSync,
  rawId: string,
): { messages: SessionMessage[]; traceEvents: SessionTraceEvent[]; assistantMessageIds: Set<string> } {
  const messageOrder = sqliteHasColumns(db, "message", ["sequence"])
    ? "message.sequence, message.time_created, message.id"
    : "message.time_created, message.id";
  const partOrder = sqliteHasColumns(db, "part", ["sequence"])
    ? "part.sequence, part.time_created, part.id"
    : "part.time_created, part.id";
  const rows = db
    .prepare(
      `
        SELECT message.id AS message_id, message.time_created AS message_time_created, message.data AS message_data,
          part.id AS part_id, part.time_created AS part_time_created, part.data AS part_data
        FROM message
        LEFT JOIN part ON part.message_id = message.id
        WHERE message.session_id = ?
        ORDER BY ${messageOrder}, ${partOrder}
      `,
    )
    .all(rawId) as Array<Record<string, unknown>>;

  const drafts = new Map<string, { role: "user" | "assistant"; timestamp: string; text: string[] }>();
  const assistantMessageIds = new Set<string>();
  const traceDrafts: TraceEventDraft[] = [];
  for (const row of rows) {
    const messageId = stringField(row, "message_id");
    const messageData = parseJsonText(unknownField(row, "message_data"));
    const role = roleFromValue(messageData);
    if (!messageId || !role) continue;
    if (role === "assistant") assistantMessageIds.add(messageId);

    let draft = drafts.get(messageId);
    if (!draft) {
      draft = {
        role,
        timestamp: timestampString(unknownField(row, "message_time_created")),
        text: [],
      };
      drafts.set(messageId, draft);
    }

    const partData = parseJsonText(unknownField(row, "part_data"));
    if (!isRecord(partData)) continue;
    const partType = stringField(partData, "type");
    if (partType === "text") {
      const text = stringField(partData, "text");
      if (text.trim()) draft.text.push(text);
      continue;
    }
    if (partType !== "tool") continue;

    const state = objectField(partData, "state");
    const input = state ? unknownField(state, "input") : undefined;
    const output = state ? unknownField(state, "output") : undefined;
    const time = state ? objectField(state, "time") : null;
    const toolName = stringField(partData, "tool") || "tool";
    const summary = firstStringField(input, ["command", "path", "file_path", "query", "url", "description"]);
    traceDrafts.push({
      kind: "tool_call",
      source: "zcode",
      title: normalizeTraceTitle(toolName, summary),
      detail: stringifyDetail({ input, output }),
      timestamp: timestampString(unknownField(time, "start") || unknownField(row, "part_time_created")),
      callId: stringField(partData, "callID") || null,
      eventType: "tool",
      status: zcodeToolStatus(stringField(state, "status")),
    });
  }

  const messages: SessionMessage[] = [];
  for (const draft of drafts.values()) {
    const content = draft.text.join("\n");
    if (!content || (draft.role === "user" && !isMeaningfulUserMessage(content))) continue;
    messages.push(messageFromParts(draft.role, content, draft.timestamp, messages.length));
  }
  return { messages, traceEvents: dedupeTraceEvents(traceDrafts), assistantMessageIds };
}

function zcodeTokenEventsFromModelUsage(
  db: import("node:sqlite").DatabaseSync,
  rawId: string,
  assistantMessageIds: ReadonlySet<string>,
): TokenUsageEvent[] {
  if (!sqliteTableExists(db, "model_usage")) return [];
  if (
    !sqliteHasColumns(db, "model_usage", [
      "id",
      "session_id",
      "assistant_message_id",
      "query_source",
      "status",
      "started_at",
      "completed_at",
      "input_tokens",
      "output_tokens",
      "reasoning_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
    ])
  ) {
    return [];
  }

  try {
    const columns = sqliteColumns(db, "model_usage");
    const modelSelect = columns.has("model")
      ? ", model"
      : columns.has("model_id")
        ? ", model_id AS model"
        : "";
    const costSelect = columns.has("cost_usd")
      ? ", cost_usd"
      : columns.has("cost")
        ? ", cost AS cost_usd"
        : "";
    const rows = db
      .prepare(
        `
          SELECT id, assistant_message_id, started_at, completed_at, input_tokens, output_tokens,
            reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens${modelSelect}${costSelect}
          FROM model_usage
          WHERE session_id = ? AND status = 'completed' AND query_source <> 'session_title'
          ORDER BY COALESCE(completed_at, started_at), started_at, id
        `,
      )
      .all(rawId) as Array<Record<string, unknown>>;
    const events: TokenUsageEvent[] = [];
    for (const row of rows) {
      const id = stringField(row, "id");
      const assistantMessageId = stringField(row, "assistant_message_id");
      if (!id || !assistantMessageIds.has(assistantMessageId)) continue;
      const cached = Math.max(0, numberField(row, "cache_read_input_tokens"));
      const cacheCreation = Math.max(0, numberField(row, "cache_creation_input_tokens"));
      const freshInput = Math.max(0, numberField(row, "input_tokens") - cached - cacheCreation);
      const model = stringField(row, "model").trim();
      const reportedCost = positiveReportedCostUsd(unknownField(row, "cost_usd"));
      events.push({
        ...tokenEvent(
          timestampMs(unknownField(row, "completed_at")) || timestampMs(unknownField(row, "started_at")),
          id,
          freshInput,
          Math.max(0, numberField(row, "output_tokens")),
          cached,
          Math.max(0, numberField(row, "reasoning_tokens")),
          cacheCreation,
        ),
        ...(model ? { model } : {}),
        ...(reportedCost !== null ? { estimatedCostUsd: reportedCost } : {}),
      });
    }
    return events;
  } catch {
    return [];
  }
}

function zcodeTaskLinkParentMap(db: import("node:sqlite").DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  if (!sqliteTableExists(db, "session_task_link")) return map;
  if (!sqliteHasColumns(db, "session_task_link", ["child_session_id", "parent_session_id"])) return map;
  const rows = db.prepare("SELECT child_session_id, parent_session_id FROM session_task_link").all() as Array<Record<string, unknown>>;
  for (const row of rows) {
    const childSessionId = stringField(row, "child_session_id");
    const parentSessionId = stringField(row, "parent_session_id");
    if (childSessionId && parentSessionId) map.set(childSessionId, parentSessionId);
  }
  return map;
}

function loadZcodeSessionRow(
  db: import("node:sqlite").DatabaseSync,
  dbPath: string,
  stat: VirtualSessionFileStat,
  session: Record<string, unknown>,
  taskLinkParents: Map<string, string>,
): LoadedSession | null {
  const rawId = stringField(session, "id");
  if (!rawId) return null;
  const { messages, traceEvents, assistantMessageIds } = zcodeMessagesFromParts(db, rawId);
  const tokenEvents = zcodeTokenEventsFromModelUsage(db, rawId, assistantMessageIds);
  const question = firstQuestion(messages);
  const parentSessionId = stringField(session, "parent_id") || taskLinkParents.get(rawId) || null;
  return {
    session: createIndexedSession({
      keyPrefix: "zcode",
      rawId,
      source: "zcode-cli",
      projectPath: stringField(session, "directory"),
      filePath: dbPath,
      originalTitle: stringField(session, "title") || cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: timestampMs(unknownField(session, "time_updated")) || timestampMs(unknownField(session, "time_created")) || stat.mtimeMs,
      tokenUsage: tokenUsageFromEvents(tokenEvents),
      stat,
      isSubagent: parentSessionId !== null,
      parentSessionId,
    }),
    messages,
    tokenEvents,
    traceEvents,
  };
}

export function loadZcodeSessions(zcodeDir = path.join(os.homedir(), ".zcode")): LoadedSession[] {
  const dbPath = path.join(zcodeDir, "cli", "db", "db.sqlite");
  const db = readOnlyDatabase(dbPath);
  if (!db) return [];
  try {
    if (!sqliteHasColumns(db, "session", ["id", "title", "directory", "time_created", "time_updated", "parent_id"])) return [];
    if (!sqliteHasColumns(db, "message", ["id", "session_id", "time_created", "data"])) return [];
    if (!sqliteHasColumns(db, "part", ["id", "message_id", "session_id", "time_created", "data"])) return [];
    const stat = zcodeDatabaseStat(dbPath);
    const taskLinkParents = zcodeTaskLinkParentMap(db);
    const sessions = db.prepare("SELECT * FROM session ORDER BY time_updated DESC, time_created DESC, id").all() as Array<Record<string, unknown>>;
    return sessions
      .map((session) => {
        try {
          return loadZcodeSessionRow(db, dbPath, stat, session, taskLinkParents);
        } catch {
          return null;
        }
      })
      .filter((item): item is LoadedSession => Boolean(item));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function traceEventsFromCursorRows(rows: unknown[]): SessionTraceEvent[] {
  const events: TraceEventDraft[] = [];
  for (const row of rows) {
    if (!isRecord(row) || stringField(row, "role") !== "assistant") continue;
    const message = objectField(row, "message");
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    const timestamp = cursorTimestampFromRow(row);
    for (const block of content) {
      if (!isRecord(block) || stringField(block, "type") !== "tool_use") continue;
      const name = stringField(block, "name") || "tool";
      const input = unknownField(block, "input");
      const parsedInput = parseMaybeJson(input);
      const summary =
        firstStringField(parsedInput, ["path", "command", "query", "url", "pattern", "glob_pattern", "description", "search_term"]) ||
        firstStringField(block, ["path", "command", "query", "url"]);
      events.push({
        kind: "tool_call",
        source: "cursor",
        title: normalizeTraceTitle(name, summary),
        detail: stringifyDetail(parsedInput),
        timestamp,
        callId: stringField(block, "id") || null,
        eventType: "tool_use",
        status: "unknown",
      });
    }
  }
  return dedupeTraceEvents(events);
}

function cursorWorkspaceStateDbPath(cursorDir: string, override?: string): string {
  if (override) return override;
  const homeDir = path.basename(cursorDir) === ".cursor" ? path.dirname(cursorDir) : cursorDir;
  if (process.platform === "win32") {
    return path.join(homeDir, "AppData", "Roaming", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  return path.join(homeDir, ".config", "Cursor", "User", "globalStorage", "state.vscdb");
}

function cursorDatabaseStat(stateDbPath: string): VirtualSessionFileStat {
  const databaseStat = safeStat(stateDbPath);
  const walStat = safeStat(`${stateDbPath}-wal`);
  return {
    mtimeMs: Math.max(databaseStat.mtimeMs, walStat.mtimeMs),
    size: databaseStat.size + walStat.size,
  };
}

function decodeCursorFileUri(uri: string): string {
  if (!uri.startsWith("file://")) return "";
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return "";
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      return normalizeProjectPath(`\\\\${parsed.hostname}${decodedPathname.replace(/\//g, "\\")}`);
    }
    const driveMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(decodedPathname);
    if (driveMatch) {
      return `${driveMatch[1].toUpperCase()}:${(driveMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return decodedPathname;
  } catch {
    try {
      const stripped = decodeURIComponent(uri.replace(/^file:\/\//i, ""));
      const driveMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(stripped);
      if (driveMatch) {
        return `${driveMatch[1].toUpperCase()}:${(driveMatch[2] || "/").replace(/\//g, "\\")}`;
      }
      return stripped;
    } catch {
      return "";
    }
  }
}

function cursorUriObjectToPath(uri: Record<string, unknown> | null): string {
  if (!uri) return "";
  const scheme = stringField(uri, "scheme");
  if (scheme && scheme !== "file") {
    return firstStringField(uri, ["fsPath", "path"]);
  }
  const fsPath = stringField(uri, "fsPath").trim();
  if (fsPath) {
    const drivePathMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(fsPath);
    if (drivePathMatch) {
      return `${drivePathMatch[1].toUpperCase()}:${(drivePathMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return normalizeProjectPath(fsPath);
  }
  const external = stringField(uri, "external").trim();
  if (external.startsWith("file://")) {
    const decoded = decodeCursorFileUri(external);
    if (decoded) return decoded;
  }
  const uriPath = stringField(uri, "path").trim();
  if (uriPath) {
    const drivePathMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(uriPath);
    if (drivePathMatch) {
      return `${drivePathMatch[1].toUpperCase()}:${(drivePathMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return normalizeProjectPath(uriPath);
  }
  return "";
}

function folderPathFromWorkspaceMetadataEntry(entry: Record<string, unknown>): string {
  const folderUri = stringField(entry, "folderUri");
  if (folderUri.startsWith("file://")) return decodeCursorFileUri(folderUri);

  const paths = entry.paths;
  if (Array.isArray(paths) && isRecord(paths[0])) {
    const uri = objectField(paths[0], "uri");
    const resolved = cursorUriObjectToPath(uri);
    if (resolved) return resolved;
  }

  return "";
}

export function loadCursorWorkspacePathMap(
  cursorDir = path.join(os.homedir(), ".cursor"),
  stateDbPath = cursorWorkspaceStateDbPath(cursorDir),
): Map<string, string> {
  const map = new Map<string, string>();

  try {
    if (fs.existsSync(stateDbPath)) {
      const db = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("workspaceMetadata.entries") as { value?: string } | undefined;
        if (row?.value) {
          const parsed = JSON.parse(row.value) as { entries?: unknown[] };
          for (const entry of parsed.entries ?? []) {
            if (!isRecord(entry)) continue;
            const folderPath = folderPathFromWorkspaceMetadataEntry(entry);
            if (folderPath) {
              const slug = encodeCursorWorkspaceSlug(folderPath);
              map.set(slug, folderPath);
              if (/^[A-Za-z]-/.test(slug)) {
                const altDrive = slug[0] === slug[0].toUpperCase() ? slug[0].toLowerCase() : slug[0].toUpperCase();
                map.set(`${altDrive}${slug.slice(1)}`, folderPath);
              }
            }
          }
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // Ignore metadata lookup failures and fall back to slug heuristics.
  }

  const projectsDir = path.join(cursorDir, "projects");
  if (fs.existsSync(projectsDir)) {
    for (const slug of fs.readdirSync(projectsDir)) {
      if (!slug || slug === "empty-window" || map.has(slug)) continue;
      const decoded = decodeCursorWorkspaceSlugHeuristic(slug);
      if (decoded && fs.existsSync(decoded)) map.set(slug, decoded);
    }
  }

  return map;
}

function decodeCursorWorkspaceSlugHeuristic(slug: string): string {
  if (!slug || slug === "empty-window") return "";
  const parts = slug.split("-");
  if (parts[0] === "Users" && parts.length >= 2) {
    return `/${parts.join("/")}`;
  }
  if (parts.length >= 2 && /^[a-zA-Z]$/.test(parts[0]) && parts.slice(1).every(Boolean)) {
    return `${parts[0].toUpperCase()}:\\${parts.slice(1).join("\\")}`;
  }
  return slug;
}

export function decodeCursorWorkspaceSlug(slug: string, pathMap?: ReadonlyMap<string, string>): string {
  if (!slug || slug === "empty-window") return "";
  const exact = pathMap?.get(slug);
  if (exact) return normalizeProjectPath(exact);
  if (pathMap && /^[A-Za-z]-/.test(slug)) {
    const altDrive = slug[0] === slug[0].toUpperCase() ? slug[0].toLowerCase() : slug[0].toUpperCase();
    const alt = pathMap.get(`${altDrive}${slug.slice(1)}`);
    if (alt) return normalizeProjectPath(alt);
  }
  return decodeCursorWorkspaceSlugHeuristic(slug);
}

export function encodeCursorWorkspaceSlug(projectPath: string): string {
  const trimmed = projectPath.trim();
  if (!trimmed) return "empty-window";
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const slashEncoded = /^[A-Za-z]:\//.test(normalized)
    ? normalized.replace(/^[A-Za-z]:\//, (match) => `${match[0]}-`).replace(/\//g, "-")
    : normalized.replace(/^\/+/, "").replace(/\//g, "-");
  const sanitized = slashEncoded.replace(/[^a-zA-Z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return sanitized || "empty-window";
}

function cursorTranscriptSessionIdFromPath(filePath: string): string {
  const baseName = path.basename(filePath);
  const match = baseName.match(/^(.+?)\.jsonl(?:\.tmp-.+)?$/i);
  return match ? match[1] : baseName.replace(/\.jsonl$/i, "");
}

export function parseCursorTranscriptPath(filePath: string): {
  workspaceSlug: string;
  sessionId: string;
  isSubagent: boolean;
  parentSessionId: string | null;
} {
  const projectsMarker = `${path.sep}projects${path.sep}`;
  const afterProjects = filePath.includes(projectsMarker) ? filePath.split(projectsMarker)[1] || "" : "";
  const workspaceSlug = afterProjects.split(path.sep)[0] || "";
  const sessionId = cursorTranscriptSessionIdFromPath(filePath);
  const parts = filePath.split(path.sep);
  const transcriptsIndex = parts.lastIndexOf("agent-transcripts");
  const subagentsIndex = parts.lastIndexOf("subagents");
  const isSubagent = subagentsIndex >= 0 && transcriptsIndex >= 0 && subagentsIndex > transcriptsIndex;
  const parentSessionId = isSubagent && subagentsIndex > 0 ? parts[subagentsIndex - 1] || null : null;
  return { workspaceSlug, sessionId, isSubagent, parentSessionId };
}

function cursorTimestampMsFromRows(rows: unknown[]): number {
  for (const row of rows) {
    const timestamp = cursorTimestampFromRow(row);
    const parsed = timestampMs(timestamp);
    if (parsed) return parsed;
  }
  return 0;
}

interface CursorComposerMetadata {
  composerId: string;
  title: string;
  projectPath: string;
  createdAt: number;
  isDraft: boolean;
  isSubagent: boolean;
  parentSessionId: string | null;
  messages: SessionMessage[];
  hasVisibleConversation: boolean;
  executionEnvironmentHint?: LoadedSession["executionEnvironmentHint"];
}

interface CursorBubbleDraft {
  bubbleId: string;
  key: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

function cursorSshEnvironmentHint(
  ...uris: Array<Record<string, unknown> | null>
): LoadedSession["executionEnvironmentHint"] | undefined {
  for (const uri of uris) {
    if (!uri || stringField(uri, "scheme") !== "vscode-remote") continue;
    const authority = stringField(uri, "authority");
    if (!authority.startsWith("ssh-remote+")) continue;
    const hostAlias = authority.slice("ssh-remote+".length).trim();
    if (hostAlias) return { kind: "ssh", label: hostAlias, hostAlias };
  }
  return undefined;
}

function loadCursorComposerMetadata(stateDbPath: string): Map<string, CursorComposerMetadata> {
  const metadata = new Map<string, CursorComposerMetadata>();
  const db = readOnlyDatabase(stateDbPath);
  if (!db) return metadata;

  try {
    if (!sqliteHasColumns(db, "composerHeaders", ["composerId", "createdAt", "isSubagent", "value"])) return metadata;

    const messageDrafts = new Map<string, Map<string, CursorBubbleDraft>>();
    const visibleBubbleIds = new Map<string, string[]>();
    if (sqliteHasColumns(db, "cursorDiskKV", ["key", "value"])) {
      const composerRows = db
        .prepare("SELECT key, CAST(value AS TEXT) AS value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
        .all() as Array<{ key?: string; value?: string }>;
      for (const row of composerRows) {
        const key = row.key || "";
        const composerId = key.slice("composerData:".length);
        const composerData = parseJsonText(row.value);
        if (!composerId || !isRecord(composerData)) continue;
        const headers = unknownField(composerData, "fullConversationHeadersOnly");
        if (!Array.isArray(headers)) continue;
        visibleBubbleIds.set(
          composerId,
          headers
            .map((header) => stringField(header, "bubbleId"))
            .filter((bubbleId): bubbleId is string => Boolean(bubbleId)),
        );
      }

      const bubbleRows = db
        .prepare("SELECT key, CAST(value AS TEXT) AS value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'")
        .all() as Array<{ key?: string; value?: string }>;
      for (const row of bubbleRows) {
        const key = row.key || "";
        const separator = key.indexOf(":", "bubbleId:".length);
        if (separator < 0) continue;
        const composerId = key.slice("bubbleId:".length, separator);
        const bubble = parseJsonText(row.value);
        if (!composerId || !isRecord(bubble)) continue;
        const bubbleId = stringField(bubble, "bubbleId") || key.slice(separator + 1);
        if (!bubbleId) continue;
        const type = numberField(bubble, "type");
        const role = type === 1 ? "user" : type === 2 ? "assistant" : null;
        if (!role) continue;
        const plainText = stringField(bubble, "text").trim();
        const rawContent = plainText || extractText(parseJsonText(stringField(bubble, "richText"))).trim();
        const content = role === "user" ? extractCursorUserQuery(rawContent) : rawContent;
        if (!content || (role === "user" && !isMeaningfulUserMessage(content))) continue;
        const drafts = messageDrafts.get(composerId) ?? new Map<string, CursorBubbleDraft>();
        drafts.set(bubbleId, {
          bubbleId,
          key,
          role,
          content,
          timestamp: timestampString(unknownField(bubble, "createdAt")),
        });
        messageDrafts.set(composerId, drafts);
      }
    }

    const headerRows = db.prepare("SELECT composerId, createdAt, isSubagent, value FROM composerHeaders").all() as Array<
      Record<string, unknown>
    >;
    for (const row of headerRows) {
      const composerId = stringField(row, "composerId");
      const header = parseJsonText(unknownField(row, "value"));
      if (!composerId || !isRecord(header)) continue;

      const workspaceIdentifier = objectField(header, "workspaceIdentifier");
      const workspaceUri = objectField(workspaceIdentifier, "uri");
      const agentLocation = objectField(header, "agentLocation");
      const agentEnvironment = objectField(agentLocation, "environment");
      const agentUri = objectField(agentEnvironment, "uri");
      const draftTarget = objectField(header, "draftTarget");
      const draftEnvironment = objectField(draftTarget, "environment");
      const draftUri = objectField(draftEnvironment, "uri");
      const subagentInfo = objectField(header, "subagentInfo");
      const draftsById = messageDrafts.get(composerId) ?? new Map<string, CursorBubbleDraft>();
      const visibleIds = visibleBubbleIds.get(composerId);
      const drafts = visibleIds !== undefined
        ? visibleIds.flatMap((bubbleId) => {
            const draft = draftsById.get(bubbleId);
            return draft ? [draft] : [];
          })
        : [...draftsById.values()].sort((left, right) => {
            const timestampDelta = timestampMs(left.timestamp) - timestampMs(right.timestamp);
            return timestampDelta || left.key.localeCompare(right.key);
          });

      metadata.set(composerId, {
        composerId,
        title: cleanTitle(stringField(header, "name")),
        projectPath:
          cursorUriObjectToPath(workspaceUri) ||
          cursorUriObjectToPath(agentUri) ||
          cursorUriObjectToPath(draftUri),
        createdAt: numberField(row, "createdAt") || numberField(header, "createdAt"),
        isDraft: unknownField(header, "isDraft") === true,
        isSubagent: numberField(row, "isSubagent") === 1 || Boolean(subagentInfo),
        parentSessionId: stringField(subagentInfo, "parentComposerId") || null,
        messages: drafts.map((draft, index) => messageFromParts(draft.role, draft.content, draft.timestamp, index)),
        hasVisibleConversation: visibleIds !== undefined,
        executionEnvironmentHint: cursorSshEnvironmentHint(workspaceUri, agentUri, draftUri),
      });
    }
  } catch {
    return new Map();
  } finally {
    db.close();
  }

  return metadata;
}

function cursorTranscriptRowsForVisibleBranch(
  rows: unknown[],
  visibleMessages: SessionMessage[],
): unknown[] | null {
  const visiblePrompts = visibleMessages
    .filter((message) => message.role === "user")
    .map((message) => message.content.trim());
  if (visiblePrompts.length === 0) return [];

  const turns: Array<{ rowIndex: number; prompt: string }> = [];
  for (const [rowIndex, row] of rows.entries()) {
    const prompt = sourceMessages([row], "cursor")
      .find((message) => message.role === "user")
      ?.content.trim();
    if (prompt) turns.push({ rowIndex, prompt });
  }

  // Cursor appends replacement turns after discarded ones. Match backwards so
  // repeated prompts resolve to the latest visible branch.
  const visibleTurnRows = new Set<number>();
  let turnIndex = turns.length - 1;
  for (let visibleIndex = visiblePrompts.length - 1; visibleIndex >= 0; visibleIndex -= 1) {
    while (turnIndex >= 0 && turns[turnIndex].prompt !== visiblePrompts[visibleIndex]) {
      turnIndex -= 1;
    }
    if (turnIndex < 0) return null;
    visibleTurnRows.add(turns[turnIndex].rowIndex);
    turnIndex -= 1;
  }

  const filtered: unknown[] = [];
  const turnRows = new Set(turns.map((turn) => turn.rowIndex));
  let includeTurn = false;
  for (const [rowIndex, row] of rows.entries()) {
    if (turnRows.has(rowIndex)) includeTurn = visibleTurnRows.has(rowIndex);
    if (includeTurn) filtered.push(row);
  }
  return filtered;
}

export function loadCursorTranscriptFile(
  filePath: string,
  stat = safeStat(filePath),
  workspacePathMap?: ReadonlyMap<string, string>,
  visibleMessages?: SessionMessage[],
): LoadedSession | null {
  const rows = readJsonl(filePath);
  if (rows.length === 0) return null;

  const { workspaceSlug, sessionId, isSubagent, parentSessionId } = parseCursorTranscriptPath(filePath);
  const rawId = sessionId;
  const visibleRows = visibleMessages === undefined
    ? rows
    : cursorTranscriptRowsForVisibleBranch(rows, visibleMessages);
  const messages = visibleRows === null
    ? (visibleMessages ?? sourceMessages(rows, "cursor"))
    : sourceMessages(visibleRows, "cursor");
  const traceEvents = visibleRows === null ? [] : traceEventsFromCursorRows(visibleRows);
  const question = firstQuestion(messages);
  const projectPath =
    rows.map((row) => (isRecord(row) ? firstStringField(row, ["cwd", "projectPath", "project_path", "workspacePath", "workspace_path"]) : "")).find(Boolean) ||
    decodeCursorWorkspaceSlug(workspaceSlug, workspacePathMap);
  const firstTs = cursorTimestampMsFromRows(rows) || stat.mtimeMs;
  const session = createIndexedSession({
    keyPrefix: "cursor",
    rawId,
    source: "cursor-agent",
    projectPath,
    filePath,
    originalTitle: cleanTitle(question) || rawId,
    firstQuestion: cleanTitle(question),
    timestamp: firstTs,
    stat,
    isSubagent,
    parentSessionId,
  });

  return {
    session: {
      ...session,
      sessionKey: workspaceSlug ? `cursor:${workspaceSlug}:${rawId}` : session.sessionKey,
    },
    messages,
    traceEvents,
  };
}

export function loadCursorAgentSessions(cursorDir = path.join(os.homedir(), ".cursor"), options: SessionLoadOptions = {}): LoadedSession[] {
  return [...loadCursorAgentSessionsIterator(cursorDir, options)];
}

export function* loadCursorAgentSessionsIterator(cursorDir = path.join(os.homedir(), ".cursor"), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsDir = path.join(cursorDir, "projects");
  const stateDbPath = cursorWorkspaceStateDbPath(cursorDir, options.cursorStateDbPath);
  const stateDbStat = cursorDatabaseStat(stateDbPath);
  const composerMetadata = loadCursorComposerMetadata(stateDbPath);
  const workspacePathMap = options.cursorWorkspacePathMap ?? loadCursorWorkspacePathMap(cursorDir, stateDbPath);
  const transcriptSessionIds = new Set<string>();

  if (fs.existsSync(projectsDir)) {
    for (const filePath of walkJsonlFiles(projectsDir)) {
      if (!filePath.includes(`${path.sep}agent-transcripts${path.sep}`)) continue;
      const transcriptPath = parseCursorTranscriptPath(filePath);
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, stateDbStat.mtimeMs)) {
        transcriptSessionIds.add(transcriptPath.sessionId);
        continue;
      }
      const header = composerMetadata.get(transcriptPath.sessionId);
      const loaded = loadCursorTranscriptFile(
        filePath,
        stat,
        workspacePathMap,
        header?.hasVisibleConversation ? header.messages : undefined,
      );
      if (!loaded) continue;
      transcriptSessionIds.add(transcriptPath.sessionId);
      if (header) {
        loaded.session = {
          ...loaded.session,
          projectPath: normalizeProjectPath(header.projectPath || loaded.session.projectPath),
          originalTitle: header.title || loaded.session.originalTitle,
          timestamp: header.createdAt || loaded.session.timestamp,
          isSubagent: header.isSubagent || loaded.session.isSubagent,
          parentSessionId: header.parentSessionId || loaded.session.parentSessionId,
          storageEnvironmentId: "local",
        };
        loaded.executionEnvironmentHint = header.executionEnvironmentHint;
      }
      yield loaded;
    }
  }

  for (const header of composerMetadata.values()) {
    if (transcriptSessionIds.has(header.composerId)) continue;
    if (header.messages.length === 0) continue;
    const question = cleanTitle(firstQuestion(header.messages));
    if (header.isDraft && !header.title && !question) continue;
    const workspaceSlug = encodeCursorWorkspaceSlug(header.projectPath);
    const session = createIndexedSession({
      keyPrefix: "cursor",
      rawId: header.composerId,
      source: "cursor-agent",
      projectPath: header.projectPath,
      filePath: stateDbPath,
      originalTitle: header.title || question || header.composerId,
      firstQuestion: question,
      timestamp: header.createdAt,
      stat: stateDbStat,
      isSubagent: header.isSubagent,
      parentSessionId: header.parentSessionId,
    });
    yield {
      session: {
        ...session,
        sessionKey: `cursor:${workspaceSlug}:${header.composerId}`,
        storageEnvironmentId: "local",
      },
      messages: header.messages,
      executionEnvironmentHint: header.executionEnvironmentHint,
    };
  }
}
