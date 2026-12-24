import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

import { cleanTitle, isMeaningfulUserMessage } from "../format-adapters";
import type { LoadedSession, SessionMessage } from "../types";
import {
  createIndexedSession,
  messageFromParts,
  sourceMessages,
  timestampMs,
  timestampString,
  traceEventsFromRows,
} from "./alternative-helpers";
import {
  firstQuestion,
  isRecord,
  objectField,
  readJsonl,
  safeStat,
  shouldSkipFile,
  stringField,
  walkJsonlFiles,
  type SessionLoadOptions,
  type VirtualSessionFileStat,
} from "./common";

export const KIMI_CODE_DIR = ".kimi-code";

export const KIMI_LEGACY_DIR = ".kimi";

function loadKimiProjectPaths(root: string): { dependencyMtimeMs: number; paths: Map<string, string> } {
  const metadataPath = path.join(root, "kimi.json");
  const metadataStat = safeStat(metadataPath);
  const paths = new Map<string, string>();
  try {
    const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as unknown;
    if (!isRecord(metadata) || !Array.isArray(metadata.work_dirs)) return { dependencyMtimeMs: metadataStat.mtimeMs, paths };
    for (const item of metadata.work_dirs) {
      if (!isRecord(item)) continue;
      const projectPath = stringField(item, "path");
      if (!projectPath) continue;
      paths.set(createHash("md5").update(projectPath, "utf8").digest("hex"), projectPath);
    }
  } catch {
    // Missing or malformed metadata should not prevent session discovery.
  }
  return { dependencyMtimeMs: metadataStat.mtimeMs, paths };
}

function legacyKimiSessionRawId(filePath: string, root: string): string {
  const relativeParts = path.relative(root, filePath).split(/[\\/]+/u);
  const sessionsIndex = relativeParts.indexOf("sessions");
  const sessionParts = sessionsIndex >= 0 ? relativeParts.slice(sessionsIndex + 1) : [];
  const fileName = path.basename(filePath).toLowerCase();
  if (/^(?:context|wire)\.jsonl$/u.test(fileName)) return sessionParts.slice(0, -1).filter(Boolean).join("/");
  return [...sessionParts.slice(0, -1), path.basename(filePath, ".jsonl")].filter(Boolean).join("/");
}

function legacyKimiSessionId(filePath: string): string {
  return /^(?:context|wire)\.jsonl$/iu.test(path.basename(filePath))
    ? path.basename(path.dirname(filePath))
    : path.basename(filePath, ".jsonl");
}

function legacyKimiStatePath(filePath: string): string | null {
  return /^(?:context|wire)\.jsonl$/iu.test(path.basename(filePath))
    ? path.join(path.dirname(filePath), "state.json")
    : null;
}

function loadLegacyKimiSessionFile(filePath: string, root: string, projectPaths: ReadonlyMap<string, string>, stat = safeStat(filePath)): LoadedSession | null {
  const rows = readJsonl(filePath);
  if (rows.length === 0) return null;
  const messages = sourceMessages(rows, "kimi");
  if (messages.length === 0) return null;
  const meta = rows.find((row): row is Record<string, unknown> => isRecord(row) && (stringField(row, "type") === "session" || stringField(row, "type") === "session_info"));
  const relativeParts = path.relative(root, filePath).split(/[\\/]+/u);
  const sessionsIndex = relativeParts.indexOf("sessions");
  const sessionParts = sessionsIndex >= 0 ? relativeParts.slice(sessionsIndex + 1) : [];
  const rawId = legacyKimiSessionRawId(filePath, root) || stringField(meta, "id") || path.basename(path.dirname(filePath)) || path.basename(filePath, ".jsonl");
  const workDirKey = sessionParts[0] ?? "";
  const mappedProjectPath = [...projectPaths].find(([hash]) => workDirKey === hash || workDirKey.endsWith(`_${hash}`))?.[1] ?? "";
  const projectPath = stringField(meta, "cwd") || stringField(meta, "workDir") || stringField(meta, "work_dir") || mappedProjectPath;
  const question = firstQuestion(messages);
  const statePath = legacyKimiStatePath(filePath);
  const state = statePath ? readJsonObject(statePath) : null;
  const title = stringField(state, "custom_title") || cleanTitle(question) || rawId;
  return {
    session: createIndexedSession({
      keyPrefix: "kimi",
      rawId,
      source: "kimi-cli",
      projectPath,
      filePath,
      originalTitle: title,
      firstQuestion: cleanTitle(question),
      timestamp: stat.mtimeMs,
      stat,
    }),
    messages,
    traceEvents: traceEventsFromRows(rows, "kimi"),
  };
}

interface KimiCodeIndexEntry {
  sessionId: string;
  sessionDir: string;
  workDir: string;
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return isRecord(parsed) && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readKimiCodeSessionIndex(root: string): Map<string, KimiCodeIndexEntry> {
  const sessionsRoot = path.join(root, "sessions");
  const entries = new Map<string, KimiCodeIndexEntry>();
  for (const row of readJsonl(path.join(root, "session_index.jsonl"))) {
    if (!isRecord(row)) continue;
    const sessionId = stringField(row, "sessionId");
    if (!sessionId) continue;
    if (row.deleted === true) {
      entries.delete(sessionId);
      continue;
    }
    const sessionDir = stringField(row, "sessionDir");
    const workDir = stringField(row, "workDir");
    if (!path.isAbsolute(sessionDir) || path.basename(sessionDir) !== sessionId || !isPathInside(sessionsRoot, sessionDir)) continue;
    entries.set(sessionId, { sessionId, sessionDir: path.resolve(sessionDir), workDir });
  }
  return entries;
}

function kimiCodeContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => isRecord(part) && stringField(part, "type") === "text" ? stringField(part, "text") : "")
    .filter(Boolean)
    .join("\n");
}

function kimiCodeMessages(rows: unknown[]): SessionMessage[] {
  const drafts: Array<{ role: "user" | "assistant"; parts: string[]; timestamp: string }> = [];
  const openSteps = new Map<string, (typeof drafts)[number]>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const recordType = stringField(row, "type");
    if (recordType === "context.append_message") {
      const message = objectField(row, "message");
      const role = stringField(message, "role");
      if (role !== "user" && role !== "assistant") continue;
      const text = kimiCodeContentText(message?.content);
      if (!text || (role === "user" && !isMeaningfulUserMessage(text))) continue;
      drafts.push({ role, parts: [text], timestamp: timestampString(row.time) });
      continue;
    }
    if (recordType !== "context.append_loop_event") continue;
    const event = objectField(row, "event");
    const eventType = stringField(event, "type");
    if (eventType === "step.begin") {
      const stepId = stringField(event, "uuid");
      if (!stepId) continue;
      const draft = { role: "assistant" as const, parts: [], timestamp: timestampString(row.time) };
      drafts.push(draft);
      openSteps.set(stepId, draft);
      continue;
    }
    if (eventType === "content.part") {
      const draft = openSteps.get(stringField(event, "stepUuid"));
      const part = objectField(event, "part");
      if (draft && stringField(part, "type") === "text") {
        const text = stringField(part, "text");
        if (text) draft.parts.push(text);
      }
      continue;
    }
    if (eventType === "step.end") openSteps.delete(stringField(event, "uuid"));
  }
  return drafts
    .map((draft) => ({ ...draft, content: draft.parts.join("\n") }))
    .filter((draft) => Boolean(draft.content))
    .map((draft, index) => messageFromParts(draft.role, draft.content, draft.timestamp, index));
}

interface KimiCodeWireIdentity {
  sessionId: string;
  sessionDir: string;
  agentId: string;
}

function kimiCodeWireIdentity(filePath: string, root: string): KimiCodeWireIdentity | null {
  const parts = path.relative(root, filePath).split(/[\\/]+/u);
  if (
    parts.length !== 6
    || parts[0] !== "sessions"
    || parts[3] !== "agents"
    || !parts[2]
    || !parts[4]
    || parts[5] !== "wire.jsonl"
  ) return null;
  return {
    sessionId: parts[2],
    sessionDir: path.dirname(path.dirname(path.dirname(filePath))),
    agentId: parts[4],
  };
}

function kimiCodeAgentRawId(sessionId: string, agentId: string): string {
  return agentId === "main" ? sessionId : `${sessionId}:subagent:${agentId}`;
}

function kimiCodeParentAgentId(agentMeta: Record<string, unknown>): string {
  return stringField(objectField(agentMeta, "labels"), "parentAgentId")
    || stringField(agentMeta, "parentAgentId");
}

function kimiCodeSubagentParentSessionId(
  state: Record<string, unknown>,
  sessionId: string,
  agentId: string,
): string | null {
  const agents = objectField(state, "agents");
  const visited = new Set([agentId]);
  let currentAgentId = agentId;
  let directParentAgentId = "";
  while (currentAgentId !== "main") {
    const agentMeta = objectField(agents, currentAgentId);
    if (!agentMeta) return null;
    const parentAgentId = kimiCodeParentAgentId(agentMeta);
    if ((stringField(agentMeta, "type") !== "sub" && !parentAgentId) || !parentAgentId || visited.has(parentAgentId)) {
      return null;
    }
    if (!directParentAgentId) directParentAgentId = parentAgentId;
    visited.add(parentAgentId);
    currentAgentId = parentAgentId;
  }
  return kimiCodeAgentRawId(sessionId, directParentAgentId);
}

function kimiCodeTitle(state: Record<string, unknown>, question: string, rawId: string): string {
  const title = stringField(state, "title");
  if (typeof state.isCustomTitle === "boolean" && title) return title;
  return stringField(state, "customTitle") || title || stringField(state, "lastPrompt") || question || rawId;
}

function loadKimiCodeSessionFile(
  filePath: string,
  identity: KimiCodeWireIdentity,
  indexEntry: KimiCodeIndexEntry | undefined,
  state: Record<string, unknown>,
  stat: VirtualSessionFileStat,
  parentSessionId: string | null,
): LoadedSession | null {
  const isSubagent = identity.agentId !== "main";
  if (isSubagent && !parentSessionId) return null;
  const rows = readJsonl(filePath);
  const messages = kimiCodeMessages(rows);
  if (messages.length === 0) return null;
  const question = cleanTitle(firstQuestion(messages));
  const projectPath = stringField(state, "cwd") || stringField(state, "workDir") || indexEntry?.workDir || "";
  const timestamp = isSubagent
    ? stat.mtimeMs
    : timestampMs(state.updatedAt) || timestampMs(state.createdAt) || stat.mtimeMs;
  const rawId = kimiCodeAgentRawId(identity.sessionId, identity.agentId);
  return {
    session: createIndexedSession({
      keyPrefix: "kimi",
      rawId,
      source: "kimi-cli",
      projectPath,
      filePath,
      originalTitle: isSubagent ? question || identity.agentId : kimiCodeTitle(state, question, identity.sessionId),
      firstQuestion: question,
      timestamp,
      stat,
      isSubagent,
      parentSessionId,
    }),
    messages,
  };
}

export function* loadKimiSessionsIterator(
  legacyRoot: string,
  codeRoot: string,
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const seen = new Set<string>();
  const legacySessionIds = new Set<string>();
  const projectMetadata = loadKimiProjectPaths(legacyRoot);
  const filesBySessionDir = new Map<string, string[]>();
  for (const filePath of walkJsonlFiles(legacyRoot)) {
    const relativeParts = path.relative(legacyRoot, filePath).split(/[\\/]+/u);
    if (relativeParts.some((part) => part === "agents" || part === "subagents")) continue;
    const sessionsIndex = relativeParts.indexOf("sessions");
    const sessionParts = sessionsIndex >= 0 ? relativeParts.slice(sessionsIndex + 1) : [];
    const isDirectorySession = /^(?:context|wire)\.jsonl$/iu.test(path.basename(filePath));
    const isFlatSession = sessionParts.length === 2 && path.extname(filePath).toLowerCase() === ".jsonl";
    if (!isDirectorySession && !isFlatSession) continue;
    const sessionDir = isDirectorySession ? path.dirname(filePath) : filePath;
    const files = filesBySessionDir.get(sessionDir) ?? [];
    files.push(filePath);
    filesBySessionDir.set(sessionDir, files);
  }
  const representativeFiles = [...filesBySessionDir.values()]
    .map((files) => files.sort((left, right) => {
      const leftPriority = path.basename(left).toLowerCase() === "context.jsonl" ? 0 : 1;
      const rightPriority = path.basename(right).toLowerCase() === "context.jsonl" ? 0 : 1;
      return leftPriority - rightPriority || left.localeCompare(right);
    })[0])
    .sort((left, right) => left.localeCompare(right));
  for (const filePath of representativeFiles) {
    const rawId = legacyKimiSessionRawId(filePath, legacyRoot);
    const seenKey = rawId || filePath;
    if (seen.has(seenKey)) continue;
    seen.add(seenKey);
    legacySessionIds.add(legacyKimiSessionId(filePath));
    const stat = safeStat(filePath);
    const statePath = legacyKimiStatePath(filePath);
    const dependencyMtimeMs = Math.max(projectMetadata.dependencyMtimeMs, statePath ? safeStat(statePath).mtimeMs : 0);
    if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs, "kimi-cli")) continue;
    const loaded = loadLegacyKimiSessionFile(filePath, legacyRoot, projectMetadata.paths, stat);
    if (loaded) yield loaded;
  }

  const indexPath = path.join(codeRoot, "session_index.jsonl");
  const sessionIndex = readKimiCodeSessionIndex(codeRoot);
  const candidates = new Map<string, {
    sessionId: string;
    sessionDir: string;
    agentWirePaths: Map<string, string>;
  }>();
  for (const entry of sessionIndex.values()) {
    const filePath = path.join(entry.sessionDir, "agents", "main", "wire.jsonl");
    if (fs.existsSync(filePath)) {
      candidates.set(path.resolve(entry.sessionDir), {
        sessionId: entry.sessionId,
        sessionDir: entry.sessionDir,
        agentWirePaths: new Map([["main", filePath]]),
      });
    }
  }
  for (const filePath of walkJsonlFiles(path.join(codeRoot, "sessions"))) {
    const identity = kimiCodeWireIdentity(filePath, codeRoot);
    if (!identity) continue;
    const candidateKey = path.resolve(identity.sessionDir);
    const candidate = candidates.get(candidateKey) ?? {
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      agentWirePaths: new Map<string, string>(),
    };
    candidate.agentWirePaths.set(identity.agentId, filePath);
    candidates.set(candidateKey, candidate);
  }
  for (const candidate of [...candidates.values()].sort((left, right) => left.sessionDir.localeCompare(right.sessionDir))) {
    if (!candidate.agentWirePaths.has("main")) continue;
    const statePath = path.join(candidate.sessionDir, "state.json");
    const state = readJsonObject(statePath) ?? {};
    const custom = objectField(state, "custom");
    const importedLegacyId = stringField(custom, "kimi_cli_session_id");
    if (importedLegacyId && legacySessionIds.has(importedLegacyId)) continue;
    const dependencyMtimeMs = Math.max(safeStat(indexPath).mtimeMs, safeStat(statePath).mtimeMs);
    const indexed = sessionIndex.get(candidate.sessionId);
    const indexEntry = indexed && path.resolve(indexed.sessionDir) === path.resolve(candidate.sessionDir) ? indexed : undefined;
    const agentWires = [...candidate.agentWirePaths]
      .sort(([left], [right]) => {
        if (left === "main") return right === "main" ? 0 : -1;
        if (right === "main") return 1;
        return left.localeCompare(right);
      });
    for (const [agentId, filePath] of agentWires) {
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs, "kimi-cli")) continue;
      const identity = kimiCodeWireIdentity(filePath, codeRoot);
      if (!identity) continue;
      const loaded = loadKimiCodeSessionFile(
        filePath,
        identity,
        indexEntry,
        state,
        stat,
        agentId === "main"
          ? null
          : kimiCodeSubagentParentSessionId(state, candidate.sessionId, agentId),
      );
      if (loaded) yield loaded;
    }
  }
}
