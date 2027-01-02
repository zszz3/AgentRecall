import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { createRequire } from "node:module";
import type { DatabaseSync as Database } from "node:sqlite";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: typeof Database };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isGuardianTag(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "guardian";
}

/**
 * Matches Codex's automated safety-review subagent (`approvals_reviewer = "guardian_subagent"` / `"auto_review"`),
 * while preserving user-spawned `thread_spawn` subagent sessions.
 */
export function isCodexGuardianReviewSource(source: unknown): boolean {
  if (isGuardianTag(source) || source === "guardian_review") return true;
  if (!isPlainObject(source)) return false;
  const { subagent, internal } = source;
  if (isGuardianTag(subagent) || isGuardianTag(internal)) return true;
  if (isPlainObject(subagent) && (isGuardianTag(subagent.other) || "guardian" in subagent)) return true;
  if (isPlainObject(internal) && (isGuardianTag(internal.other) || "guardian" in internal)) return true;
  return false;
}

/**
 * Resolves a shared SQLite source to this thread's surviving rollout. Raw-file
 * consumers must never interpret the shared database as JSONL or read a
 * different thread just because its path appeared in external metadata.
 */
export function resolveCodexSqliteRolloutPath(filePath: string, rawId: string): string | null {
  const statePath = path.join(path.dirname(filePath), "state_5.sqlite");
  if (!fs.existsSync(statePath)) return null;
  const state = new DatabaseSync(statePath, { readOnly: true });
  try {
    const row = state.prepare("SELECT * FROM threads WHERE id = ?").get(rawId);
    const source = text(row?.source);
    const sourceValue: unknown = source.startsWith("{") ? parseHistoryJson(source) : source;
    if (isCodexGuardianReviewSource(sourceValue) || isCodexGuardianReviewSource(row?.thread_source)) return null;
    const rolloutPath = text(row?.rollout_path);
    if (!rolloutPath.endsWith(".jsonl")) return null;
    let descriptor: number;
    try { descriptor = fs.openSync(rolloutPath, "r"); }
    catch (error) {
      // Compacted or removed rollouts cannot supply their original context.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const chunks: Buffer[] = [];
      let offset = 0;
      while (true) {
        const chunk = Buffer.allocUnsafe(4096);
        const length = fs.readSync(descriptor, chunk, 0, chunk.length, offset);
        if (length === 0) break;
        const newline = chunk.subarray(0, length).indexOf(10);
        chunks.push(chunk.subarray(0, newline < 0 ? length : newline));
        offset += length;
        if (newline >= 0) break;
      }
      const header = parseHistoryJson(Buffer.concat(chunks).toString("utf8"));
      const payload = header && typeof header === "object" && "type" in header && header.type === "session_meta"
        && "payload" in header ? header.payload : null;
      if (isPlainObject(payload) && (isCodexGuardianReviewSource(payload.source) || isCodexGuardianReviewSource(payload.thread_source))) {
        return null;
      }
      const id = payload && typeof payload === "object"
        ? ("id" in payload ? payload.id : "session_id" in payload ? payload.session_id : null) : null;
      if (id !== rawId) throw new Error("The Codex rollout belongs to a different conversation.");
      return rolloutPath;
    } finally {
      fs.closeSync(descriptor);
    }
  } finally {
    state.close();
  }
}

export interface CodexSqliteHistory {
  filePath: string;
  rawId: string;
  rolloutPath: string;
  updatedAt: string;
  projectionOffset: number | null;
  skipped?: boolean;
  archived?: boolean;
  tokensUsed?: number;
  model?: string;
  rows: unknown[];
  /** Version of this thread alone: `size` starts from a content hash because all threads share one database file. */
  stat: { mtimeMs: number; size: number };
}

function columns(db: Database, table: string): Set<string> {
  return new Set(db.prepare("PRAGMA table_info(" + table + ")").all().map((row) => String(row.name)));
}

function requireColumns(db: Database, table: string, names: string[]): void {
  const available = columns(db, table);
  if (names.some((name) => !available.has(name))) {
    throw new Error("Unsupported Codex history schema in " + table + ".");
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function number(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function timestamp(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}

function parseHistoryJson(value: string): unknown {
  try { return JSON.parse(value); }
  catch {
    // JSON parser diagnostics can quote private conversation text.
    throw new Error("Invalid JSON in Codex paginated history.");
  }
}

/** Read only the owning header. A fork can include unrelated session_meta rows from its parent. */
function compressedHeader(file: string, size: number, id: string): Record<string, unknown> {
  if (typeof zlib.zstdDecompressSync !== "function") {
    throw new Error("Reading compressed Codex session metadata requires Node.js with Zstandard support.");
  }
  const fd = fs.openSync(file, "r");
  try {
    const input = Buffer.allocUnsafe(Math.min(size, 512 * 1024));
    let length = 0;
    let upper = input.length;
    let end = Math.min(32 * 1024, upper);
    let lower = 0;
    while (end > lower) {
      while (length < end) {
        const read = fs.readSync(fd, input, length, end - length, length);
        if (!read) throw new Error("Codex compressed rollout changed while reading its header.");
        length += read;
      }
      let decoded: Buffer;
      try {
        decoded = zlib.zstdDecompressSync(input.subarray(0, end), {
          finishFlush: zlib.constants.ZSTD_e_flush, maxOutputLength: 1024 * 1024,
        });
      } catch (error) {
        // A highly compressible prefix may contain many blocks past the header.
        if ((error as NodeJS.ErrnoException).code !== "ERR_BUFFER_TOO_LARGE") throw error;
        upper = end - 1;
        end = Math.ceil((lower + upper) / 2);
        continue;
      }
      const newline = decoded.indexOf(10);
      if (newline >= 0 || end === size) {
        const row = parseHistoryJson(decoded.toString("utf8", 0, newline < 0 ? decoded.length : newline));
        if (!isPlainObject(row) || row.type !== "session_meta" || !isPlainObject(row.payload)
          || (row.payload.id ?? row.payload.session_id) !== id) {
          throw new Error("Codex history metadata points to a compressed rollout belonging to a different thread.");
        }
        return row.payload;
      }
      lower = end;
      end = Math.min(upper, end * 2);
    }
    throw new Error("Could not read the Codex compressed rollout header.");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads one committed projection per thread. Connections are read-only, and no
 * cursor or transaction survives a yield. The optional ID also scopes exports
 * so a single-session operation never reads or publishes the whole database.
 */
export function* readCodexSqliteHistory(
  codexDir: string,
  rawId?: string,
  shouldSkip?: (history: CodexSqliteHistory) => boolean,
  options?: { includeArchived?: boolean },
): Generator<CodexSqliteHistory> {
  const filePath = path.join(codexDir, "thread_history_1.sqlite");
  if (!fs.existsSync(filePath)) return;
  const statePath = path.join(codexDir, "state_5.sqlite");
  let history: Database | undefined;
  let state: Database | undefined;
  try {
    history = new DatabaseSync(filePath, { readOnly: true });
    state = new DatabaseSync(statePath, { readOnly: true });
    requireColumns(state, "threads", ["id", "history_mode", "cwd", "title", "rollout_path", "created_at", "updated_at", "archived"]);
    requireColumns(history, "thread_turns", ["thread_id", "turn_id", "rollout_ordinal", "status", "started_at", "completed_at"]);
    requireColumns(history, "thread_items", ["thread_id", "turn_id", "item_id", "rollout_ordinal", "created_at_ms", "item_json"]);
    requireColumns(history, "thread_history_projection_state", ["thread_id", "next_rollout_byte_offset"]);
    const threads = state.prepare(
      "SELECT * FROM threads WHERE history_mode = 'paginated'"
      + (rawId === undefined ? "" : " AND archived = 0 AND id = ?"),
    ).all(...(rawId === undefined ? [] : [rawId]));
    const turnsQuery = history.prepare("SELECT * FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal");
    const projectionQuery = history.prepare("SELECT * FROM thread_history_projection_state WHERE thread_id = ?");
    const itemsQuery = history.prepare(
      "SELECT * FROM thread_items WHERE thread_id = ? ORDER BY rollout_ordinal, item_id",
    );
    const contentHash = (id: string, metadata: unknown[]): number => {
      const hash = createHash("sha256").update(JSON.stringify(metadata));
      const projection = projectionQuery.get(id);
      hash.update(JSON.stringify(projection ?? null));
      for (const turn of turnsQuery.iterate(id)) hash.update(JSON.stringify(turn));
      // Older Codex versions advance the projection without renewing the items revision.
      if (typeof projection?.items_revision !== "string"
        || projection.items_revision_byte_offset !== projection.next_rollout_byte_offset) {
        for (const item of itemsQuery.iterate(id)) hash.update(JSON.stringify(item));
      }
      // 48 bits leave room to add rollout sizes within the safe integer range.
      return hash.digest().readUIntBE(0, 6);
    };
    for (const thread of threads) {
      const id = text(thread.id);
      if (!id) throw new Error("A Codex history thread has no ID.");
      const createdAt = number(thread.created_at_ms, number(thread.created_at) * 1000);
      const updatedAt = number(thread.updated_at_ms, number(thread.updated_at) * 1000);
      const source = text(thread.source);
      const sourceValue: unknown = source.startsWith("{") ? parseHistoryJson(source) : source;
      const isGuardianReview = isCodexGuardianReviewSource(sourceValue) || isCodexGuardianReviewSource(thread.thread_source);
      if (rawId !== undefined && isGuardianReview) continue;
      const payload = {
        id, cwd: text(thread.cwd), title: text(thread.title), history_mode: "paginated",
        originator: text(thread.originator) || (source === "appServer" ? "Codex Desktop" : undefined),
        git: { branch: text(thread.git_branch) || undefined },
        source: sourceValue,
        thread_source: thread.thread_source,
        parent_thread_id: thread.parent_thread_id,
        agent_path: text(thread.agent_path) || undefined,
        forked_from_id: thread.forked_from_id,
        forked_from_ordinal_exclusive: thread.forked_from_ordinal_exclusive,
      };
      const rows: unknown[] = [{ type: "session_meta", timestamp: timestamp(createdAt), payload }];
      const tokensUsed = number(thread.tokens_used, 0);
      const threadModel = text(thread.model).trim() || undefined;
      const snapshot: CodexSqliteHistory = {
        filePath,
        rawId: id,
        rolloutPath: text(thread.rollout_path),
        updatedAt: timestamp(updatedAt),
        projectionOffset: null,
        tokensUsed: tokensUsed > 0 ? tokensUsed : undefined,
        model: threadModel,
        rows,
        stat: { mtimeMs: updatedAt, size: 0 },
      };
      if ((number(thread.archived) !== 0 && !options?.includeArchived) || isGuardianReview) {
        // Suppress surviving rollout files too, without marking this thread as indexed.
        yield { ...snapshot, archived: true };
        continue;
      }
      // Hashed before the content is read, so a concurrent write is picked up by the next scan.
      snapshot.stat.size = contentHash(id, [rows, updatedAt]);
      // Include the compressed sibling in freshness even for indexes built before header support.
      const rollout = snapshot.rolloutPath;
      const candidate = rollout.endsWith(".jsonl") && !fs.existsSync(rollout) ? rollout + ".zst" : rollout;
      const compressed = candidate.endsWith(".jsonl.zst")
        ? fs.statSync(candidate, { throwIfNoEntry: false }) : undefined;
      if (compressed) {
        snapshot.rolloutPath = candidate;
        snapshot.stat = { size: snapshot.stat.size + compressed.size, mtimeMs: Math.max(updatedAt, compressed.mtimeMs) };
      }
      if (shouldSkip?.(snapshot)) {
        yield { ...snapshot, skipped: true };
        continue;
      }
      if (compressed) {
        const header = compressedHeader(snapshot.rolloutPath, compressed.size, id);
        if (isCodexGuardianReviewSource(header.source) || isCodexGuardianReviewSource(header.thread_source)) {
          if (rawId === undefined) yield { ...snapshot, archived: true };
          continue;
        }
        if (typeof header.thread_source === "string") payload.thread_source ??= header.thread_source;
        if (typeof header.parent_thread_id === "string") payload.parent_thread_id ??= header.parent_thread_id;
        if (typeof header.forked_from_id === "string") payload.forked_from_id ??= header.forked_from_id;
        if (payload.forked_from_id === header.forked_from_id && typeof header.forked_from_ordinal_exclusive === "number") {
          payload.forked_from_ordinal_exclusive ??= header.forked_from_ordinal_exclusive;
        }
      }
      history.exec("BEGIN");
      let turns: Record<string, unknown>[];
      let items: Record<string, unknown>[];
      let projectionOffset: number | null;
      try {
        turns = turnsQuery.all(id);
        items = itemsQuery.all(id);
        const projection = projectionQuery.get(id);
        projectionOffset = projection ? number(projection.next_rollout_byte_offset, -1) : null;
        if (projectionOffset !== null && (!Number.isSafeInteger(projectionOffset) || projectionOffset < 0)) {
          throw new Error("Invalid Codex history projection offset.");
        }
      } finally {
        history.exec("ROLLBACK");
      }
      // A not-yet-materialized thread must keep using its durable rollout.
      if (items.length === 0 && projectionOffset === null) continue;
      const events: { ordinal: number; order: number; row: unknown }[] = [];
      const lastOrdinalByTurn = new Map<string, number>();
      for (const item of items) {
        const turnId = text(item.turn_id);
        lastOrdinalByTurn.set(turnId, Math.max(lastOrdinalByTurn.get(turnId) ?? 0, number(item.rollout_ordinal)));
      }
      for (const turn of turns) {
        const turnId = text(turn.turn_id);
        if (!turnId) throw new Error("A Codex history turn has no ID.");
        const startedAt = number(turn.started_at, createdAt / 1000);
        const completedAt = number(turn.completed_at, updatedAt / 1000);
        events.push({
          ordinal: number(turn.rollout_ordinal), order: 0,
          row: { type: "event_msg", timestamp: timestamp(startedAt * 1000),
            payload: { type: "task_started", turn_id: turnId, started_at: startedAt } },
        });
        const status = text(turn.status);
        if (status === "inProgress") continue;
        if (!["completed", "interrupted", "failed"].includes(status)) {
          throw new Error("Unsupported Codex turn status.");
        }
        const lastItemOrdinal = Math.max(lastOrdinalByTurn.get(turnId) ?? 0, number(turn.rollout_ordinal));
        events.push({
          ordinal: number(turn.rollout_end_ordinal, lastItemOrdinal), order: 2,
          row: { type: "event_msg", timestamp: timestamp(completedAt * 1000),
            payload: {
              type: status === "interrupted" ? "turn_aborted" : "task_complete",
              turn_id: turnId, started_at: startedAt, completed_at: completedAt,
              duration_ms: turn.duration_ms,
              error: status === "failed" ? parseHistoryJson(text(turn.error_json) || '{"message":"Turn failed"}') : undefined,
            } },
        });
      }
      for (const item of items) {
        const parsed = parseHistoryJson(text(item.item_json));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
          || !("type" in parsed) || typeof parsed.type !== "string"
          || !("id" in parsed) || !text(item.item_id) || parsed.id !== item.item_id || !text(item.turn_id)) {
          throw new Error("Invalid Codex history item.");
        }
        const created = number(item.created_at_ms, createdAt);
        events.push({
          ordinal: number(item.rollout_ordinal), order: 1,
          row: { type: "event_msg", timestamp: timestamp(created),
            payload: {
              type: "item_completed", turn_id: text(item.turn_id),
              started_at_ms: item.started_at_ms, completed_at_ms: item.completed_at_ms,
              item: parsed,
            } },
        });
      }
      events.sort((left, right) => left.ordinal - right.ordinal || left.order - right.order);
      for (const event of events) rows.push(event.row);
      yield { ...snapshot, projectionOffset };
    }
  } catch (error) {
    throw new Error("Cannot read Codex paginated history at " + filePath + ": "
      + (error instanceof Error ? error.message : String(error)), { cause: error });
  } finally {
    try { state?.close(); }
    finally { history?.close(); }
  }
}
