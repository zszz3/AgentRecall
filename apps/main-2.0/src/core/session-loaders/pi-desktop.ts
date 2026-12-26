import * as fs from "node:fs";
import * as path from "node:path";

import { cleanTitle, isMeaningfulUserMessage } from "../format-adapters";
import type { LoadedSession, ModelCallChange, SessionMessage, SessionTraceStatus, TokenUsageEvent } from "../types";
import {
  createIndexedSession,
  messageFromParts,
  normalizeTraceTitle,
  positiveReportedCostUsd,
  readOnlyDatabase,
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
  shouldSkipFile,
  stringField,
  stringifyDetail,
  tokenEvent,
  tokenUsageFromEvents,
  unknownField,
  type SessionLoadOptions,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./common";

const PI_DESKTOP_DIR = ".pi-desktop";
const PI_DESKTOP_APP_NAME = "PI-Desktop";
const REMOTE_PROJECT_PREFIX = "remote-project:";

/**
 * Mirrors PI-Desktop's packaged data-root resolution: an absolute `PI_DESKTOP_DATA_DIR` wins, then
 * `roots.data` from `<userData>/storage-location.json`, then `~/.pi-desktop`. The development build
 * (`~/.pi-desktop-dev`) is deliberately not discovered.
 */
export function resolvePiDesktopDataDir(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.PI_DESKTOP_DATA_DIR?.trim();
  if (explicit && path.isAbsolute(explicit)) return path.resolve(explicit);
  const userDataDir = platform === "darwin"
    ? path.join(homeDir, "Library", "Application Support", PI_DESKTOP_APP_NAME)
    : platform === "win32"
      ? path.join(env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming"), PI_DESKTOP_APP_NAME)
      : path.join(env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config"), PI_DESKTOP_APP_NAME);
  return storageLocationDataRoot(path.join(userDataDir, "storage-location.json")) ?? path.join(homeDir, PI_DESKTOP_DIR);
}

function storageLocationDataRoot(filePath: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    // ENOENT is the normal case: PI-Desktop only writes this file after the user relocates its data.
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // PI-Desktop itself falls back to the default root when this preference file is unreadable.
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  const data = stringField(objectField(parsed, "roots"), "data");
  return data && path.isAbsolute(data) ? data : null;
}

function piDesktopDatabaseStat(dbPath: string): VirtualSessionFileStat {
  const database = safeStat(dbPath);
  const wal = safeStat(`${dbPath}-wal`);
  return { mtimeMs: Math.max(database.mtimeMs, wal.mtimeMs), size: database.size + wal.size };
}

function isSubagentRow(meta: Record<string, unknown> | null): boolean {
  return Boolean(stringField(meta, "agentName") && stringField(meta, "parentToolCallId"));
}

function toolStatus(value: string): SessionTraceStatus {
  if (value === "success") return "completed";
  if (value === "error") return "failed";
  if (value === "denied") return "aborted";
  if (value === "running") return "running";
  return "unknown";
}

/** One usage record per physical request; aggregated snapshots list their requests in `operations`. */
function usageOperations(usage: Record<string, unknown>): Record<string, unknown>[] {
  const operations = unknownField(usage, "operations");
  if (Array.isArray(operations) && operations.length > 0) return operations.filter(isRecord);
  return [usage];
}

const MAX_CHANGED_TOOL_NAMES = 5;

/** Which parts of the request a system record changes, without its prompt text and tool schemas. */
function systemRecordChange(modelSystem: unknown): ModelCallChange | null {
  let record: unknown;
  try {
    record = JSON.parse(stringField(modelSystem, "messageJson"));
  } catch {
    // Older records carry no payload; without one there is nothing to name.
    return null;
  }
  const toolsAdded = unknownField(record, "toolsAdded");
  const toolsRemoved = unknownField(record, "toolsRemoved");
  const added = Array.isArray(toolsAdded) ? toolsAdded : [];
  const removed = Array.isArray(toolsRemoved) ? toolsRemoved.length : 0;
  // Every Skill is its own section (`skill:<id>`); which one changed does not matter here.
  const sections = [...new Set(Object.keys(objectField(record, "sections") ?? {}).map((name) => name.split(":", 1)[0]!))];
  if (added.length === 0 && removed === 0 && sections.length === 0) return null;
  return {
    ...(added.length > 0 ? { toolsAdded: added.length, toolNames: added.map((tool) => stringField(tool, "name")).filter(Boolean) } : {}),
    ...(removed > 0 ? { toolsRemoved: removed } : {}),
    ...(sections.length > 0 ? { sections } : {}),
  };
}

function mergeChanges(left: ModelCallChange | null, right: ModelCallChange | null): ModelCallChange | null {
  if (!left || !right) return left ?? right;
  const toolsAdded = (left.toolsAdded ?? 0) + (right.toolsAdded ?? 0);
  const toolsRemoved = (left.toolsRemoved ?? 0) + (right.toolsRemoved ?? 0);
  const sections = [...new Set([...left.sections ?? [], ...right.sections ?? []])];
  return {
    ...(toolsAdded > 0 ? { toolsAdded, toolNames: [...left.toolNames ?? [], ...right.toolNames ?? []] } : {}),
    ...(toolsRemoved > 0 ? { toolsRemoved } : {}),
    ...(sections.length > 0 ? { sections } : {}),
    ...(left.provider || right.provider ? { provider: true } : {}),
  };
}

function putUsageEvents(
  entries: Map<string, TokenUsageEvent>,
  usage: Record<string, unknown>,
  fallbackKey: string,
  fallbackModel: string,
  timestamp: number,
  { conversationId, contextChange }: Pick<TokenUsageEvent, "conversationId" | "contextChange"> = {},
): void {
  for (const [index, record] of usageOperations(usage).entries()) {
    const reasoning = Math.max(0, numberField(record, "reasoningTokens"));
    const model = stringField(record, "modelId").trim() || fallbackModel;
    const cost = stringField(record, "costStatus") !== "unknown"
      ? positiveReportedCostUsd(unknownField(objectField(record, "cost"), "total"))
      : null;
    putTokenEvent(entries, {
      ...tokenEvent(
        timestamp,
        stringField(record, "operationId") || `${fallbackKey}:${index}`,
        Math.max(0, numberField(record, "inputTokens")),
        // PI-Desktop's output count includes reasoning; AgentRecall buckets are exclusive.
        Math.max(0, numberField(record, "outputTokens") - reasoning),
        Math.max(0, numberField(record, "cacheReadTokens")),
        reasoning,
        Math.max(0, numberField(record, "cacheWriteTokens")),
      ),
      ...(model ? { model } : {}),
      ...(cost !== null ? { estimatedCostUsd: cost } : {}),
      ...(conversationId ? { conversationId } : {}),
      // Later requests of the same row already ran with the change.
      ...(contextChange && index === 0 ? { contextChange } : {}),
    });
  }
}

function toolResultText(result: unknown): string {
  const content = unknownField(result, "content");
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((item) => (isRecord(item) && stringField(item, "type") === "text" ? [stringField(item, "text")] : []))
    .filter(Boolean)
    .join("\n");
}

interface PiDesktopTranscript {
  messages: SessionMessage[];
  traceDrafts: TraceEventDraft[];
  tokenEvents: Map<string, TokenUsageEvent>;
}

/** Returns null when the file is unreadable so the caller can fall back to the database projection. */
function readPiDesktopTranscript(filePath: string, sessionModel: string): PiDesktopTranscript | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const rows = new Map<string, Record<string, unknown>>();
  const traceDrafts: TraceEventDraft[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // PI-Desktop appends line by line; a half-written tail line is retried on the next index pass.
      continue;
    }
    if (!isRecord(parsed)) continue;
    // Schema 2 moves binary payloads into this envelope and leaves null placeholders behind.
    delete parsed.binaryStorage;
    const type = stringField(parsed, "type");
    if (type === "message") {
      const id = stringField(parsed, "id");
      if (id) rows.set(id, parsed);
    } else if (type === "compaction") {
      traceDrafts.push({
        kind: "event",
        source: "pi-desktop",
        title: "Context compaction",
        detail: stringField(parsed, "summary"),
        timestamp: timestampString(unknownField(parsed, "createdAt")),
        callId: null,
        eventType: "pi-desktop.compaction",
        status: null,
      });
    }
  }

  const messages: SessionMessage[] = [];
  const tokenEvents = new Map<string, TokenUsageEvent>();
  const lastRoute = new Map<string, { model: string; provider: string }>();
  let hasStartingPrompt = false;
  let pendingChange: ModelCallChange | null = null;
  for (const [id, row] of rows) {
    const meta = objectField(row, "meta");
    const modelSystem = unknownField(meta, "modelSystem");
    if (modelSystem) {
      // The first record is the prompt the session starts with, not a change to it.
      if (hasStartingPrompt) pendingChange = mergeChanges(pendingChange, systemRecordChange(modelSystem));
      hasStartingPrompt = true;
      continue;
    }
    if (stringField(meta, "status") === "streaming") continue;
    const role = stringField(row, "role");
    const createdAt = timestampString(unknownField(row, "createdAt"));
    const usage = objectField(meta, "usage");
    if (usage) {
      const conversationId = isSubagentRow(meta) ? stringField(meta, "parentToolCallId") : "";
      const model = stringField(meta, "modelId").trim() || sessionModel;
      const provider = stringField(meta, "providerId");
      const previous = lastRoute.get(conversationId);
      lastRoute.set(conversationId, { model, provider });
      let change: ModelCallChange | null = previous?.model === model && provider && previous.provider && previous.provider !== provider
        ? { provider: true }
        : null;
      if (!conversationId) {
        change = mergeChanges(pendingChange, change);
        pendingChange = null;
      }
      if (change?.toolNames) change = { ...change, toolNames: change.toolNames.slice(0, MAX_CHANGED_TOOL_NAMES) };
      putUsageEvents(tokenEvents, usage, id, model, timestampMs(createdAt), {
        ...(conversationId ? { conversationId } : {}),
        ...(change ? { contextChange: change } : {}),
      });
    }
    // Inline Task-subagent rows are billed to this session but are not part of its conversation.
    if (isSubagentRow(meta)) continue;

    const blocks = unknownField(row, "blocks");
    const textParts: string[] = [];
    for (const block of Array.isArray(blocks) ? blocks.filter(isRecord) : []) {
      const blockType = stringField(block, "type");
      if (blockType === "text") {
        const blockText = stringField(block, "text");
        if (blockText.trim()) textParts.push(blockText);
      } else if (blockType === "thinking") {
        const thinking = stringField(block, "text");
        if (!thinking.trim()) continue;
        traceDrafts.push({
          kind: "event",
          source: "pi-desktop",
          title: "Thinking",
          detail: thinking,
          timestamp: createdAt,
          callId: null,
          eventType: "pi-desktop.thinking",
          status: null,
        });
      } else if (blockType === "tool_call") {
        const name = stringField(block, "name") || stringField(row, "toolName") || "tool";
        const input = unknownField(block, "args");
        const result = unknownField(block, "result");
        const durationMs = numberField(block, "durationMs");
        traceDrafts.push({
          kind: "tool_call",
          source: "pi-desktop",
          title: normalizeTraceTitle(name, firstStringField(input, ["command", "path", "file_path", "query", "url", "description"])),
          detail: stringifyDetail({ input, output: toolResultText(result) || result }),
          timestamp: createdAt,
          callId: stringField(block, "callId") || null,
          eventType: "tool",
          status: toolStatus(stringField(block, "status")),
          ...(durationMs > 0 ? { attributes: { durationMs } } : {}),
        });
      }
    }

    if (role !== "user" && role !== "assistant") continue;
    const content = textParts.join("\n");
    if (!content || (role === "user" && !isMeaningfulUserMessage(content))) continue;
    messages.push(messageFromParts(role, content, createdAt, messages.length));
  }
  return { messages, traceDrafts, tokenEvents };
}

/** Database projection for sessions whose transcript file is missing: visible text plus per-turn usage. */
function readPiDesktopDatabaseTranscript(
  db: import("node:sqlite").DatabaseSync,
  rawId: string,
  sessionModel: string,
): PiDesktopTranscript {
  const messages: SessionMessage[] = [];
  const tokenEvents = new Map<string, TokenUsageEvent>();
  if (sqliteHasColumns(db, "messages", ["session_id", "seq", "role", "text", "created_at"])) {
    const streamingFilter = sqliteColumns(db, "messages").has("streaming") ? " AND COALESCE(streaming, 0) = 0" : "";
    const rows = db
      .prepare(`SELECT role, text, created_at FROM messages WHERE session_id = ?${streamingFilter} ORDER BY seq`)
      .all(rawId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const role = stringField(row, "role");
      const content = stringField(row, "text");
      if ((role !== "user" && role !== "assistant") || !content.trim()) continue;
      if (role === "user" && !isMeaningfulUserMessage(content)) continue;
      messages.push(messageFromParts(role, content, timestampString(unknownField(row, "created_at")), messages.length));
    }
  }
  if (sqliteHasColumns(db, "turns", ["id", "session_id", "input_tokens", "output_tokens", "usage_json", "started_at"])) {
    const modelSelect = sqliteColumns(db, "turns").has("model_id") ? ", model_id" : "";
    const rows = db
      .prepare(`SELECT id, input_tokens, output_tokens, usage_json, started_at${modelSelect} FROM turns WHERE session_id = ? ORDER BY started_at`)
      .all(rawId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = stringField(row, "id");
      const timestamp = timestampMs(unknownField(row, "started_at"));
      const model = stringField(row, "model_id").trim() || sessionModel;
      let usage: unknown = null;
      try {
        usage = JSON.parse(stringField(row, "usage_json") || "null");
      } catch {
        // A malformed usage snapshot still leaves the turn's plain token columns below.
        usage = null;
      }
      if (isRecord(usage)) {
        putUsageEvents(tokenEvents, usage, id, model, timestamp);
        continue;
      }
      putUsageEvents(tokenEvents, {
        inputTokens: numberField(row, "input_tokens"),
        outputTokens: numberField(row, "output_tokens"),
      }, id, model, timestamp);
    }
  }
  return { messages, traceDrafts: [], tokenEvents };
}

interface PiDesktopSessionRow {
  rawId: string;
  title: string;
  defaultTitle: boolean;
  model: string;
  projectPath: string;
  createdAt: number;
  updatedAt: number;
  parentSessionId: string | null;
}

function piDesktopSessionRows(db: import("node:sqlite").DatabaseSync): PiDesktopSessionRow[] {
  if (!sqliteHasColumns(db, "sessions", ["id", "title", "project_id", "source", "deleted_at", "last_seq", "created_at", "updated_at"])) {
    return [];
  }
  const columns = sqliteColumns(db, "sessions");
  const titleSource = columns.has("title_source") ? "s.title_source" : "NULL";
  const modelId = columns.has("model_id") ? "s.model_id" : "NULL";
  const projectJoin = sqliteHasColumns(db, "projects", ["id", "path"]);
  // PI-Desktop copies sessions in from Claude Code, Codex, OpenCode and Pi; AgentRecall indexes those originals.
  const importFilter = sqliteHasColumns(db, "session_import_origins", ["session_id"])
    ? " AND s.id NOT IN (SELECT session_id FROM session_import_origins)"
    : "";
  const parentSelect = sqliteHasColumns(db, "session_collaboration_links", ["session_id", "created_by_session_id"])
    ? "(SELECT created_by_session_id FROM session_collaboration_links l WHERE l.session_id = s.id)"
    : "NULL";
  const rows = db
    .prepare(
      `
        SELECT s.id, s.title, ${titleSource} AS title_source, ${modelId} AS model_id,
          ${projectJoin ? "p.path" : "NULL"} AS project_path, s.created_at, s.updated_at, ${parentSelect} AS parent_id
        FROM sessions s
        ${projectJoin ? "LEFT JOIN projects p ON p.id = s.project_id" : ""}
        WHERE s.deleted_at IS NULL AND s.source IS NULL AND s.last_seq > 0${importFilter}
        ORDER BY s.updated_at DESC, s.id
      `,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.flatMap((row) => {
    const rawId = stringField(row, "id");
    if (!rawId) return [];
    const projectPath = stringField(row, "project_path");
    return [{
      rawId,
      title: stringField(row, "title").trim(),
      defaultTitle: stringField(row, "title_source") === "default",
      model: stringField(row, "model_id").trim(),
      projectPath: projectPath.startsWith(REMOTE_PROJECT_PREFIX) ? "" : projectPath,
      createdAt: timestampMs(unknownField(row, "created_at")),
      updatedAt: timestampMs(unknownField(row, "updated_at")),
      parentSessionId: stringField(row, "parent_id") || null,
    }];
  });
}

function loadedPiDesktopSession(
  row: PiDesktopSessionRow,
  filePath: string,
  stat: VirtualSessionFileStat,
  transcript: PiDesktopTranscript,
): LoadedSession {
  const tokenEvents = [...transcript.tokenEvents.values()].sort((left, right) => left.timestamp - right.timestamp);
  const question = cleanTitle(firstQuestion(transcript.messages));
  return {
    session: createIndexedSession({
      keyPrefix: "pi-desktop",
      rawId: row.rawId,
      source: "pi-desktop",
      projectPath: row.projectPath,
      filePath,
      originalTitle: (row.defaultTitle ? "" : row.title) || question || row.title || row.rawId,
      firstQuestion: question,
      timestamp: row.updatedAt || row.createdAt || stat.mtimeMs,
      tokenUsage: tokenUsageFromEvents(tokenEvents),
      stat,
      isSubagent: row.parentSessionId !== null,
      parentSessionId: row.parentSessionId,
    }),
    messages: transcript.messages,
    tokenEvents,
    traceEvents: dedupeTraceEvents(transcript.traceDrafts),
  };
}

/**
 * Reads PI-Desktop's session catalogue from `pi.sqlite` (read-only) and each live transcript from
 * `sessions/<id>.jsonl`. Every session reindexes from its own transcript file, with the catalogue's
 * `updated_at` as a dependency so renames and parent links refresh without a transcript change.
 */
export function* loadPiDesktopSessionsIterator(
  dataDir: string,
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const dbPath = path.join(dataDir, "pi.sqlite");
  const db = readOnlyDatabase(dbPath);
  if (!db) return;
  const pending: Array<{ row: PiDesktopSessionRow; filePath: string; stat: VirtualSessionFileStat }> = [];
  const fallbacks: LoadedSession[] = [];
  try {
    if (!sqliteTableExists(db, "sessions")) return;
    let databaseStat: VirtualSessionFileStat | null = null;
    for (const row of piDesktopSessionRows(db)) {
      const filePath = path.join(dataDir, "sessions", `${row.rawId}.jsonl`);
      const stat = safeStat(filePath);
      if (stat.mtimeMs > 0) {
        if (!shouldSkipFile(options, filePath, stat, row.updatedAt, "pi-desktop")) pending.push({ row, filePath, stat });
        continue;
      }
      databaseStat ??= piDesktopDatabaseStat(dbPath);
      if (shouldSkipFile(options, dbPath, databaseStat, row.updatedAt, "pi-desktop")) continue;
      const transcript = readPiDesktopDatabaseTranscript(db, row.rawId, row.model);
      if (transcript.messages.length > 0) fallbacks.push(loadedPiDesktopSession(row, dbPath, databaseStat, transcript));
    }
  } finally {
    db.close();
  }
  yield* fallbacks;
  for (const { row, filePath, stat } of pending) {
    const transcript = readPiDesktopTranscript(filePath, row.model);
    if (transcript && transcript.messages.length > 0) yield loadedPiDesktopSession(row, filePath, stat, transcript);
  }
}
