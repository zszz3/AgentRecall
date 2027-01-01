import * as fs from "node:fs";
import * as path from "node:path";

import { cleanTitle, isMeaningfulUserMessage } from "../format-adapters";
import type { LoadedSession, SessionMessage, TokenUsageEvent } from "../types";
import {
  createIndexedSession,
  messageFromParts,
  normalizeTraceTitle,
  timestampMs,
  timestampString,
} from "./alternative-helpers";
import {
  dedupeTraceEvents,
  firstQuestion,
  firstStringField,
  isRecord,
  numberField,
  objectField,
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

export const GEMINI_DIR = ".gemini";

function geminiContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        if (part) parts.push(part);
        continue;
      }
      if (!isRecord(part) || Array.isArray(part)) continue;
      const text = stringField(part, "text");
      if (text) parts.push(text);
    }
    return parts.filter(Boolean).join("\n");
  }
  if (isRecord(content)) return geminiContentText([content]);
  return "";
}

function geminiVisibleContent(row: Record<string, unknown>): string {
  return geminiContentText(unknownField(row, "displayContent") || unknownField(row, "content"));
}

function geminiToolStatus(value: string): "completed" | "failed" | "aborted" | "unknown" {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return "unknown";
  if (normalized.includes("ok") || normalized.includes("success") || normalized.includes("complete")) return "completed";
  if (normalized.includes("cancel")) return "aborted";
  if (normalized.includes("error") || normalized.includes("fail")) return "failed";
  return "unknown";
}

// Gemini CLI persists enriched re-emissions under the same message id (tokens, tool
// results), so records must be replayed into an id-keyed log before projection.
function geminiSessionRows(filePath: string): Record<string, unknown>[] {
  if (filePath.endsWith(".json")) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!isRecord(parsed)) return [];
      const messageRows = Array.isArray(parsed.messages) ? parsed.messages.filter(isRecord) : [];
      const { messages: _messages, ...meta } = parsed;
      return [meta, ...messageRows];
    } catch {
      return [];
    }
  }
  return readJsonl(filePath).filter(isRecord);
}

function loadGeminiCliSessionFile(
  filePath: string,
  projectPath: string,
  stat: VirtualSessionFileStat,
  parentSessionId: string | null,
): LoadedSession | null {
  const rows = geminiSessionRows(filePath);
  if (!rows.length) return null;
  const header = rows.find((row) => typeof row.sessionId === "string") ?? rows[0];
  const rawId = stringField(header, "sessionId") || path.basename(filePath, path.extname(filePath));
  const activeRows: Array<{ id: string; row: Record<string, unknown> }> = [];
  const activeIndex = new Map<string, number>();
  let summary = stringField(header, "summary");
  const createdMs = timestampMs(unknownField(header, "startTime"));

  const upsert = (row: Record<string, unknown>): void => {
    const type = stringField(row, "type");
    if (type !== "user" && type !== "gemini") return;
    const id = stringField(row, "id");
    if (!id) return;
    const existing = activeIndex.get(id);
    if (existing !== undefined) {
      activeRows[existing] = { id, row: { ...activeRows[existing].row, ...row } };
      return;
    }
    activeIndex.set(id, activeRows.length);
    activeRows.push({ id, row });
  };

  for (const row of rows) {
    if (row === header) continue;
    const setPatch = objectField(row, "$set");
    if (setPatch) {
      if ("summary" in setPatch) summary = stringField(setPatch, "summary");
      const checkpointMessages = unknownField(setPatch, "messages");
      if (Array.isArray(checkpointMessages)) {
        activeRows.length = 0;
        activeIndex.clear();
        for (const checkpointRow of checkpointMessages) {
          if (isRecord(checkpointRow)) upsert(checkpointRow);
        }
      }
      continue;
    }
    const rewindTo = stringField(row, "$rewindTo");
    if (rewindTo) {
      const index = activeIndex.get(rewindTo);
      if (index === undefined) {
        activeRows.length = 0;
        activeIndex.clear();
      } else {
        for (let cut = activeRows.length - 1; cut >= index; cut -= 1) activeIndex.delete(activeRows[cut].id);
        activeRows.length = index;
      }
      continue;
    }
    upsert(row);
  }

  const messages: SessionMessage[] = [];
  const traceDrafts: TraceEventDraft[] = [];
  const tokenEntries = new Map<string, TokenUsageEvent>();
  for (const { row } of activeRows) {
    const type = stringField(row, "type");
    const timestamp = timestampMs(row.timestamp);
    if (type === "user") {
      const content = geminiVisibleContent(row);
      if (!isMeaningfulUserMessage(content)) continue;
      messages.push(messageFromParts("user", content, timestampString(timestamp), messages.length));
      continue;
    }
    const messageId = stringField(row, "id");
    const tokens = objectField(row, "tokens");
    if (tokens && messageId) {
      // Gemini 的 input 已包含 cached,权威总量为 input + output + tool + thoughts。
      const rawInput = numberField(tokens, "input");
      const cached = Math.min(numberField(tokens, "cached"), rawInput);
      const inputTokens = Math.max(0, rawInput - cached);
      const outputTokens = numberField(tokens, "output") + numberField(tokens, "tool");
      const reasoningOutputTokens = numberField(tokens, "thoughts");
      if (rawInput > 0 || outputTokens > 0 || cached > 0 || reasoningOutputTokens > 0) {
        const model = stringField(row, "model").trim();
        putTokenEvent(tokenEntries, {
          ...tokenEvent(timestamp, `gemini:${messageId}`, inputTokens, outputTokens, cached, reasoningOutputTokens),
          ...(model ? { model } : {}),
        });
      }
    }
    const thoughts = unknownField(row, "thoughts");
    if (Array.isArray(thoughts)) {
      for (const thought of thoughts) {
        let subject = "";
        let description = "";
        let thoughtTimestamp = timestamp;
        if (typeof thought === "string") {
          description = thought;
        } else if (isRecord(thought)) {
          subject = stringField(thought, "subject");
          description = stringField(thought, "description");
          thoughtTimestamp = timestampMs(thought.timestamp) || timestamp;
        }
        if (!subject && !description.trim()) continue;
        traceDrafts.push({
          kind: "event",
          source: "gemini",
          title: normalizeTraceTitle(subject || "thought", ""),
          detail: stringifyDetail(description),
          timestamp: timestampString(thoughtTimestamp),
          callId: null,
          eventType: "gemini.thought",
          status: "completed",
        });
      }
    }
    const calls = unknownField(row, "toolCalls");
    if (Array.isArray(calls)) {
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const name = stringField(call, "displayName") || stringField(call, "name");
        if (!name) continue;
        const callId = stringField(call, "id") || null;
        const callTimestamp = timestampMs(unknownField(call, "timestamp")) || timestamp;
        const title = normalizeTraceTitle(name, firstStringField(call, ["description"]));
        traceDrafts.push({
          kind: "tool_call",
          source: "gemini",
          title,
          detail: stringifyDetail(unknownField(call, "args")),
          timestamp: timestampString(callTimestamp),
          callId,
          eventType: "gemini.toolCall",
          status: "running",
        });
        // Gemini 的 toolCall 自带结果与终态,补配对 result 事件供 timeline 派生层闭合 span。
        traceDrafts.push({
          kind: "tool_result",
          source: "gemini",
          title,
          detail: stringifyDetail(unknownField(call, "result")),
          timestamp: timestampString(callTimestamp),
          callId,
          eventType: "gemini.toolResult",
          status: geminiToolStatus(stringField(call, "status")),
        });
      }
    }
    const content = geminiVisibleContent(row);
    if (!content) continue;
    messages.push(messageFromParts("assistant", content, timestampString(timestamp), messages.length));
  }

  if (!messages.length) return null;
  const question = firstQuestion(messages);
  return {
    session: createIndexedSession({
      keyPrefix: "gemini",
      rawId,
      source: "gemini-cli",
      projectPath: projectPath || filePath,
      filePath,
      originalTitle: summary || cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: createdMs || stat.mtimeMs,
      tokenUsage: tokenUsageFromEvents([...tokenEntries.values()]),
      stat,
      isSubagent: parentSessionId !== null,
      parentSessionId,
    }),
    messages,
    tokenEvents: [...tokenEntries.values()],
    traceEvents: dedupeTraceEvents(traceDrafts),
  };
}

function geminiChatFileNameUsable(name: string): boolean {
  if (name.includes(".tmp-") || name.includes(".unreadable-")) return false;
  return name.endsWith(".jsonl") || name.endsWith(".json");
}

function walkGeminiChatFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // A missing or inaccessible subagent directory must not hide other sessions.
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkGeminiChatFiles(fullPath));
    else if (geminiChatFileNameUsable(entry.name)) files.push(fullPath);
  }
  return files;
}

export function* loadGeminiCliSessionsIterator(root: string, options: SessionLoadOptions): Generator<LoadedSession> {
  const tmpRoot = path.join(root, "tmp");
  let projectDirs: string[] = [];
  try {
    projectDirs = fs.readdirSync(tmpRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => path.join(tmpRoot, entry.name));
  } catch {
    return;
  }
  for (const projectDir of projectDirs) {
    let projectPath = "";
    try {
      projectPath = fs.readFileSync(path.join(projectDir, ".project_root"), "utf8").trim();
    } catch {
      projectPath = "";
    }
    const dependencyMtimeMs = safeStat(path.join(projectDir, ".project_root")).mtimeMs;
    const chats = path.join(projectDir, "chats");
    let chatEntries: fs.Dirent[] = [];
    try {
      chatEntries = fs.readdirSync(chats, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of chatEntries) {
      if (entry.name.startsWith(".")) continue;
      const childPath = path.join(chats, entry.name);
      if (entry.isDirectory()) {
        for (const filePath of walkGeminiChatFiles(childPath)) {
          const stat = safeStat(filePath);
          if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs, "gemini-cli")) continue;
          const loaded = loadGeminiCliSessionFile(filePath, projectPath, stat, entry.name);
          if (loaded) yield loaded;
        }
      } else if (entry.isFile() && geminiChatFileNameUsable(entry.name)) {
        const stat = safeStat(childPath);
        if (shouldSkipFile(options, childPath, stat, dependencyMtimeMs, "gemini-cli")) continue;
        const loaded = loadGeminiCliSessionFile(childPath, projectPath, stat, null);
        if (loaded) yield loaded;
      }
    }
  }
}
