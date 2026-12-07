import { inflateSync } from "node:zlib";
import { ANTIGRAVITY_METADATA_SQL, ANTIGRAVITY_STEPS_SQL, type AntigravitySidecars } from "./session-loaders/alternative-sources";

export interface RemoteAntigravityFile {
  kind: "antigravity-transcript";
  source: "antigravity" | "antigravity-cli";
  rawId: string;
  path: string;
  mtimeMs: number;
  size: number;
}

export const REMOTE_ANTIGRAVITY_PY = String.raw`def antigravity_files(path):
  conversation = path.parents[2]
  root = conversation.parents[1]
  db = root / "conversations" / (conversation.name + ".db")
  annotation = root / "annotations" / (conversation.name + ".pbtxt")
  return db, annotation

def antigravity_version(path):
  db, annotation = antigravity_files(path)
  stats = [path.stat()]
  for dependency in (db, Path(str(db) + "-wal"), annotation):
    try:
      stats.append(dependency.stat())
    except FileNotFoundError:
      pass
  return {"mtimeMs": max(int(s.st_mtime * 1000) for s in stats), "size": sum(s.st_size for s in stats)}

def read_antigravity(path):
  import sqlite3, zlib
  from contextlib import closing
  db, annotation = antigravity_files(path)
  snapshot = {"transcript": path.read_text(encoding="utf-8", errors="replace"), "annotation": "", "metadata": None, "steps": []}
  try:
    snapshot["annotation"] = annotation.read_text(encoding="utf-8", errors="replace")
  except FileNotFoundError:
    pass
  if db.is_file():
    def encode(blob):
      return base64.b64encode(blob).decode("ascii") if blob is not None else None
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as connection:
      connection.execute("BEGIN")
      metadata_columns = {row[1] for row in connection.execute("PRAGMA table_info(trajectory_metadata_blob)")}
      if {"id", "data"} <= metadata_columns:
        row = connection.execute(${JSON.stringify(ANTIGRAVITY_METADATA_SQL)}).fetchone()
        snapshot["metadata"] = encode(row[0]) if row else None
      step_columns = {row[1] for row in connection.execute("PRAGMA table_info(steps)")}
      if {"idx", "step_type", "status", "step_payload", "error_details"} <= step_columns:
        snapshot["steps"] = [[idx, kind, status, encode(payload), encode(error)]
          for idx, kind, status, payload, error in connection.execute(${JSON.stringify(ANTIGRAVITY_STEPS_SQL)})]
  return zlib.compress(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))`;

export function decodeAntigravitySnapshot(bytes: Buffer, maxBytes: number): { content: string; antigravity: AntigravitySidecars } {
  let value: unknown;
  try {
    value = JSON.parse(inflateSync(bytes, { maxOutputLength: maxBytes }).toString("utf8"));
  } catch {
    throw new Error("Invalid or oversized SSH Antigravity snapshot.");
  }
  if (!value || typeof value !== "object" || !("transcript" in value) || typeof value.transcript !== "string"
    || !("annotation" in value) || typeof value.annotation !== "string" || !("metadata" in value)
    || !("steps" in value) || !Array.isArray(value.steps)) throw new Error("Invalid SSH Antigravity transcript.");
  function blob(field: unknown): Buffer | undefined {
    if (field === null) return undefined;
    if (typeof field !== "string") throw new Error("Invalid SSH Antigravity metadata.");
    const data = Buffer.from(field, "base64");
    if (data.toString("base64") !== field) throw new Error("Invalid SSH Antigravity metadata.");
    return data;
  }
  return {
    content: value.transcript,
    antigravity: {
      annotation: value.annotation,
      metadata: blob(value.metadata),
      steps: value.steps.map((row: unknown) => {
        if (!Array.isArray(row) || row.length !== 5 || !row.slice(0, 3).every(Number.isSafeInteger)) {
          throw new Error("Invalid SSH Antigravity step.");
        }
        return { idx: row[0], step_type: row[1], status: row[2], step_payload: blob(row[3]), error_details: blob(row[4]) };
      }),
    },
  };
}
