import { skillOfCodexMessage, triggeredSkill } from "../skill-triggers";
import type { SkillSyncBinding, SkillSyncDirection, SkillTrigger } from "../storage/types";
import type { SessionSource } from "../types";
import type { SqliteDatabase } from "./database";
import { optionalTimeMs, timeValue } from "./session-records";
import { unpackPayload, type StoredPayload } from "./span-payload";

interface SkillSyncBindingRow extends Record<string, unknown> {
  local_skill_path: string;
  portable_identity: string;
  remote_skill_id: string;
  remote_updated_at: number | string;
  remote_version: number | string;
  last_content_hash: string;
  last_synced_at: number | string;
  direction: SkillSyncDirection;
}

function isoValue(value: number | string): string {
  const timestamp = timeValue(value);
  return new Date(Math.max(0, timestamp)).toISOString();
}

function bindingFromRow(row: SkillSyncBindingRow): SkillSyncBinding {
  const remoteVersion = Number(row.remote_version);
  return {
    localSkillPath: row.local_skill_path,
    portableIdentity: row.portable_identity || "",
    remoteSkillId: row.remote_skill_id,
    remoteUpdatedAt: isoValue(row.remote_updated_at),
    remoteVersion: Number.isFinite(remoteVersion) ? remoteVersion : 1,
    lastContentHash: row.last_content_hash || "",
    lastSyncedAt: timeValue(row.last_synced_at),
    direction: row.direction,
  };
}

interface TriggerRow extends Record<string, unknown> {
  source: SessionSource;
  session_key: string;
  session_title: string;
  project_path: string;
  is_subagent: number;
  turn_id: string;
  turn_index: number;
  prompt: string | null;
  span_id: string | null;
  name: string;
  input: StoredPayload | null;
  call_id: string | null;
  occurred_at: number | string;
}

/** The condition of trace_spans_skill_idx. */
const STARTS_SKILL = `spans.kind = 'tool' and spans.status <> 'failed' and (lower(spans.name) in ('skill', 'activate_skill') or instr(
  case when spans.payload_summary is null then spans.input else spans.payload_summary ->> '$.inputPreview' end, 'SKILL.md') > 0)`;
const PROMPT_CHARS = 300;
const TRIGGER_COLUMNS = `sessions.source, sessions.session_key, sessions.project_path, sessions.is_subagent, turns.id as turn_id, turns.turn_index,
  coalesce(nullif(sessions.custom_title, ''), nullif(sessions.original_title, ''), sessions.first_question) as session_title,
  substr(case when turns.synthetic = 1 then null when substr(turns.user_text, 1, 7) <> '<skill>' then turns.user_text else (
    select asked.user_text from session_turns asked
    where asked.session_key = turns.session_key and asked.turn_index < turns.turn_index and substr(asked.user_text, 1, 7) <> '<skill>'
    order by asked.turn_index desc limit 1) end, 1, ${PROMPT_CHARS}) as prompt`;

/** Loaders wrap plain text as `{ "text": … }`; other payloads keep their recorded JSON. */
function inputText(value: StoredPayload): string {
  const json = unpackPayload(value);
  const { text } = JSON.parse(json) as { text?: unknown };
  return typeof text === "string" ? text : json;
}

const BINDING_COLUMNS = `
  local_skill_path, portable_identity, remote_skill_id, remote_updated_at,
  remote_version, last_content_hash, last_synced_at, direction
`;

export class SqliteSkillRepository {
  constructor(private readonly database: SqliteDatabase) {}

  async listSkillTriggers(since: number): Promise<SkillTrigger[]> {
    const rows = this.database.all<TriggerRow>(
      `select ${TRIGGER_COLUMNS}, spans.id as span_id, spans.name, spans.input, spans.call_id,
         coalesce(spans.started_at, turns.started_at) as occurred_at
       from trace_spans spans indexed by trace_spans_skill_idx
       join session_turns turns on turns.id = spans.turn_id
       join local_sessions sessions on sessions.session_key = turns.session_key
       where ${STARTS_SKILL} and coalesce(spans.started_at, turns.started_at) >= ?
       union all
       select ${TRIGGER_COLUMNS}, null, '', turns.user_text, null, turns.started_at
       from session_turns turns indexed by session_turns_skill_idx
       join local_sessions sessions on sessions.session_key = turns.session_key
       where substr(turns.user_text, 1, 7) = '<skill>' and turns.started_at >= ?
       order by is_subagent, occurred_at`,
      since, since,
    );
    const triggers = new Map<string, SkillTrigger>();
    for (const row of rows) {
      const skill = row.span_id === null
        ? skillOfCodexMessage(row.input as string)
        : row.input === null ? null : triggeredSkill(row.source, row.name, inputText(row.input));
      if (!skill) continue;
      const occurredAt = timeValue(row.occurred_at);
      // A forked subagent carries a copy of its parent's calls; the parent comes first.
      const key = row.call_id ? JSON.stringify([row.source, row.call_id, occurredAt, skill]) : row.span_id ?? row.turn_id;
      if (triggers.has(key)) continue;
      triggers.set(key, {
        skill, source: row.source, occurredAt, sessionKey: row.session_key, sessionTitle: row.session_title,
        projectPath: row.project_path, turnId: row.turn_id, turnIndex: row.turn_index, spanId: row.span_id,
        prompt: row.is_subagent ? null : row.prompt?.replace(/\s+/gu, " ").trim() || null,
      });
    }
    return [...triggers.values()].sort((left, right) => right.occurredAt - left.occurredAt);
  }

  async upsertSkillSyncBinding(binding: SkillSyncBinding): Promise<void> {
    const localSkillPath = binding.localSkillPath.trim();
    const portableIdentity = binding.portableIdentity?.trim() || "";
    const remoteSkillId = binding.remoteSkillId.trim();
    if (!localSkillPath || !remoteSkillId) return;

    await this.database.transaction(async (tx) => {
      tx.run(
        `
          delete from skill_sync_bindings
          where remote_skill_id = ? and local_skill_path <> ?
        `,
        remoteSkillId,
        localSkillPath,
      );
      if (portableIdentity) {
        tx.run(
          `
            delete from skill_sync_bindings
            where portable_identity = ? and local_skill_path <> ?
          `,
          portableIdentity,
          localSkillPath,
        );
      }
      tx.run(
        `
          insert into skill_sync_bindings (
            local_skill_path, portable_identity, remote_skill_id, remote_updated_at,
            remote_version, last_content_hash, last_synced_at, direction
          )
          values (?, ?, ?, ?, ?, ?, ?, ?)
          on conflict (local_skill_path) do update set
            portable_identity = excluded.portable_identity,
            remote_skill_id = excluded.remote_skill_id,
            remote_updated_at = excluded.remote_updated_at,
            remote_version = excluded.remote_version,
            last_content_hash = excluded.last_content_hash,
            last_synced_at = excluded.last_synced_at,
            direction = excluded.direction
        `,
        localSkillPath,
        portableIdentity,
        remoteSkillId,
        optionalTimeMs(binding.remoteUpdatedAt) ?? 0,
        Math.max(0, Number(binding.remoteVersion) || 1),
        binding.lastContentHash?.trim() || "",
        Math.max(0, Math.trunc(binding.lastSyncedAt)),
        binding.direction,
      );
    });
  }

  async getSkillSyncBindingForLocalPath(localSkillPath: string): Promise<SkillSyncBinding | null> {
    return this.getBinding("local_skill_path", localSkillPath);
  }

  async getSkillSyncBindingForPortableIdentity(portableIdentity: string): Promise<SkillSyncBinding | null> {
    return this.getBinding("portable_identity", portableIdentity.trim());
  }

  async getSkillSyncBindingForRemoteId(remoteSkillId: string): Promise<SkillSyncBinding | null> {
    return this.getBinding("remote_skill_id", remoteSkillId);
  }

  async listSkillSyncBindings(): Promise<SkillSyncBinding[]> {
    const rows = this.database.all<SkillSyncBindingRow>(
      `
        select ${BINDING_COLUMNS}
        from skill_sync_bindings
        order by last_synced_at desc, local_skill_path
      `,
    );
    return rows.map(bindingFromRow);
  }

  async deleteSkillSyncBindingsForRemoteIds(remoteSkillIds: readonly string[]): Promise<void> {
    const ids = [...new Set(remoteSkillIds.map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0) return;
    this.database.run(
      "delete from skill_sync_bindings where remote_skill_id in (select value from json_each(?))",
      JSON.stringify(ids),
    );
  }

  private async getBinding(
    column: "local_skill_path" | "portable_identity" | "remote_skill_id",
    value: string,
  ): Promise<SkillSyncBinding | null> {
    if (!value) return null;
    const row = this.database.get<SkillSyncBindingRow>(
      `
        select ${BINDING_COLUMNS}
        from skill_sync_bindings
        where ${column} = ?
      `,
      value,
    );
    return row ? bindingFromRow(row) : null;
  }
}
