import * as fs from "node:fs";
import * as path from "node:path";

import {
  cleanTitle,
  extractAntigravityAttachments,
  extractAntigravityUserRequest,
  isMeaningfulUserMessage,
} from "../format-adapters";
import type { LoadedSession, SessionMessage, SessionSource, TokenUsageEvent } from "../types";
import {
  createIndexedSession,
  decodeFileUriToPath,
  messageFromParts,
  normalizeTraceTitle,
  readOnlyDatabase,
  timestampMs,
  timestampString,
} from "./alternative-helpers";
import {
  dedupeTraceEvents,
  firstStringField,
  isRecord,
  numberField,
  parseMaybeJson,
  putTokenEvent,
  readJsonl,
  safeStat,
  shouldSkipFile,
  stringField,
  stringifyDetail,
  tokenEvent,
  tokenUsageFromEvents,
  unknownField,
  type SessionLoadOptions,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./common";

export const ANTIGRAVITY_DIR = "antigravity";

// The `agy` CLI stores the same layout under its own sibling directory.
export const ANTIGRAVITY_CLI_DIR = "antigravity-cli";
// Antigravity IDE stores the same layout under its own sibling directory.
export const ANTIGRAVITY_IDE_DIR = "antigravity-ide";
/** Model checks ask their questions from temporary directories with this name; those are not the user's conversations. */
export const MODEL_CHECK_DIRECTORY_PREFIX = "agent-recall-probe-";

// Antigravity appends transcript entries when a step finishes writing, so a tool
// result can precede the planner response that requested it in file order.
// step_index is the only reliable conversation order.
function antigravityTranscriptPath(logsDir: string): string | null {
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const candidate = path.join(logsDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function antigravityReadVarint(buffer: Buffer, offset: number): [number, number] | null {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index];
    index += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, index];
    shift += 7;
    if (shift > 63) return null;
  }
  return null;
}

interface AntigravityProtoField {
  field: number;
  varint: number;
  bytes: Buffer | null;
}

// The conversation metadata blob is protobuf, but only a few scalars are used
// (workspace URI, branch, creation time). Decoding the wire format directly
// avoids pinning a generated schema that Google never published.
function antigravityProtoFields(buffer: Buffer): AntigravityProtoField[] {
  const fields: AntigravityProtoField[] = [];
  let index = 0;
  while (index < buffer.length) {
    const tag = antigravityReadVarint(buffer, index);
    if (!tag) return fields;
    index = tag[1];
    const field = Math.floor(tag[0] / 8);
    const wire = tag[0] % 8;
    if (wire === 0) {
      const value = antigravityReadVarint(buffer, index);
      if (!value) return fields;
      index = value[1];
      fields.push({ field, varint: value[0], bytes: null });
      continue;
    }
    if (wire === 2) {
      const length = antigravityReadVarint(buffer, index);
      if (!length) return fields;
      const end = length[1] + length[0];
      if (end > buffer.length) return fields;
      fields.push({ field, varint: 0, bytes: buffer.subarray(length[1], end) });
      index = end;
      continue;
    }
    if (wire === 5) {
      index += 4;
      continue;
    }
    if (wire === 1) {
      index += 8;
      continue;
    }
    // Groups are not part of this format; stop instead of guessing lengths.
    return fields;
  }
  return fields;
}

function antigravityFieldText(fields: AntigravityProtoField[], field: number): string {
  return fields.find((entry) => entry.field === field && entry.bytes)?.bytes?.toString("utf8").trim() ?? "";
}

interface AntigravityTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

interface AntigravityFailedCall {
  callId: string;
  status: "failed" | "aborted" | "unknown";
  detail: string;
  timestampMs: number;
}

interface AntigravityConversationDb {
  projectPath: string;
  gitBranch: string | null;
  createdAtMs: number;
  title: string;
  /** Raw field 5: the conversation that spawned this one, when present. */
  ownerConversationId: string;
  agentName: string;
  /** Planner step index -> token usage of that model call (payload field 5.9). */
  usageByStep: Map<number, AntigravityTokenUsage>;
  /** Planner step index -> real tool call ids in call order (payload field 20.7.1). */
  toolCallIdsByStep: Map<number, string[]>;
  /** Result step index -> real tool call id it belongs to (payload field 5.4.1). */
  resultCallIdsByStep: Map<number, string>;
  /** Failed or aborted tool steps, which the transcript does not contain. */
  failedCalls: AntigravityFailedCall[];
}

function antigravityFieldBytes(fields: AntigravityProtoField[], field: number): Buffer | null {
  return fields.find((entry) => entry.field === field && entry.bytes)?.bytes ?? null;
}

function antigravityFieldVarint(fields: AntigravityProtoField[], field: number): number {
  return fields.find((entry) => entry.field === field && !entry.bytes)?.varint ?? 0;
}

function antigravityStepTimestampMs(metaFields: AntigravityProtoField[]): number {
  const stamp = antigravityFieldBytes(metaFields, 1);
  if (!stamp) return 0;
  const seconds = antigravityFieldVarint(antigravityProtoFields(stamp), 1);
  return seconds > 0 ? seconds * 1000 : 0;
}

function antigravityToolCallIdentity(message: Buffer | null): string {
  if (!message) return "";
  return antigravityFieldText(antigravityProtoFields(message), 1);
}

function antigravityErrorText(errorDetails: Uint8Array | undefined): string {
  if (!errorDetails) return "";
  const fields = antigravityProtoFields(Buffer.from(errorDetails));
  return antigravityFieldText(fields, 1)
    || antigravityFieldText(fields, 2)
    || antigravityFieldText(fields, 3);
}

export const ANTIGRAVITY_METADATA_SQL = "SELECT data FROM trajectory_metadata_blob WHERE id = 'main'";

export const ANTIGRAVITY_STEPS_SQL = "SELECT idx, step_type, status, step_payload, error_details FROM steps WHERE step_type IN (15, 23, 132) ORDER BY idx";

export interface AntigravityStepRow {
  idx: number;
  step_type: number;
  status: number;
  step_payload?: Uint8Array;
  error_details?: Uint8Array;
}

export interface AntigravitySidecars {
  annotation: string;
  metadata?: Uint8Array;
  steps: AntigravityStepRow[];
}

function parseAntigravityMetadata(data: Uint8Array | undefined, root?: string) {
  if (!data) return null;
  const outer = antigravityProtoFields(Buffer.from(data));
  const workspace = antigravityFieldBytes(outer, 1);
  const createdAt = antigravityFieldBytes(outer, 2);
  let projectPath = workspace
    ? decodeFileUriToPath(antigravityFieldText(antigravityProtoFields(workspace), 1))
      || decodeFileUriToPath(antigravityFieldText(outer, 7))
    : "";
  let gitBranch = workspace ? antigravityFieldText(antigravityProtoFields(workspace), 4) || null : null;
  const projectId = antigravityFieldText(outer, 18);
  if (!projectPath && projectId && projectId !== "outside-of-project" && root) {
    const resolved = resolveAntigravityConfigProject(root, projectId);
    if (resolved) {
      projectPath = resolved.projectPath;
      if (!gitBranch && resolved.gitBranch) gitBranch = resolved.gitBranch;
    }
  }
  const seconds = createdAt ? antigravityFieldVarint(antigravityProtoFields(createdAt), 1) : 0;
  // Field 5 names the conversation that spawned this one. It is absent for
  // user-started conversations; a subagent run carries the parent in both
  // field 5 and field 6, so callers compare it with the conversation id.
  const ownerConversationId = antigravityFieldText(outer, 5);
  const agent = antigravityFieldBytes(outer, 4);
  const agentName = agent ? antigravityFieldText(antigravityProtoFields(agent), 1) : "";
  if (!projectPath && !gitBranch && seconds <= 0 && !ownerConversationId && !agentName) return null;
  return {
    projectPath,
    gitBranch,
    createdAtMs: seconds > 0 ? seconds * 1000 : 0,
    ownerConversationId,
    agentName,
  };
}

function resolveAntigravityConfigProject(root: string, projectId: string): { projectPath: string; gitBranch: string | null } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(projectId)) return null;
  const configPath = path.join(path.dirname(root), "config", "projects", `${projectId}.json`);
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    const resources = unknownField(unknownField(parsed, "projectResources"), "resources");
    if (!Array.isArray(resources)) return null;
    for (const resource of resources) {
      if (!isRecord(resource)) continue;
      const directUri = stringField(resource, "folderUri");
      const gitFolder = unknownField(resource, "gitFolder");
      const gitUri = isRecord(gitFolder) ? stringField(gitFolder, "folderUri") : "";
      const projectPath = decodeFileUriToPath(directUri || gitUri);
      if (projectPath) {
        const gitBranch = isRecord(gitFolder) ? (stringField(gitFolder, "defaultBranch") || null) : null;
        return { projectPath, gitBranch };
      }
    }
  } catch {
    // Missing or unreadable project registry entry leaves projectPath empty.
  }
  return null;
}

// The steps table carries what the display transcript drops: failed tool results,
// per-call token usage, and the conversation title. Field numbers were verified
// against the transcript of the same step (see the design note).
function parseAntigravitySteps(rows: AntigravityStepRow[]): Pick<
  AntigravityConversationDb, "title" | "usageByStep" | "toolCallIdsByStep" | "resultCallIdsByStep" | "failedCalls"
> {
  const usageByStep = new Map<number, AntigravityTokenUsage>();
  const toolCallIdsByStep = new Map<number, string[]>();
  const resultCallIdsByStep = new Map<number, string>();
  const failedCalls: AntigravityFailedCall[] = [];
  let title = "";
  for (const row of rows) {
    if (!row.step_payload) continue;
    const payload = antigravityProtoFields(Buffer.from(row.step_payload));
    const meta = antigravityFieldBytes(payload, 5);
    const metaFields = meta ? antigravityProtoFields(meta) : [];
    if (row.step_type === 15) {
      const usageMessage = antigravityFieldBytes(metaFields, 9);
      if (usageMessage) {
        const usageFields = antigravityProtoFields(usageMessage);
        const usage: AntigravityTokenUsage = {
          inputTokens: antigravityFieldVarint(usageFields, 2),
          cachedInputTokens: antigravityFieldVarint(usageFields, 5),
          outputTokens: antigravityFieldVarint(usageFields, 10),
          reasoningOutputTokens: antigravityFieldVarint(usageFields, 9),
        };
        if (usage.inputTokens || usage.cachedInputTokens || usage.outputTokens || usage.reasoningOutputTokens) {
          usageByStep.set(row.idx, usage);
        }
      }
      const textMessage = antigravityFieldBytes(payload, 20);
      if (textMessage) {
        const callIds = antigravityProtoFields(textMessage)
          .filter((field) => field.field === 7 && field.bytes)
          .map((field) => antigravityToolCallIdentity(field.bytes ?? null))
          .filter(Boolean);
        if (callIds.length) toolCallIdsByStep.set(row.idx, callIds);
      }
      continue;
    }
    if (row.step_type === 23) {
      const titleMessage = antigravityFieldBytes(payload, 30);
      const value = titleMessage ? antigravityFieldText(antigravityProtoFields(titleMessage), 4) : "";
      if (value) title = value;
      continue;
    }
    if (row.step_type === 132) {
      const callId = antigravityToolCallIdentity(antigravityFieldBytes(metaFields, 4));
      if (callId) resultCallIdsByStep.set(row.idx, callId);
      if (row.status === 3 || !callId) continue;
      const toolError = antigravityFieldBytes(payload, 31);
      const output = antigravityFieldBytes(payload, 140);
      failedCalls.push({
        callId,
        status: row.status === 6 ? "aborted" : row.status === 7 ? "failed" : "unknown",
        detail: (toolError ? antigravityFieldText(antigravityProtoFields(toolError), 2) : "")
          || antigravityErrorText(row.error_details)
          || (output ? antigravityFieldText(antigravityProtoFields(output), 2) : ""),
        timestampMs: antigravityStepTimestampMs(metaFields),
      });
    }
  }
  return { title, usageByStep, toolCallIdsByStep, resultCallIdsByStep, failedCalls };
}

function readAntigravitySidecars(root: string, id: string): AntigravitySidecars {
  const result: AntigravitySidecars = { annotation: "", steps: [] };
  const annotationPath = path.join(root, "annotations", `${id}.pbtxt`);
  if (fs.existsSync(annotationPath)) {
    try {
      result.annotation = fs.readFileSync(annotationPath, "utf8");
    } catch {
      // The optional annotation may disappear or be unreadable during discovery.
    }
  }
  const db = readOnlyDatabase(path.join(root, "conversations", `${id}.db`));
  if (!db) return result;
  try {
    try {
      result.metadata = (db.prepare(ANTIGRAVITY_METADATA_SQL).get() as { data?: Uint8Array } | undefined)?.data;
    } catch {
      // Old databases may lack metadata while still containing readable steps.
    }
    try {
      result.steps = db.prepare(ANTIGRAVITY_STEPS_SQL).all() as unknown as AntigravityStepRow[];
    } catch {
      // An unknown steps schema still permits metadata and transcript indexing.
    }
  } finally {
    db.close();
  }
  return result;
}

function antigravityUnescapeProtoText(value: string): string {
  return value.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gu, (match, escape: string) => {
    if (escape === "n") return "\n";
    if (escape === "r") return "\r";
    if (escape === "t") return "\t";
    if (escape === '"' || escape === "'" || escape === "\\") return escape;
    if (escape.startsWith("u") || escape.startsWith("x")) {
      const code = Number.parseInt(escape.slice(1), 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : match;
    }
    return match;
  });
}

function antigravityAnnotationTitle(text: string): string {
  const raw = /(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/u.exec(text)?.[1] ?? "";
  return raw ? antigravityUnescapeProtoText(raw).trim() : "";
}

const MAX_ANTIGRAVITY_SUMMARY_CODE_POINTS = 160;

function normalizeAntigravitySummaryText(value: string): string {
  const firstLine = value
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  const points = Array.from(firstLine);
  if (points.length <= MAX_ANTIGRAVITY_SUMMARY_CODE_POINTS) return firstLine;
  return `${points.slice(0, MAX_ANTIGRAVITY_SUMMARY_CODE_POINTS).join("")}…`;
}

function antigravityToolCallSummary(rawArgs: unknown): string {
  const parsed = parseMaybeJson(rawArgs);
  if (!isRecord(parsed)) return "";
  const explicit = firstStringField(parsed, ["toolSummary", "toolAction"]);
  if (explicit) return normalizeAntigravitySummaryText(explicit);

  const commandOrPath = firstStringField(parsed, [
    "CommandLine",
    "Command",
    "command",
    "cmd",
    "Path",
    "path",
    "file_path",
    "AbsolutePath",
    "TargetFile",
    "File",
    "DirectoryPath",
    "SearchPath",
    "SearchDirectory",
  ]);
  if (commandOrPath) return normalizeAntigravitySummaryText(commandOrPath);

  const searchOrUrl = firstStringField(parsed, [
    "Query",
    "query",
    "SearchTerm",
    "Pattern",
    "Url",
    "url",
    "domain",
  ]);
  if (searchOrUrl) return normalizeAntigravitySummaryText(searchOrUrl);

  const queries = unknownField(parsed, "queries");
  if (Array.isArray(queries)) {
    const joined = queries
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim())
      .join(", ");
    if (joined) return normalizeAntigravitySummaryText(joined);
  }

  const upperAction = stringField(parsed, "Action").trim();
  const upperTaskId = firstStringField(parsed, ["TaskId", "CommandId"]);
  if (upperAction && upperTaskId) return normalizeAntigravitySummaryText(`${upperAction} ${upperTaskId}`);

  const lowerAction = stringField(parsed, "action").trim();
  const lowerName = stringField(parsed, "name").trim();
  if (lowerAction && lowerName) return normalizeAntigravitySummaryText(`${lowerAction} ${lowerName}`);

  const structuredMeta = firstStringField(parsed, [
    "Role",
    "Name",
    "TypeName",
    "TaskName",
    "Recipient",
    "TaskId",
    "CommandId",
    "Action",
    "action",
    "title",
    "name",
    "CronExpression",
  ]);
  if (structuredMeta) return normalizeAntigravitySummaryText(structuredMeta);

  const questions = unknownField(parsed, "questions");
  if (Array.isArray(questions) && isRecord(questions[0])) {
    const firstQuestionText = stringField(questions[0], "question").trim();
    if (firstQuestionText) return normalizeAntigravitySummaryText(firstQuestionText);
  }

  const fallbackText = firstStringField(parsed, ["Description", "Task", "Prompt", "Message", "brief", "plan"]);
  return fallbackText ? normalizeAntigravitySummaryText(fallbackText) : "";
}

function antigravitySystemMessageBody(content: string): string {
  // The preamble names the tag before the real block, so anchor on the closing
  // tag and take the nearest preceding opening tag.
  const close = content.lastIndexOf("</SYSTEM_MESSAGE>");
  const open = close >= 0 ? content.lastIndexOf("<SYSTEM_MESSAGE>", close) : -1;
  if (open >= 0 && close > open) return content.slice(open + "<SYSTEM_MESSAGE>".length, close).trim();
  return content.trim();
}

// Tool results prefix Created At/Completed At lines before the payload.
function antigravityToolResultBody(content: string): string {
  return content.replace(/^(?:Created At:[^\n]*\n)?(?:Completed At:[^\n]*\n)?/u, "").trim();
}

function antigravityRootFromTranscript(filePath: string): string | undefined {
  const logsDir = path.dirname(filePath);
  const systemGenerated = path.dirname(logsDir);
  const conversationDir = path.dirname(systemGenerated);
  const brainDir = path.dirname(conversationDir);
  if (path.basename(logsDir) !== "logs" || path.basename(systemGenerated) !== ".system_generated" || path.basename(brainDir) !== "brain") {
    return undefined;
  }
  return path.dirname(brainDir);
}

export function loadAntigravitySessionRows(
  filePath: string,
  conversationId: string,
  stat: VirtualSessionFileStat,
  source: "antigravity" | "antigravity-cli",
  transcript: unknown[],
  sidecars: AntigravitySidecars,
  keyPrefix: "antigravity" | "antigravity-ide" | "antigravity-cli" = source === "antigravity-cli" ? "antigravity-cli" : "antigravity",
): LoadedSession | null {
  const traceSource = source;
  const rows = transcript.filter(isRecord);
  if (!rows.length) return null;
  const entries = rows
    .map((row, arrival) => ({ row, arrival }))
    .sort((left, right) => {
      const stepDelta = numberField(left.row, "step_index") - numberField(right.row, "step_index");
      return stepDelta !== 0 ? stepDelta : left.arrival - right.arrival;
    });

  const conversationDb = {
    ...parseAntigravityMetadata(sidecars.metadata, antigravityRootFromTranscript(filePath)),
    ...parseAntigravitySteps(sidecars.steps),
  };
  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  const tokenEntries = new Map<string, TokenUsageEvent>();
  // Step numbers restart in every conversation, so usage keys carry the
  // session prefix and conversation; usage totals keep one row per key across all Sessions.
  const usageKey = (stepIndex: number) => `${keyPrefix === "antigravity-ide" ? "antigravity-ide" : "antigravity"}:${conversationId}:${stepIndex}`;
  const pendingCalls: Array<{ callId: string; title: string }> = [];
  const createdAtByStep = new Map<number, string>();
  const modelByStep = new Map<number, string>();
  const transcriptCallsByRealId = new Map<string, { callId: string; title: string; timestamp: string }>();
  const pairedRealIds = new Set<string>();
  let firstUserQuestion = "";
  let firstMs = 0;
  let lastMs = 0;
  for (const { row } of entries) {
    const timestamp = stringField(row, "created_at");
    const createdMs = timestampMs(timestamp);
    if (createdMs > 0) {
      firstMs ||= createdMs;
      lastMs = createdMs;
    }
    const stepIndex = numberField(row, "step_index");
    if (timestamp) createdAtByStep.set(stepIndex, timestamp);
    const stepModel = (stringField(row, "model") || stringField(row, "model_name")).trim();
    if (stepModel) modelByStep.set(stepIndex, stepModel);
    const type = stringField(row, "type");
    const content = stringField(row, "content");
    const thinking = stringField(row, "thinking");
    const attachments = extractAntigravityAttachments(unknownField(row, "media"));
    // The CLI transcript reports its own usage; the desktop transcript omits it
    // and the database supplies it instead. Prefer whichever has the step.
    if (numberField(row, "input_tokens") || numberField(row, "output_tokens") || numberField(row, "cache_read_tokens")) {
      putTokenEvent(tokenEntries, {
        ...tokenEvent(
          timestampMs(timestamp),
          usageKey(stepIndex),
          numberField(row, "input_tokens"),
          numberField(row, "output_tokens"),
          numberField(row, "cache_read_tokens"),
          0,
        ),
        ...(stepModel ? { model: stepModel } : {}),
      });
    }
    if (thinking.trim()) {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Thinking",
        detail: stringifyDetail(thinking),
        timestamp,
        callId: null,
        eventType: "antigravity.thought",
        status: "completed",
      });
    }
    const toolCalls = unknownField(row, "tool_calls");
    if (Array.isArray(toolCalls)) {
      toolCalls.forEach((call, position) => {
        if (!isRecord(call)) return;
        const name = stringField(call, "name") || "tool";
        const rawArgs = parseMaybeJson(unknownField(call, "args"));
        const callId = `antigravity:${stepIndex}:${position}`;
        const title = normalizeTraceTitle(name, antigravityToolCallSummary(rawArgs));
        traceDrafts.push({
          kind: "tool_call",
          source: traceSource,
          title,
          detail: stringifyDetail(rawArgs),
          timestamp,
          callId,
          eventType: "antigravity.toolCall",
          status: "running",
        });
        pendingCalls.push({ callId, title });
        const realId = conversationDb?.toolCallIdsByStep.get(stepIndex)?.[position];
        if (realId) transcriptCallsByRealId.set(realId, { callId, title, timestamp });
      });
    }
    if (type === "USER_INPUT") {
      const request = extractAntigravityUserRequest(content);
      if (isMeaningfulUserMessage(request)) {
        if (!firstUserQuestion) firstUserQuestion = request;
        messages.push(messageFromParts("user", request, timestamp, messages.length, attachments));
      } else if (attachments.length > 0) {
        messages.push(messageFromParts("user", "[Attachment]", timestamp, messages.length, attachments));
      }
      continue;
    }
    if (type === "GENERIC") {
      // Generic model steps carry tool output. Failed result steps are absent
      // from the transcript, so sequential pairing alone would attach results
      // to the wrong calls; the database knows each result's real call id.
      const realResultId = conversationDb?.resultCallIdsByStep.get(stepIndex);
      const exactCallId = realResultId ? transcriptCallsByRealId.get(realResultId)?.callId ?? null : null;
      const exactIndex = exactCallId ? pendingCalls.findIndex((entry) => entry.callId === exactCallId) : -1;
      const pending = exactIndex >= 0 ? pendingCalls.splice(exactIndex, 1)[0] : pendingCalls.shift() ?? null;
      if (realResultId) pairedRealIds.add(realResultId);
      const body = antigravityToolResultBody(content);
      const errorText = stringField(row, "error");
      if (pending) {
        // The CLI transcript keeps a failed step and its message in the entry
        // itself, so the outcome comes from the transcript rather than the DB.
        traceDrafts.push({
          kind: "tool_result",
          source: traceSource,
          title: pending.title,
          detail: stringifyDetail(errorText || body),
          timestamp,
          callId: pending.callId,
          eventType: "antigravity.toolResult",
          status: errorText || stringField(row, "status") === "ERROR" ? "failed" : "completed",
        });
        continue;
      }
      if (body) messages.push(messageFromParts("assistant", body, timestamp, messages.length));
      continue;
    }
    if (type === "PLANNER_RESPONSE") {
      const assistantContent = content.trim() ? content : (attachments.length > 0 ? "[Attachment]" : "");
      if (assistantContent) {
        messages.push(messageFromParts("assistant", assistantContent, timestamp, messages.length, attachments));
      }
      continue;
    }
    if (!content.trim()) continue;
    if (type === "CHECKPOINT") {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Context checkpoint",
        detail: stringifyDetail(content),
        timestamp,
        callId: null,
        eventType: "antigravity.context.compaction",
        status: "completed",
      });
      continue;
    }
    if (type === "ERROR_MESSAGE") {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Error",
        detail: stringifyDetail(content),
        timestamp,
        callId: null,
        eventType: "antigravity.error",
        status: "failed",
      });
      continue;
    }
    if (type === "SYSTEM_MESSAGE") {
      traceDrafts.push({
        kind: "event",
        source: traceSource,
        title: "Agent message",
        detail: stringifyDetail(antigravitySystemMessageBody(content)),
        timestamp,
        callId: null,
        eventType: "antigravity.collaboration.message",
        status: "completed",
      });
    }
    // Unknown entry types are ignored so a format change cannot fail the batch.
  }

  // Failed and aborted tool steps never reach the transcript; the database holds
  // their result and the error the user saw.
  for (const failed of conversationDb?.failedCalls ?? []) {
    if (pairedRealIds.has(failed.callId)) continue;
    const call = transcriptCallsByRealId.get(failed.callId);
    if (!call) continue;
    traceDrafts.push({
      kind: "tool_result",
      source: traceSource,
      title: call.title,
      detail: stringifyDetail(failed.detail),
      timestamp: failed.timestampMs > 0 ? timestampString(failed.timestampMs) : call.timestamp,
      callId: call.callId,
      eventType: "antigravity.toolResult",
      status: failed.status,
    });
  }
  for (const [stepIndex, usage] of conversationDb?.usageByStep ?? []) {
    // A transcript that already reported this step's usage is authoritative.
    if (tokenEntries.has(usageKey(stepIndex))) continue;
    const timestamp = createdAtByStep.get(stepIndex);
    if (!timestamp) continue;
    const stepModel = modelByStep.get(stepIndex);
    putTokenEvent(tokenEntries, {
      ...tokenEvent(
        timestampMs(timestamp),
        usageKey(stepIndex),
        usage.inputTokens,
        usage.outputTokens,
        usage.cachedInputTokens,
        usage.reasoningOutputTokens,
      ),
      ...(stepModel ? { model: stepModel } : {}),
    });
  }

  if (!messages.length) return null;
  if (conversationDb.projectPath && path.basename(path.dirname(conversationDb.projectPath)).startsWith(MODEL_CHECK_DIRECTORY_PREFIX)) return null;
  const question = firstUserQuestion;
  // A subagent run stores its spawning conversation as owner; a self-reference
  // (an older build wrote the conversation id here) is not a parent.
  const ownerId = conversationDb?.ownerConversationId ?? "";
  const parentConversationId = ownerId && ownerId !== conversationId ? ownerId : null;
  const annotationTitle = antigravityAnnotationTitle(sidecars.annotation);
  return {
    session: createIndexedSession({
      keyPrefix,
      rawId: conversationId,
      source,
      projectPath: conversationDb?.projectPath || "",
      filePath,
      originalTitle: annotationTitle || conversationDb?.title || cleanTitle(question) || conversationDb?.agentName || cleanTitle(messages[0]?.content ?? "") || conversationId,
      firstQuestion: cleanTitle(question),
      gitBranch: conversationDb?.gitBranch ?? null,
      timestamp: conversationDb?.createdAtMs || firstMs || lastMs || stat.mtimeMs,
      tokenUsage: tokenUsageFromEvents([...tokenEntries.values()]),
      stat,
      isSubagent: parentConversationId != null,
      parentSessionId: parentConversationId,
    }),
    messages,
    tokenEvents: [...tokenEntries.values()],
    traceEvents: dedupeTraceEvents(traceDrafts),
  };
}

// Tool-only subagent runs hold no message, so they never reach the index and its
// freshness check. Remember their file revisions to avoid parsing them every pass.
const messagelessRevisions = new Map<string, string>();

// Desktop Antigravity, Antigravity IDE, and the `agy` CLI share the same
// brain layout, transcript format, and step database; only the root directory,
// key prefix, and source id differ.
export function* loadAntigravitySessionsIterator(root: string, options: SessionLoadOptions): Generator<LoadedSession> {
  const rootDirName = path.basename(root);
  const source: SessionSource = rootDirName === ANTIGRAVITY_CLI_DIR ? "antigravity-cli" : "antigravity";
  const keyPrefix: "antigravity" | "antigravity-ide" | "antigravity-cli" = rootDirName === ANTIGRAVITY_IDE_DIR ? "antigravity-ide" : source;
  const brainRoot = path.join(root, "brain");
  let conversationDirs: fs.Dirent[];
  try {
    conversationDirs = fs.readdirSync(brainRoot, { withFileTypes: true });
  } catch {
    // An absent brain directory means this Antigravity install (desktop or CLI)
    // has never recorded a conversation, which is an empty source, not a failure.
    return;
  }
  for (const entry of conversationDirs) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const logsDir = path.join(brainRoot, entry.name, ".system_generated", "logs");
    const transcriptPath = antigravityTranscriptPath(logsDir);
    if (!transcriptPath) continue;
    const stat = safeStat(transcriptPath);
    const conversationDb = path.join(root, "conversations", `${entry.name}.db`);
    // Workspace and title live in sibling metadata files, so their mtimes join
    // the change check; a file that never was indexed still passes it. The
    // database stays in WAL mode while Antigravity is open, and a commit then
    // lands in the sidecar and leaves the database mtime untouched, so that file
    // joins the check as well.
    const dependencies = [
      conversationDb,
      `${conversationDb}-wal`,
      path.join(root, "annotations", `${entry.name}.pbtxt`),
    ].map(safeStat);
    const dependencyMtimeMs = Math.max(...dependencies.map((file) => file.mtimeMs));
    if (shouldSkipFile(options, transcriptPath, stat, dependencyMtimeMs, source)) continue;
    const revision = [stat, ...dependencies].map((file) => `${file.mtimeMs}:${file.size}`).join("|");
    if (messagelessRevisions.get(transcriptPath) === revision) continue;
    const loaded = loadAntigravitySessionRows(transcriptPath, entry.name, stat, source, readJsonl(transcriptPath), readAntigravitySidecars(root, entry.name), keyPrefix);
    if (loaded) {
      messagelessRevisions.delete(transcriptPath);
      yield loaded;
    } else {
      messagelessRevisions.set(transcriptPath, revision);
    }
  }
}
