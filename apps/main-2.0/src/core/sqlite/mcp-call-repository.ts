import { mcpCallTarget, type McpCallRecord } from "../mcp-usage";
import { toolFailureText } from "../observability-issues";
import type { SessionSource } from "../types";
import type { SqliteDatabase } from "./database";
import { timeValue } from "./session-records";
import { storedText, type StoredPayload } from "./span-payload";

interface CallRow extends Record<string, unknown> {
  source: SessionSource;
  session_key: string;
  session_title: string;
  project_path: string;
  span_id: string;
  name: string;
  call_id: string | null;
  occurred_at: number | string;
  is_failed: number;
  input: StoredPayload | null;
  output: StoredPayload | null;
  error: string | null;
}

const IS_FAILED = `(spans.status = 'failed' or substr(
  case when spans.payload_summary is null then spans.output ->> '$.text' else spans.payload_summary ->> '$.outputPreview' end, 1, 6) = 'Error:')`;

export class SqliteMcpCallRepository {
  constructor(private readonly database: SqliteDatabase) {}

  /** `servers` are the configured names; some agents record names that only these can take apart. */
  async listMcpCalls(since: number, servers: readonly string[]): Promise<McpCallRecord[]> {
    const rows = this.database.all<CallRow>(
      // Arguments and results are large; only failed calls and bridged ones are read in full.
      `select sessions.source, sessions.session_key, sessions.project_path,
         coalesce(nullif(sessions.custom_title, ''), nullif(sessions.original_title, ''), sessions.first_question) as session_title,
         spans.id as span_id, spans.name, spans.call_id, coalesce(spans.started_at, turns.started_at) as occurred_at, ${IS_FAILED} as is_failed,
         case when ${IS_FAILED} or spans.name = 'mcp_bridge_call' then spans.input end as input,
         case when ${IS_FAILED} then spans.output end as output, spans.error
       from trace_spans spans indexed by trace_spans_mcp_idx
       join session_turns turns on turns.id = spans.turn_id
       join local_sessions sessions on sessions.session_key = turns.session_key
       where spans.kind = 'tool' and substr(spans.name, 1, 4) = 'mcp_' and coalesce(spans.started_at, turns.started_at) >= ?
       order by sessions.is_subagent, occurred_at`,
      since,
    );
    const calls = new Map<string, McpCallRecord>();
    for (const row of rows) {
      const input = storedText(row.input);
      const target = mcpCallTarget(row.name, input, servers);
      if (!target) continue;
      const occurredAt = timeValue(row.occurred_at);
      // A forked subagent carries a copy of its parent's calls; the parent comes first.
      const key = row.call_id ? JSON.stringify([row.source, row.call_id, occurredAt]) : row.span_id;
      if (calls.has(key)) continue;
      calls.set(key, {
        ...target, source: row.source, occurredAt, sessionKey: row.session_key, sessionTitle: row.session_title, projectPath: row.project_path, spanId: row.span_id,
        failure: row.is_failed ? toolFailureText({ input, output: storedText(row.output), error: row.error ?? "" }) : null,
      });
    }
    return [...calls.values()];
  }
}
