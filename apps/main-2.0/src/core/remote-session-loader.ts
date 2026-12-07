import { loadAntigravitySessionRows, type AntigravitySidecars } from "./session-loaders/alternative-sources";
import * as path from "node:path";
import {
  loadClaudeCliSessionRows,
  loadCodeBuddyCliSessionRows,
  loadCodeWizSessions,
  loadOpenCodeSessions,
  loadCodexSessionRows,
  loadOmpSessionRows,
  loadQoderSessionRows,
  parseCodexSessionMetaLine,
  parseJsonlText,
} from "./session-loader";
import { remoteSessionKey } from "./session-environment";
import type {
  ClaudeConversationLine,
  CodexConversationLine,
  LoadedSession,
  SessionEnvironment,
  SessionSearchResult,
  SessionSource,
} from "./types";

export type RemoteSessionFileKind =
  | "codex-session"
  | "codex-index"
  | "claude-project"
  | "claude-session-index"
  | "codebuddy-project"
  | "codewiz-session"
  | "opencode-session"
  | "qoder-project"
  | "omp-session"
  | "antigravity-session";

export interface RemoteSessionFilePayload {
  kind: RemoteSessionFileKind;
  source?: SessionSource;
  path: string;
  mtimeMs: number;
  size: number;
  content: string;
  antigravity?: AntigravitySidecars;
}

export function isExcludedRemoteSessionPayload(payload: RemoteSessionFilePayload): boolean {
  if (payload.kind !== "codex-session") return false;
  for (const row of parseJsonlText(payload.content)) {
    if (parseCodexSessionMetaLine(row as CodexConversationLine)?.isGuardianReview) return true;
  }
  return false;
}

export function loadRemoteSessionPayloads(environment: SessionEnvironment, payloads: RemoteSessionFilePayload[]): LoadedSession[] {
  const codexTitleMap = readCodexTitleMap(payloads);
  const claudeIndexMap = readClaudeIndexMap(payloads);
  const ompSessionIds = readOmpSessionIdMap(payloads);
  const loaded: LoadedSession[] = [];

  for (const payload of payloads) {
    if (payload.kind === "antigravity-session") {
      const loadedSession = loadRemoteAntigravity(environment, payload);
      if (loadedSession) loaded.push(loadedSession);
    } else if (payload.kind === "codex-session") {
      const source = payloadSource(payload);
      const rows = parseJsonlText(payload.content);
      const meta = rows.length > 0 ? parseCodexSessionMetaLine(rows[0] as CodexConversationLine) : null;
      const indexedTitle = meta ? codexTitleMap.get(meta.id) : undefined;
      const candidate = loadCodexSessionRows(payload.path, rows, {
        stat: { mtimeMs: payload.mtimeMs, size: payload.size },
        sourceOverride: source,
        title: indexedTitle?.title,
        updatedAt: indexedTitle?.updatedAt,
      });
      if (candidate) loaded.push(scopeRemoteSession(candidate, environment, source));
    } else if (payload.kind === "claude-project") {
      const source = payloadSource(payload);
      const rows = parseJsonlText(payload.content);
      const relation = claudeRemoteRelation(payload.path, rows);
      const rawId = relation.agentId || path.basename(payload.path, ".jsonl");
      const index = claudeIndexMap.get(rawId);
      const candidate = loadClaudeCliSessionRows(payload.path, rows, {
        rawId,
        cwd: index?.cwd,
        startedAt: index?.startedAt,
        stat: { mtimeMs: payload.mtimeMs, size: payload.size },
        isSubagent: relation.isSubagent,
        parentSessionId: relation.parentSessionId,
        source,
      });
      if (candidate) loaded.push(scopeRemoteSession(candidate, environment, source));
    } else if (payload.kind === "codebuddy-project") {
      const source = payloadSource(payload);
      const candidate = loadCodeBuddyCliSessionRows(payload.path, parseJsonlText(payload.content), {
        mtimeMs: payload.mtimeMs,
        size: payload.size,
      });
      if (candidate) loaded.push(scopeRemoteSession(candidate, environment, source));
    } else if (payload.kind === "qoder-project") {
      const candidate = loadQoderSessionRows(payload.path, parseJsonlText(payload.content), {
        stat: { mtimeMs: payload.mtimeMs, size: payload.size },
      });
      if (candidate) loaded.push(scopeRemoteSession(candidate, environment, "qoder"));
    } else if (payload.kind === "omp-session") {
      const candidate = loadOmpPayload(payload, ompSessionIds.get(ompParentFilePath(payload.path)) ?? null);
      if (candidate) loaded.push(scopeRemoteSession(candidate, environment, "omp-cli"));
    }
  }

  return loaded;
}

export function loadRemoteAntigravity(environment: SessionEnvironment, payload: RemoteSessionFilePayload): LoadedSession | null {
  const { source, antigravity } = payload;
  if ((source !== "antigravity" && source !== "antigravity-cli") || !antigravity) throw new Error("Invalid SSH Antigravity snapshot.");
  const id = payload.path.split(/[\\/]/u).at(-4);
  if (!id) throw new Error("SSH Antigravity transcript has no conversation directory.");
  const loaded = loadAntigravitySessionRows(payload.path, id, payload, source, parseJsonlText(payload.content), antigravity, true);
  return loaded ? scopeRemoteSession(loaded, environment, source) : null;
}

export function loadRemoteSessionDetailPayload(
  environment: SessionEnvironment,
  payload: RemoteSessionFilePayload,
  summary: SessionSearchResult,
): LoadedSession | null {
  if (payload.kind === "antigravity-session") return loadRemoteAntigravity(environment, payload);
  if (payload.kind === "codex-session") {
    const source = payloadSource(payload);
    const candidate = loadCodexSessionRows(payload.path, parseJsonlText(payload.content), {
      stat: { mtimeMs: payload.mtimeMs, size: payload.size },
      sourceOverride: source,
      title: summary.originalTitle,
    });
    return candidate ? scopeRemoteSession(candidate, environment, source) : null;
  }

  if (payload.kind === "claude-project") {
    const source = payloadSource(payload);
    const rawId = path.basename(payload.path, ".jsonl");
    const candidate = loadClaudeCliSessionRows(payload.path, parseJsonlText(payload.content), {
      rawId,
      cwd: summary.projectPath,
      startedAt: summary.timestamp,
      stat: { mtimeMs: payload.mtimeMs, size: payload.size },
      isSubagent: summary.isSubagent,
      parentSessionId: summary.parentSessionId,
      source,
    });
    return candidate ? scopeRemoteSession(candidate, environment, source) : null;
  }

  if (payload.kind === "codebuddy-project") {
    const source = payloadSource(payload);
    const candidate = loadCodeBuddyCliSessionRows(payload.path, parseJsonlText(payload.content), {
      mtimeMs: payload.mtimeMs,
      size: payload.size,
    });
    return candidate ? scopeRemoteSession(candidate, environment, source) : null;
  }

  if (payload.kind === "codewiz-session") {
    const [dbPath, sessionId] = payload.path.split("#", 2);
    const candidate = loadCodeWizSessions(path.dirname(dbPath)).find((item) => item.session.rawId === sessionId);
    return candidate ? scopeRemoteSession(candidate, environment, "codewiz") : null;
  }

  if (payload.kind === "opencode-session") {
    const [dbPath, sessionId] = payload.path.split("#", 2);
    const candidate = loadOpenCodeSessions(path.dirname(dbPath)).find((item) => item.session.rawId === sessionId);
    return candidate ? scopeRemoteSession(candidate, environment, "opencode-cli") : null;
  }

  if (payload.kind === "omp-session") {
    const candidate = loadOmpPayload(payload, summary.parentSessionId ?? null);
    return candidate ? scopeRemoteSession(candidate, environment, "omp-cli") : null;
  }

  return null;
}

function claudeRemoteRelation(
  filePath: string,
  rows: unknown[],
): { isSubagent: boolean; parentSessionId: string | null; agentId: string | null } {
  const relationRow = rows.find(
    (row): row is ClaudeConversationLine =>
      Boolean(row && typeof row === "object" && ("sessionId" in row || "agentId" in row || "isSidechain" in row)),
  );
  const pathParts = filePath.split(/[\\/]/);
  const subagentsIndex = pathParts.lastIndexOf("subagents");
  const inSubagentsDirectory = subagentsIndex >= 0;
  const isSubagent = inSubagentsDirectory || relationRow?.isSidechain === true;
  const pathParent = subagentsIndex > 0 ? pathParts[subagentsIndex - 1] : null;
  return {
    isSubagent,
    parentSessionId: isSubagent ? relationRow?.sessionId || pathParent : null,
    agentId: isSubagent
      ? relationRow?.agentId || path.basename(filePath, ".jsonl").replace(/^agent-?/, "")
      : null,
  };
}

function payloadSource(payload: RemoteSessionFilePayload): SessionSource {
  if (payload.source) return payload.source;
  if (payload.kind === "codex-session") return "codex-cli";
  if (payload.kind === "codebuddy-project") return "codebuddy-cli";
  if (payload.kind === "qoder-project") return "qoder";
  if (payload.kind === "omp-session") return "omp-cli";
  return "claude-cli";
}

function scopeRemoteSession(loaded: LoadedSession, environment: SessionEnvironment, source: SessionSource | "codewiz"): LoadedSession {
  return {
    ...loaded,
    session: {
      ...loaded.session,
      sessionKey: `ssh:${environment.id}:${source}:${loaded.session.rawId}`,
      environmentId: environment.id,
      environmentKind: environment.kind,
      environmentLabel: environment.label,
    },
  };
}

/** omp nests subagent transcripts as `<parent-stem>/<AgentId>.jsonl`; remote paths are POSIX. */
function ompParentFilePath(filePath: string): string {
  return `${path.posix.dirname(filePath)}.jsonl`;
}

function loadOmpPayload(payload: RemoteSessionFilePayload, parentSessionId: string | null): LoadedSession | null {
  return loadOmpSessionRows(
    payload.path,
    parseJsonlText(payload.content),
    { mtimeMs: payload.mtimeMs, size: payload.size },
    parentSessionId,
  );
}

/** Maps each omp payload path to its header id so subagents link to a parent fetched in the same batch. */
function readOmpSessionIdMap(payloads: RemoteSessionFilePayload[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const payload of payloads) {
    if (payload.kind !== "omp-session") continue;
    // Current files start with a title slot before the header; legacy files start with the header.
    for (const row of parseJsonlText(payload.content.split("\n", 2).join("\n"))) {
      if (isRecord(row) && row.type === "session" && typeof row.id === "string" && row.id.trim()) {
        map.set(payload.path, row.id.trim());
        break;
      }
    }
  }
  return map;
}

export function loadWslSessionPayloads(environment: SessionEnvironment, payloads: RemoteSessionFilePayload[]): LoadedSession[] {
  const codexTitleMap = readCodexTitleMap(payloads);
  const claudeIndexMap = readClaudeIndexMap(payloads);
  const ompSessionIds = readOmpSessionIdMap(payloads);
  const loaded: LoadedSession[] = [];

  for (const payload of payloads) {
    if (payload.kind === "codex-session" && (payloadSource(payload) === "codex-cli" || payloadSource(payload) === "tcodex-cli")) {
      const source = payloadSource(payload);
      const rows = parseJsonlText(payload.content);
      const meta = rows.length > 0 ? parseCodexSessionMetaLine(rows[0] as CodexConversationLine) : null;
      const indexedTitle = meta ? codexTitleMap.get(meta.id) : undefined;
      const candidate = loadCodexSessionRows(payload.path, rows, {
        stat: { mtimeMs: payload.mtimeMs, size: payload.size },
        sourceOverride: source,
        title: indexedTitle?.title,
        updatedAt: indexedTitle?.updatedAt,
      });
      if (candidate) loaded.push(scopeWslSession(candidate, environment, source));
    } else if (payload.kind === "claude-project" && (payloadSource(payload) === "claude-cli" || payloadSource(payload) === "tclaude-cli")) {
      const source = payloadSource(payload);
      const rows = parseJsonlText(payload.content);
      const relation = claudeRemoteRelation(payload.path, rows);
      const rawId = relation.agentId || path.basename(payload.path, ".jsonl");
      const index = claudeIndexMap.get(rawId);
      const candidate = loadClaudeCliSessionRows(payload.path, rows, {
        rawId,
        cwd: index?.cwd,
        startedAt: index?.startedAt,
        stat: { mtimeMs: payload.mtimeMs, size: payload.size },
        isSubagent: relation.isSubagent,
        parentSessionId: relation.parentSessionId,
        source,
      });
      if (candidate) loaded.push(scopeWslSession(candidate, environment, source));
    } else if (payload.kind === "codebuddy-project" && payloadSource(payload) === "codebuddy-cli") {
      const candidate = loadCodeBuddyCliSessionRows(payload.path, parseJsonlText(payload.content), {
        mtimeMs: payload.mtimeMs,
        size: payload.size,
      });
      if (candidate) loaded.push(scopeWslSession(candidate, environment, "codebuddy-cli"));
    } else if (payload.kind === "omp-session") {
      const candidate = loadOmpPayload(payload, ompSessionIds.get(ompParentFilePath(payload.path)) ?? null);
      if (candidate) loaded.push(scopeWslSession(candidate, environment, "omp-cli"));
    } else if (payload.kind === "codewiz-session" || payload.kind === "opencode-session" || payload.kind === "qoder-project") {
      const source = wslPayloadSource(payload);
      for (const candidate of loadRemoteSessionPayloads(environment, [payload])) {
        loaded.push(scopeWslSession({ ...candidate, session: { ...candidate.session, source } }, environment, source));
      }
    }
  }

  return loaded;
}

export function loadWslSessionDetailPayload(
  environment: SessionEnvironment,
  payload: RemoteSessionFilePayload,
  summary: SessionSearchResult,
  options: { includeTraceEvents?: boolean } = {},
): LoadedSession | null {
  if (payload.kind === "codex-session" && (payloadSource(payload) === "codex-cli" || payloadSource(payload) === "tcodex-cli")) {
    const source = payloadSource(payload);
    const candidate = loadCodexSessionRows(payload.path, parseJsonlText(payload.content), {
      stat: { mtimeMs: payload.mtimeMs, size: payload.size },
      sourceOverride: source,
      title: summary.originalTitle,
      includeTraceEvents: options.includeTraceEvents,
    });
    return candidate ? scopeWslSession(candidate, environment, source) : null;
  }
  if (payload.kind === "claude-project" && (payloadSource(payload) === "claude-cli" || payloadSource(payload) === "tclaude-cli")) {
    const source = payloadSource(payload);
    const rawId = path.basename(payload.path, ".jsonl");
    const candidate = loadClaudeCliSessionRows(payload.path, parseJsonlText(payload.content), {
      rawId,
      cwd: summary.projectPath,
      startedAt: summary.timestamp,
      stat: { mtimeMs: payload.mtimeMs, size: payload.size },
      isSubagent: summary.isSubagent,
      parentSessionId: summary.parentSessionId,
      source,
      includeTraceEvents: options.includeTraceEvents,
    });
    return candidate ? scopeWslSession(candidate, environment, source) : null;
  }
  if (payload.kind === "codebuddy-project" && payloadSource(payload) === "codebuddy-cli") {
    const candidate = loadCodeBuddyCliSessionRows(payload.path, parseJsonlText(payload.content), {
      mtimeMs: payload.mtimeMs,
      size: payload.size,
    });
    return candidate ? scopeWslSession(candidate, environment, "codebuddy-cli") : null;
  }
  if (payload.kind === "omp-session") {
    const candidate = loadOmpPayload(payload, summary.parentSessionId ?? null);
    return candidate ? scopeWslSession(candidate, environment, "omp-cli") : null;
  }
  if (payload.kind === "codewiz-session" || payload.kind === "opencode-session" || payload.kind === "qoder-project") {
    const candidate = loadRemoteSessionDetailPayload(environment, payload, summary);
    const source = wslPayloadSource(payload);
    return candidate ? scopeWslSession({ ...candidate, session: { ...candidate.session, source } }, environment, source) : null;
  }
  return null;
}

function scopeWslSession(loaded: LoadedSession, environment: SessionEnvironment, source: SessionSource): LoadedSession {
  return {
    ...loaded,
    session: {
      ...loaded.session,
      sessionKey: remoteSessionKey(environment, source, loaded.session.rawId),
      environmentId: environment.id,
      environmentKind: "wsl",
      environmentLabel: environment.label,
    },
  };
}

function wslPayloadSource(payload: RemoteSessionFilePayload): SessionSource {
  if (payload.kind === "codewiz-session") return "codewiz-cli";
  if (payload.kind === "opencode-session") return "opencode-cli";
  if (payload.kind === "qoder-project") return "qoder";
  return payloadSource(payload);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readCodexTitleMap(payloads: RemoteSessionFilePayload[]): Map<string, { title: string; updatedAt: string }> {
  const map = new Map<string, { title: string; updatedAt: string }>();
  for (const payload of payloads.filter((item) => item.kind === "codex-index")) {
    for (const row of parseJsonlText(payload.content)) {
      if (!isRecord(row)) continue;
      const id = typeof row.id === "string" ? row.id : "";
      const title = typeof row.thread_name === "string" ? row.thread_name : "";
      const updatedAt = typeof row.updated_at === "string" ? row.updated_at : "";
      if (id && title) map.set(id, { title, updatedAt });
    }
  }
  return map;
}

function readClaudeIndexMap(payloads: RemoteSessionFilePayload[]): Map<string, { cwd: string; startedAt: number }> {
  const map = new Map<string, { cwd: string; startedAt: number }>();
  for (const payload of payloads.filter((item) => item.kind === "claude-session-index")) {
    try {
      const parsed = JSON.parse(payload.content) as unknown;
      if (!isRecord(parsed) || typeof parsed.sessionId !== "string") continue;
      const cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
      const startedAt = typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0;
      map.set(parsed.sessionId, { cwd, startedAt });
    } catch {
      // Ignore malformed remote metadata.
    }
  }
  return map;
}
