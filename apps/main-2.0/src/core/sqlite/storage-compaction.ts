import fs from "node:fs";
import path from "node:path";
import type { SqliteDatabase, SqliteQueryable } from "./database";
import { resetHanIndex } from "./han-search";
import { packSpanPayload, packTracePayload, RAW_EVENT_PACK_MIN_LENGTH, SPAN_PACK_MIN_LENGTH } from "./span-payload";

/** What is left: rows to pack, free pages to return to the file system, or nothing. */
export type StorageCompactionState = "payloads" | "space" | "done";

// One batch holds the write lock, so it stays well below the busy timeout of other connections.
const BATCH_ROWS = 200;
const FTS_TABLES = ["sessions_fts", "session_turns_fts", "memory_cards_fts", "ssh_search_fts"];
const SQLITE_CORRUPT_VTAB = 267;

interface Batch {
  /** Lowest rowid visited, or null when the table is finished. */
  lowest: number | null;
}

function packSpans(tx: SqliteQueryable, fromRowid: number): Batch {
  const rows = tx.all<{ rowid: number; input: string | null; output: string | null; error: string | null; large: number }>(
    `select rowid, large,
        case when large then input end as input, case when large then output end as output, case when large then error end as error
      from (
        select rowid, input, output, error,
          payload_summary is null and (length(input) > ${SPAN_PACK_MIN_LENGTH} or length(output) > ${SPAN_PACK_MIN_LENGTH}) as large
        from trace_spans where rowid <= ? order by rowid desc limit ${BATCH_ROWS}
      )`,
    fromRowid,
  );
  for (const row of rows) {
    if (!row.large) continue;
    const parse = (value: string | null) => value === null ? null : JSON.parse(value) as Record<string, unknown>;
    const packed = packSpanPayload(parse(row.input), parse(row.output), row.error);
    if (packed.summary === null) continue;
    tx.run("update trace_spans set input = ?, output = ?, payload_summary = ? where rowid = ?",
      packed.input, packed.output, packed.summary, row.rowid);
  }
  return { lowest: rows.at(-1)?.rowid ?? null };
}

function packTraceEvents(tx: SqliteQueryable, fromRowid: number): Batch {
  const rows = tx.all<{ rowid: number; payload: string | null }>(
    `select rowid, case when kind = 'trace' and typeof(payload) = 'text' and length(payload) > ${RAW_EVENT_PACK_MIN_LENGTH}
        then payload end as payload
      from session_raw_events where rowid <= ? order by rowid desc limit ${BATCH_ROWS}`,
    fromRowid,
  );
  for (const row of rows) {
    if (row.payload === null) continue;
    const packed = packTracePayload(row.payload, (JSON.parse(row.payload) as { eventType?: unknown }).eventType);
    if (typeof packed !== "string") tx.run("update session_raw_events set payload = ? where rowid = ?", packed, row.rowid);
  }
  return { lowest: rows.at(-1)?.rowid ?? null };
}

function pragmaNumber(database: SqliteDatabase, name: string): number {
  return Number(Object.values(database.get(`pragma ${name}`)!)[0]);
}

/** Windows cannot truncate a file another connection maps, and SQLite reports that VACUUM as a success. */
function hasUnusedTail(database: SqliteDatabase): boolean {
  if (database.filePath === ":memory:") return false;
  const usedBytes = pragmaNumber(database, "page_count") * pragmaNumber(database, "page_size");
  return fs.statSync(database.filePath).size > usedBytes * 1.25;
}

function reclaimFreePages(database: SqliteDatabase): void {
  const pragma = (name: string) => pragmaNumber(database, name);
  const liveBytes = (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
  if (database.filePath !== ":memory:") {
    // VACUUM builds a full copy and then writes it through the WAL.
    const disk = fs.statfsSync(path.dirname(database.filePath));
    if (disk.bavail * disk.bsize < liveBytes * 2.2) {
      throw new Error("Not enough free disk space to shrink the session index.");
    }
  }
  // Connections default to in-memory temporary storage, which would hold the whole copy in RAM.
  database.exec("PRAGMA temp_store = FILE");
  database.exec("VACUUM");
  // SQLite does not promise stable rowids across VACUUM, and external-content FTS tables join on them.
  for (const table of FTS_TABLES) {
    try {
      database.exec(`INSERT INTO ${table}(${table}, rank) VALUES ('integrity-check', 1)`);
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== SQLITE_CORRUPT_VTAB) throw error;
      database.exec(`INSERT INTO ${table}(${table}) VALUES ('rebuild')`);
    }
  }
  resetHanIndex(database);
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  if (hasUnusedTail(database)) throw new Error("Another connection kept the session index file from shrinking.");
}

/**
 * Packs tool payloads written before version 21, newest first, then shrinks the file.
 * Progress is committed with every batch, so an interrupted run continues where it stopped.
 * Shrinking blocks other writers for its whole duration; callers pass `reclaimSpace` only
 * when no desktop is connected.
 */
export function compactStorage(
  database: SqliteDatabase,
  options: { budgetMs: number; reclaimSpace: boolean },
): StorageCompactionState {
  const deadline = performance.now() + options.budgetMs;
  const nextRowid = (step: string) =>
    database.get<{ next_rowid: number }>("select next_rowid from storage_compaction where step = ?", step)?.next_rowid;
  for (const [step, packBatch] of [["trace_spans", packSpans], ["session_raw_events", packTraceEvents]] as const) {
    for (let from = nextRowid(step); from !== undefined; from = nextRowid(step)) {
      if (performance.now() >= deadline) return "payloads";
      const start = from;
      database.transactionSync((tx) => {
        const { lowest } = packBatch(tx, start);
        if (lowest === null) tx.run("delete from storage_compaction where step = ?", step);
        else tx.run("update storage_compaction set next_rowid = ? where step = ?", lowest - 1, step);
      });
    }
  }
  // Earlier versions could record this step as finished without shrinking the file.
  if (nextRowid("space") === undefined && !hasUnusedTail(database)) return "done";
  if (!options.reclaimSpace) return "space";
  reclaimFreePages(database);
  database.run("delete from storage_compaction where step = 'space'");
  return "done";
}
