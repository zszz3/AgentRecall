import type { SqliteDatabase } from "./database";

// Node 22 truncates SQLite TEXT arguments at NUL. Pass UTF-8 bytes instead.
const decoder = new TextDecoder();

export function hanBigrams(bytes: unknown): string {
  if (!ArrayBuffer.isView(bytes)) throw new TypeError("Expected search_text as a blob");
  const text = decoder.decode(bytes);
  const terms = new Set<string>();
  for (const [run] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    let previous = "";
    for (const point of run) {
      if (previous) terms.add(previous + point);
      previous = point;
    }
  }
  return [...terms].join(" ");
}

/** Install once on an idle experiment copy. Every writer needs han_bigrams. */
export function installPrototype(db: SqliteDatabase): void {
  db.transactionSync((tx) => {
    tx.exec(`
      CREATE VIRTUAL TABLE session_turns_han USING fts5(
        terms, content='', contentless_delete=1, detail=none, tokenize='ascii'
      );
      INSERT INTO session_turns_han(rowid, terms)
        SELECT rowid, han_bigrams(CAST(search_text AS BLOB)) FROM session_turns;

      CREATE TRIGGER session_turns_han_ai AFTER INSERT ON session_turns BEGIN
        INSERT INTO session_turns_han(rowid, terms) VALUES (new.rowid, han_bigrams(CAST(new.search_text AS BLOB)));
      END;
      CREATE TRIGGER session_turns_han_ad AFTER DELETE ON session_turns BEGIN
        DELETE FROM session_turns_han WHERE rowid = old.rowid;
      END;
      CREATE TRIGGER session_turns_han_au AFTER UPDATE ON session_turns
      WHEN old.rowid != new.rowid OR old.search_text != new.search_text BEGIN
        DELETE FROM session_turns_han WHERE rowid = old.rowid;
        INSERT INTO session_turns_han(rowid, terms) VALUES (new.rowid, han_bigrams(CAST(new.search_text AS BLOB)));
      END;
    `);
  });
}
