import { deflateRawSync, inflateRawSync } from "node:zlib";
import { SESSION_TRAJECTORY_PREVIEW_LENGTH } from "../storage/types";
import type { SqliteQueryable } from "./database";
import { diagnosticFeatures } from "./diagnostic-features";

/** Plain JSON text, or the same text deflated when it is long enough to be worth packing. */
export type StoredPayload = string | Uint8Array;

/** Spans up to this length stay plain so that aggregate queries read them without a summary. */
export const SPAN_PACK_MIN_LENGTH = 1024;
export const RAW_EVENT_PACK_MIN_LENGTH = 256;

export const INPUT_PREVIEW_KEYS = ["text", "cmd", "command", "query", "path", "file_path", "url"] as const;
export const OUTPUT_PREVIEW_KEYS = ["text", "stdout", "aggregatedOutput", "formattedOutput"] as const;
export const DIAGNOSTIC_PATH_KEYS = ["file_path", "path", "filePath", "target_file", "notebook_path", "Path"] as const;

function pack(text: string, minLength: number): StoredPayload {
  if (text.length <= minLength) return text;
  const packed = deflateRawSync(text);
  return packed.length < Buffer.byteLength(text) ? packed : text;
}

export function unpackPayload(value: StoredPayload): string {
  return typeof value === "string" ? value : inflateRawSync(value).toString("utf8");
}

/** Loaders wrap plain text as `{ "text": … }`; other payloads keep their recorded JSON. */
export function storedText(value: StoredPayload | null): string {
  if (value === null) return "";
  const json = unpackPayload(value);
  const { text } = JSON.parse(json) as { text?: unknown };
  return typeof text === "string" ? text : json;
}

/**
 * Packs a trace event body. Lifecycle events and reported context windows stay plain because
 * SQL reads their fields and `codex_turn_window_idx` indexes them; no query may apply JSON
 * functions to other trace payloads without checking `typeof(payload) = 'text'`.
 */
export function packTracePayload(text: string, eventType: unknown): StoredPayload {
  if (typeof eventType === "string" && eventType.startsWith("codex.turn.")) return text;
  if (text.includes("\"modelContextWindow\"")) return text;
  return pack(text, RAW_EVENT_PACK_MIN_LENGTH);
}

// SQLite counts, slices and coerces by code point; the helpers below match its results so that
// a packed span reports the same values as the SQL expressions applied to a plain one.
function codePointLength(text: string): number {
  let length = text.length;
  for (let index = 0; index < text.length - 1; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      length--;
      index++;
    }
  }
  return length;
}

function firstCodePoints(text: string, count: number): string {
  return Array.from(text.slice(0, count * 2)).slice(0, count).join("");
}

function lastCodePoints(text: string, count: number): string {
  // A cut through a surrogate pair can only damage the first element, which the final slice drops.
  return Array.from(text.slice(-(count * 2 + 1))).slice(-count).join("");
}

function firstField(value: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const field = value[key];
    if (field === null || field === undefined) continue;
    if (typeof field === "string") return field;
    if (typeof field === "boolean") return field ? "1" : "0";
    return typeof field === "object" ? JSON.stringify(field) : String(field);
  }
  return null;
}

function preview(value: Record<string, unknown> | null, text: string | null, keys: readonly string[]): string | null {
  if (value === null || text === null) return null;
  return firstCodePoints(firstField(value, keys) ?? text, SESSION_TRAJECTORY_PREVIEW_LENGTH);
}

export interface PackedSpanPayload {
  input: StoredPayload | null;
  output: StoredPayload | null;
  /** Bounded fields read by lists and statistics; null exactly when both payloads are plain. */
  summary: string | null;
}

export function packSpanPayload(
  input: Record<string, unknown> | null,
  output: Record<string, unknown> | null,
  error: string | null,
): PackedSpanPayload {
  const inputText = input === null ? null : JSON.stringify(input);
  const outputText = output === null ? null : JSON.stringify(output);
  const packedInput = inputText === null ? null : pack(inputText, SPAN_PACK_MIN_LENGTH);
  const packedOutput = outputText === null ? null : pack(outputText, SPAN_PACK_MIN_LENGTH);
  if (!(packedInput instanceof Uint8Array) && !(packedOutput instanceof Uint8Array)) {
    return { input: packedInput, output: packedOutput, summary: null };
  }
  const inputLength = inputText === null ? 0 : codePointLength(inputText);
  const path = input === null ? null : firstField(input, DIAGNOSTIC_PATH_KEYS);
  const outputChars = outputText === null ? 0 : codePointLength(outputText);
  const { inputKey, resultKey, path: file } = diagnosticFeatures({
    payload_summary: null,
    args: inputText !== null && inputLength >= 3 && inputLength <= 1024 ? inputText : null,
    file_path: path === null ? null : firstCodePoints(path, 301),
    output_chars: outputChars,
    result_start: outputText === null ? null : firstCodePoints(outputText, 160),
    result_end: outputText === null ? null : lastCodePoints(outputText, 80),
    error: error === null ? null : firstCodePoints(error, 300),
  });
  return {
    input: packedInput,
    output: packedOutput,
    summary: JSON.stringify({
      inputKey, resultKey, path: file, outputChars,
      inputPreview: preview(input, inputText, INPUT_PREVIEW_KEYS),
      outputPreview: preview(output, outputText, OUTPUT_PREVIEW_KEYS),
    }),
  };
}

function appendText(value: unknown, parts: string[]): void {
  if (typeof value === "string") parts.push(value);
  else if (typeof value === "number" || typeof value === "boolean") parts.push(String(value));
  else if (value && typeof value === "object") for (const item of Object.values(value)) appendText(item, parts);
}

/** Readable text of a stored payload: its values one per line, without JSON escapes. */
export function payloadText(value: unknown): string {
  if (typeof value !== "string" && !(value instanceof Uint8Array)) return "";
  const parts: string[] = [];
  appendText(JSON.parse(unpackPayload(value)), parts);
  return parts.join("\n");
}

/** Names, inputs, outputs and errors of one Turn's tool records, in order. */
export function readTurnToolText(database: SqliteQueryable, turnId: string): string {
  return database.all<{ name: string; input: StoredPayload | null; output: StoredPayload | null; error: string | null }>(
    "select name, input, output, error from trace_spans where turn_id = ? order by span_index",
    turnId,
  ).map((span) => [span.name, payloadText(span.input), payloadText(span.output), span.error].filter(Boolean).join("\n")).join("\n\n");
}
