import { createHash } from "node:crypto";
import type { SessionTraceSpan } from "../types";

// Only bounded values enter the JS heap. Never compare truncated arguments as equal.
// Spans with packed payloads carry these values in payload_summary, computed by packSpanPayload.
const plain = (expression: string) => `case when spans.payload_summary is null then ${expression} end`;
export const diagnosticColumns = `
  spans.payload_summary,
  ${plain("case when length(spans.input) between 3 and 1024 then spans.input end")} as args,
  ${plain(`substr(coalesce(spans.input ->> '$.file_path', spans.input ->> '$.path',
    spans.input ->> '$.filePath', spans.input ->> '$.target_file', spans.input ->> '$.notebook_path',
    spans.input ->> '$.Path'), 1, 301)`)} as file_path,
  case when spans.payload_summary is null then coalesce(length(spans.output), 0)
    else spans.payload_summary ->> '$.outputChars' end as output_chars,
  ${plain("substr(spans.output, 1, 160)")} as result_start,
  ${plain("substr(spans.output, -80)")} as result_end,
  substr(spans.error, 1, 300) as error`;

export type DiagnosticColumns = {
  payload_summary: string | null;
  args: string | null;
  file_path: string | null;
  output_chars: number;
  result_start: string | null;
  result_end: string | null;
  error: string | null;
};

export function diagnosticFeatures(row: DiagnosticColumns): NonNullable<SessionTraceSpan["diagnostics"]> {
  const outputChars = row.output_chars || row.error?.length || 0;
  if (row.payload_summary !== null) {
    const { inputKey, resultKey, path } = JSON.parse(row.payload_summary) as NonNullable<SessionTraceSpan["diagnostics"]>;
    return { inputKey, resultKey, path, outputChars };
  }
  const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
  const result = row.result_start || row.error?.trim()
    ? JSON.stringify([row.error, row.result_start, row.output_chars, row.result_end]) : null;
  return {
    inputKey: row.args ? digest(row.args) : null,
    resultKey: result ? digest(result) : null,
    path: typeof row.file_path === "string" && row.file_path.length <= 300 ? row.file_path : null,
    outputChars,
  };
}
