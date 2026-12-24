import { createHash } from "node:crypto";
import type { SimilarIndexBatch, SimilarMatch, SimilarProgress, SimilarRequest } from "../../shared/ipc/similar-sessions";
import type { SqliteDatabase } from "./database";
import { SqliteSessionSearchRepository } from "./session-search-repository";
import { AUTOMATION_PREFIXES, hydrateSqliteSession, SQLITE_SESSION_SELECT_SQL, type SqliteSessionRow } from "./session-records";

export interface Embedding { vector: Int8Array; norm: number }
export interface QuestionEncoder {
  version: string;
  encode(text: string, query: boolean): Promise<Embedding>;
}

const handoffPrefix = "[Conversation context carried over";

/**
 * Prompts that coding-agent orchestrators inject as user turns. Envelopes without `request` are
 * automation messages and are never indexed; the others wrap a real request that starts on the
 * line after `request` (an empty marker means after the first line). An envelope missing its
 * marker is an unknown variant and is skipped rather than indexed as a whole.
 */
const ENVELOPES: ReadonlyArray<{ prefix: string; request?: string }> = [
  ...AUTOMATION_PREFIXES.map(prefix => ({ prefix })),
  { prefix: handoffPrefix },
  { prefix: "# Files mentioned by the user", request: "## My request" },
  { prefix: "# 划选引用与上下文", request: "## 用户需求与指示" },
  { prefix: "你是专注解答旁问的独立专家", request: "" },
];

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
// Keep the handoff body in a subquery so every envelope check sees the same extracted message.
const handoffEnd = quote("\n[End of prior conversation context. Respond to the user’s message below.]\n");
const lead = "ltrim(body, char(32,9,10,13))";
const initials = [...new Set(ENVELOPES.map(({ prefix }) => [...prefix][0]))].map(quote).join(",");
const questionSql = `(SELECT CASE WHEN substr(${lead},1,1) NOT IN (${initials}) THEN body
${ENVELOPES.map(({ prefix, request }) => {
  const match = `substr(${lead},1,${[...prefix].length}) = ${quote(prefix)}`;
  if (request === undefined) return `WHEN ${match} THEN NULL`;
  const at = `instr(${lead}, ${quote(request)})`;
  return `WHEN ${match} AND ${at} = 0 THEN NULL
    WHEN ${match} THEN substr(${lead}, ${at} + instr(substr(${lead}, ${at}), char(10)))`;
}).join("\n")} ELSE body END FROM (
  SELECT CASE WHEN substr(ltrim(turns.user_text, char(32,9,10,13)),1,${handoffPrefix.length}) = ${quote(handoffPrefix)}
    THEN (SELECT ltrim(substr(history, instr(history, ${handoffEnd}) + length(${handoffEnd})), char(32,9,10,13))
      FROM (SELECT replace(turns.user_text, char(13,10), char(10)) AS history)
      WHERE instr(history, ${handoffEnd}) > 0)
    ELSE turns.user_text END AS body LIMIT 1 OFFSET 0))`;
/** Encoder input for a `question` column: long questions keep their head and tail. */
const inputSql = `CASE WHEN length(question) > 4096 THEN substr(question,1,2048) || ' ' || substr(question,-2048)
  ELSE question END`;
/** Local, non-subagent turns: every turn any local similarity scope can reach. */
const indexedTurnsSql = `FROM session_turns turns NOT INDEXED JOIN local_sessions sessions ON sessions.session_key = turns.session_key
  AND sessions.environment_id = 'local' AND sessions.is_subagent = 0 WHERE turns.synthetic = 0`;

/**
 * Minimum share of the query's IDF weight a question must contain. Below it the overlap is made of
 * common words ("怎么", "一下") and is not evidence of the same topic.
 */
const MIN_TERM_COVERAGE = 0.5;
/** Minimum cosine similarity for a semantic suggestion; unrelated questions score below it. */
const MIN_COSINE = 0.6;
const RESULT_LIMIT = 5;

type Candidate = { key: string; id: string; score: number; digest: string };

function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const token of new Set(text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9_]+/gu) ?? [])) {
    if (!/^\p{Script=Han}/u.test(token)) result.add(token);
    else for (let pos = 1; pos < token.length; pos++) result.add(token.slice(pos - 1, pos + 1));
  }
  return result;
}

function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

function ranked(best: Map<string, Candidate>): Candidate[] {
  return [...best.values()].sort((left, right) => right.score - left.score);
}

function questionIndexProgress(db: SqliteDatabase, version: string): SimilarProgress {
  return db.get<{ done: number; total: number }>(`SELECT count(*) AS total, count(cache.turn_id) AS done
    FROM (SELECT turns.id, ${questionSql} AS question ${indexedTurnsSql}) eligible
    LEFT JOIN question_embeddings cache ON cache.turn_id = eligible.id AND cache.encoder = ?
    WHERE trim(eligible.question) <> ''`, version)!;
}

/**
 * Pass the last unfinished batch only within this run. A missing cursor resumes at the newest
 * row after reconciliation. The encoder is loaded only when work remains.
 */
export async function indexQuestions(
  db: SqliteDatabase, version: string, load: () => Promise<QuestionEncoder>, limit: number,
  previous?: SimilarIndexBatch,
): Promise<SimilarIndexBatch> {
  if (!previous) {
    db.run(`DELETE FROM question_embeddings WHERE encoder <> ? OR turn_id IN (
      SELECT turns.id FROM sessions JOIN session_turns turns USING(session_key) WHERE team_snapshot_key IS NOT NULL
    )`, version);
  }
  const progress = previous ?? questionIndexProgress(db, version);
  if (progress.done === progress.total) return progress;
  const cursor = previous?.cursor;
  const rows = db.all<{ cursor: number; id: string; key: string; text: string }>(`SELECT cursor, id, key, ${inputSql} AS text
    FROM (SELECT turns.rowid AS cursor, turns.id, turns.session_key AS key, ${questionSql} AS question ${indexedTurnsSql}
      ${cursor === undefined ? "" : "AND turns.rowid < ?"}
      AND NOT EXISTS (SELECT 1 FROM question_embeddings cache WHERE cache.turn_id = turns.id AND cache.encoder = ?))
    WHERE trim(question) <> '' ORDER BY cursor DESC LIMIT ?`, ...(cursor === undefined ? [] : [cursor]), version, limit);
  let done = progress.done;
  if (rows.length) {
    const encoder = await load();
    if (encoder.version !== version) throw new Error("Question encoder version mismatch");
    const embeddings: Embedding[] = [];
    for (const row of rows) embeddings.push(await encoder.encode(row.text, false));
    db.transactionSync(tx => rows.forEach((row, index) => {
      // The guard drops a vector whose question changed while it was being encoded.
      done += tx.run(`INSERT OR REPLACE INTO question_embeddings(turn_id,encoder,vector,norm)
        SELECT id, ?, ?, ? FROM (SELECT turns.id, ${questionSql} AS question ${indexedTurnsSql}
          AND turns.rowid = ? AND turns.id = ? AND turns.session_key = ?) WHERE (${inputSql}) = ?`,
      version, embeddings[index].vector, embeddings[index].norm, row.cursor, row.id, row.key, row.text).changes;
    }));
  }
  if (rows.length === limit && progress.done + rows.length < progress.total) {
    return { done, total: progress.total, cursor: rows[rows.length - 1].cursor };
  }
  // Reconcile edits, deletions and inserts above the cursor before declaring completion.
  return questionIndexProgress(db, version);
}

/**
 * Suggests up to five sessions outside the keyword page. Term matches lead and semantic matches
 * fill alternate slots; either kind must clear its confidence floor, so unrelated queries return
 * nothing. Only cached vectors are scored: questions are embedded by the background index.
 */
export async function similarSessions(
  db: SqliteDatabase, request: SimilarRequest, encoder: QuestionEncoder | null,
): Promise<SimilarMatch[]> {
  const { query, exclude, ...filters } = request;
  const repository = new SqliteSessionSearchRepository(db);
  const scope = repository.localQuestionScope(filters);
  db.exec("CREATE TEMP TABLE IF NOT EXISTS similar_scope (key TEXT PRIMARY KEY); DELETE FROM similar_scope");
  db.run(`INSERT INTO similar_scope SELECT sessions.session_key ${scope.sql}
    AND sessions.session_key NOT IN (SELECT value FROM json_each(?))`, ...scope.params, JSON.stringify(exclude));
  const embedding = encoder && await encoder.encode(query, true);
  const queryTerms = terms(query);
  const frequencies = new Map<string, number>();
  const shortestByOverlap = new Map<string, Omit<Candidate, "score"> & { size: number; overlaps: string[] }>();
  const vectors = new Map<string, Candidate>();
  let lengthSum = 0;
  let count = 0;
  // Sort only scoped rowids. OFFSET prevents SQLite from flattening the question expression
  // into every use in inputSql. Rowid order breaks ties in both rankings.
  const rows = db.iterate<{
    key: string; id: string; text: string | null; vector: Uint8Array | null; norm: number;
  }>(`SELECT key, id, ${inputSql} AS text, vector, norm FROM (
      SELECT turns.session_key AS key, turns.id, ${questionSql} AS question,
        ${embedding ? "cache.vector, cache.norm" : "NULL AS vector, NULL AS norm"}
      FROM session_turns turns NOT INDEXED
      ${embedding ? "LEFT JOIN question_embeddings cache ON cache.turn_id = turns.id AND cache.encoder = ?" : ""}
      WHERE turns.synthetic = 0 AND turns.rowid IN (
        SELECT t.rowid FROM similar_scope CROSS JOIN session_turns t ON t.session_key = similar_scope.key WHERE t.rowid > 0
      ) ORDER BY turns.rowid LIMIT -1 OFFSET 0)`, ...(embedding ? [encoder.version] : []));
  for (const row of rows) {
    if (!row.text?.trim()) continue;
    count++;
    const words = terms(row.text);
    lengthSum += words.size;
    const overlaps: string[] = [];
    const [smaller, larger] = queryTerms.size < words.size ? [queryTerms, words] : [words, queryTerms];
    for (const term of smaller) if (larger.has(term)) overlaps.push(term);
    for (const word of overlaps) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    let digest: string | undefined;
    if (overlaps.length) {
      const group = `${row.key}\0${overlaps.sort().join(" ")}`;
      if (words.size < (shortestByOverlap.get(group)?.size ?? Infinity)) {
        digest = fingerprint(row.text);
        shortestByOverlap.set(group, { key: row.key, id: row.id, digest, size: words.size, overlaps });
      }
    }
    if (embedding && row.vector) {
      const vector = new Int8Array(row.vector.buffer, row.vector.byteOffset, row.vector.length);
      let dot = 0;
      for (let dim = 0; dim < vector.length; dim++) dot += vector[dim] * embedding.vector[dim];
      const score = dot / (row.norm * embedding.norm);
      if (score >= MIN_COSINE && score > (vectors.get(row.key)?.score ?? -Infinity)) {
        vectors.set(row.key, { key: row.key, id: row.id, digest: digest ?? fingerprint(row.text), score });
      }
    }
  }
  const idf = (term: string) => Math.log((count + 1) / ((frequencies.get(term) ?? 0) + 0.5));
  const queryWeight = [...queryTerms].reduce((sum, term) => sum + idf(term), 0);
  const words = new Map<string, Candidate>();
  for (const { key, id, digest, size, overlaps } of shortestByOverlap.values()) {
    const weight = overlaps.reduce((sum, term) => sum + idf(term), 0);
    if (weight < MIN_TERM_COVERAGE * queryWeight) continue;
    const score = weight / (1 + 1.2 * (0.7 + 0.3 * size * count / lengthSum));
    if (score > (words.get(key)?.score ?? -Infinity)) words.set(key, { key, id, digest, score });
  }
  const termList = ranked(words);
  const vectorList = ranked(vectors);
  if (!termList.length && !vectorList.length) return [];
  const latest = repository.localQuestionScope(filters);
  const results: SimilarMatch[] = [];
  const seen = new Set<string>();
  const page: Candidate[] = [];
  const ranks = Math.max(termList.length, vectorList.length);
  // Scope ranking runs over all local sessions, so recheck a page together and refill after edits.
  for (let index = 0; index < ranks; index++) {
    for (const candidate of [termList[index], vectorList[index]]) {
      if (!candidate || seen.has(candidate.key)) continue;
      seen.add(candidate.key);
      page.push(candidate);
    }
    if (page.length < RESULT_LIMIT && index + 1 < ranks) continue;
    const current = new Map(db.all<SqliteSessionRow>(`SELECT ${SQLITE_SESSION_SELECT_SQL} ${latest.sql}
      AND sessions.session_key IN (SELECT value FROM json_each(?))`, ...latest.params,
      JSON.stringify(page.map(row => row.key))).map(row => [row.session_key, row]));
    for (const candidate of page) {
      const row = current.get(candidate.key);
      if (!row) continue;
      const session = hydrateSqliteSession(row);
      const turn = db.get<{ idx: number; msg: number | null; time: number | null; snippet: string; text: string }>(
        `SELECT idx, msg, time, substr(trim(question),1,180) AS snippet, ${inputSql} AS text FROM (
          SELECT turns.turn_index AS idx, turns.source_message_index AS msg, turns.started_at AS time,
            ${questionSql} AS question FROM session_turns turns WHERE turns.id=? AND turns.session_key=? AND turns.synthetic=0)`,
        candidate.id, candidate.key);
      if (!turn?.text || fingerprint(turn.text) !== candidate.digest) continue;
      results.push({ session, hit: { turnId: candidate.id, turnIndex: turn.idx, messageIndex: turn.msg ?? 0,
        role: "user", timestamp: new Date(turn.time ?? session.timestamp).toISOString(), snippet: turn.snippet, matchedTerms: [] } });
      if (results.length === RESULT_LIMIT) return results;
    }
    page.length = 0;
  }
  return results;
}
