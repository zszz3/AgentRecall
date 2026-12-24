import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { cleanTitle } from "../format-adapters";
import {
  DEEPSEEK_HARNESS_DIR,
  DEEPSEEK_HARNESS_LOG_NAMES,
  parseDeepSeekSessionLog,
  projectDeepSeekSession,
} from "../deepseek-harness";
import type { LoadedSession } from "../types";
import { createIndexedSession, createSourceTokenUsage } from "./alternative-helpers";
import {
  firstQuestion,
  safeStat,
  shouldSkipFile,
  type SessionLoadOptions,
  type VirtualSessionFileStat,
} from "./common";

export function loadDeepSeekCliSessionFile(filePath: string, stat: VirtualSessionFileStat): LoadedSession | null {
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  const log = parseDeepSeekSessionLog(buffer, filePath);
  if (!log) return null;
  const view = projectDeepSeekSession(log);
  if (view.messages.length === 0) return null;
  const question = firstQuestion(view.messages);
  const usage = createSourceTokenUsage(
    view.usage.inputTokens,
    view.usage.outputTokens,
    view.usage.cacheReadTokens,
    view.usage.reasoningTokens,
    view.usage.cacheWriteTokens,
  );
  return {
    session: createIndexedSession({
      keyPrefix: "deepseek",
      rawId: log.header.id,
      source: "deepseek-cli",
      projectPath: log.header.cwd || "",
      filePath,
      originalTitle: view.title || cleanTitle(question) || log.header.id,
      firstQuestion: cleanTitle(question),
      timestamp: log.header.createdAt || stat.mtimeMs,
      tokenUsage: usage,
      isSubagent: log.header.delegationDepth > 0,
      parentSessionId: log.header.parentSession ?? null,
      stat,
    }),
    messages: view.messages,
    tokenEvents: view.tokenEvents,
    traceEvents: view.traceEvents,
  };
}

export function loadDeepSeekCliSessions(deepSeekDir?: string): LoadedSession[] {
  return [...loadDeepSeekCliSessionsIterator(deepSeekDir)];
}

export function* loadDeepSeekCliSessionsIterator(
  deepSeekDir = process.env.DSH_HOME?.trim() || path.join(os.homedir(), DEEPSEEK_HARNESS_DIR),
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const sessionsDir = path.join(deepSeekDir, "sessions");
  let projectEntries: fs.Dirent[];
  try {
    projectEntries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue;
    const projectDir = path.join(sessionsDir, projectEntry.name);
    let sessionEntries: fs.Dirent[];
    try {
      sessionEntries = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionDir = path.join(projectDir, sessionEntry.name);
      let logEntries: fs.Dirent[];
      try {
        logEntries = fs.readdirSync(sessionDir, { withFileTypes: true });
      } catch {
        continue;
      }
      const logName = DEEPSEEK_HARNESS_LOG_NAMES.find((name) => logEntries.some((entry) => entry.name === name && entry.isFile()));
      if (!logName) continue;
      const filePath = path.join(sessionDir, logName);
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, 0, "deepseek-cli")) continue;
      const loaded = loadDeepSeekCliSessionFile(filePath, stat);
      if (loaded) yield loaded;
    }
  }
}
