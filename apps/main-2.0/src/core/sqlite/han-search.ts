import { setImmediate } from "node:timers/promises";
import type { SqliteDatabase } from "./database";

function hanTerms(text: string): string {
  const terms = new Set<string>();
  for (const [run] of text.matchAll(/\p{Script=Han}+/gu)) {
    let previous = "";
    for (const point of run) {
      terms.add(point);
      if (previous) terms.add(previous + point);
      previous = point;
    }
  }
  return [...terms].join(" ");
}

/** Queue every turn again when turn rowids may have changed; a contentless index cannot be verified. */
export function resetHanIndex(db: SqliteDatabase): void {
  db.transactionSync((tx) => {
    tx.run("insert into session_turns_han(session_turns_han) values ('delete-all')");
    tx.run("delete from session_turns_han_pending");
    tx.run("insert into session_turns_han_pending select rowid from session_turns");
  });
}

/** The index worker owns one connection. Release the writer lock between batches. */
export async function indexPendingHanTurns(db: SqliteDatabase): Promise<void> {
  const end = db.get<{ id: number }>("select turn_rowid id from session_turns_han_pending order by turn_rowid desc limit 1");
  if (!end) return;
  const decoder = new TextDecoder();
  let cursor = Number.MIN_SAFE_INTEGER;
  while (cursor < end.id) {
    const next = db.transactionSync((tx) => {
      let last: number | null = null;
      let bytes = 0;
      // Read bytes because node:sqlite truncates TEXT at embedded NULs.
      for (const row of db.iterate<{ id: number; text: Uint8Array }>(`
        select pending.turn_rowid id, cast(turns.search_text as blob) text
        from session_turns_han_pending pending
        cross join session_turns turns on turns.rowid = pending.turn_rowid
        where pending.turn_rowid > ? and pending.turn_rowid <= ?
        order by pending.turn_rowid limit 64
      `, cursor, end.id)) {
        const terms = hanTerms(decoder.decode(row.text));
        if (terms) tx.run("insert into session_turns_han(rowid, terms) values (?, ?)", row.id, terms);
        last = row.id;
        bytes += row.text.byteLength;
        if (bytes >= 256 * 1024) break;
      }
      if (last !== null) {
        tx.run("delete from session_turns_han_pending where turn_rowid > ? and turn_rowid <= ?",
          cursor, last);
      }
      return last;
    });
    if (next === null || next === end.id) return;
    cursor = next;
    await setImmediate();
  }
}
