import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { cleanTitle } from "../format-adapters";
import type { LoadedSession, SessionMessage, SessionSource } from "../types";
import {
  createIndexedSession,
  messageFromParts,
  normalizeProjectPath,
} from "./alternative-helpers";
import { loadClaudeCliSessionRows } from "./claude-cli";
import {
  firstQuestion,
  isRecord,
  readJsonl,
  safeStat,
  shouldSkipFile,
  stringField,
  walkJsonlFiles,
  type SessionLoadOptions,
  type VirtualSessionFileStat,
} from "./common";

export const QODER_DIR = ".qoder";

export function loadQoderSessions(qoderDir = path.join(os.homedir(), QODER_DIR)): LoadedSession[] {
  return [...loadQoderSessionsIterator(qoderDir)];
}

/**
 * The new Qoder stores transcripts under `projects/<slug>/`, either directly or
 * inside a `transcript/` subdirectory; both layouts are written concurrently,
 * so walk the tree instead of hardcoding either shape.
 */
export function* loadQoderSessionsIterator(qoderDir = path.join(os.homedir(), QODER_DIR), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsDir = path.join(qoderDir, "projects");
  if (!fs.existsSync(projectsDir)) return;
  const loaded: LoadedSession[] = [];
  const skippedFiles: string[] = [];
  for (const filePath of walkJsonlFiles(projectsDir)) {
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat, 0, "qoder")) {
      skippedFiles.push(filePath);
      continue;
    }
    const session = loadQoderProjectsTranscript(filePath, stat);
    if (session) loaded.push(session);
  }
  // A dropped copy is never indexed, so it is read again on every scan. Its canonical session is
  // skipped by then and must be read back from the same project to keep recognising the copy.
  const executionSlugs = new Set(loaded
    .filter(({ session }) => isQoderExecutionTranscript(session.filePath))
    .map(({ session }) => qoderProjectSlug(projectsDir, session.filePath)));
  const skippedCanonicals = skippedFiles
    .filter((filePath) => !isQoderExecutionTranscript(filePath) && executionSlugs.has(qoderProjectSlug(projectsDir, filePath)))
    .map((filePath) => loadQoderProjectsTranscript(filePath, safeStat(filePath)))
    .filter((session) => session !== null);
  yield* dedupeQoderExecutionTranscripts(loaded, skippedCanonicals);
}

function qoderProjectSlug(projectsDir: string, filePath: string): string {
  return path.relative(projectsDir, filePath).split(path.sep)[0];
}

function loadQoderProjectsTranscript(filePath: string, stat: VirtualSessionFileStat): LoadedSession | null {
  const rows = readJsonl(filePath);
  if (!isQoderProjectsTranscript(rows)) return null;
  const loaded = loadClaudeCliSessionRows(filePath, rows, { source: "qoder", keyPrefix: "qoder", stat });
  if (!loaded?.messages.length) return null;
  return { ...loaded, session: { ...loaded.session, projectPath: normalizeProjectPath(loaded.session.projectPath) } };
}

export function loadQoderIdeSessions(qoderDir = path.join(os.homedir(), QODER_DIR)): LoadedSession[] {
  return [...loadQoderIdeSessionsIterator(qoderDir)];
}

/**
 * The legacy Qoder IDE stored conversations under
 * `cache/projects/<slug>/conversation-history`. Installing the new Qoder copies
 * them into `projects`; the two trees are indexed as separate sources, so
 * conversations that were skipped or only partially migrated stay visible.
 */
export function* loadQoderIdeSessionsIterator(qoderDir = path.join(os.homedir(), QODER_DIR), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsDir = path.join(qoderDir, "cache", "projects");
  if (!fs.existsSync(projectsDir)) return;
  for (const projectEntry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!projectEntry.isDirectory()) continue;
    const slug = projectEntry.name;
    const conversationDir = path.join(projectsDir, slug, "conversation-history");
    if (!fs.existsSync(conversationDir)) continue;
    for (const filePath of walkJsonlFiles(conversationDir)) {
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, 0, "qoder-ide")) continue;
      const loaded = loadQoderConversationFile(filePath, slug, stat);
      if (loaded) yield loaded;
    }
  }
}

/**
 * A long-running Qoder task can exist twice in the `projects` layout: the
 * canonical session file and a `*.session.execution.jsonl` run transcript.
 * The copies share no id, so match them on first question, project path and
 * start second; drop transcripts that duplicate a canonical session while
 * keeping transcripts of runs that have no session file.
 */
function dedupeQoderExecutionTranscripts(
  sessions: LoadedSession[],
  skippedCanonicals: readonly LoadedSession[],
): LoadedSession[] {
  const canonicalKeys = new Set(skippedCanonicals.map(qoderSessionDedupeKey));
  for (const session of sessions) {
    if (!isQoderExecutionTranscript(session.session.filePath)) canonicalKeys.add(qoderSessionDedupeKey(session));
  }
  return sessions.filter(
    (session) => !isQoderExecutionTranscript(session.session.filePath) || !canonicalKeys.has(qoderSessionDedupeKey(session)),
  );
}

function isQoderExecutionTranscript(filePath: string): boolean {
  return filePath.endsWith(".session.execution.jsonl");
}

function qoderSessionDedupeKey(session: LoadedSession): string {
  const start = (session.messages[0]?.timestamp ?? "").slice(0, 19);
  return `${session.session.firstQuestion}\u0000${session.session.projectPath}\u0000${start}`;
}

/**
 * Transcripts in the `projects` layout are Claude-Code-shaped: conversation
 * turns are typed rows carrying a nested `message`. The legacy Qoder IDE wrote
 * `{ role, message }` without a `type`, so requiring both fields keeps the
 * two formats apart.
 */
function isQoderProjectsTranscript(rows: unknown[]): boolean {
  return rows.some((row) => isRecord(row) && (row.type === "user" || row.type === "assistant") && isRecord(row.message));
}

function stripQoderSlugHash(slug: string): string {
  return slug.replace(/-[0-9a-f]{8}$/, "") || slug;
}

function qoderContentFromRow(row: Record<string, unknown>): string {
  const message = row.message;
  if (!isRecord(message)) return "";
  const content = message.content;
  if (!Array.isArray(content)) return "";
  const raw = content
    .filter((item): item is Record<string, unknown> => isRecord(item) && stringField(item, "type") === "text")
    .map((item) => stringField(item, "text"))
    .filter(Boolean)
    .join("\n");
  return stripQoderWrapperTags(raw);
}

function stripQoderWrapperTags(text: string): string {
  const withoutSystemReminder = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/giu, "");
  const withoutAttachedFiles = withoutSystemReminder.replace(/<attached_files>[\s\S]*?<\/attached_files>/giu, "");
  const userQueryMatch = withoutAttachedFiles.match(/<user_query>([\s\S]*?)<\/user_query>/iu);
  return (userQueryMatch?.[1] ?? withoutAttachedFiles).trim();
}

function loadQoderConversationFile(filePath: string, slug: string, stat: VirtualSessionFileStat): LoadedSession | null {
  return loadQoderSessionRows(filePath, readJsonl(filePath), { stat, slug, source: "qoder-ide" });
}

function crossPlatformBaseName(filePath: string, suffix = ""): string {
  const trimmed = filePath.replace(/[\\/]+$/u, "");
  const base = trimmed.split(/[\\/]/u).at(-1) || "";
  return suffix && base.toLowerCase().endsWith(suffix.toLowerCase()) ? base.slice(0, -suffix.length) : base;
}

function extractQoderSlugFromPath(filePath: string): string {
  const match = filePath.match(/projects[\\/]([^\\/]+)[\\/]conversation-history[\\/]/);
  return match?.[1] ?? crossPlatformBaseName(filePath);
}

export function loadQoderSessionRows(
  filePath: string,
  rows: unknown[],
  options: { stat: VirtualSessionFileStat; slug?: string; source?: SessionSource },
): LoadedSession | null {
  const filteredRows = rows.filter(isRecord);
  if (filteredRows.length === 0) return null;
  const slug = options.slug ?? extractQoderSlugFromPath(filePath);
  const taskId = crossPlatformBaseName(filePath, ".jsonl");
  const rawId = `${slug}/${taskId}`;
  const projectPath = stripQoderSlugHash(slug);
  const messages: SessionMessage[] = [];
  for (const row of filteredRows) {
    const role = stringField(row, "role");
    if (role !== "user" && role !== "assistant") continue;
    const content = qoderContentFromRow(row);
    if (!content) continue;
    messages.push(messageFromParts(role, content, "", messages.length));
  }
  if (messages.length === 0) return null;
  const source = options.source ?? "qoder";
  const question = firstQuestion(messages);
  return {
    session: createIndexedSession({
      keyPrefix: source === "qoder-ide" ? "qoder-ide" : "qoder",
      rawId,
      source,
      projectPath,
      filePath,
      originalTitle: cleanTitle(question) || rawId,
      firstQuestion: cleanTitle(question),
      timestamp: options.stat.mtimeMs,
      stat: options.stat,
    }),
    messages,
  };
}
