import { REMOTE_ANTIGRAVITY_PY, decodeAntigravitySnapshot, type RemoteAntigravityFile } from "./remote-antigravity";
import { readSshSearchUpdate, REMOTE_SEARCH_BODY_PY, type SearchBodyRequest } from "./remote-search-body";
import { REMOTE_CODEX_LOG_PY } from "./remote-codex-log";
import {
  loadRemoteAntigravity,
  loadRemoteSessionPayloads,
  loadWslSessionPayloads,
  type RemoteSessionFileKind,
  type RemoteSessionFilePayload,
} from "./remote-session-loader";
import type { SessionStore } from "./session-store";
import { remoteSessionKey } from "./session-environment";
import { execFile, type ExecFileOptions } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import { runRemoteCommand, runRemoteCommandWithInput } from "./remote-process";
import { SESSION_SOURCE_DESCRIPTORS, sessionSourceDescriptor, type SessionSourceDescriptor } from "./session-sources";
import { buildSshArgs } from "./ssh-config";
import { environmentCollectionLimits } from "./environment-collection-limits";
import { formatRemoteCollectionError, formatRemoteSyncProcessError } from "./remote-process-error";
export { formatRemoteSyncProcessError } from "./remote-process-error";
import type {
  IndexedSession,
  SessionEnvironment,
  SessionMessage,
  SessionMessageEvent,
  SessionSearchResult,
  SessionSource,
  TokenUsage,
  TokenUsageEvent,
} from "./types";

export interface RemoteSyncStatus {
  environmentId: string;
  indexed: number;
  error: string | null;
}

export interface RemoteSyncOptions {
  runSsh?: (environment: SessionEnvironment, remoteCommand: string, options: RemoteCollectionExecOptions) => Promise<string>;
  enabledOptionalSources?: SessionSource[];
}

interface ExcludedCodexSession {
  kind: "codex-guardian-review";
  source: "codex-cli" | "tcodex-cli";
  rawId: string;
  path: string;
}

export interface RemoteSessionSummaryPayload {
  kind: "codex-session" | "claude-project" | "codebuddy-project" | "codewiz-session" | "opencode-session" | "qoder-project" | "omp-session";
  source?: SessionSource;
  path: string;
  mtimeMs: number;
  size: number;
  rawId: string;
  projectPath: string;
  timestamp: number;
  originalTitle: string;
  firstQuestion: string;
  messageCount: number;
  gitBranch?: string | null;
  isSubagent?: boolean;
  parentSessionId?: string | null;
  forkedFromId?: string | null;
  forkedFromOrdinalExclusive?: number | null;
  tokenUsage?: TokenUsage;
  tokenEvents?: TokenUsageEvent[];
  messageEvents?: SessionMessageEvent[];
  searchDigest?: string;
}

export interface RemoteSessionFileFetchOptions {
  runSsh?: (environment: SessionEnvironment, remoteCommand: string) => Promise<string>;
}

export interface RemoteCollectionExecOptions {
  timeout: number;
  maxBuffer: number;
  redactOutput?: boolean;
}

export const REMOTE_SYNC_EXEC_OPTIONS = {
  maxBuffer: 128 * 1024 * 1024,
  timeout: 90_000,
  windowsHide: true,
} satisfies ExecFileOptions;

function collectionExecOptions(environment: SessionEnvironment): RemoteCollectionExecOptions {
  const limits = environmentCollectionLimits(environment);
  return { timeout: limits.collectionTimeoutSeconds * 1000, maxBuffer: limits.collectionMaxBufferMiB * 1024 * 1024, redactOutput: true };
}

// Shared Python message parser used by BOTH the lightweight summary collector and the
// on-demand message pager. The summary `messageCount` must match the number of messages the
// pager enumerates, otherwise the detail view (which loads the tail window
// `[messageCount - limit, messageCount)`) shows the wrong slice or hides the newest messages.
const REMOTE_MESSAGE_PARSER_PY = String.raw`import re
from datetime import datetime, timedelta, timezone

def text_from_blocks(content):
  if isinstance(content, str):
    return content
  if not isinstance(content, list):
    return ""
  parts = []
  for block in content:
    if not isinstance(block, dict):
      continue
    if block.get("type") in {"tool_use", "tool_result", "input_image"}:
      continue
    text = block.get("text") or block.get("input_text") or block.get("output_text")
    if isinstance(text, str) and text:
      parts.append(text)
  return "\n".join(parts)

def strip_injected_user_noise(text):
  query = None
  if re.search(r"<system_notification\b", text, flags=re.I):
    match = re.search(r"<user_query>\s*([\s\S]*?)\s*</user_query>", text, flags=re.I)
    query = match.group(1) if match else None
  value = re.sub(
    r"<(?:subagent_notification|task-notification)\b[^>]*>[\s\S]*?</(?:subagent_notification|task-notification)>\s*",
    "",
    query if query is not None else text,
    flags=re.I,
  ).strip()
  if re.match(
    r"^Perform any necessary follow-up actions in response to the subagent completion above\.\s*If no follow-up work is needed, no further action is required\.",
    value,
    flags=re.I,
  ):
    return ""
  return value

def meaningful_user(text):
  value = text.strip()
  if not value:
    return False
  if re.match(r"^#\s*(AGENTS|CLAUDE)\.md", value, re.I):
    return False
  if re.match(r"^<(system-reminder|environment_context|command-message|command-name|command-args|task-notification|local-command-caveat|local-command-stdout|local-command-stderr|user-prompt-submit-hook|bash-input|bash-stdout|bash-stderr)[\s>]", value):
    return False
  if value.startswith("Caveat:"):
    return False
  if re.match(r"^\[Request interrupted by user(?: for tool use)?\]$", value):
    return False
  if re.match(r"^\[Image:[^\]]*\]$", value):
    return False
  if re.match(r"^The beginning of the above subagent result is already visible", value):
    return False
  if re.match(r"^<system_notification>", value):
    return False
  return True

def codebuddy_timestamp(value):
  if isinstance(value, str):
    return value
  if isinstance(value, (int, float)) and not isinstance(value, bool):
    try:
      return datetime.fromtimestamp(value / 1000, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
      return ""
  return ""

def parse_message(row, kind):
  if not isinstance(row, dict):
    return None
  if kind == "codex":
    role = None
    content = None
    if row.get("type") == "response_item":
      payload = row.get("payload")
      if isinstance(payload, dict) and payload.get("type") == "message":
        role = payload.get("role")
        content = payload.get("content")
    elif row.get("type") == "message":
      role = row.get("role")
      content = row.get("content")
    if role not in {"user", "assistant"}:
      return None
    text = text_from_blocks(content)
    if role == "user":
      text = strip_injected_user_noise(text)
    if not text or (role == "user" and not meaningful_user(text)):
      return None
    return {"role": role, "content": text, "timestamp": row.get("timestamp") if isinstance(row.get("timestamp"), str) else ""}
  if kind == "codebuddy":
    if row.get("type") != "message" or row.get("role") not in {"user", "assistant"}:
      return None
    text = text_from_blocks(row.get("content"))
    role = row.get("role")
    if role == "user":
      text = strip_injected_user_noise(text)
    if not text or (role == "user" and not meaningful_user(text)):
      return None
    if role == "user" and row.get("parentId") is None and text.strip() == "code":
      return None
    return {"role": role, "content": text, "timestamp": codebuddy_timestamp(row.get("timestamp"))}
  if kind == "qoder":
    role = row.get("role")
    if role not in {"user", "assistant"}:
      return None
    message = row.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    text = text_from_blocks(content)
    if role == "user":
      text = strip_injected_user_noise(text)
    if not text or (role == "user" and not meaningful_user(text)):
      return None
    return {"role": role, "content": text, "timestamp": ""}
  if kind == "omp":
    if row.get("type") != "message":
      return None
    message = row.get("message")
    role = message.get("role") if isinstance(message, dict) else None
    if role not in {"user", "assistant"}:
      return None
    text = text_from_blocks(message.get("content"))
    if role == "user":
      text = strip_injected_user_noise(text)
    if not text or (role == "user" and not meaningful_user(text)):
      return None
    return {"role": role, "content": text, "timestamp": row.get("timestamp") if isinstance(row.get("timestamp"), str) else ""}
  if row.get("type") not in {"user", "assistant"}:
    return None
  message = row.get("message")
  content = message.get("content") if isinstance(message, dict) else None
  text = text_from_blocks(content)
  if row.get("type") == "user":
    text = strip_injected_user_noise(text)
  if not text or (row.get("type") == "user" and not meaningful_user(text)):
    return None
  return {"role": row.get("type"), "content": text, "timestamp": row.get("timestamp") if isinstance(row.get("timestamp"), str) else ""}`;

const REMOTE_VISIBLE_ROWS_PY = String.raw`def visible_codex_rows(rows):
  preamble = []
  turns = []
  current = None
  for row in rows:
    payload = row.get("payload")
    if row.get("type") == "event_msg" and isinstance(payload, dict) and payload.get("type") == "thread_rolled_back":
      count = payload.get("num_turns")
      if not isinstance(count, int) or isinstance(count, bool) or count <= 0 or count > len(turns):
        return rows
      del turns[-count:]
      current = turns[-1] if turns else None
      continue
    if row.get("type") == "event_msg" and isinstance(payload, dict) and payload.get("type") == "task_started":
      current = {"rows": [row], "has_user": False}
      turns.append(current)
      continue
    parsed = parse_message(row, "codex")
    if parsed and parsed["role"] == "user":
      if current is not None and not current["has_user"]:
        current["rows"].append(row)
        current["has_user"] = True
      else:
        current = {"rows": [row], "has_user": True}
        turns.append(current)
    elif current is not None:
      current["rows"].append(row)
    else:
      preamble.append(row)
  return preamble + [row for turn in turns for row in turn["rows"]]

def visible_claude_rows(rows):
  nodes = {}
  for row in rows:
    uuid = row.get("uuid")
    if not isinstance(uuid, str) or not uuid or uuid in nodes:
      return rows
    nodes[uuid] = row
  if not rows:
    return rows
  visible = set()
  current = rows[-1]
  while current is not None:
    uuid = current.get("uuid")
    if not isinstance(uuid, str) or not uuid or uuid in visible:
      return rows
    visible.add(uuid)
    parent_uuid = current.get("parentUuid")
    if parent_uuid is None or parent_uuid == "":
      break
    if not isinstance(parent_uuid, str) or parent_uuid not in nodes:
      return rows
    current = nodes[parent_uuid]
  return [row for row in rows if row.get("uuid") in visible]

# Mirrors piActiveRows in session-loaders/alternative-sources.ts: v2+ omp transcripts
# are trees, and only the branch ending at the last entry is the visible conversation.
# Returns None when the file is not a readable omp session.
def visible_omp_rows(rows):
  if rows and rows[0].get("type") == "title":
    rows = rows[1:]
  if not rows:
    return None
  header = rows[0]
  header_id = header.get("id")
  if header.get("type") != "session" or not isinstance(header_id, str) or not header_id.strip():
    return None
  version = header.get("version")
  if version is None:
    version = 1
  if not isinstance(version, int) or isinstance(version, bool) or version < 1 or version > 3:
    return None
  if version < 2:
    return rows[1:]
  nodes = {}
  current = None
  for row in rows[1:]:
    row_id = row.get("id")
    if not isinstance(row_id, str) or not row_id:
      continue
    if row_id in nodes:
      return None
    nodes[row_id] = row
    current = row
  if current is None:
    return None
  active = []
  visited = set()
  while current is not None:
    row_id = current.get("id")
    if row_id in visited:
      return None
    visited.add(row_id)
    active.append(current)
    if "parentId" not in current:
      return None
    parent_id = current.get("parentId")
    if parent_id is None:
      break
    if not isinstance(parent_id, str) or parent_id not in nodes:
      return None
    current = nodes[parent_id]
  active.reverse()
  return active`;

// Token usage accounting for the summary collector. Mirrors session-loader.ts
// (extractCodexTokenEvents / extractClaudeTokenEvents) so the lightweight summary total matches
// the value computed when the session is fully hydrated on demand.
const REMOTE_TOKEN_USAGE_PY = String.raw`def _tok_num(value):
  return value if isinstance(value, (int, float)) and not isinstance(value, bool) else 0

def _tok_create(input_tokens, output_tokens, cached, reasoning, cache_creation=0):
  result = {
    "inputTokens": input_tokens,
    "outputTokens": output_tokens,
    "cachedInputTokens": cached,
    "reasoningOutputTokens": reasoning,
    "totalTokens": input_tokens + output_tokens + cached + cache_creation + reasoning,
  }
  if cache_creation > 0:
    result["cacheCreationInputTokens"] = cache_creation
  return result

def _tok_empty():
  return _tok_create(0, 0, 0, 0)

def _tok_add(total, nxt):
  total["inputTokens"] += nxt["inputTokens"]
  total["outputTokens"] += nxt["outputTokens"]
  total["cachedInputTokens"] += nxt["cachedInputTokens"]
  if "cacheCreationInputTokens" in total or "cacheCreationInputTokens" in nxt:
    total["cacheCreationInputTokens"] = total.get("cacheCreationInputTokens", 0) + nxt.get("cacheCreationInputTokens", 0)
  total["reasoningOutputTokens"] += nxt["reasoningOutputTokens"]
  total["totalTokens"] += nxt["totalTokens"]

def _iso_timestamp_ms(value):
  if not isinstance(value, str):
    return None
  match = re.match(r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?$", value.strip())
  if not match:
    return None
  try:
    fraction = match.group(7) or ""
    microsecond = int((fraction + "000000")[:6])
    if match.group(8) or not match.group(9):
      tz = timezone.utc
    else:
      offset_hours = int(match.group(10))
      offset_minutes = int(match.group(11))
      if offset_hours > 23 or offset_minutes > 59:
        return None
      sign = 1 if match.group(9) == "+" else -1
      tz = timezone(timedelta(minutes=sign * (offset_hours * 60 + offset_minutes)))
    parsed = datetime(
      int(match.group(1)), int(match.group(2)), int(match.group(3)),
      int(match.group(4)), int(match.group(5)), int(match.group(6)),
      microsecond=microsecond, tzinfo=tz,
    )
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    delta = parsed.astimezone(timezone.utc) - epoch
    return delta.days * 86400000 + delta.seconds * 1000 + delta.microseconds // 1000
  except (OverflowError, TypeError, ValueError):
    return None

def _tok_timestamp(value):
  if isinstance(value, (int, float)) and not isinstance(value, bool):
    return int(value)
  parsed = _iso_timestamp_ms(value)
  return parsed if parsed is not None else 0

def _tok_event(timestamp, key, usage, model=None, cost=None):
  event = dict(usage)
  event["timestamp"] = timestamp
  event["dedupeKey"] = key
  if isinstance(model, str) and model.strip():
    event["model"] = model.strip()
  if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost > 0:
    event["estimatedCostUsd"] = float(cost)
  return event

def _tok_put(entries, key, event):
  existing = entries.get(key)
  if existing is None or event["totalTokens"] > existing["totalTokens"]:
    if existing is not None:
      if "model" not in event and "model" in existing:
        event["model"] = existing["model"]
      if "estimatedCostUsd" not in event and "estimatedCostUsd" in existing:
        event["estimatedCostUsd"] = existing["estimatedCostUsd"]
    entries[key] = event
  elif event["totalTokens"] == existing["totalTokens"]:
    if "model" not in existing and "model" in event:
      existing["model"] = event["model"]
    if "estimatedCostUsd" not in existing and "estimatedCostUsd" in event:
      existing["estimatedCostUsd"] = event["estimatedCostUsd"]

def _tok_total(events):
  total = _tok_empty()
  for event in events:
    _tok_add(total, event)
  return total

def _tok_normalize_codex(usage):
  cached = _tok_num(usage.get("cached_input_tokens")) + _tok_num(usage.get("cache_read_input_tokens"))
  reasoning = _tok_num(usage.get("reasoning_output_tokens"))
  return _tok_create(
    max(0, _tok_num(usage.get("input_tokens")) - cached),
    max(0, _tok_num(usage.get("output_tokens")) - reasoning),
    cached,
    reasoning,
  )

def _tok_cumulative_delta(current, previous_totals):
  best_index = -1
  best_distance = None
  for index in range(len(previous_totals)):
    previous = previous_totals[index]
    if previous["totalTokens"] > current["totalTokens"]:
      continue
    distance = current["totalTokens"] - previous["totalTokens"]
    if best_distance is None or distance < best_distance:
      best_distance = distance
      best_index = index
  if best_index < 0:
    previous_totals.append(dict(current))
    return dict(current)
  previous = previous_totals[best_index]
  delta = _tok_create(
    max(0, current["inputTokens"] - previous["inputTokens"]),
    max(0, current["outputTokens"] - previous["outputTokens"]),
    max(0, current["cachedInputTokens"] - previous["cachedInputTokens"]),
    max(0, current["reasoningOutputTokens"] - previous["reasoningOutputTokens"]),
    max(0, current.get("cacheCreationInputTokens", 0) - previous.get("cacheCreationInputTokens", 0)),
  )
  previous_totals[best_index] = dict(current)
  return delta

def new_codex_token_state():
  return {"previous": [], "cumulative_entries": {}, "entries": {}, "model": ""}

def accumulate_codex_tokens(state, row):
  payload = row.get("payload")
  payload = payload if isinstance(payload, dict) else {}
  if row.get("type") == "turn_context":
    model = payload.get("model")
    if isinstance(model, str) and model:
      state["model"] = model
    return
  if row.get("type") != "event_msg" or payload.get("type") != "token_count":
    return
  info = payload.get("info")
  info = info if isinstance(info, dict) else {}
  model = info.get("model") if isinstance(info.get("model"), str) and info.get("model") else state["model"]
  timestamp = _tok_timestamp(row.get("timestamp"))
  total_usage = info.get("total_token_usage")
  if isinstance(total_usage, dict):
    current = _tok_normalize_codex(total_usage)
    delta = _tok_cumulative_delta(current, state["previous"])
    if delta["totalTokens"] > 0:
      key = "codex-total:%s:%s:%s:%s:%s:%s" % (model, timestamp, current["inputTokens"], current["outputTokens"], current["cachedInputTokens"], current["reasoningOutputTokens"])
      _tok_put(state["cumulative_entries"], key, _tok_event(timestamp, key, delta, model))
  last_usage = info.get("last_token_usage")
  if isinstance(last_usage, dict):
    last = _tok_normalize_codex(last_usage)
    total_input = _tok_num(total_usage.get("input_tokens")) if isinstance(total_usage, dict) else 0
    total_output = _tok_num(total_usage.get("output_tokens")) if isinstance(total_usage, dict) else 0
    key = "codex:%s:%s:%s:%s:%s:%s:%s" % (model, last["inputTokens"], last["outputTokens"], last["cachedInputTokens"], last["reasoningOutputTokens"], total_input, total_output)
    _tok_put(state["entries"], key, _tok_event(timestamp, key, last, model))

def finalize_codex_events(state):
  entries = state["cumulative_entries"] if state["cumulative_entries"] else state["entries"]
  return list(entries.values())

def finalize_codex_tokens(state):
  return _tok_total(finalize_codex_events(state))

def new_claude_token_state():
  return {"entries": {}, "index": 0}

def accumulate_claude_tokens(state, row):
  index = state["index"]
  state["index"] += 1
  if not isinstance(row, dict) or row.get("type") != "assistant":
    return
  message = row.get("message")
  message = message if isinstance(message, dict) else {}
  usage = message.get("usage")
  if not isinstance(usage, dict):
    return
  cached = _tok_num(usage.get("cache_read_input_tokens")) + _tok_num(usage.get("cached_input_tokens"))
  cache_creation = _tok_num(usage.get("cache_creation_input_tokens"))
  entry = _tok_create(_tok_num(usage.get("input_tokens")), _tok_num(usage.get("output_tokens")), cached, _tok_num(usage.get("reasoning_output_tokens")), cache_creation)
  mid = message.get("id")
  uid = row.get("uuid")
  if isinstance(mid, str) and mid:
    key = mid
  elif isinstance(uid, str) and uid:
    key = uid
  else:
    key = "%d:%s" % (index, json.dumps(usage, ensure_ascii=False, separators=(",", ":")))
  if not key.startswith("claude-code:"):
    key = "claude-code:" + key
  model = message.get("model") if isinstance(message.get("model"), str) else None
  _tok_put(state["entries"], key, _tok_event(_tok_timestamp(row.get("timestamp")), key, entry, model))

def finalize_claude_events(state):
  return list(state["entries"].values())

def finalize_claude_tokens(state):
  return _tok_total(finalize_claude_events(state))`;

export async function syncRemoteEnvironment(
  store: SessionStore,
  environment: SessionEnvironment,
  options: RemoteSyncOptions = {},
): Promise<RemoteSyncStatus> {
  if (environment.kind === "wsl") return syncWslEnvironment(store, environment, options);
  const runSsh = options.runSsh ?? runSystemSsh;
  await store.updateEnvironmentSyncState(environment.id, "syncing", { lastError: null });
  try {
    const enabledOptionalSources = new Set(options.enabledOptionalSources ?? []);
    const output = await runSsh(environment, buildRemoteCollectorCommand([...enabledOptionalSources]), collectionExecOptions(environment));
    const { payloads, summaries, excludedCodexSessions, antigravityFiles, errors } = decodeRemoteSyncOutput(output);
    const enabledSummaries = summaries.filter(
      (summary) => !isOptionalRemoteSource(summarySource(summary)) || enabledOptionalSources.has(summarySource(summary)),
    );
    await indexSshSummaries(store, environment, enabledSummaries, runSsh, errors);
    let antigravityIndexed = 0;
    for (const file of antigravityFiles) {
      if (!enabledOptionalSources.has(file.source)) continue;
      try {
        const key = remoteSessionKey(environment, file.source, file.rawId);
        const existing = await store.getSession(key);
        if (existing?.filePath === file.path && await store.isSessionContentFresh(key, file.mtimeMs, file.size)) continue;
        const limits = collectionExecOptions(environment);
        const command = buildRemoteFileFetchCommand({ ...file, kind: "antigravity-session" });
        const payload = decodeRemoteSyncOutput(await runSsh(environment, command, limits), limits.maxBuffer).payloads[0];
        if (!payload || payload.kind !== "antigravity-session" || payload.path !== file.path || payload.source !== file.source) {
          throw new Error("SSH Antigravity transcript could not be read.");
        }
        const session = loadRemoteAntigravity(environment, payload);
        if (session && session.session.sessionKey !== key) throw new Error("SSH Antigravity conversation identity changed.");
        if (session) {
          await store.upsertIndexedSession(session.session, session.messages, session.tokenEvents, session.traceEvents);
          antigravityIndexed++;
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : "SSH Antigravity indexing failed.");
      }
    }
    const loaded = loadRemoteSessionPayloads(environment, payloads.filter(payload => {
      const source = payloadSourceForPayload(payload);
      return !isOptionalRemoteSource(source) || enabledOptionalSources.has(source);
    }));
    for (const item of loaded) {
      await migrateLegacyRemoteSessionRecord(store, item.session);
      await store.upsertIndexedSession(
        item.session,
        item.messages,
        item.tokenEvents,
        item.traceEvents,
        item.codexIncrementalState,
      );
    }
    await pruneExcludedCodexSessions(store, environment, excludedCodexSessions);
    if (errors.length) throw new Error([...new Set(errors)].join("\n"));
    await store.updateEnvironmentSyncState(environment.id, "watching", { lastSyncedAt: Date.now(), lastError: null });
    return { environmentId: environment.id, indexed: enabledSummaries.length + loaded.length + antigravityIndexed, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await store.updateEnvironmentSyncState(environment.id, "error", { lastError: message });
    throw error;
  }
}

/** Commit complete sessions independently so a retry only fetches uncommitted changes. */
async function indexSshSummaries(
  store: SessionStore,
  environment: SessionEnvironment,
  summaries: RemoteSessionSummaryPayload[],
  runSsh: NonNullable<RemoteSyncOptions["runSsh"]>,
  errors: string[],
): Promise<void> {
  const limits = collectionExecOptions(environment);
  // Reserve room for JSON framing, deflate overhead and base64 on the wire.
  const pageBudget = (n: number) => Math.floor((limits.maxBuffer / n - 1024) * 0.74);
  const pending: Array<{ summary: RemoteSessionSummaryPayload; session: IndexedSession; request: SearchBodyRequest }> = [];
  for (const summary of summaries) {
    const session = remoteSummaryToIndexedSession(environment, summary);
    await migrateLegacyRemoteSessionRecord(store, session);
    const checkpoint = summary.searchDigest ? await store.getSshSearchCheckpoint(session.sessionKey) : null;
    if (!summary.searchDigest || checkpoint?.digest === summary.searchDigest) {
      await store.upsertIndexedSessionSummary(session, summary.messageCount, summary.tokenEvents, summary.messageEvents, checkpoint ?? undefined);
      continue;
    }
    pending.push({ summary, session, request: {
      kind: summary.kind, source: session.source, path: summary.path, rawId: summary.rawId, digest: summary.searchDigest,
      previous: checkpoint?.digest ?? null, count: checkpoint?.count ?? 0, offset: -1, maxBytes: pageBudget(1),
    } });
  }
  const fetch = (requests: SearchBodyRequest[]) => runSsh(environment, buildRemoteCollectorCommand([], { searchBodies: requests }), limits);
  for (let i = 0; i < pending.length; i += 16) {
    const batch = pending.slice(i, i + 16);
    const maxBytes = pageBudget(batch.length);
    const output = await fetch(batch.map(({ request }) => ({ ...request, maxBytes })));
    const pages = output.trimEnd().split(/\r?\n/u);
    if (pages.length !== batch.length) throw new Error("Incomplete SSH search batch. Sync again.");
    for (const [index, { summary, session, request }] of batch.entries()) {
      try {
        const update = await readSshSearchUpdate(request, summary.messageCount, { output: pages[index], maxBytes }, page => fetch([page]));
        await store.upsertIndexedSessionSummary(session, summary.messageCount, summary.tokenEvents, summary.messageEvents, update);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : "SSH search indexing failed.");
      }
    }
  }
}

async function syncWslEnvironment(
  store: SessionStore,
  environment: SessionEnvironment,
  options: RemoteSyncOptions,
): Promise<RemoteSyncStatus> {
  const runWsl = options.runSsh ?? runSystemRemote;
  const previousEnvironment = await store.getEnvironment(environment.id);
  const previousState = previousEnvironment?.syncState;
  await store.updateEnvironmentSyncState(environment.id, "syncing", { lastError: null });
  try {
    const enabledOptionalSources = new Set(options.enabledOptionalSources ?? []);
    const output = await runWsl(environment, buildRemoteCollectorCommand([...enabledOptionalSources], {
      wsl: true,
      includeCodeWiz: true,
      includeOpenCode: true,
    }), collectionExecOptions(environment));
    const { payloads, summaries, excludedCodexSessions, errors } = decodeRemoteSyncOutput(output);
    const enabledSummaries = summaries.filter((summary) => isSupportedWslSource(summarySource(summary), enabledOptionalSources));
    for (const summary of enabledSummaries) {
      await store.upsertIndexedSessionSummary(
        wslSummaryToIndexedSession(environment, summary),
        summary.messageCount,
        summary.tokenEvents,
        summary.messageEvents,
      );
    }
    const loaded = loadWslSessionPayloads(
      environment,
      payloads.filter((payload) => isSupportedWslSource(payloadSourceForPayload(payload), enabledOptionalSources)),
    );
    for (const item of loaded) {
      await store.upsertIndexedSession(
        item.session,
        item.messages,
        item.tokenEvents,
        item.traceEvents,
        item.codexIncrementalState,
      );
    }
    await pruneExcludedCodexSessions(store, environment, excludedCodexSessions);
    if (errors.length) throw new Error([...new Set(errors)].join("\n"));
    // RemoteWatchManager owns the WSL mode. Preserve polling until an event
    // watcher has actually been recreated and reported ready.
    const state = previousState;
    await store.updateEnvironmentSyncState(
      environment.id,
      state === "polling" || state === "watching" ? state : "syncing",
      { lastSyncedAt: Date.now(), lastError: null },
    );
    return { environmentId: environment.id, indexed: enabledSummaries.length + loaded.length, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await store.updateEnvironmentSyncState(environment.id, "error", { lastError: message });
    throw error;
  }
}

async function pruneExcludedCodexSessions(
  store: SessionStore,
  environment: SessionEnvironment,
  excluded: ExcludedCodexSession[],
): Promise<void> {
  const keys: string[] = [];
  for (const { source, rawId, path } of excluded) {
    const sessionKeys = [remoteSessionKey(environment, source, rawId)];
    if (environment.kind === "ssh" && source === "codex-cli") {
      sessionKeys.push(`ssh:${environment.id}:codex:${rawId}`);
    }
    for (const key of sessionKeys) {
      const session = await store.getSession(key);
      // A different rollout can share the same indexed identity. Only prune
      // records for the file explicitly identified by the collector.
      if (session?.filePath === path && session.source === source && session.environmentId === environment.id) {
        keys.push(key);
      }
    }
  }
  if (keys.length > 0) await store.deleteSessionRecords(keys, false);
}

async function migrateLegacyRemoteSessionRecord(store: SessionStore, session: IndexedSession): Promise<void> {
  const legacyFamily = session.source === "codex-cli" ? "codex" : session.source === "claude-cli" ? "claude" : null;
  if (!legacyFamily || !session.environmentId) return;
  await store.migrateSessionKeyPreservingUserState(
    `ssh:${session.environmentId}:${legacyFamily}:${session.rawId}`,
    session.sessionKey,
  );
}

function remoteSummaryToIndexedSession(environment: SessionEnvironment, summary: RemoteSessionSummaryPayload): IndexedSession {
  const source = summarySource(summary);
  const keySource = source === "codewiz-cli" ? "codewiz" : source;
  return {
    sessionKey: `ssh:${environment.id}:${keySource}:${summary.rawId}`,
    rawId: summary.rawId,
    source,
    projectPath: summary.projectPath,
    filePath: summary.path,
    originalTitle: summary.originalTitle || summary.firstQuestion || summary.rawId,
    firstQuestion: summary.firstQuestion,
    timestamp: summary.timestamp,
    fileMtimeMs: summary.mtimeMs,
    fileSize: summary.size,
    prUrl: null,
    prNumber: null,
    gitBranch: summary.gitBranch,
    isSubagent: summary.isSubagent === true,
    parentSessionId: summary.parentSessionId ?? null,
    ...(summary.forkedFromId ? {
      forkedFromId: summary.forkedFromId,
      forkedFromOrdinalExclusive: summary.forkedFromOrdinalExclusive ?? null,
    } : {}),
    tokenUsage: summary.tokenUsage,
    environmentId: environment.id,
    environmentKind: environment.kind,
    environmentLabel: environment.label,
  };
}

function wslSummaryToIndexedSession(environment: SessionEnvironment, summary: RemoteSessionSummaryPayload): IndexedSession {
  const source = summarySource(summary);
  return {
    ...remoteSummaryToIndexedSession(environment, summary),
    sessionKey: remoteSessionKey(environment, source, summary.rawId),
  };
}

function summarySource(summary: RemoteSessionSummaryPayload): SessionSource {
  if (summary.source) return summary.source;
  if (summary.kind === "codex-session") return "codex-cli";
  if (summary.kind === "codebuddy-project") return "codebuddy-cli";
  if (summary.kind === "codewiz-session") return "codewiz-cli";
  if (summary.kind === "opencode-session") return "opencode-cli";
  if (summary.kind === "omp-session") return "omp-cli";
  return "claude-cli";
}

function payloadSourceForPayload(payload: RemoteSessionFilePayload): SessionSource {
  if (payload.source) return payload.source;
  if (payload.kind === "codex-session" || payload.kind === "codex-index") return "codex-cli";
  if (payload.kind === "codebuddy-project") return "codebuddy-cli";
  if (payload.kind === "codewiz-session") return "codewiz-cli";
  if (payload.kind === "opencode-session") return "opencode-cli";
  if (payload.kind === "qoder-project") return "qoder";
  if (payload.kind === "omp-session") return "omp-cli";
  return "claude-cli";
}

function isSupportedWslSource(source: SessionSource, enabledOptionalSources: ReadonlySet<SessionSource> = new Set()): boolean {
  return source === "codex-cli"
    || source === "claude-cli"
    || (source === "tclaude-cli" && enabledOptionalSources.has(source))
    || (source === "tcodex-cli" && enabledOptionalSources.has(source))
    || (source === "codebuddy-cli" && enabledOptionalSources.has(source))
    || source === "codewiz-cli"
    || source === "opencode-cli"
    || (source === "qoder" && enabledOptionalSources.has(source))
    || (source === "omp-cli" && enabledOptionalSources.has(source));
}

function isOptionalRemoteSource(source: SessionSource): boolean {
  return sessionSourceDescriptor(source).remoteCollectorOptional;
}

export function encodeRemotePayloadForTest(payloads: RemoteSessionFilePayload[]): string {
  return payloads
    .map((payload) =>
      JSON.stringify({ ...payload, contentBase64: Buffer.from(payload.content, "utf-8").toString("base64"), content: undefined }),
    )
    .join("\n");
}

export function decodeRemotePayload(output: string): RemoteSessionFilePayload[] {
  return decodeRemoteSyncOutput(output).payloads;
}

function decodeRemoteSyncOutput(output: string, maxBytes = REMOTE_SYNC_EXEC_OPTIONS.maxBuffer): {
  antigravityFiles: RemoteAntigravityFile[];
  payloads: RemoteSessionFilePayload[];
  summaries: RemoteSessionSummaryPayload[];
  excludedCodexSessions: ExcludedCodexSession[];
  errors: string[];
} {
  const antigravityFiles: RemoteAntigravityFile[] = [];
  const payloads: RemoteSessionFilePayload[] = [];
  const summaries: RemoteSessionSummaryPayload[] = [];
  const excludedCodexSessions: ExcludedCodexSession[] = [];
  const errors: string[] = [];
  for (const [index, line] of output.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const parsed = parseRemotePayloadLine(line, index + 1);
    if (parsed.kind === "antigravity-transcript") {
      antigravityFiles.push(parsed);
    } else if (parsed.kind === "codex-read-error") {
      errors.push(parsed.reason === "decoder-unavailable"
        ? "Codex compressed sessions need a Zstandard decoder on the remote host. Install zstd, libzstd, or the Python zstandard module."
        : "A compressed Codex session could not be decoded. Check the remote file and sync again.");
    } else if (parsed.kind === "codex-guardian-review") {
      excludedCodexSessions.push(parsed);
    } else if ("contentBase64" in parsed) {
      const bytes = Buffer.from(parsed.contentBase64, "base64");
      payloads.push({
        kind: parsed.kind,
        source: parsed.source,
        path: parsed.path,
        mtimeMs: parsed.mtimeMs,
        size: parsed.size,
        ...(parsed.kind === "antigravity-session"
          ? decodeAntigravitySnapshot(bytes, maxBytes)
          : { content: bytes.toString("utf8") }),
      });
    } else {
      summaries.push(parsed);
    }
  }
  return { payloads, summaries, excludedCodexSessions, antigravityFiles, errors };
}

export function buildRemoteSyncSshArgs(environment: SessionEnvironment, remoteCommand: string): string[] {
  const baseArgs = buildSshArgs(
    {
      hostAlias: environment.hostAlias,
      host: environment.host,
      user: environment.user,
      port: environment.port,
      authMode: environment.authMode,
      identityFile: environment.identityFile,
    },
    remoteCommand,
  );
  const separatorIndex = baseArgs.indexOf("--");
  if (separatorIndex < 0) return [...REMOTE_SYNC_SSH_OPTIONS, ...baseArgs];
  return [...baseArgs.slice(0, separatorIndex), ...REMOTE_SYNC_SSH_OPTIONS, ...baseArgs.slice(separatorIndex)];
}

export function buildRemoteInteractiveSshArgs(
  environment: SessionEnvironment,
  remoteCommand: string,
): string[] {
  const baseArgs = buildSshArgs(environment, remoteCommand);
  const separatorIndex = baseArgs.indexOf("--");
  if (separatorIndex < 0) return [...REMOTE_INTERACTIVE_SSH_OPTIONS, ...baseArgs];
  return [
    ...baseArgs.slice(0, separatorIndex),
    ...REMOTE_INTERACTIVE_SSH_OPTIONS,
    ...baseArgs.slice(separatorIndex),
  ];
}

async function runSystemRemote(environment: SessionEnvironment, remoteCommand: string, options: RemoteCollectionExecOptions = REMOTE_SYNC_EXEC_OPTIONS): Promise<string> {
  const script = decodeInlinePythonCommand(remoteCommand);
  if (environment.kind === "wsl") {
    if (script !== null) return runRemoteCommandWithInput(environment, "python3 -", script, options);
    return runRemoteCommand(environment, remoteCommand, options);
  }
  return runSystemSsh(environment, remoteCommand, options);
}

async function runSystemSsh(environment: SessionEnvironment, remoteCommand: string, options: RemoteCollectionExecOptions = REMOTE_SYNC_EXEC_OPTIONS): Promise<string> {
  const script = decodeInlinePythonCommand(remoteCommand);
  const args = buildRemoteSyncSshArgs(environment, script === null ? remoteCommand : "python3 -");
  return new Promise((resolve, reject) => {
    const { redactOutput, ...execOptions } = options;
    const child = execFile("ssh", args, { ...execOptions, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else if (redactOutput) reject(new Error(formatRemoteCollectionError(error, Buffer.byteLength(stdout) + Buffer.byteLength(stderr), options)));
      else reject(new Error(formatRemoteSyncProcessError(error, stdout, stderr, options)));
    });
    if (script !== null) child.stdin?.end(script);
  });
}

/** Move large collectors through stdin so Windows never passes them as argv. */
export function decodeInlinePythonCommand(command: string): string | null {
  const match = command.match(/^python3 -c 'import base64,zlib; exec\(zlib\.decompress\(base64\.b64decode\("([A-Za-z0-9+/=]+)"\), -15\)\.decode\("utf-8"\)\)'$/u);
  if (!match?.[1]) return null;
  try {
    return inflateRawSync(Buffer.from(match[1], "base64")).toString("utf8");
  } catch {
    return null;
  }
}

export async function fetchRemoteSessionFilePayload(
  environment: SessionEnvironment,
  session: SessionSearchResult,
  options: RemoteSessionFileFetchOptions = {},
): Promise<RemoteSessionFilePayload> {
  const run = options.runSsh ?? (environment.kind === "wsl" ? runSystemRemote : runSystemSsh);
  const kind = remoteKindForSource(session.source);
  const output = await run(environment, buildRemoteFileFetchCommand({ path: session.filePath, source: session.source, kind, rawId: session.rawId }));
  const payload = decodeRemotePayload(output).find(item => item.kind === kind
    && (!item.source || item.source === session.source)
    && (item.path === session.filePath || (kind === "codex-session" && item.path === `${session.filePath}.zst`)));
  if (!payload) throw new Error("Remote session file fetch returned no payload for this session.");
  return payload;
}

export async function fetchRemoteSessionMessagePage(
  environment: SessionEnvironment,
  session: SessionSearchResult,
  offset = 0,
  limit = 120,
  options: RemoteSessionFileFetchOptions = {},
): Promise<SessionMessage[]> {
  if (session.source === "antigravity" || session.source === "antigravity-cli") {
    const loaded = loadRemoteAntigravity(environment, await fetchRemoteSessionFilePayload(environment, session, options));
    const start = Math.max(0, Math.floor(offset));
    return loaded?.messages.slice(start, start + Math.min(500, Math.max(0, Math.floor(limit)))) ?? [];
  }
  if (environment.kind === "wsl") return fetchWslSessionMessagePage(environment, session, offset, limit, options);
  const runSsh = options.runSsh ?? runSystemSsh;
  const output = await runSsh(environment, buildRemoteMessagePageCommand(session, offset, limit));
  return decodeRemoteMessagePage(output);
}

async function fetchWslSessionMessagePage(
  environment: SessionEnvironment,
  session: SessionSearchResult,
  offset: number,
  limit: number,
  options: RemoteSessionFileFetchOptions,
): Promise<SessionMessage[]> {
  const runWsl = options.runSsh ?? runSystemRemote;
  const output = await runWsl(environment, buildRemoteMessagePageCommand(session, offset, limit));
  return decodeRemoteMessagePage(output);
}

export function remoteFamilyForSource(source: SessionSource): NonNullable<SessionSourceDescriptor["remoteFamily"]> {
  return sessionSourceDescriptor(source).remoteFamily ?? "codex";
}

function remoteKindForSource(source: SessionSource): RemoteSessionFileKind {
  const family = remoteFamilyForSource(source);
  if (family === "codewiz") return "codewiz-session";
  if (family === "claude") return "claude-project";
  if (family === "codebuddy") return "codebuddy-project";
  if (family === "opencode") return "opencode-session";
  if (family === "qoder") return "qoder-project";
  if (family === "antigravity") return "antigravity-session";
  if (family === "omp") return "omp-session";
  return "codex-session";
}

function buildRemoteFileFetchCommand(request: { path: string; source: SessionSource; kind: RemoteSessionFileKind; rawId: string }): string {
  const requestBase64 = Buffer.from(JSON.stringify(request), "utf-8").toString("base64");
  const script = String.raw`import base64, json, sys
from pathlib import Path
${REMOTE_CODEX_LOG_PY}
${REMOTE_ANTIGRAVITY_PY}

request = json.loads(base64.b64decode("__REQUEST_B64__").decode("utf-8"))
path = Path(request["path"])

def send_file(actual, version, chunks):
  header = {"kind": request["kind"], "source": request["source"], "path": str(actual), **version}
  write = sys.stdout.write
  write(json.dumps(header, ensure_ascii=False)[:-1] + ',"contentBase64":"')
  remainder = b""
  for chunk in chunks:
    data = remainder + chunk
    end = len(data) - len(data) % 3
    write(base64.b64encode(memoryview(data)[:end]).decode("ascii"))
    remainder = data[end:]
  write(base64.b64encode(remainder).decode("ascii") + '"}\n')

if request["kind"] == "antigravity-session":
  if path.parents[2].name != request["rawId"] or path.parents[4].name != request["source"]:
    raise ValueError("Antigravity conversation identity changed")
  version = antigravity_version(path)
  content = read_antigravity(path)
  if version != antigravity_version(path):
    raise ValueError("Antigravity transcript changed during sync")
  send_file(path, version, [content])
else:
  codex = request["kind"] == "codex-session"
  actual = codex_path(path) if codex else path
  stat = actual.stat()
  with (open_codex_bytes(actual) if codex else actual.open("rb")) as stream:
    chunks = (checked_codex_lines(io.BufferedReader(stream), request["rawId"]) if actual != path
      else iter(lambda: stream.read(48 * 1024), b""))
    send_file(actual, {"mtimeMs": int(stat.st_mtime * 1000), "size": stat.st_size}, chunks)`.replace("__REQUEST_B64__", requestBase64);
  return buildPythonBase64Command(script);
}

function buildRemoteMessagePageCommand(session: SessionSearchResult, offset: number, limit: number): string {
  const [dbPath, codeWizSessionId] = session.source === "codewiz-cli" || session.source === "opencode-cli" ? session.filePath.split("#", 2) : [session.filePath, ""];
  const request = {
    path: dbPath,
    codeWizSessionId,
    kind: remoteFamilyForSource(session.source),
    rawId: session.rawId,
    offset: Math.max(0, Math.floor(offset)),
    limit: Math.max(0, Math.min(500, Math.floor(limit))),
  };
  const body = String.raw`
request = __REQUEST_JSON__
path = Path(request["path"])
kind = request["kind"]
codewiz_session_id = request.get("codeWizSessionId", "")
offset = int(request["offset"])
limit = int(request["limit"])
end = offset + limit

messages = []
message_index = 0
if kind in {"codewiz", "opencode"}:
  import sqlite3
  def text_from_codewiz_part(data):
    if not isinstance(data, dict):
      return ""
    return data.get("text") if isinstance(data.get("text"), str) else ""
  def parse_codewiz_row(row):
    try:
      message_data = json.loads(row[2] or "{}")
    except Exception:
      message_data = {}
    try:
      part_data = json.loads(row[5] or "{}")
    except Exception:
      part_data = {}
    role = message_data.get("role") if isinstance(message_data, dict) else None
    if role not in {"user", "assistant"}:
      return None
    content = text_from_codewiz_part(part_data)
    if not content or (role == "user" and not meaningful_user(content)):
      return None
    return {"role": role, "content": content, "timestamp": row[4] if isinstance(row[4], (int, float)) else row[1]}
  def opencode_v2_rows(db_conn, sid):
    try:
      has_sm = db_conn.execute("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = 'session_message'").fetchone()
      if not has_sm:
        return None
      cols = {r[1] for r in db_conn.execute("PRAGMA table_info(session_message)").fetchall()}
      order_by = "seq ASC, time_created ASC, id ASC" if "seq" in cols else "time_created ASC, id ASC"
      raw_rows = db_conn.execute(f"SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY {order_by}", (sid,)).fetchall()
    except Exception:
      return None
    if not raw_rows:
      return None
    normalized = []
    for row_id, rtype, t_created, raw_data in raw_rows:
      try:
        payload = json.loads(raw_data or "{}")
      except Exception:
        payload = {}
      if not isinstance(payload, dict):
        continue
      role = rtype if rtype in {"user", "assistant"} else payload.get("role")
      if role not in {"user", "assistant"}:
        continue
      time_obj = payload.get("time") if isinstance(payload.get("time"), dict) else {}
      created_ts = time_obj.get("created") if isinstance(time_obj.get("created"), (int, float)) else t_created
      texts = []
      if isinstance(payload.get("content"), list):
        for block in payload.get("content"):
          if isinstance(block, str) and block.strip():
            texts.append(block)
          elif isinstance(block, dict) and (not block.get("type") or block.get("type") == "text"):
            btxt = block.get("text") if isinstance(block.get("text"), str) else block.get("content") if isinstance(block.get("content"), str) else ""
            if btxt:
              texts.append(btxt)
      elif isinstance(payload.get("text"), str) and payload.get("text"):
        texts.append(payload.get("text"))
      text_val = "\n".join(texts).strip()
      normalized.append((row_id, t_created, json.dumps({"role": role}), row_id, created_ts, json.dumps({"text": text_val})))
    return normalized
  db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
  try:
    rows = opencode_v2_rows(db, codewiz_session_id)
    if rows is None:
      rows = db.execute("""
        SELECT message.id, message.time_created, message.data AS message_data,
          part.id AS part_id, part.time_created AS part_time_created, part.data AS part_data
        FROM message
        LEFT JOIN part ON part.message_id = message.id
        WHERE message.session_id = ?
        ORDER BY message.time_created, part.time_created, part.id
      """, (codewiz_session_id,)).fetchall()
    for row in rows:
      if limit <= 0:
        break
      parsed = parse_codewiz_row(row)
      if not parsed:
        continue
      if message_index >= offset and message_index < end:
        messages.append({"index": message_index, "role": parsed["role"], "content": parsed["content"], "timestamp": parsed["timestamp"]})
      message_index += 1
      if message_index >= end:
        break
  finally:
    db.close()
else:
  if kind in {"codex", "claude", "omp"}:
    rows = []
    actual = codex_path(path) if kind == "codex" else path
    with (open_codex_bytes(actual) if kind == "codex" else path.open("rb")) as stream:
      handle = io.TextIOWrapper(stream, encoding="utf-8", errors="replace")
      for line in checked_codex_lines(handle, request["rawId"] if actual != path else None):
        try:
          row = json.loads(line)
        except Exception:
          continue
        if isinstance(row, dict):
          rows.append(row)
    if kind == "codex":
      rows = visible_codex_rows(rows)
    elif kind == "omp":
      rows = visible_omp_rows(rows) or []
    else:
      rows = visible_claude_rows([row for row in rows if row.get("type") in {"user", "assistant"}])
    for row in rows:
      if limit <= 0:
        break
      parsed = parse_message(row, kind)
      if not parsed:
        continue
      if message_index >= offset and message_index < end:
        messages.append({
          "index": message_index,
          "role": parsed["role"],
          "content": parsed["content"],
          "timestamp": parsed["timestamp"],
        })
      message_index += 1
      if message_index >= end:
        break
  else:
    with path.open("r", encoding="utf-8", errors="replace") as handle:
      for line in handle:
        if limit <= 0:
          break
        try:
          row = json.loads(line)
        except Exception:
          continue
        parsed = parse_message(row, kind)
        if not parsed:
          continue
        if message_index >= offset and message_index < end:
          messages.append({
            "index": message_index,
            "role": parsed["role"],
            "content": parsed["content"],
            "timestamp": parsed["timestamp"],
          })
        message_index += 1
        if message_index >= end:
          break

print(json.dumps({"messages": messages}, ensure_ascii=False))`.replace("__REQUEST_JSON__", () => JSON.stringify(request));
  const script = `import json\nfrom pathlib import Path\n${REMOTE_CODEX_LOG_PY}\n${REMOTE_MESSAGE_PARSER_PY}\n${REMOTE_VISIBLE_ROWS_PY}\n${body}`;
  return buildPythonBase64Command(script);
}

function decodeRemoteMessagePage(output: string): SessionMessage[] {
  const line = output
    .split("\n")
    .map((item) => item.trim())
    .find(Boolean);
  if (!line) return [];
  const parsed = JSON.parse(line) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) throw new Error("Invalid remote message page payload.");
  return parsed.messages.flatMap((item): SessionMessage[] => {
    if (!isRecord(item)) return [];
    const index = numberField(item, "index");
    const role = item.role;
    const content = stringField(item, "content");
    if ((role !== "user" && role !== "assistant") || !content) return [];
    return [{ index: Math.max(0, Math.floor(index)), role, content, timestamp: stringField(item, "timestamp") }];
  });
}

type RemotePayloadWireRecord = Omit<RemoteSessionFilePayload, "content"> & { contentBase64: string };
type RemoteSyncWireRecord = RemotePayloadWireRecord | RemoteSessionSummaryPayload | ExcludedCodexSession | RemoteAntigravityFile | { kind: "codex-read-error"; reason: string };

const REMOTE_SESSION_FILE_KINDS = new Set<RemoteSessionFilePayload["kind"]>([
  "codex-session",
  "codex-index",
  "claude-project",
  "claude-session-index",
  "codewiz-session",
  "opencode-session",
  "codebuddy-project",
  "qoder-project",
  "omp-session",
  "antigravity-session",
]);

const REMOTE_SUMMARY_SOURCES = new Set<SessionSource>(
  SESSION_SOURCE_DESCRIPTORS.filter(({ remoteFamily }) => remoteFamily !== null).map(({ id }) => id),
);

const REMOTE_SYNC_SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
const REMOTE_INTERACTIVE_SSH_OPTIONS = ["-tt", "-o", "ConnectTimeout=10"];

function parseRemotePayloadLine(line: string, lineNumber: number): RemoteSyncWireRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // JSON.parse errors can quote remote session contents.
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid JSON`);
  }
  if (!isRecord(parsed)) throw new Error(`Invalid remote payload at line ${lineNumber}: expected object`);

  const kind = parsed.kind;
  if (kind === "antigravity-transcript") {
    const { source, rawId, path, mtimeMs, size } = parsed;
    if ((source !== "antigravity" && source !== "antigravity-cli") || typeof rawId !== "string" || !rawId
      || typeof path !== "string" || !path || typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)
      || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new Error("Invalid SSH Antigravity file record.");
    return { kind, source, rawId, path, mtimeMs, size };
  }
  if (kind === "codex-read-error") return { kind, reason: stringField(parsed, "reason") };
  if (kind === "antigravity-session" && parsed.source !== "antigravity" && parsed.source !== "antigravity-cli") {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid Antigravity source`);
  }
  if (kind === "codex-guardian-review") {
    const { source, rawId, path } = parsed;
    if ((source !== "codex-cli" && source !== "tcodex-cli") || typeof rawId !== "string" || !rawId
      || typeof path !== "string" || !path) {
      throw new Error(`Invalid remote payload at line ${lineNumber}: invalid excluded Codex session`);
    }
    return { kind, source, rawId, path };
  }
  if (typeof kind !== "string" || !REMOTE_SESSION_FILE_KINDS.has(kind as RemoteSessionFilePayload["kind"])) {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid kind`);
  }
  if (typeof parsed.path !== "string") throw new Error(`Invalid remote payload at line ${lineNumber}: missing path`);
  if (typeof parsed.mtimeMs !== "number" || !Number.isFinite(parsed.mtimeMs)) {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid mtimeMs`);
  }
  if (typeof parsed.size !== "number" || !Number.isFinite(parsed.size)) {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid size`);
  }
  if (typeof parsed.contentBase64 !== "string") return parseRemoteSummaryRecord(parsed, lineNumber, kind as RemoteSessionSummaryPayload["kind"]);
  if (!isCanonicalBase64(parsed.contentBase64)) {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid contentBase64`);
  }

  return {
    kind: kind as RemoteSessionFilePayload["kind"],
    source: remoteSourceField(parsed, lineNumber),
    path: parsed.path,
    mtimeMs: parsed.mtimeMs,
    size: parsed.size,
    contentBase64: parsed.contentBase64,
  };
}

function parseRemoteSummaryRecord(
  parsed: Record<string, unknown>,
  lineNumber: number,
  kind: RemoteSessionSummaryPayload["kind"],
): RemoteSessionSummaryPayload {
  if (kind !== "codex-session" && kind !== "claude-project" && kind !== "codebuddy-project" && kind !== "codewiz-session" && kind !== "opencode-session" && kind !== "qoder-project" && kind !== "omp-session") {
    throw new Error(`Invalid remote payload at line ${lineNumber}: summaries must be session files`);
  }
  const rawId = stringField(parsed, "rawId");
  const projectPath = stringField(parsed, "projectPath");
  const originalTitle = stringField(parsed, "originalTitle");
  const firstQuestion = stringField(parsed, "firstQuestion");
  const timestamp = numberField(parsed, "timestamp");
  const messageCount = numberField(parsed, "messageCount");
  if (!rawId) throw new Error(`Invalid remote payload at line ${lineNumber}: missing rawId`);
  if (!Number.isFinite(timestamp) || timestamp < 0) throw new Error(`Invalid remote payload at line ${lineNumber}: invalid timestamp`);
  if (!Number.isFinite(messageCount) || messageCount < 0) throw new Error(`Invalid remote payload at line ${lineNumber}: invalid messageCount`);
  const searchDigest = parsed.searchDigest;
  if (searchDigest !== undefined && (typeof searchDigest !== "string" || !/^[a-f0-9]{64}$/u.test(searchDigest))) {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid search digest`);
  }
  const forkId = kind === "codex-session" ? stringField(parsed, "forkedFromId").trim() : "";
  const forkedFromId = forkId && forkId !== rawId ? forkId : null;
  const ordinal = parsed.forkedFromOrdinalExclusive;
  return {
    kind,
    ...(typeof searchDigest === "string" ? { searchDigest } : {}),
    source: remoteSourceField(parsed, lineNumber),
    path: stringField(parsed, "path"),
    mtimeMs: numberField(parsed, "mtimeMs"),
    size: numberField(parsed, "size"),
    rawId,
    projectPath,
    timestamp,
    originalTitle: originalTitle || firstQuestion || rawId,
    firstQuestion,
    messageCount,
    gitBranch: stringField(parsed, "gitBranch") || null,
    isSubagent: parsed.isSubagent === true,
    parentSessionId: stringField(parsed, "parentSessionId") || null,
    ...(forkedFromId ? {
      forkedFromId,
      forkedFromOrdinalExclusive: typeof ordinal === "number" && Number.isSafeInteger(ordinal) && ordinal >= 0
        ? ordinal : null,
    } : {}),
    tokenUsage: tokenUsageField(parsed, "tokenUsage"),
    tokenEvents: tokenEventsField(parsed, "tokenEvents", lineNumber),
    messageEvents: messageEventsField(parsed, "messageEvents", lineNumber),
  };
}

function remoteSourceField(value: Record<string, unknown>, lineNumber: number): SessionSource | undefined {
  if (value.source === undefined) return undefined;
  if (typeof value.source !== "string" || !REMOTE_SUMMARY_SOURCES.has(value.source as SessionSource)) {
    throw new Error(`Invalid remote payload at line ${lineNumber}: invalid source`);
  }
  return value.source as SessionSource;
}

function messageEventsField(value: Record<string, unknown>, key: string, lineNumber: number): SessionMessageEvent[] | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`Invalid remote payload at line ${lineNumber}: invalid messageEvents`);
  return raw.map((item, index) => {
    const prefix = `Invalid remote payload at line ${lineNumber}: invalid messageEvents[${index}]`;
    if (!isRecord(item)) throw new Error(prefix);
    return {
      index: nonNegativeIntegerField(item, "index", prefix),
      timestamp: nonNegativeIntegerField(item, "timestamp", prefix),
    };
  });
}

function tokenUsageField(value: Record<string, unknown>, key: string): TokenUsage | undefined {
  const raw = value[key];
  if (!isRecord(raw)) return undefined;
  return {
    inputTokens: numberField(raw, "inputTokens"),
    outputTokens: numberField(raw, "outputTokens"),
    cachedInputTokens: numberField(raw, "cachedInputTokens"),
    ...(typeof raw.cacheCreationInputTokens === "number"
      ? { cacheCreationInputTokens: numberField(raw, "cacheCreationInputTokens") }
      : {}),
    reasoningOutputTokens: numberField(raw, "reasoningOutputTokens"),
    totalTokens: numberField(raw, "totalTokens"),
  };
}

function tokenEventsField(value: Record<string, unknown>, key: string, lineNumber: number): TokenUsageEvent[] | undefined {
  const raw = value[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error(`Invalid remote payload at line ${lineNumber}: invalid tokenEvents`);
  return raw.map((item, index) => parseTokenEvent(item, lineNumber, index));
}

function parseTokenEvent(value: unknown, lineNumber: number, index: number): TokenUsageEvent {
  const prefix = `Invalid remote payload at line ${lineNumber}: invalid tokenEvents[${index}]`;
  if (!isRecord(value)) throw new Error(prefix);
  const timestamp = nonNegativeFiniteField(value, "timestamp", prefix);
  const dedupeKey = stringField(value, "dedupeKey").trim();
  if (!dedupeKey) throw new Error(`${prefix}.dedupeKey`);
  const inputTokens = nonNegativeFiniteField(value, "inputTokens", prefix);
  const outputTokens = nonNegativeFiniteField(value, "outputTokens", prefix);
  const cachedInputTokens = nonNegativeFiniteField(value, "cachedInputTokens", prefix);
  const cacheCreationInputTokens = value.cacheCreationInputTokens === undefined
    ? 0
    : nonNegativeFiniteField(value, "cacheCreationInputTokens", prefix);
  const reasoningOutputTokens = nonNegativeFiniteField(value, "reasoningOutputTokens", prefix);
  const totalTokens = nonNegativeFiniteField(value, "totalTokens", prefix);
  const sourceTurnId = value.sourceTurnId;
  if (sourceTurnId !== undefined && sourceTurnId !== null && typeof sourceTurnId !== "string") {
    throw new Error(`${prefix}.sourceTurnId`);
  }
  const rawModel = value.model;
  if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
    throw new Error(`${prefix}.model`);
  }
  const model = typeof rawModel === "string" ? rawModel.trim() : "";
  const rawEstimatedCostUsd = value.estimatedCostUsd;
  if (
    rawEstimatedCostUsd !== undefined
    && rawEstimatedCostUsd !== null
    && (typeof rawEstimatedCostUsd !== "number" || !Number.isFinite(rawEstimatedCostUsd) || rawEstimatedCostUsd < 0)
  ) {
    throw new Error(`${prefix}.estimatedCostUsd`);
  }
  if (totalTokens !== inputTokens + outputTokens + cachedInputTokens + cacheCreationInputTokens + reasoningOutputTokens) {
    throw new Error(`${prefix}.totalTokens`);
  }
  return {
    timestamp,
    dedupeKey,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    ...(value.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    reasoningOutputTokens,
    totalTokens,
    ...(model ? { model } : {}),
    ...(typeof rawEstimatedCostUsd === "number" ? { estimatedCostUsd: rawEstimatedCostUsd } : {}),
    ...(sourceTurnId !== undefined ? { sourceTurnId } : {}),
  };
}

function nonNegativeFiniteField(value: Record<string, unknown>, key: string, errorPrefix: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isFinite(field) || field < 0) throw new Error(`${errorPrefix}.${key}`);
  return field;
}

function nonNegativeIntegerField(value: Record<string, unknown>, key: string, errorPrefix: string): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) throw new Error(`${errorPrefix}.${key}`);
  return field;
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  return typeof field === "string" ? field : "";
}

function numberField(value: Record<string, unknown>, key: string): number {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCanonicalBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;

  let paddingStart = value.length;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 61) {
      paddingStart = index;
      break;
    }
    const isUppercase = code >= 65 && code <= 90;
    const isLowercase = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;
    if (!isUppercase && !isLowercase && !isDigit && code !== 43 && code !== 47) return false;
  }

  if (paddingStart === value.length) return true;
  const paddingLength = value.length - paddingStart;
  if (paddingLength > 2 || (paddingLength === 1 && paddingStart % 4 !== 3) || (paddingLength === 2 && paddingStart % 4 !== 2)) {
    return false;
  }
  for (let index = paddingStart; index < value.length; index += 1) {
    if (value.charCodeAt(index) !== 61) return false;
  }
  return true;
}

const REMOTE_COLLECTOR_SCRIPT = String.raw`import json
import sqlite3, base64
from pathlib import Path

MAX_SESSION_FILES = 2500
enabled_optional_sources = set(__ENABLED_OPTIONAL_SOURCES__)

home = Path.home()

${REMOTE_ANTIGRAVITY_PY}

${REMOTE_CODEX_LOG_PY}

${REMOTE_MESSAGE_PARSER_PY}

${REMOTE_VISIBLE_ROWS_PY}

${REMOTE_TOKEN_USAGE_PY}

def title_from(text):
  lines = [line.strip() for line in text.strip().splitlines() if line.strip()]
  return (lines[0] if lines else text.strip())[:120]

def usable_codex_project_path(value):
  normalized = value.strip() if isinstance(value, str) else ""
  return bool(normalized) and re.fullmatch(r"<[^>]+>", normalized) is None

def load_codex_titles(config_dir):
  titles = {}
  index_path = home / config_dir / "session_index.jsonl"
  try:
    with index_path.open("r", encoding="utf-8", errors="replace") as handle:
      for line in handle:
        try:
          row = json.loads(line)
        except Exception:
          continue
        if not isinstance(row, dict):
          continue
        raw_id = row.get("id")
        title = row.get("thread_name")
        updated_at = row.get("updated_at")
        if isinstance(raw_id, str) and isinstance(title, str) and title:
          titles[raw_id] = (title, updated_at if isinstance(updated_at, str) else "")
  except Exception:
    pass
  return titles

def load_claude_index(config_dir):
  index = {}
  root = home / config_dir / "sessions"
  if not root.exists():
    return index
  for path in root.glob("*.json"):
    try:
      row = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
      continue
    if not isinstance(row, dict):
      continue
    raw_id = row.get("sessionId")
    if isinstance(raw_id, str) and raw_id:
      index[raw_id] = {
        "cwd": row.get("cwd") if isinstance(row.get("cwd"), str) else "",
        "startedAt": row.get("startedAt") if isinstance(row.get("startedAt"), (int, float)) else 0,
      }
  return index

index_search_text = __INDEX_SEARCH_TEXT__
search_requests = json.loads(base64.b64decode("__SEARCH_BODIES__"))
search_request = {}
${REMOTE_SEARCH_BODY_PY}

def emit_excluded_codex(source, raw_id, path):
  record = {"kind": "codex-guardian-review", "source": source, "rawId": raw_id, "path": str(path)}
  emit(record)
  if path.suffix == ".zst" and not path.with_suffix("").exists():
    emit(dict(record, path=str(path.with_suffix(""))))

def emit_codex_summary(path, stat, titles, source):
  raw_id = (path.with_suffix("") if path.suffix == ".zst" else path).stem
  project_path = ""
  timestamp = int(stat.st_mtime * 1000)
  # Child rollouts may repeat inherited parent metadata; the first valid identity owns the file.
  session_identity_found = False
  session_timestamp_found = False
  first_question = ""
  message_count = 0
  message_events = []
  git_branch = ""
  is_subagent = False
  parent_session_id = None
  forked_from_id = None
  forked_from_ordinal_exclusive = None
  token_state = new_codex_token_state()
  rows = []
  try:
    with open_codex_bytes(path) as binary:
      handle = io.TextIOWrapper(binary, encoding="utf-8", errors="replace")
      for line in handle:
        try:
          row = json.loads(line)
        except Exception:
          continue
        if not isinstance(row, dict):
          continue
        rows.append(row)
        if row.get("type") == "session_meta":
          payload = row.get("payload")
          if isinstance(payload, dict):
            meta_id = payload.get("id")
            same_identity = not session_identity_found
            if isinstance(meta_id, str) and meta_id:
              if not session_identity_found:
                raw_id = meta_id
                session_identity_found = True
              same_identity = meta_id == raw_id
            if same_identity:
              if is_codex_guardian_meta(row):
                emit_excluded_codex(source, raw_id, path)
                return
              candidate_project_path = payload.get("cwd")
              if not usable_codex_project_path(project_path) and isinstance(candidate_project_path, str):
                project_path = candidate_project_path
              git = payload.get("git")
              if not git_branch and isinstance(git, dict) and isinstance(git.get("branch"), str):
                git_branch = git.get("branch")
              structured_source = payload.get("source")
              if isinstance(structured_source, dict):
                subagent = structured_source.get("subagent")
                thread_spawn = subagent.get("thread_spawn") if isinstance(subagent, dict) else None
                if isinstance(thread_spawn, dict) and isinstance(thread_spawn.get("parent_thread_id"), str):
                  is_subagent = True
                  parent_session_id = parent_session_id or thread_spawn.get("parent_thread_id")
              if payload.get("thread_source") == "subagent" and isinstance(payload.get("parent_thread_id"), str):
                is_subagent = True
                parent_session_id = parent_session_id or payload.get("parent_thread_id")
              fork_id = payload.get("forked_from_id")
              if isinstance(fork_id, str) and fork_id.strip() and fork_id.strip() != raw_id:
                fork_id = fork_id.strip()
                forked_from_id = forked_from_id or fork_id
                ordinal = payload.get("forked_from_ordinal_exclusive")
                if forked_from_id == fork_id and forked_from_ordinal_exclusive is None and type(ordinal) is int and ordinal >= 0:
                  forked_from_ordinal_exclusive = ordinal
              parsed_timestamp = _iso_timestamp_ms(row.get("timestamp"))
              if parsed_timestamp is not None and not session_timestamp_found:
                timestamp = parsed_timestamp
                session_timestamp_found = True
          continue
        if not row.get("type") and isinstance(row.get("id"), str) and isinstance(row.get("timestamp"), str):
          if not session_identity_found:
            raw_id = row.get("id")
            session_identity_found = True
          if row.get("id") == raw_id:
            git = row.get("git")
            if isinstance(git, dict):
              candidate_project_path = git.get("cwd")
              if not usable_codex_project_path(project_path) and isinstance(candidate_project_path, str):
                project_path = candidate_project_path
              if not git_branch and isinstance(git.get("branch"), str):
                git_branch = git.get("branch")
            parsed_timestamp = _iso_timestamp_ms(row.get("timestamp"))
            if parsed_timestamp is not None and not session_timestamp_found:
              timestamp = parsed_timestamp
              session_timestamp_found = True
          continue
        accumulate_codex_tokens(token_state, row)
  except FileNotFoundError:
    return
  except Exception as error:
    if path.suffix == ".zst":
      raise CodexLogError("decoder-unavailable" if str(error) == "decoder-unavailable" else "invalid-frame") from error
    raise
  for row in visible_codex_rows(rows):
    parsed = parse_message(row, "codex")
    if parsed:
      message_events.append(message_event(message_count, parsed))
      message_count += 1
      if parsed["role"] == "user" and not first_question:
        first_question = parsed["content"]
  indexed_title, indexed_updated_at = titles.get(raw_id, ("", ""))
  indexed_timestamp = _iso_timestamp_ms(indexed_updated_at)
  if indexed_timestamp is not None:
    timestamp = max(timestamp, indexed_timestamp)
  emit({
    "kind": "codex-session",
    "source": source,
    "path": str(path),
    "mtimeMs": int(stat.st_mtime * 1000),
    "size": stat.st_size,
    "rawId": raw_id,
    "projectPath": project_path,
    "timestamp": timestamp,
    "originalTitle": indexed_title or title_from(first_question) or raw_id,
    "firstQuestion": first_question,
    "messageCount": message_count,
    "messageEvents": message_events,
    "gitBranch": git_branch,
    "isSubagent": is_subagent,
    "parentSessionId": parent_session_id,
    "forkedFromId": forked_from_id,
    "forkedFromOrdinalExclusive": forked_from_ordinal_exclusive,
    "tokenUsage": finalize_codex_tokens(token_state),
    "tokenEvents": finalize_codex_events(token_state),
  })

def emit_claude_summary(path, stat, index, source):
  raw_id = path.stem
  path_parts = path.parts
  subagents_index = path_parts.index("subagents") if "subagents" in path_parts else -1
  is_subagent = subagents_index > 0
  parent_session_id = path_parts[subagents_index - 1] if is_subagent else None
  meta = index.get(raw_id, {})
  project_path = meta.get("cwd", "")
  timestamp = int(meta.get("startedAt") or stat.st_mtime * 1000)
  first_question = ""
  message_count = 0
  message_events = []
  git_branch = ""
  token_state = new_claude_token_state()
  rows = []
  try:
    with path.open("r", encoding="utf-8", errors="replace") as handle:
      for line in handle:
        try:
          row = json.loads(line)
        except Exception:
          continue
        if not isinstance(row, dict) or row.get("type") not in {"user", "assistant"}:
          continue
        rows.append(row)
        if not project_path and isinstance(row.get("cwd"), str):
          project_path = row.get("cwd")
        if is_subagent:
          raw_id = row.get("agentId") if isinstance(row.get("agentId"), str) else raw_id
          parent_session_id = row.get("sessionId") if isinstance(row.get("sessionId"), str) else parent_session_id
        if not git_branch and isinstance(row.get("gitBranch"), str):
          git_branch = row.get("gitBranch")
        accumulate_claude_tokens(token_state, row)
  except Exception:
    return
  for row in visible_claude_rows(rows):
    parsed = parse_message(row, "claude")
    if parsed:
      message_events.append(message_event(message_count, parsed))
      message_count += 1
      if parsed["role"] == "user" and not first_question:
        first_question = parsed["content"]
  emit({
    "kind": "claude-project",
    "source": source,
    "path": str(path),
    "mtimeMs": int(stat.st_mtime * 1000),
    "size": stat.st_size,
    "rawId": raw_id,
    "projectPath": project_path,
    "timestamp": timestamp,
    "originalTitle": title_from(first_question) or raw_id,
    "firstQuestion": first_question,
    "messageCount": message_count,
    "messageEvents": message_events,
    "gitBranch": git_branch,
    "isSubagent": is_subagent,
    "parentSessionId": parent_session_id,
    "tokenUsage": finalize_claude_tokens(token_state),
    "tokenEvents": finalize_claude_events(token_state),
  })

def text_from_codewiz_part(data):
  if not isinstance(data, dict):
    return ""
  if isinstance(data.get("text"), str):
    return data.get("text")
  return ""

def codewiz_v2_message_rows(db, session_id):
  try:
    has_sm = db.execute("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = 'session_message'").fetchone()
    if not has_sm:
      return None
    cols = {r[1] for r in db.execute("PRAGMA table_info(session_message)").fetchall()}
    order_by = "seq ASC, time_created ASC, id ASC" if "seq" in cols else "time_created ASC, id ASC"
    raw_rows = db.execute(f"SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY {order_by}", (session_id,)).fetchall()
  except Exception:
    return None
  if not raw_rows:
    return None
  normalized = []
  has_tool = False
  for row in raw_rows:
    row_id, rtype, t_created, raw_data = row[0], row[1], row[2], row[3]
    try:
      payload = json.loads(raw_data or "{}")
    except Exception:
      payload = {}
    if not isinstance(payload, dict):
      continue
    time_obj = payload.get("time") if isinstance(payload.get("time"), dict) else {}
    created_ts = time_obj.get("created") if isinstance(time_obj.get("created"), (int, float)) else t_created
    role = rtype if rtype in {"user", "assistant"} else payload.get("role")
    texts = []
    if isinstance(payload.get("content"), list):
      for block in payload.get("content"):
        if isinstance(block, str) and block.strip():
          texts.append(block)
        elif isinstance(block, dict):
          btype = block.get("type")
          if not btype or btype == "text":
            btxt = block.get("text") if isinstance(block.get("text"), str) else block.get("content") if isinstance(block.get("content"), str) else ""
            if btxt:
              texts.append(btxt)
          elif btype in {"tool", "tool-call", "tool_call", "tool-result", "tool_result"}:
            has_tool = True
    elif isinstance(payload.get("text"), str) and payload.get("text"):
      texts.append(payload.get("text"))
    elif rtype in {"tool", "tool-call", "tool_call", "tool-result", "tool_result"}:
      has_tool = True
    msg_meta = {"role": role} if role in {"user", "assistant"} else {}
    for k in ("tokens", "model", "modelID", "modelId", "cost"):
      if k in payload:
        msg_meta[k] = payload[k]
    if not msg_meta and not texts:
      continue
    normalized.append((row_id, t_created, json.dumps(msg_meta), row_id, created_ts, json.dumps({"text": "\n".join(texts).strip()})))
  return normalized, has_tool

def codewiz_message_rows(db, session_id):
  try:
    return db.execute("""
      SELECT message.id, message.time_created, message.data AS message_data,
        part.id AS part_id, part.time_created AS part_time_created, part.data AS part_data
      FROM message
      LEFT JOIN part ON part.message_id = message.id
      WHERE message.session_id = ?
      ORDER BY message.time_created, part.time_created, part.id
    """, (session_id,)).fetchall()
  except Exception:
    return []

def parse_codewiz_row(row):
  try:
    message_data = json.loads(row[2] or "{}")
  except Exception:
    message_data = {}
  try:
    part_data = json.loads(row[5] or "{}")
  except Exception:
    part_data = {}
  role = message_data.get("role") if isinstance(message_data, dict) else None
  if role not in {"user", "assistant"}:
    return None
  content = text_from_codewiz_part(part_data)
  if not content or (role == "user" and not meaningful_user(content)):
    return None
  return {"role": role, "content": content, "timestamp": row[4] if isinstance(row[4], (int, float)) else row[1]}

def codewiz_tokens_from_data(data):
  if not isinstance(data, dict):
    return None
  tokens = data.get("tokens")
  if not isinstance(tokens, dict):
    return None
  cache = tokens.get("cache")
  if isinstance(cache, dict):
    cached = _tok_num(cache.get("read")) + _tok_num(cache.get("write"))
  else:
    cached = _tok_num(tokens.get("cached")) + _tok_num(tokens.get("cache_read")) + _tok_num(tokens.get("cache_write"))
  usage = _tok_create(_tok_num(tokens.get("input")), _tok_num(tokens.get("output")), cached, _tok_num(tokens.get("reasoning")))
  return usage if usage["totalTokens"] > 0 else None

def codewiz_token_events(rows, source):
  entries = {}
  for index, row in enumerate(rows):
    try:
      message_data = json.loads(row[2] or "{}")
    except Exception:
      message_data = {}
    try:
      part_data = json.loads(row[5] or "{}")
    except Exception:
      part_data = {}
    usage = codewiz_tokens_from_data(part_data) or codewiz_tokens_from_data(message_data)
    if not usage:
      continue
    raw_key = row[0] if isinstance(row[0], str) and row[0] else row[3] if isinstance(row[3], str) and row[3] else str(index)
    key = "%s:%s" % (source, raw_key)
    timestamp = row[4] if isinstance(row[4], (int, float)) else row[1]
    model = None
    for candidate in (part_data, message_data):
      if isinstance(candidate, dict):
        for field in ("modelID", "modelId", "model"):
          val = candidate.get(field)
          if isinstance(val, str) and val.strip():
            model = val.strip()
            break
          if field == "model" and isinstance(val, dict):
            for nested in ("modelID", "modelId", "id"):
              nval = val.get(nested)
              if isinstance(nval, str) and nval.strip():
                model = nval.strip()
                break
        if model:
          break
    cost = None
    for candidate in (part_data, message_data):
      if isinstance(candidate, dict):
        val = candidate.get("cost")
        if isinstance(val, (int, float)) and not isinstance(val, bool) and val > 0:
          cost = val
          break
    _tok_put(entries, key, _tok_event(_tok_timestamp(timestamp), key, usage, model, cost))
  return list(entries.values())

def codewiz_token_usage(session):
  return _tok_create(
    session["tokens_input"] if "tokens_input" in session.keys() and session["tokens_input"] else 0,
    session["tokens_output"] if "tokens_output" in session.keys() and session["tokens_output"] else 0,
    (session["tokens_cache_read"] if "tokens_cache_read" in session.keys() and session["tokens_cache_read"] else 0) + (session["tokens_cache_write"] if "tokens_cache_write" in session.keys() and session["tokens_cache_write"] else 0),
    session["tokens_reasoning"] if "tokens_reasoning" in session.keys() and session["tokens_reasoning"] else 0,
  )

def emit_codewiz_summaries(db_path, stat, kind="codewiz-session", trace_source="codewiz", raw_id=None):
  try:
    db = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name IN ('session_v2', 'session')").fetchall()}
    session_entries = []
    seen_ids = set()
    for table_name, from_v2 in (("session_v2", True), ("session", False)):
      if table_name not in tables:
        continue
      fetched = (db.execute(f"SELECT * FROM {table_name} WHERE id = ?", (raw_id,)) if raw_id is not None
        else db.execute(f"SELECT * FROM {table_name} ORDER BY time_updated DESC LIMIT ?", (MAX_SESSION_FILES,))).fetchall()
      for row in fetched:
        sid = row["id"]
        if not sid or sid in seen_ids:
          continue
        seen_ids.add(sid)
        session_entries.append((row, from_v2))
  except Exception:
    return
  try:
    for session, from_v2 in session_entries:
      raw_id = session["id"]
      parent_session_id = session["parent_id"] if "parent_id" in session.keys() else None
      if not isinstance(parent_session_id, str) or not parent_session_id:
        parent_session_id = None
      first_question = ""
      message_count = 0
      message_events = []
      v2_result = codewiz_v2_message_rows(db, raw_id)
      has_tool = False
      if v2_result is not None:
        rows, has_tool = v2_result
      else:
        rows = codewiz_message_rows(db, raw_id)
      token_events = codewiz_token_events(rows, trace_source)
      for row in rows:
        parsed = parse_codewiz_row(row)
        if not parsed:
          continue
        message_events.append(message_event(message_count, parsed))
        message_count += 1
        if parsed["role"] == "user" and not first_question:
          first_question = parsed["content"]
      usage = _tok_total(token_events) if token_events else codewiz_token_usage(session)
      if from_v2 and message_count == 0 and not has_tool and not token_events and usage.get("totalTokens", 0) == 0:
        continue
      project_dir = session["directory"] if "directory" in session.keys() and isinstance(session["directory"], str) and session["directory"] else (session["path"] if "path" in session.keys() and isinstance(session["path"], str) else "")
      emit({
        "kind": kind,
        "path": "%s#%s" % (str(db_path), raw_id),
        "mtimeMs": int(stat.st_mtime * 1000),
        "size": stat.st_size,
        "rawId": raw_id,
        "projectPath": project_dir,
        "timestamp": session["time_updated"] or session["time_created"] or int(stat.st_mtime * 1000),
        "originalTitle": session["title"] or title_from(first_question) or raw_id,
        "firstQuestion": first_question,
        "messageCount": message_count,
        "messageEvents": message_events,
        "gitBranch": "",
        "tokenUsage": usage,
        "tokenEvents": token_events,
        "isSubagent": parent_session_id is not None,
        "parentSessionId": parent_session_id,
      })
  finally:
    try:
      db.close()
    except Exception:
      pass
def _codebuddy_detail(value, key):
  if isinstance(value, list) and value:
    value = value[0]
  return _tok_num(value.get(key)) if isinstance(value, dict) else 0

def _codebuddy_usage(provider_data):
  usage = provider_data.get("usage")
  if isinstance(usage, dict):
    total_input = _tok_num(usage.get("inputTokens"))
    total_output = _tok_num(usage.get("outputTokens"))
    cached = _codebuddy_detail(usage.get("inputTokensDetails"), "cached_tokens")
    reasoning = _codebuddy_detail(usage.get("outputTokensDetails"), "reasoning_tokens")
  else:
    total_input = total_output = cached = reasoning = 0
  raw_usage = provider_data.get("rawUsage")
  if total_input == 0 and total_output == 0 and isinstance(raw_usage, dict):
    total_input = _tok_num(raw_usage.get("prompt_tokens"))
    total_output = _tok_num(raw_usage.get("completion_tokens"))
    cached = _codebuddy_detail(raw_usage.get("prompt_tokens_details"), "cached_tokens")
    reasoning = _codebuddy_detail(raw_usage.get("completion_tokens_details"), "reasoning_tokens")
  if total_input == 0 and total_output == 0:
    return None
  return _tok_create(max(0, total_input - cached), max(0, total_output - reasoning), cached, reasoning)

def emit_codebuddy_summary(path, stat):
  raw_id = path.stem
  project_path = ""
  timestamp = int(stat.st_mtime * 1000)
  original_title = ""
  first_question = ""
  message_count = 0
  message_events = []
  token_entries = {}
  try:
    with path.open("r", encoding="utf-8", errors="replace") as handle:
      for index, line in enumerate(handle):
        try:
          row = json.loads(line)
        except Exception:
          continue
        if not isinstance(row, dict):
          continue
        if isinstance(row.get("sessionId"), str) and row.get("sessionId") and raw_id == path.stem:
          raw_id = row.get("sessionId")
        if not project_path and isinstance(row.get("cwd"), str):
          project_path = row.get("cwd")
        row_timestamp = _tok_timestamp(row.get("timestamp"))
        if row_timestamp and timestamp == int(stat.st_mtime * 1000):
          timestamp = row_timestamp
        if row.get("type") == "ai-title" and isinstance(row.get("aiTitle"), str) and row.get("aiTitle").strip() and not original_title:
          original_title = row.get("aiTitle").strip()
        if row.get("type") == "message" and row.get("role") == "assistant":
          provider_data = row.get("providerData")
          usage = _codebuddy_usage(provider_data) if isinstance(provider_data, dict) else None
          if usage:
            key_value = provider_data.get("messageId") or row.get("id") or "%s:%s:%s" % (index, usage["inputTokens"], usage["outputTokens"])
            key = str(key_value)
            if not key.startswith("codebuddy:"):
              key = "codebuddy:" + key
            model = provider_data.get("model") or provider_data.get("modelId") or provider_data.get("modelName") or row.get("model")
            _tok_put(token_entries, key, _tok_event(row_timestamp, key, usage, model))
        elif row.get("type") == "function_call":
          provider_data = row.get("providerData")
          usage = _codebuddy_usage(provider_data) if isinstance(provider_data, dict) else None
          if usage:
            key_value = row.get("callId") or row.get("id") or "%s:%s:%s" % (index, usage["inputTokens"], usage["outputTokens"])
            key = str(key_value)
            if not key.startswith("codebuddy:"):
              key = "codebuddy:" + key
            model = provider_data.get("model") or provider_data.get("modelId") or provider_data.get("modelName") or row.get("model")
            _tok_put(token_entries, key, _tok_event(row_timestamp, key, usage, model))
        parsed = parse_message(row, "codebuddy")
        if parsed:
          message_events.append(message_event(message_count, parsed))
          message_count += 1
          if parsed["role"] == "user" and not first_question:
            first_question = parsed["content"]
  except Exception:
    return
  token_events = list(token_entries.values())
  emit({
    "kind": "codebuddy-project",
    "source": "codebuddy-cli",
    "path": str(path),
    "mtimeMs": int(stat.st_mtime * 1000),
    "size": stat.st_size,
    "rawId": raw_id,
    "projectPath": project_path,
    "timestamp": timestamp,
    "originalTitle": original_title or title_from(first_question) or raw_id,
    "firstQuestion": first_question,
    "messageCount": message_count,
    "messageEvents": message_events,
    "gitBranch": "",
    "tokenUsage": _tok_total(token_events),
    "tokenEvents": token_events,
  })
def emit_qoder_summary(path, stat):
  raw_id = path.stem
  project_path = ""
  timestamp = int(stat.st_mtime * 1000)
  first_question = ""
  message_count = 0
  message_events = []
  path_str = str(path)
  slug = ""
  if "/projects/" in path_str:
    after_projects = path_str.split("/projects/")[1]
    slug = after_projects.split("/")[0]
  if slug:
    raw_id = "%s/%s" % (slug, path.stem)
    project_path = re.sub(r"-[0-9a-f]{8}$", "", slug) or slug
  try:
    with path.open("r", encoding="utf-8", errors="replace") as handle:
      for index, line in enumerate(handle):
        try:
          row = json.loads(line)
        except Exception:
          continue
        if not isinstance(row, dict):
          continue
        parsed = parse_message(row, "qoder")
        if parsed:
          message_events.append(message_event(message_count, parsed))
          message_count += 1
          if parsed["role"] == "user" and not first_question:
            first_question = parsed["content"]
  except Exception:
    return
  emit({
    "kind": "qoder-project",
    "source": "qoder",
    "path": str(path),
    "mtimeMs": int(stat.st_mtime * 1000),
    "size": stat.st_size,
    "rawId": raw_id,
    "projectPath": project_path,
    "timestamp": timestamp,
    "originalTitle": title_from(first_question) or raw_id,
    "firstQuestion": first_question,
    "messageCount": message_count,
    "messageEvents": message_events,
    "gitBranch": "",
    "tokenUsage": _tok_empty(),
    "tokenEvents": [],
  })
def read_omp_session_id(path):
  # The header is line 1 in legacy files and line 2 after the fixed-width title slot.
  try:
    with path.open("r", encoding="utf-8", errors="replace") as handle:
      for _ in range(2):
        line = handle.readline()
        if not line:
          break
        try:
          row = json.loads(line)
        except Exception:
          continue
        if isinstance(row, dict) and row.get("type") == "session":
          value = row.get("id")
          return value.strip() if isinstance(value, str) and value.strip() else None
  except Exception:
    return None
  return None
def _omp_usage(usage):
  output = _tok_num(usage.get("output"))
  reasoning = _tok_num(usage.get("reasoning"))
  return _tok_create(
    _tok_num(usage.get("input")),
    max(0, output - reasoning),
    _tok_num(usage.get("cacheRead")) + _tok_num(usage.get("cacheWrite")),
    reasoning,
  )
def _omp_timestamp(value):
  if isinstance(value, (int, float)) and not isinstance(value, bool):
    return int(value)
  return _iso_timestamp_ms(value)
omp_session_ids = {}
def emit_omp_summary(path, stat):
  rows = []
  with path.open("r", encoding="utf-8", errors="replace") as handle:
    for line in handle:
      try:
        row = json.loads(line)
      except Exception:
        continue
      if isinstance(row, dict):
        rows.append(row)
  title_slot = ""
  body = rows
  if rows and rows[0].get("type") == "title":
    value = rows[0].get("title")
    title_slot = value.strip() if isinstance(value, str) else ""
    body = rows[1:]
  active = visible_omp_rows(rows)
  if active is None:
    return
  header = body[0]
  raw_id = header["id"].strip()
  project_path = header.get("cwd").strip() if isinstance(header.get("cwd"), str) else ""
  timestamp = _omp_timestamp(header.get("timestamp"))
  if not project_path or timestamp is None:
    return
  first_question = ""
  message_count = 0
  message_events = []
  for row in active:
    parsed = parse_message(row, "omp")
    if parsed:
      message_events.append(message_event(message_count, parsed))
      message_count += 1
      if parsed["role"] == "user" and not first_question:
        first_question = parsed["content"]
  if message_count == 0:
    return
  name = title_slot
  if not name:
    for row in body:
      if row.get("type") == "session_info" and isinstance(row.get("name"), str):
        name = row.get("name").strip()
      elif row.get("type") == "title_change" and isinstance(row.get("title"), str):
        name = row.get("title").strip()
  if not name and isinstance(header.get("title"), str):
    name = header.get("title").strip()
  token_events = []
  for index, row in enumerate(body):
    key = "omp:%s" % (row.get("id") if isinstance(row.get("id"), str) and row.get("id") else index)
    if row.get("type") == "model_usage" and isinstance(row.get("usage"), dict):
      usage_obj = row.get("usage")
      model = row.get("model") or row.get("modelId") or usage_obj.get("model")
      cost_obj = usage_obj.get("cost")
      cost = cost_obj.get("total") if isinstance(cost_obj, dict) else row.get("cost")
      token_events.append(_tok_event(_omp_timestamp(row.get("timestamp")) or 0, key, _omp_usage(usage_obj), model, cost))
    elif row.get("type") == "message" and isinstance(row.get("message"), dict):
      message = row.get("message")
      if message.get("role") == "assistant" and isinstance(message.get("usage"), dict):
        usage_obj = message.get("usage")
        event_timestamp = _omp_timestamp(message.get("timestamp"))
        if event_timestamp is None:
          event_timestamp = _omp_timestamp(row.get("timestamp")) or 0
        model = message.get("model") or message.get("modelId") or row.get("model")
        cost_obj = usage_obj.get("cost")
        cost = cost_obj.get("total") if isinstance(cost_obj, dict) else message.get("cost")
        token_events.append(_tok_event(event_timestamp, key, _omp_usage(usage_obj), model, cost))
  # Subagent transcripts live at <parent-stem>/<AgentId>.jsonl next to <parent-stem>.jsonl.
  parent_file = Path(str(path.parent) + ".jsonl")
  parent_id = None
  if parent_file.is_file():
    key = str(parent_file)
    if key not in omp_session_ids:
      omp_session_ids[key] = read_omp_session_id(parent_file)
    parent_id = omp_session_ids[key]
  emit({
    "kind": "omp-session",
    "source": "omp-cli",
    "path": str(path),
    "mtimeMs": int(stat.st_mtime * 1000),
    "size": stat.st_size,
    "rawId": raw_id,
    "projectPath": project_path,
    "timestamp": timestamp,
    "originalTitle": name or title_from(first_question) or raw_id,
    "firstQuestion": first_question,
    "messageCount": message_count,
    "messageEvents": message_events,
    "gitBranch": "",
    "isSubagent": parent_id is not None,
    "parentSessionId": parent_id or "",
    "tokenUsage": _tok_total(token_events),
    "tokenEvents": token_events,
  })
def emit_session(kind, source, path, stat, titles, claude_index):
  if kind == "codex-session":
    emit_codex_summary(path, stat, titles, source)
  elif kind == "claude-project":
    emit_claude_summary(path, stat, claude_index, source)
  elif kind == "qoder-project":
    emit_qoder_summary(path, stat)
  elif kind == "omp-session":
    emit_omp_summary(path, stat)
  elif kind == "codebuddy-project":
    emit_codebuddy_summary(path, stat)

if search_requests:
  for search_request in search_requests:
    search_page = {"error": "session-changed"}
    try:
      kind, source = search_request["kind"], search_request["source"]
      if kind in {"codewiz-session", "opencode-session"}:
        path = Path(search_request["path"].rsplit("#", 1)[0])
        emit_codewiz_summaries(path, path.stat(), kind, "codewiz" if kind == "codewiz-session" else "opencode", search_request["rawId"])
      else:
        path = Path(search_request["path"])
        if kind == "codex-session":
          path = codex_path(path)
        emit_session(kind, source, path, path.stat(), {}, {})
    except (OSError, ValueError, CodexLogError, sqlite3.DatabaseError):
      # The source can rotate or change between discovery and body collection.
      search_page = {"error": "session-changed"}
    print(json.dumps(search_page, separators=(",", ":")))
  raise SystemExit(0)

candidates = []
for source in ("antigravity", "antigravity-cli"):
  if source not in enabled_optional_sources:
    continue
  brain = home / ".gemini" / source / "brain"
  for logs in brain.glob("*/.system_generated/logs"):
    if logs.parents[1].name.startswith("."):
      continue
    for name in ("transcript_full.jsonl", "transcript.jsonl"):
      path = logs / name
      if path.is_file():
        version = antigravity_version(path)
        candidates.append((version["mtimeMs"] / 1000, "antigravity-transcript", source, path, version["size"]))
        break
sources = [
  ("codex-session", "codex-cli", home / ".codex" / "sessions", "*.jsonl"),
  ("claude-project", "claude-cli", home / ".claude" / "projects", "*.jsonl"),
]
optional_sources = [__OPTIONAL_SOURCE_DESCRIPTORS__]
sources.extend(item for item in optional_sources if item[1] in enabled_optional_sources)
for kind, source, root, pattern in sources:
  if not root.exists():
    continue
  paths = root.rglob(pattern) if root.is_dir() else []
  if kind == "codex-session" and root.is_dir():
    from itertools import chain
    paths = chain(paths, root.rglob("*.jsonl.zst"))
  for path in paths:
    try:
      stat = path.stat()
      candidates.append((stat.st_mtime, kind, source, path, stat.st_size))
    except Exception:
      pass

__CODEWIZ_COLLECTION__
__OPENCODE_COLLECTION__
codex_titles = {
  "codex-cli": load_codex_titles(".codex"),
  __OPTIONAL_CODEX_TITLE_INDEXES__
}
claude_indexes = {
  "claude-cli": load_claude_index(".claude"),
  __OPTIONAL_CLAUDE_INDEXES__
}
# Choose the representation by native identity before applying the scan limit.
# Guardian cleanup records keep their individual path even when an id collides.
codex_files = {}
other_files = []
for item in sorted(candidates, key=lambda item: (-item[0], str(item[3]))):
  mtime, kind, source, path, size = item
  if kind != "codex-session":
    other_files.append(item)
    continue
  try:
    with open_codex_bytes(path, header_only=True) as binary:
      for line in io.TextIOWrapper(binary, encoding="utf-8", errors="replace"):
        try:
          row = json.loads(line)
        except ValueError:
          continue
        raw_id = codex_record_id(row)
        if isinstance(raw_id, str) and raw_id:
          if is_codex_guardian_meta(row):
            emit_excluded_codex(source, raw_id, path)
            break
          key = (source, raw_id)
          previous = codex_files.get(key)
          if previous is None:
            codex_files[key] = item
          elif previous[3].suffix == ".zst" and path.suffix != ".zst":
            codex_files[key] = (previous[0], kind, source, path, size)
          break
      else:
        other_files.append(item)
  except FileNotFoundError:
    continue
  except Exception as error:
    if path.suffix != ".zst":
      raise
    emit({"kind": "codex-read-error", "reason": "decoder-unavailable" if str(error) == "decoder-unavailable" else "invalid-frame"})
for _mtime, kind, source, path, _size in sorted(other_files + list(codex_files.values()), key=lambda item: -item[0])[:MAX_SESSION_FILES]:
  try:
    stat = path.stat()
    if kind == "antigravity-transcript":
      emit({"kind": kind, "source": source, "rawId": path.parents[2].name, "path": str(path),
        "mtimeMs": round(_mtime * 1000), "size": _size})
    else:
      emit_session(kind, source, path, stat, codex_titles.get(source, {}), claude_indexes.get(source, {}))
  except CodexLogError as error:
    emit({"kind": "codex-read-error", "reason": str(error)})
  except FileNotFoundError:
    continue
  except Exception:
    if kind in {"codex-session", "antigravity-transcript"}:
      raise
    # Existing optional sources may lack usable records on an older application schema.
    continue`;

function buildRemoteCollectorCommand(
  enabledOptionalSources: SessionSource[],
  options: { includeCodeWiz?: boolean; includeOpenCode?: boolean; searchBodies?: SearchBodyRequest[]; wsl?: boolean } = {},
): string {
  const descriptors: Record<string, string> = {
    "tclaude-cli": '("claude-project", "tclaude-cli", home / ".tclaude" / "projects", "*.jsonl")',
    "tcodex-cli": '("codex-session", "tcodex-cli", home / ".tcodex" / "sessions", "*.jsonl")',
    "codebuddy-cli": '("codebuddy-project", "codebuddy-cli", home / ".codebuddy" / "projects", "*.jsonl")',
    "qoder": '("qoder-project", "qoder", home / ".qoder" / "cache" / "projects", "*.jsonl")',
    "omp-cli": '("omp-session", "omp-cli", home / ".omp" / "agent" / "sessions", "*.jsonl")',
  };
  const optionalSources = enabledOptionalSources.filter((source) => source in descriptors);
  const antigravitySources = options.wsl ? [] : enabledOptionalSources.filter((source) => source === "antigravity" || source === "antigravity-cli");
  const optionalCodexTitleIndexes = optionalSources.includes("tcodex-cli")
    ? '"tcodex-cli": load_codex_titles(".tcodex"),'
    : "";
  const optionalClaudeIndexes = optionalSources.includes("tclaude-cli")
    ? '"tclaude-cli": load_claude_index(".tclaude"),'
    : "";
  const codewizCollection = options.includeCodeWiz === false
    ? ""
    : String.raw`codewiz_db = home / ".local" / "share" / "codewiz" / "opencode.db"
try:
  if codewiz_db.exists():
    emit_codewiz_summaries(codewiz_db, codewiz_db.stat())
except Exception:
  pass`;
  const opencodeCollection = options.includeOpenCode === false
    ? ""
    : String.raw`opencode_db = home / ".local" / "share" / "opencode" / "opencode.db"
try:
  if opencode_db.exists():
    emit_codewiz_summaries(opencode_db, opencode_db.stat(), kind="opencode-session", trace_source="opencode")
except Exception:
  pass`;
  const script = REMOTE_COLLECTOR_SCRIPT
    .replace("__INDEX_SEARCH_TEXT__", options.wsl ? "False" : "True")
    .replace("__SEARCH_BODIES__", Buffer.from(JSON.stringify(options.searchBodies ?? [])).toString("base64"))
    .replace("__ENABLED_OPTIONAL_SOURCES__", JSON.stringify([...optionalSources, ...antigravitySources]))
    .replace("__OPTIONAL_SOURCE_DESCRIPTORS__", optionalSources.map((source) => descriptors[source]).join(",\n  "))
    .replace("__OPTIONAL_CODEX_TITLE_INDEXES__", optionalCodexTitleIndexes)
    .replace("__OPTIONAL_CLAUDE_INDEXES__", optionalClaudeIndexes)
    .replace("__CODEWIZ_COLLECTION__", codewizCollection)
    .replace("__OPENCODE_COLLECTION__", opencodeCollection);
  return buildPythonBase64Command(script);
}

function buildPythonBase64Command(script: string): string {
  const zlib = require("node:zlib") as typeof import("node:zlib");
  const compressed = zlib.deflateRawSync(Buffer.from(script, "utf-8"));
  const encoded = compressed.toString("base64");
  return `python3 -c 'import base64,zlib; exec(zlib.decompress(base64.b64decode("${encoded}"), -15).decode("utf-8"))'`;
}
