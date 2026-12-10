import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  cleanTitle,
  cursorTimestampFromRow,
  extractCursorUserQuery,
  isMeaningfulUserMessage,
} from "../format-adapters";
import type { LoadedSession, SessionMessage, SessionTraceEvent } from "../types";
import {
  createIndexedSession,
  DatabaseSync,
  extractText,
  messageFromParts,
  normalizeProjectPath,
  normalizeTraceTitle,
  parseJsonText,
  readOnlyDatabase,
  sourceMessages,
  sqliteHasColumns,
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
  parseMaybeJson,
  readJsonl,
  safeStat,
  shouldSkipFile,
  stringField,
  stringifyDetail,
  unknownField,
  walkJsonlFiles,
  type SessionLoadOptions,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./common";

function traceEventsFromCursorRows(rows: unknown[]): SessionTraceEvent[] {
  const events: TraceEventDraft[] = [];
  for (const row of rows) {
    if (!isRecord(row) || stringField(row, "role") !== "assistant") continue;
    const message = objectField(row, "message");
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    const timestamp = cursorTimestampFromRow(row);
    for (const block of content) {
      if (!isRecord(block) || stringField(block, "type") !== "tool_use") continue;
      const name = stringField(block, "name") || "tool";
      const input = unknownField(block, "input");
      const parsedInput = parseMaybeJson(input);
      const summary =
        firstStringField(parsedInput, ["path", "command", "query", "url", "pattern", "glob_pattern", "description", "search_term"]) ||
        firstStringField(block, ["path", "command", "query", "url"]);
      events.push({
        kind: "tool_call",
        source: "cursor",
        title: normalizeTraceTitle(name, summary),
        detail: stringifyDetail(parsedInput),
        timestamp,
        callId: stringField(block, "id") || null,
        eventType: "tool_use",
        status: "unknown",
      });
    }
  }
  return dedupeTraceEvents(events);
}

function cursorWorkspaceStateDbPath(cursorDir: string, override?: string): string {
  if (override) return override;
  const homeDir = path.basename(cursorDir) === ".cursor" ? path.dirname(cursorDir) : cursorDir;
  if (process.platform === "win32") {
    return path.join(homeDir, "AppData", "Roaming", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  return path.join(homeDir, ".config", "Cursor", "User", "globalStorage", "state.vscdb");
}

function cursorDatabaseStat(stateDbPath: string): VirtualSessionFileStat {
  const databaseStat = safeStat(stateDbPath);
  const walStat = safeStat(`${stateDbPath}-wal`);
  return {
    mtimeMs: Math.max(databaseStat.mtimeMs, walStat.mtimeMs),
    size: databaseStat.size + walStat.size,
  };
}

function decodeCursorFileUri(uri: string): string {
  if (!uri.startsWith("file://")) return "";
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return "";
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
      return normalizeProjectPath(`\\\\${parsed.hostname}${decodedPathname.replace(/\//g, "\\")}`);
    }
    const driveMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(decodedPathname);
    if (driveMatch) {
      return `${driveMatch[1].toUpperCase()}:${(driveMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return decodedPathname;
  } catch {
    try {
      const stripped = decodeURIComponent(uri.replace(/^file:\/\//i, ""));
      const driveMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(stripped);
      if (driveMatch) {
        return `${driveMatch[1].toUpperCase()}:${(driveMatch[2] || "/").replace(/\//g, "\\")}`;
      }
      return stripped;
    } catch {
      return "";
    }
  }
}

function cursorUriObjectToPath(uri: Record<string, unknown> | null): string {
  if (!uri) return "";
  const scheme = stringField(uri, "scheme");
  if (scheme && scheme !== "file") {
    return firstStringField(uri, ["fsPath", "path"]);
  }
  const fsPath = stringField(uri, "fsPath").trim();
  if (fsPath) {
    const drivePathMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(fsPath);
    if (drivePathMatch) {
      return `${drivePathMatch[1].toUpperCase()}:${(drivePathMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return normalizeProjectPath(fsPath);
  }
  const external = stringField(uri, "external").trim();
  if (external.startsWith("file://")) {
    const decoded = decodeCursorFileUri(external);
    if (decoded) return decoded;
  }
  const uriPath = stringField(uri, "path").trim();
  if (uriPath) {
    const drivePathMatch = /^\/([a-zA-Z]):(\/.*)?$/.exec(uriPath);
    if (drivePathMatch) {
      return `${drivePathMatch[1].toUpperCase()}:${(drivePathMatch[2] || "/").replace(/\//g, "\\")}`;
    }
    return normalizeProjectPath(uriPath);
  }
  return "";
}

function folderPathFromWorkspaceMetadataEntry(entry: Record<string, unknown>): string {
  const folderUri = stringField(entry, "folderUri");
  if (folderUri.startsWith("file://")) return decodeCursorFileUri(folderUri);

  const paths = entry.paths;
  if (Array.isArray(paths) && isRecord(paths[0])) {
    const uri = objectField(paths[0], "uri");
    const resolved = cursorUriObjectToPath(uri);
    if (resolved) return resolved;
  }

  return "";
}

export function loadCursorWorkspacePathMap(
  cursorDir = path.join(os.homedir(), ".cursor"),
  stateDbPath = cursorWorkspaceStateDbPath(cursorDir),
): Map<string, string> {
  const map = new Map<string, string>();

  try {
    if (fs.existsSync(stateDbPath)) {
      const db = new DatabaseSync(stateDbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("workspaceMetadata.entries") as { value?: string } | undefined;
        if (row?.value) {
          const parsed = JSON.parse(row.value) as { entries?: unknown[] };
          for (const entry of parsed.entries ?? []) {
            if (!isRecord(entry)) continue;
            const folderPath = folderPathFromWorkspaceMetadataEntry(entry);
            if (folderPath) {
              const slug = encodeCursorWorkspaceSlug(folderPath);
              map.set(slug, folderPath);
              if (/^[A-Za-z]-/.test(slug)) {
                const altDrive = slug[0] === slug[0].toUpperCase() ? slug[0].toLowerCase() : slug[0].toUpperCase();
                map.set(`${altDrive}${slug.slice(1)}`, folderPath);
              }
            }
          }
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // Ignore metadata lookup failures and fall back to slug heuristics.
  }

  const projectsDir = path.join(cursorDir, "projects");
  if (fs.existsSync(projectsDir)) {
    for (const slug of fs.readdirSync(projectsDir)) {
      if (!slug || slug === "empty-window" || map.has(slug)) continue;
      const decoded = decodeCursorWorkspaceSlugHeuristic(slug);
      if (decoded && fs.existsSync(decoded)) map.set(slug, decoded);
    }
  }

  return map;
}

function decodeCursorWorkspaceSlugHeuristic(slug: string): string {
  if (!slug || slug === "empty-window") return "";
  const parts = slug.split("-");
  if (parts[0] === "Users" && parts.length >= 2) {
    return `/${parts.join("/")}`;
  }
  if (parts.length >= 2 && /^[a-zA-Z]$/.test(parts[0]) && parts.slice(1).every(Boolean)) {
    return `${parts[0].toUpperCase()}:\\${parts.slice(1).join("\\")}`;
  }
  return slug;
}

export function decodeCursorWorkspaceSlug(slug: string, pathMap?: ReadonlyMap<string, string>): string {
  if (!slug || slug === "empty-window") return "";
  const exact = pathMap?.get(slug);
  if (exact) return normalizeProjectPath(exact);
  if (pathMap && /^[A-Za-z]-/.test(slug)) {
    const altDrive = slug[0] === slug[0].toUpperCase() ? slug[0].toLowerCase() : slug[0].toUpperCase();
    const alt = pathMap.get(`${altDrive}${slug.slice(1)}`);
    if (alt) return normalizeProjectPath(alt);
  }
  return decodeCursorWorkspaceSlugHeuristic(slug);
}

export function encodeCursorWorkspaceSlug(projectPath: string): string {
  const trimmed = projectPath.trim();
  if (!trimmed) return "empty-window";
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const slashEncoded = /^[A-Za-z]:\//.test(normalized)
    ? normalized.replace(/^[A-Za-z]:\//, (match) => `${match[0]}-`).replace(/\//g, "-")
    : normalized.replace(/^\/+/, "").replace(/\//g, "-");
  const sanitized = slashEncoded.replace(/[^a-zA-Z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return sanitized || "empty-window";
}

function cursorTranscriptSessionIdFromPath(filePath: string): string {
  const baseName = path.basename(filePath);
  const match = baseName.match(/^(.+?)\.jsonl(?:\.tmp-.+)?$/i);
  return match ? match[1] : baseName.replace(/\.jsonl$/i, "");
}

export function parseCursorTranscriptPath(filePath: string): {
  workspaceSlug: string;
  sessionId: string;
  isSubagent: boolean;
  parentSessionId: string | null;
} {
  const projectsMarker = `${path.sep}projects${path.sep}`;
  const afterProjects = filePath.includes(projectsMarker) ? filePath.split(projectsMarker)[1] || "" : "";
  const workspaceSlug = afterProjects.split(path.sep)[0] || "";
  const sessionId = cursorTranscriptSessionIdFromPath(filePath);
  const parts = filePath.split(path.sep);
  const transcriptsIndex = parts.lastIndexOf("agent-transcripts");
  const subagentsIndex = parts.lastIndexOf("subagents");
  const isSubagent = subagentsIndex >= 0 && transcriptsIndex >= 0 && subagentsIndex > transcriptsIndex;
  const parentSessionId = isSubagent && subagentsIndex > 0 ? parts[subagentsIndex - 1] || null : null;
  return { workspaceSlug, sessionId, isSubagent, parentSessionId };
}

function cursorTimestampMsFromRows(rows: unknown[]): number {
  for (const row of rows) {
    const timestamp = cursorTimestampFromRow(row);
    const parsed = timestampMs(timestamp);
    if (parsed) return parsed;
  }
  return 0;
}

interface CursorComposerMetadata {
  composerId: string;
  title: string;
  projectPath: string;
  createdAt: number;
  isDraft: boolean;
  isSubagent: boolean;
  parentSessionId: string | null;
  messages: SessionMessage[];
  hasVisibleConversation: boolean;
  executionEnvironmentHint?: LoadedSession["executionEnvironmentHint"];
}

interface CursorBubbleDraft {
  bubbleId: string;
  key: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
}

function cursorSshEnvironmentHint(
  ...uris: Array<Record<string, unknown> | null>
): LoadedSession["executionEnvironmentHint"] | undefined {
  for (const uri of uris) {
    if (!uri || stringField(uri, "scheme") !== "vscode-remote") continue;
    const authority = stringField(uri, "authority");
    if (!authority.startsWith("ssh-remote+")) continue;
    const hostAlias = authority.slice("ssh-remote+".length).trim();
    if (hostAlias) return { kind: "ssh", label: hostAlias, hostAlias };
  }
  return undefined;
}

function loadCursorComposerMetadata(stateDbPath: string): Map<string, CursorComposerMetadata> {
  const metadata = new Map<string, CursorComposerMetadata>();
  const db = readOnlyDatabase(stateDbPath);
  if (!db) return metadata;

  try {
    if (!sqliteHasColumns(db, "composerHeaders", ["composerId", "createdAt", "isSubagent", "value"])) return metadata;

    const messageDrafts = new Map<string, Map<string, CursorBubbleDraft>>();
    const visibleBubbleIds = new Map<string, string[]>();
    if (sqliteHasColumns(db, "cursorDiskKV", ["key", "value"])) {
      const composerRows = db
        .prepare("SELECT key, CAST(value AS TEXT) AS value FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
        .all() as Array<{ key?: string; value?: string }>;
      for (const row of composerRows) {
        const key = row.key || "";
        const composerId = key.slice("composerData:".length);
        const composerData = parseJsonText(row.value);
        if (!composerId || !isRecord(composerData)) continue;
        const headers = unknownField(composerData, "fullConversationHeadersOnly");
        if (!Array.isArray(headers)) continue;
        visibleBubbleIds.set(
          composerId,
          headers
            .map((header) => stringField(header, "bubbleId"))
            .filter((bubbleId): bubbleId is string => Boolean(bubbleId)),
        );
      }

      const bubbleRows = db
        .prepare("SELECT key, CAST(value AS TEXT) AS value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'")
        .all() as Array<{ key?: string; value?: string }>;
      for (const row of bubbleRows) {
        const key = row.key || "";
        const separator = key.indexOf(":", "bubbleId:".length);
        if (separator < 0) continue;
        const composerId = key.slice("bubbleId:".length, separator);
        const bubble = parseJsonText(row.value);
        if (!composerId || !isRecord(bubble)) continue;
        const bubbleId = stringField(bubble, "bubbleId") || key.slice(separator + 1);
        if (!bubbleId) continue;
        const type = numberField(bubble, "type");
        const role = type === 1 ? "user" : type === 2 ? "assistant" : null;
        if (!role) continue;
        const plainText = stringField(bubble, "text").trim();
        const rawContent = plainText || extractText(parseJsonText(stringField(bubble, "richText"))).trim();
        const content = role === "user" ? extractCursorUserQuery(rawContent) : rawContent;
        if (!content || (role === "user" && !isMeaningfulUserMessage(content))) continue;
        const drafts = messageDrafts.get(composerId) ?? new Map<string, CursorBubbleDraft>();
        drafts.set(bubbleId, {
          bubbleId,
          key,
          role,
          content,
          timestamp: timestampString(unknownField(bubble, "createdAt")),
        });
        messageDrafts.set(composerId, drafts);
      }
    }

    const headerRows = db.prepare("SELECT composerId, createdAt, isSubagent, value FROM composerHeaders").all() as Array<
      Record<string, unknown>
    >;
    for (const row of headerRows) {
      const composerId = stringField(row, "composerId");
      const header = parseJsonText(unknownField(row, "value"));
      if (!composerId || !isRecord(header)) continue;

      const workspaceIdentifier = objectField(header, "workspaceIdentifier");
      const workspaceUri = objectField(workspaceIdentifier, "uri");
      const agentLocation = objectField(header, "agentLocation");
      const agentEnvironment = objectField(agentLocation, "environment");
      const agentUri = objectField(agentEnvironment, "uri");
      const draftTarget = objectField(header, "draftTarget");
      const draftEnvironment = objectField(draftTarget, "environment");
      const draftUri = objectField(draftEnvironment, "uri");
      const subagentInfo = objectField(header, "subagentInfo");
      const draftsById = messageDrafts.get(composerId) ?? new Map<string, CursorBubbleDraft>();
      const visibleIds = visibleBubbleIds.get(composerId);
      const drafts = visibleIds !== undefined
        ? visibleIds.flatMap((bubbleId) => {
            const draft = draftsById.get(bubbleId);
            return draft ? [draft] : [];
          })
        : [...draftsById.values()].sort((left, right) => {
            const timestampDelta = timestampMs(left.timestamp) - timestampMs(right.timestamp);
            return timestampDelta || left.key.localeCompare(right.key);
          });

      metadata.set(composerId, {
        composerId,
        title: cleanTitle(stringField(header, "name")),
        projectPath:
          cursorUriObjectToPath(workspaceUri) ||
          cursorUriObjectToPath(agentUri) ||
          cursorUriObjectToPath(draftUri),
        createdAt: numberField(row, "createdAt") || numberField(header, "createdAt"),
        isDraft: unknownField(header, "isDraft") === true,
        isSubagent: numberField(row, "isSubagent") === 1 || Boolean(subagentInfo),
        parentSessionId: stringField(subagentInfo, "parentComposerId") || null,
        messages: drafts.map((draft, index) => messageFromParts(draft.role, draft.content, draft.timestamp, index)),
        hasVisibleConversation: visibleIds !== undefined,
        executionEnvironmentHint: cursorSshEnvironmentHint(workspaceUri, agentUri, draftUri),
      });
    }
  } catch {
    return new Map();
  } finally {
    db.close();
  }

  return metadata;
}

function cursorTranscriptRowsForVisibleBranch(
  rows: unknown[],
  visibleMessages: SessionMessage[],
): unknown[] | null {
  const visiblePrompts = visibleMessages
    .filter((message) => message.role === "user")
    .map((message) => message.content.trim());
  if (visiblePrompts.length === 0) return [];

  const turns: Array<{ rowIndex: number; prompt: string }> = [];
  for (const [rowIndex, row] of rows.entries()) {
    const prompt = sourceMessages([row], "cursor")
      .find((message) => message.role === "user")
      ?.content.trim();
    if (prompt) turns.push({ rowIndex, prompt });
  }

  // Cursor appends replacement turns after discarded ones. Match backwards so
  // repeated prompts resolve to the latest visible branch.
  const visibleTurnRows = new Set<number>();
  let turnIndex = turns.length - 1;
  for (let visibleIndex = visiblePrompts.length - 1; visibleIndex >= 0; visibleIndex -= 1) {
    while (turnIndex >= 0 && turns[turnIndex].prompt !== visiblePrompts[visibleIndex]) {
      turnIndex -= 1;
    }
    if (turnIndex < 0) return null;
    visibleTurnRows.add(turns[turnIndex].rowIndex);
    turnIndex -= 1;
  }

  const filtered: unknown[] = [];
  const turnRows = new Set(turns.map((turn) => turn.rowIndex));
  let includeTurn = false;
  for (const [rowIndex, row] of rows.entries()) {
    if (turnRows.has(rowIndex)) includeTurn = visibleTurnRows.has(rowIndex);
    if (includeTurn) filtered.push(row);
  }
  return filtered;
}

export function loadCursorTranscriptFile(
  filePath: string,
  stat = safeStat(filePath),
  workspacePathMap?: ReadonlyMap<string, string>,
  visibleMessages?: SessionMessage[],
): LoadedSession | null {
  const rows = readJsonl(filePath);
  if (rows.length === 0) return null;

  const { workspaceSlug, sessionId, isSubagent, parentSessionId } = parseCursorTranscriptPath(filePath);
  const rawId = sessionId;
  const visibleRows = visibleMessages === undefined
    ? rows
    : cursorTranscriptRowsForVisibleBranch(rows, visibleMessages);
  const messages = visibleRows === null
    ? (visibleMessages ?? sourceMessages(rows, "cursor"))
    : sourceMessages(visibleRows, "cursor");
  const traceEvents = visibleRows === null ? [] : traceEventsFromCursorRows(visibleRows);
  const question = firstQuestion(messages);
  const projectPath =
    rows.map((row) => (isRecord(row) ? firstStringField(row, ["cwd", "projectPath", "project_path", "workspacePath", "workspace_path"]) : "")).find(Boolean) ||
    decodeCursorWorkspaceSlug(workspaceSlug, workspacePathMap);
  const firstTs = cursorTimestampMsFromRows(rows) || stat.mtimeMs;
  const session = createIndexedSession({
    keyPrefix: "cursor",
    rawId,
    source: "cursor-agent",
    projectPath,
    filePath,
    originalTitle: cleanTitle(question) || rawId,
    firstQuestion: cleanTitle(question),
    timestamp: firstTs,
    stat,
    isSubagent,
    parentSessionId,
  });

  return {
    session: {
      ...session,
      sessionKey: workspaceSlug ? `cursor:${workspaceSlug}:${rawId}` : session.sessionKey,
    },
    messages,
    traceEvents,
  };
}

export function loadCursorAgentSessions(cursorDir = path.join(os.homedir(), ".cursor"), options: SessionLoadOptions = {}): LoadedSession[] {
  return [...loadCursorAgentSessionsIterator(cursorDir, options)];
}

export function* loadCursorAgentSessionsIterator(cursorDir = path.join(os.homedir(), ".cursor"), options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const projectsDir = path.join(cursorDir, "projects");
  const stateDbPath = cursorWorkspaceStateDbPath(cursorDir, options.cursorStateDbPath);
  const stateDbStat = cursorDatabaseStat(stateDbPath);
  const composerMetadata = loadCursorComposerMetadata(stateDbPath);
  const workspacePathMap = options.cursorWorkspacePathMap ?? loadCursorWorkspacePathMap(cursorDir, stateDbPath);
  const transcriptSessionIds = new Set<string>();

  if (fs.existsSync(projectsDir)) {
    for (const filePath of walkJsonlFiles(projectsDir)) {
      if (!filePath.includes(`${path.sep}agent-transcripts${path.sep}`)) continue;
      const transcriptPath = parseCursorTranscriptPath(filePath);
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, stateDbStat.mtimeMs)) {
        transcriptSessionIds.add(transcriptPath.sessionId);
        continue;
      }
      const header = composerMetadata.get(transcriptPath.sessionId);
      const loaded = loadCursorTranscriptFile(
        filePath,
        stat,
        workspacePathMap,
        header?.hasVisibleConversation ? header.messages : undefined,
      );
      if (!loaded) continue;
      transcriptSessionIds.add(transcriptPath.sessionId);
      if (header) {
        loaded.session = {
          ...loaded.session,
          projectPath: normalizeProjectPath(header.projectPath || loaded.session.projectPath),
          originalTitle: header.title || loaded.session.originalTitle,
          timestamp: header.createdAt || loaded.session.timestamp,
          isSubagent: header.isSubagent || loaded.session.isSubagent,
          parentSessionId: header.parentSessionId || loaded.session.parentSessionId,
          storageEnvironmentId: "local",
        };
        loaded.executionEnvironmentHint = header.executionEnvironmentHint;
      }
      yield loaded;
    }
  }

  for (const header of composerMetadata.values()) {
    if (transcriptSessionIds.has(header.composerId)) continue;
    if (header.messages.length === 0) continue;
    const question = cleanTitle(firstQuestion(header.messages));
    if (header.isDraft && !header.title && !question) continue;
    const workspaceSlug = encodeCursorWorkspaceSlug(header.projectPath);
    const session = createIndexedSession({
      keyPrefix: "cursor",
      rawId: header.composerId,
      source: "cursor-agent",
      projectPath: header.projectPath,
      filePath: stateDbPath,
      originalTitle: header.title || question || header.composerId,
      firstQuestion: question,
      timestamp: header.createdAt,
      stat: stateDbStat,
      isSubagent: header.isSubagent,
      parentSessionId: header.parentSessionId,
    });
    yield {
      session: {
        ...session,
        sessionKey: `cursor:${workspaceSlug}:${header.composerId}`,
        storageEnvironmentId: "local",
      },
      messages: header.messages,
      executionEnvironmentHint: header.executionEnvironmentHint,
    };
  }
}
