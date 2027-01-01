import { parseProjectSubagentPath } from "./session-loaders/project-subagent-path";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { cleanTitle, getAdapter, isMeaningfulUserMessage, stripCodexInjectedNoise } from "./format-adapters";
import {
  scanCompleteJsonl,
  scanCompleteJsonlAsync,
  scanCompleteZstdJsonl,
  scanCompleteZstdJsonlAsync,
} from "./codex-jsonl-stream";
import {
  isCodexGuardianReviewSource,
  readCodexSqliteHistory,
  type CodexSqliteHistory,
} from "./session-loaders/codex-sqlite-history";
import {
  CodexRolloutAccumulator,
  dedupeCodexTraceEvents,
  extractCodexExecToolNames,
  formatCodexToolDetail,
} from "./session-loaders/codex-rollout";
import { sanitizeCodexTraceValue } from "./session-loaders/codex-trace-value";
import {
  canonicalToolName,
  CodexToolCallCollector,
  type StructuredToolCall as CodexStructuredToolCall,
} from "./session-loaders/codex-tool-calls";
import {
  DEEPSEEK_HARNESS_DIR,
} from "./deepseek-harness";
import {
  CODEWIZ_SHARE_DIR,
  KIMI_CODE_DIR,
  KIMI_LEGACY_DIR,
  OMP_SESSIONS_DIR,
  PI_SESSIONS_DIR,
  QODER_DIR,
  ANTIGRAVITY_CLI_DIR,
  ANTIGRAVITY_DIR,
  ANTIGRAVITY_IDE_DIR,
  GEMINI_DIR,
  QWEN_DIR,
  TRAE_DIR_NAMES,
  loadAntigravitySessionsIterator,
  loadCodeWizSessions,
  loadCursorAgentSessionsIterator,
  loadDeepSeekCliSessionsIterator,
  loadHermesSessions,
  loadOpenClawSessionsIterator,
  loadOpenCodeSessions,
  loadOmpSessionsIterator,
  loadPiSessionsIterator,
  loadPiDesktopSessionsIterator,
  loadKimiSessionsIterator,
  loadGeminiCliSessionsIterator,
  loadQwenCodeSessionsIterator,
  loadQoderSessionsIterator,
  loadQoderIdeSessionsIterator,
  loadTraeSessionsIterator,
  loadZcodeSessions,
  normalizeProjectPath,
  resolvePiDesktopDataDir,
} from "./session-loaders/alternative-sources";
export * from "./session-loaders/alternative-sources";
import { loadWorkBuddySessionsIterator } from "./session-loaders/workbuddy";
export * from "./session-loaders/workbuddy";
import {
  claudeVisibleConversationRows,
  extractClaudeTokenEvents,
  extractClaudeTraceEvents,
  firstAiTitle,
  firstClaudeGitBranch,
  loadClaudeCliSessionRows as loadRawClaudeCliSessionRows,
} from "./session-loaders/claude-cli";
export {
  claudeVisibleConversationRows,
  extractClaudeTokenEvents,
  extractClaudeTraceEvents,
  firstAiTitle,
  firstClaudeGitBranch,
};
import {
  createIndexedSession as createRawIndexedSession,
  createTokenUsage,
  dedupeTraceEvents,
  extractMessages,
  firstQuestion,
  firstStringField,
  isRecord,
  joinNonEmpty,
  mcpDurationAttribute,
  mcpResultStatus,
  numberField,
  objectField,
  parseMaybeJson,
  parseTimestampMs,
  putTokenEvent,
  readJsonl,
  readJsonlAsync,
  safeStat,
  safeStatAsync,
  shouldSkipFile,
  statusFromExit,
  stringifyDetail,
  stringField,
  titleWithSummary,
  tokenEvent,
  tokenUsageFromEvents,
  unknownField,
  walkJsonlFiles,
  type SessionLoadOptions,
  type TraceEventDraft,
  type VirtualSessionFileStat,
} from "./session-loaders/common";
export {
  parseJsonlText,
  type SessionLoadOptions,
  type VirtualSessionFileStat,
} from "./session-loaders/common";
import type {
  ClaudeAppSessionFile,
  ClaudeConversationLine,
  ClaudeSessionIndexFile,
  CodexConversationLine,
  CodexHistoryMode,
  IndexedSession,
  LoadedSession,
  SessionFormat,
  SessionMessage,
  SessionSource,
  SessionTraceEvent,
  TokenUsage,
  TokenUsageEvent,
} from "./types";

const CODEX_APP_ORIGINATORS = new Set(["Codex Desktop", "codex_work_desktop"]);
const CODEX_FUNCTION_OUTPUT_MARKER = Buffer.from('"type":"function_call_output"');
const CODEX_CUSTOM_TOOL_OUTPUT_MARKER = Buffer.from('"type":"custom_tool_call_output"');
const CODEX_INLINE_IMAGE_MARKER = Buffer.from('"image_url":"data:image/');

function createIndexedSession(input: Parameters<typeof createRawIndexedSession>[0]): IndexedSession {
  const session = createRawIndexedSession(input);
  return {
    ...session,
    projectPath: normalizeProjectPath(session.projectPath),
  };
}

function normalizeLoadedProjectPath(loaded: LoadedSession | null): LoadedSession | null {
  if (!loaded) return null;
  const projectPath = normalizeProjectPath(loaded.session.projectPath);
  if (projectPath === loaded.session.projectPath) return loaded;
  return {
    ...loaded,
    session: {
      ...loaded.session,
      projectPath,
    },
  };
}

export function loadClaudeCliSessionRows(
  ...args: Parameters<typeof loadRawClaudeCliSessionRows>
): LoadedSession | null {
  return normalizeLoadedProjectPath(loadRawClaudeCliSessionRows(...args));
}
const TCLAUDE_DIR = ".tclaude";
const TCODEX_DIR = ".tcodex";
const CODEBUDDY_DIR = ".codebuddy";
const WORKBUDDY_DIR = ".workbuddy";
const CODEX_WORKSPACE_PLACEHOLDER = /^<[^>]+>$/u;

function resolveKimiCodeRoot(homeDir: string, options: SessionLoadOptions): string {
  return options.homeDir === undefined
    ? process.env.KIMI_CODE_HOME?.trim() || path.join(homeDir, KIMI_CODE_DIR)
    : path.join(homeDir, KIMI_CODE_DIR);
}

function resolveGeminiCliRoot(homeDir: string, options: SessionLoadOptions): string {
  if (options.homeDir !== undefined) return path.join(homeDir, GEMINI_DIR);
  const configured = process.env.GEMINI_CLI_HOME?.trim();
  if (!configured) return path.join(homeDir, GEMINI_DIR);
  const expanded = configured === "~"
    ? os.homedir()
    : configured.startsWith("~/") || configured.startsWith("~\\")
      ? path.join(os.homedir(), ...configured.slice(2).split(/[\\/]+/u).filter(Boolean))
      : configured;
  return path.join(path.resolve(expanded), GEMINI_DIR);
}

function resolveQwenCodeRoot(homeDir: string, options: SessionLoadOptions): string {
  if (options.homeDir !== undefined) return path.join(homeDir, QWEN_DIR);
  const configured = process.env.QWEN_RUNTIME_DIR?.trim() || process.env.QWEN_HOME?.trim();
  if (!configured) return path.join(homeDir, QWEN_DIR);
  const expanded = configured === "~"
    ? os.homedir()
    : configured.startsWith("~/") || configured.startsWith("~\\")
      ? path.join(os.homedir(), ...configured.slice(2).split(/[\\/]+/u).filter(Boolean))
      : configured;
  return path.resolve(expanded);
}

interface CodexSessionMeta {
  id: string;
  projectPath: string;
  ts: number;
  title?: string;
  gitBranch?: string;
  originator?: string;
  isSubagent: boolean;
  isGuardianReview?: boolean;
  parentSessionId: string | null;
  forkedFromId?: string | null;
  forkedFromOrdinalExclusive?: number | null;
  agentPath?: string | null;
  historyMode?: CodexHistoryMode;
}

function mergeCodexForkMeta(target: CodexSessionMeta, incoming: CodexSessionMeta): void {
  if (target.id !== incoming.id || !incoming.forkedFromId) return;
  target.forkedFromId ??= incoming.forkedFromId;
  if (target.forkedFromId === incoming.forkedFromId) {
    target.forkedFromOrdinalExclusive ??= incoming.forkedFromOrdinalExclusive;
  }
}

export function parseCodexSessionMetaLine(parsed: unknown): CodexSessionMeta | null {
  if (!parsed || typeof parsed !== "object") return null;

  const line = parsed as CodexConversationLine;
  const payload = line.payload;
  const sessionId = payload?.id || payload?.session_id;
  if (line.type === "session_meta" && payload && sessionId) {
    const structuredSource =
      payload.source && typeof payload.source === "object" ? payload.source : null;
    const structuredSubagent =
      structuredSource?.subagent && typeof structuredSource.subagent === "object"
        ? structuredSource.subagent
        : null;
    const structuredParent = structuredSubagent?.thread_spawn?.parent_thread_id;
    const legacyParent = payload.thread_source === "subagent" ? payload.parent_thread_id : undefined;
    const parentSessionId = structuredParent || legacyParent || null;
    const rawForkId = typeof payload.forked_from_id === "string" ? payload.forked_from_id.trim() : "";
    const forkedFromId = rawForkId && rawForkId !== sessionId ? rawForkId : null;
    const ordinal = payload.forked_from_ordinal_exclusive;
    const agentPath = payload.agent_path
      || structuredSubagent?.thread_spawn?.agent_path
      || (parentSessionId === null ? "/root" : null);
    const isGuardianReview =
      isCodexGuardianReviewSource(payload.source)
      || isCodexGuardianReviewSource(payload.thread_source);
    return {
      id: sessionId,
      projectPath: typeof payload.agent_recall_project_path === "string"
        ? payload.agent_recall_project_path
        : payload.cwd || "",
      ts: line.timestamp ? new Date(line.timestamp).getTime() : 0,
      title: payload.title,
      gitBranch: payload.git?.branch,
      originator: payload.originator,
      isSubagent: parentSessionId !== null,
      ...(isGuardianReview ? { isGuardianReview: true } : {}),
      parentSessionId,
      forkedFromId,
      forkedFromOrdinalExclusive: forkedFromId && typeof ordinal === "number"
        && Number.isSafeInteger(ordinal) && ordinal >= 0 ? ordinal : null,
      agentPath,
      historyMode: (payload as { history_mode?: unknown }).history_mode === "paginated" ? "paginated" : "legacy",
    };
  }

  if (line.id && line.timestamp && !line.type) {
    return {
      id: line.id,
      projectPath: line.git?.cwd || "",
      ts: new Date(line.timestamp).getTime(),
      gitBranch: line.git?.branch,
      isSubagent: false,
      parentSessionId: null,
      agentPath: "/root",
      historyMode: "legacy",
    };
  }

  return null;
}

function readFirstLineBuffer(filePath: string): Buffer {
  if (filePath.endsWith(".jsonl.zst")) {
    const stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, "r");
    try {
      const input = Buffer.allocUnsafe(Math.min(stat.size, 512 * 1024));
      let length = 0;
      let upper = input.length;
      let end = Math.min(32 * 1024, upper);
      let lower = 0;
      while (end > lower) {
        while (length < end) {
          const read = fs.readSync(fd, input, length, end - length, length);
          if (!read) break;
          length += read;
        }
        let decoded: Buffer;
        try {
          decoded = zlib.zstdDecompressSync(input.subarray(0, length), {
            finishFlush: zlib.constants.ZSTD_e_flush,
            maxOutputLength: 1024 * 1024,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ERR_BUFFER_TOO_LARGE") throw error;
          upper = end - 1;
          end = Math.ceil((lower + upper) / 2);
          continue;
        }
        const newline = decoded.indexOf(0x0a);
        if (newline >= 0 || length === stat.size) {
          return decoded.subarray(0, newline < 0 ? decoded.length : newline);
        }
        lower = end;
        end = Math.min(upper, end * 2);
      }
      return Buffer.alloc(0);
    } finally {
      fs.closeSync(fd);
    }
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const chunks: Buffer[] = [];
    let length = 0;
    while (length < 256 * 1024) {
      const chunk = Buffer.allocUnsafe(Math.min(4096, 256 * 1024 - length));
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, length);
      if (bytesRead === 0) break;
      const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
      chunks.push(chunk.subarray(0, newline < 0 ? bytesRead : newline));
      length += bytesRead;
      if (newline >= 0) break;
    }
    return Buffer.concat(chunks);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readCodexSessionMetaHint(filePath: string): CodexSessionMeta | null {
  try {
    // Decode after joining chunks so multibyte characters crossing a page
    // boundary remain intact. Oversized/partial metadata uses the full scanner.
    const firstLine = readFirstLineBuffer(filePath).toString("utf8").trim();
    return firstLine ? parseCodexSessionMetaLine(JSON.parse(firstLine)) : null;
  } catch {
    // Missing or incomplete metadata is resolved by the full scanner.
    return null;
  }
}

function codexSessionSource(
  meta: CodexSessionMeta | null,
  sourceOverride: SessionSource | undefined,
): SessionSource {
  if (sourceOverride) return sourceOverride;
  return meta && CODEX_APP_ORIGINATORS.has(meta.originator || "") ? "codex-app" : "codex-cli";
}

function findCodexSessionMeta(
  rows: unknown[],
): CodexSessionMeta | null {
  let result: CodexSessionMeta | null = null;
  for (const row of rows) {
    const parsed = parseCodexSessionMetaLine(row);
    if (!parsed) continue;
    if (!result) {
      result = parsed;
      continue;
    }
    if (!usableCodexProjectPath(result.projectPath) && parsed.projectPath) result.projectPath = parsed.projectPath;
    if (!result.ts) result.ts = parsed.ts;
    if (!result.title) result.title = parsed.title;
    if (!result.gitBranch) result.gitBranch = parsed.gitBranch;
    if (!result.originator) result.originator = parsed.originator;
    if (result.id === parsed.id) {
      result.isSubagent ||= parsed.isSubagent;
      if (parsed.isGuardianReview) result.isGuardianReview = true;
      if (!result.parentSessionId) result.parentSessionId = parsed.parentSessionId;
      mergeCodexForkMeta(result, parsed);
      if (!result.agentPath) result.agentPath = parsed.agentPath;
    }
    if (parsed.historyMode === "paginated") result.historyMode = "paginated";
  }
  const turnContextProjectPath = rows
    .map(codexTurnContextProjectPath)
    .find((projectPath): projectPath is string => Boolean(projectPath));
  if (result && !usableCodexProjectPath(result.projectPath) && turnContextProjectPath) {
    result.projectPath = turnContextProjectPath;
  }
  return result;
}

function usableCodexProjectPath(value: string): boolean {
  const normalized = value.trim();
  return Boolean(normalized) && !CODEX_WORKSPACE_PLACEHOLDER.test(normalized);
}

function codexTurnContextProjectPath(value: unknown): string {
  if (!isRecord(value) || value.type !== "turn_context") return "";
  const payload = objectField(value, "payload");
  const cwd = stringField(payload, "cwd").trim();
  if (usableCodexProjectPath(cwd)) return cwd;
  const roots = payload?.workspace_roots;
  if (!Array.isArray(roots)) return "";
  return roots.find((root): root is string => typeof root === "string" && usableCodexProjectPath(root))?.trim() || "";
}

function codexVisibleConversationRows(rows: unknown[]): unknown[] {
  const adapter = getAdapter("codex");
  const rollout = new CodexRolloutAccumulator();
  const preamble: unknown[] = [];
  const turns: Array<{ rows: unknown[]; hasUserMessage: boolean }> = [];
  const seenUserRecords = new Set<string>();
  let currentTurn: (typeof turns)[number] | null = null;

  for (const row of rows) {
    const payload = objectField(row, "payload");
    if (isRecord(row) && row.type === "event_msg" && payload?.type === "thread_rolled_back") {
      const numTurns = payload.num_turns;
      if (!Number.isSafeInteger(numTurns) || (numTurns as number) <= 0 || (numTurns as number) > turns.length) return rows;
      turns.splice(turns.length - (numTurns as number), numTurns as number);
      currentTurn = turns.at(-1) ?? null;
      continue;
    }

    const result = rollout.consume(row);
    if (isRecord(row) && row.type === "event_msg" && payload?.type === "task_started") {
      const rowWithTurnId = result.sourceTurnId
        ? { ...row, payload: { ...payload, turn_id: result.sourceTurnId } }
        : row;
      currentTurn = { rows: [rowWithTurnId], hasUserMessage: false };
      turns.push(currentTurn);
      continue;
    }
    const completedMessage = result.completedMessage;
    const parsed = adapter.parseLine(row);
    const responseUser = rollout.historyMode === "legacy" && parsed?.role === "user";
    const completedUser = completedMessage?.role === "user"
      && !seenUserRecords.has(completedMessage.replacesSourceRecordId);
    const userContent = responseUser
      ? parsed.content
      : completedMessage?.role === "user"
        ? stripCodexInjectedNoise(completedMessage.content)
        : "";
    if ((responseUser || completedUser) && userContent && isMeaningfulUserMessage(userContent)) {
      if (currentTurn && !currentTurn.hasUserMessage) {
        currentTurn.rows.push(row);
        currentTurn.hasUserMessage = true;
      } else {
        currentTurn = { rows: [row], hasUserMessage: true };
        turns.push(currentTurn);
      }
      if (responseUser && result.message?.sourceRecordId) {
        seenUserRecords.add(result.message.sourceRecordId);
      }
    } else if (currentTurn) {
      currentTurn.rows.push(row);
    } else {
      preamble.push(row);
    }
  }

  return [...preamble, ...turns.flatMap((turn) => turn.rows)];
}

function extractCodexResponseTrace(
  row: Record<string, unknown>,
  sourceTurnId: string | null = null,
): TraceEventDraft[] {
  if (row.type !== "response_item") return [];
  const payload = objectField(row, "payload");
  if (!payload) return [];
  const payloadType = stringField(payload, "type");
  const callId = stringField(payload, "call_id") || stringField(payload, "id") || null;
  const status = stringField(payload, "status");
  const normalizedStatus: SessionTraceEvent["status"] =
    status === "in_progress" ? "running"
      : status === "completed" ? "completed"
        : status === "failed" ? "failed"
          : "unknown";

  if (
    payloadType === "function_call"
    || payloadType === "custom_tool_call"
    || payloadType === "local_shell_call"
    || payloadType === "tool_search_call"
  ) {
    const args =
      payloadType === "custom_tool_call" ? unknownField(payload, "input")
        : payloadType === "local_shell_call" ? unknownField(payload, "action")
          : payloadType === "tool_search_call" ? unknownField(payload, "arguments")
            : parseMaybeJson(unknownField(payload, "arguments"));
    const namespace = stringField(payload, "namespace");
    const fallbackName =
      payloadType === "local_shell_call" ? "shell"
        : payloadType === "tool_search_call" ? stringField(payload, "execution") || "tool search"
          : "tool";
    const rawName = stringField(payload, "name") || fallbackName;
    const name = canonicalToolName(namespace || null, rawName);
    const nestedTools = payloadType === "custom_tool_call" && rawName === "exec"
      ? extractCodexExecToolNames(args)
      : [];
    const summary = nestedTools.length > 0
      ? nestedTools.map((tool) => tool.replaceAll("__", ".")).join(", ")
      : firstStringField(args, ["command", "cmd", "query", "path", "file_path", "url"]);
    const eventType =
      payloadType === "function_call" ? "codex.function_call"
        : payloadType === "custom_tool_call" ? "codex.custom_tool"
          : payloadType === "local_shell_call" ? "codex.local_shell"
            : "codex.tool_search";
    const safeInput = sanitizeCodexTraceValue(args);
    return [
      {
        kind: payloadType === "local_shell_call"
          && normalizedStatus !== "unknown"
          && normalizedStatus !== "running"
          ? "tool_result"
          : "tool_call",
        source: "codex",
        title: titleWithSummary(name, summary),
        detail: formatCodexToolDetail(safeInput, null),
        timestamp: stringField(row, "timestamp"),
        callId,
        eventType,
        status: normalizedStatus,
        sourceTurnId,
        attributes: {
          input: safeInput,
          ...(nestedTools.length > 0 ? { nestedTools } : {}),
          tool: { canonicalName: name, executionEvidence: "recorded-request" },
        },
      },
    ];
  }

  if (
    payloadType === "function_call_output"
    || payloadType === "custom_tool_call_output"
    || payloadType === "tool_search_output"
  ) {
    const output = payloadType === "tool_search_output"
      ? { status: unknownField(payload, "status"), tools: unknownField(payload, "tools") }
      : parseMaybeJson(unknownField(payload, "output"));
    const safeOutput = sanitizeCodexTraceValue(output);
    const eventType =
      payloadType === "function_call_output" ? "codex.function_call"
        : payloadType === "custom_tool_call_output" ? "codex.custom_tool"
          : "codex.tool_search";
    return [
      {
        kind: "tool_result",
        source: "codex",
        title: payloadType === "tool_search_output"
          ? stringField(payload, "execution") || "tool search"
          : "tool output",
        detail: formatCodexToolDetail(null, safeOutput),
        timestamp: stringField(row, "timestamp"),
        callId,
        eventType,
        status: normalizedStatus === "unknown" ? "completed" : normalizedStatus,
        sourceTurnId,
        attributes: { output: safeOutput },
      },
    ];
  }

  if (payloadType === "web_search_call" || payloadType === "image_generation_call") {
    const input = payloadType === "web_search_call"
      ? unknownField(payload, "action")
      : { revisedPrompt: unknownField(payload, "revised_prompt") };
    const safeInput = sanitizeCodexTraceValue(input);
    return [{
      kind: normalizedStatus === "running" ? "tool_call" : "tool_result",
      source: "codex",
      title: payloadType === "web_search_call" ? "web search" : "image generation",
      detail: formatCodexToolDetail(safeInput, null),
      timestamp: stringField(row, "timestamp"),
      callId,
      eventType: payloadType === "web_search_call" ? "codex.web_search" : "codex.image_generation",
      status: normalizedStatus,
      sourceTurnId,
      attributes: { input: safeInput },
    }];
  }

  return [];
}

function extractCodexEventTrace(
  row: Record<string, unknown>,
  sourceTurnId: string | null = null,
): TraceEventDraft[] {
  if (row.type !== "event_msg") return [];
  const payload = objectField(row, "payload");
  const eventType = stringField(payload, "type");
  if (!payload || !eventType) return [];

  const common = {
    source: "codex" as const,
    timestamp: stringField(row, "timestamp"),
    callId: stringField(payload, "call_id") || null,
    eventType,
    sourceTurnId,
  };

  if (eventType === "exec_command_end") {
    const output = joinNonEmpty([
      stringField(payload, "stdout") ? `stdout:\n${stringField(payload, "stdout")}` : "",
      stringField(payload, "stderr") ? `stderr:\n${stringField(payload, "stderr")}` : "",
      stringField(payload, "aggregated_output") ? `output:\n${stringField(payload, "aggregated_output")}` : "",
      stringField(payload, "formatted_output") ? `formatted:\n${stringField(payload, "formatted_output")}` : "",
    ]);
    return [
      {
        ...common,
        kind: "event",
        title: titleWithSummary("shell", stringField(payload, "command") || firstStringField(unknownField(payload, "parsed_cmd"), ["cmd", "command"])),
        detail: joinNonEmpty([
          stringField(payload, "cwd") ? `cwd: ${stringField(payload, "cwd")}` : "",
          typeof unknownField(payload, "exit_code") === "number" ? `exit_code: ${unknownField(payload, "exit_code")}` : "",
          output,
        ]),
        status: statusFromExit(typeof unknownField(payload, "exit_code") === "number" ? numberField(payload, "exit_code") : undefined),
        attributes: {
          input: sanitizeCodexTraceValue({
            command: unknownField(payload, "command"),
            cwd: unknownField(payload, "cwd"),
            parsedCommand: unknownField(payload, "parsed_cmd"),
          }),
          output: sanitizeCodexTraceValue({
            stdout: unknownField(payload, "stdout"),
            stderr: unknownField(payload, "stderr"),
            aggregatedOutput: unknownField(payload, "aggregated_output"),
            formattedOutput: unknownField(payload, "formatted_output"),
            exitCode: unknownField(payload, "exit_code"),
          }),
        },
      },
    ];
  }

  if (eventType === "patch_apply_end") {
    return [
      {
        ...common,
        kind: "event",
        title: "apply_patch",
        detail: joinNonEmpty([
          stringField(payload, "stdout") ? `stdout:\n${stringField(payload, "stdout")}` : "",
          stringField(payload, "stderr") ? `stderr:\n${stringField(payload, "stderr")}` : "",
          unknownField(payload, "changes") ? `changes:\n${stringifyDetail(unknownField(payload, "changes"))}` : "",
        ]),
        status: statusFromExit(undefined, typeof unknownField(payload, "success") === "boolean" ? Boolean(unknownField(payload, "success")) : undefined),
        attributes: {
          input: sanitizeCodexTraceValue({ changes: unknownField(payload, "changes") }),
          output: sanitizeCodexTraceValue({
            stdout: unknownField(payload, "stdout"),
            stderr: unknownField(payload, "stderr"),
            success: unknownField(payload, "success"),
          }),
        },
      },
    ];
  }

  if (eventType === "mcp_tool_call_end") {
    const invocation = unknownField(payload, "invocation");
    const invocationName = firstStringField(invocation, ["name", "tool", "method"]);
    const result = unknownField(payload, "result");
    return [
      {
        ...common,
        kind: "event",
        title: titleWithSummary("mcp", invocationName || stringField(payload, "plugin_id")),
        detail: stringifyDetail(result || invocation),
        status: mcpResultStatus(result),
        attributes: {
          input: sanitizeCodexTraceValue(invocation),
          output: sanitizeCodexTraceValue(result),
          ...mcpDurationAttribute(unknownField(payload, "duration")),
        },
      },
    ];
  }

  if (eventType === "web_search_end") {
    return [
      {
        ...common,
        kind: "event",
        title: titleWithSummary("web_search", stringField(payload, "query")),
        detail: stringifyDetail(unknownField(payload, "action")),
        status: "unknown",
        attributes: {
          input: sanitizeCodexTraceValue({
            query: unknownField(payload, "query"),
            action: unknownField(payload, "action"),
          }),
        },
      },
    ];
  }

  if (eventType === "error") {
    return [
      {
        ...common,
        kind: "event",
        title: "error",
        detail: joinNonEmpty([stringField(payload, "message"), stringifyDetail(unknownField(payload, "codex_error_info"))]),
        status: "failed",
      },
    ];
  }

  return [];
}

function applyStructuredCodexToolCalls(
  traceEvents: TraceEventDraft[],
  calls: readonly CodexStructuredToolCall[],
): TraceEventDraft[] {
  const callIds = new Set(calls.flatMap((call) => call.callId ? [call.callId] : []));
  const events = traceEvents.filter((event) => {
    const tool = isRecord(event.attributes?.tool) ? event.attributes.tool : null;
    if (
      !tool
      || tool.executionEvidence !== "static-only"
      || typeof tool.parentCallId !== "string"
      || !event.callId
      || callIds.has(event.callId)
    ) return true;
    return !calls.some((call) =>
      call.parentCallId === tool.parentCallId
      && call.canonicalName === tool.canonicalName
      && call.executionEvidence !== "static-only",
    );
  });
  const indexesByCallId = new Map<string, number>();
  events.forEach((event, index) => {
    if (event.callId && !indexesByCallId.has(event.callId)) indexesByCallId.set(event.callId, index);
  });

  for (const call of calls) {
    const directIndex = call.callId ? indexesByCallId.get(call.callId) : undefined;
    const parentIndex = call.parentCallId ? indexesByCallId.get(call.parentCallId) : undefined;
    if (directIndex === undefined && parentIndex === undefined) continue;
    const anchor = events[directIndex ?? parentIndex!];
    const existing = directIndex === undefined ? null : events[directIndex];
    const structuredInput = sanitizeCodexTraceValue(call.input);
    const input = existing?.attributes && "input" in existing.attributes
      ? existing.attributes.input
      : structuredInput;
    const existingSummary = existing?.title.includes(" · ")
      ? existing.title.split(" · ").slice(1).join(" · ")
      : "";
    const summary = existingSummary
      || (existing ? "" : firstStringField(call.input, ["command", "cmd", "query", "path", "file_path", "url"]));
    const status = call.status === "unknown"
      ? existing?.status ?? "unknown"
      : call.status === "declined" ? "aborted" : call.status;
    const timestamp = existing?.timestamp
      ?? (call.timestamp > 0 ? new Date(call.timestamp).toISOString() : anchor.timestamp);
    const existingToolAttributes = isRecord(existing?.attributes?.tool) ? existing.attributes.tool : {};
    const parsedFromCodeMode = call.evidence.some((item) => item.evidence === "code-mode-ast");
    const attributes = {
      ...(existing?.attributes ?? {}),
      input,
      ...(call.durationMs === null ? {} : { durationMs: call.durationMs }),
      tool: {
        ...existingToolAttributes,
        canonicalName: call.canonicalName,
        executionEvidence: call.executionEvidence,
        parsedFromCodeMode,
        ...(call.parentCallId ? { parentCallId: call.parentCallId } : {}),
        ...(call.pluginId ? { pluginId: call.pluginId } : {}),
        ...(call.scriptPath ? { scriptPath: call.scriptPath } : {}),
      },
    };
    const normalized: TraceEventDraft = {
      kind: existing?.kind ?? (call.executionEvidence === "runtime-confirmed" ? "tool_result" : "tool_call"),
      source: "codex",
      title: titleWithSummary(call.canonicalName, summary),
      detail: existing?.detail ?? formatCodexToolDetail(structuredInput, null),
      timestamp,
      callId: call.callId,
      eventType: existing?.eventType ?? "codex.structured_tool",
      status,
      sourceTurnId: call.turnId ?? existing?.sourceTurnId ?? anchor.sourceTurnId ?? null,
      attributes,
    };
    if (directIndex === undefined) {
      if (!call.callId) continue;
      indexesByCallId.set(call.callId, events.length);
      events.push(normalized);
    } else {
      events[directIndex] = normalized;
    }
  }
  return events;
}

function extractCodexTraceEvents(rows: unknown[]): TraceEventDraft[] {
  const rollout = new CodexRolloutAccumulator();
  const toolCalls = new CodexToolCallCollector();
  const events: TraceEventDraft[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    toolCalls.consume(row);
    const result = rollout.consume(row);
    events.push(
      ...extractCodexResponseTrace(row, result.sourceTurnId),
      ...extractCodexEventTrace(row, result.sourceTurnId),
      ...result.traceEvents,
    );
  }
  return applyStructuredCodexToolCalls(dedupeCodexTraceEvents(events), toolCalls.finish());
}

function extractCodexMessages(rows: unknown[]): {
  messages: SessionMessage[];
  messageProvenance: Array<{ messageIndex: number; sourceRecordId: string | null }>;
  historyMode: CodexHistoryMode;
  activeTurnIds: string[];
  agentPath: string | null;
  pendingInterAgentCommunication: { triggerTurn: boolean } | null;
} {
  const adapter = getAdapter("codex");
  const rollout = new CodexRolloutAccumulator();
  const messages: SessionMessage[] = [];
  const messageProvenance: Array<{ messageIndex: number; sourceRecordId: string | null }> = [];
  const provenanceIndexes = new Map<string, number>();
  for (const row of rows) {
    const result = rollout.consume(row);
    const context = result.message;
    if (result.completedMessage) {
      const completed = result.completedMessage;
      const content = completed.role === "user"
        ? stripCodexInjectedNoise(completed.content)
        : completed.content;
      if (completed.role === "user" && !isMeaningfulUserMessage(content)) continue;
      const replacement = provenanceIndexes.get(completed.sourceRecordId)
        ?? provenanceIndexes.get(completed.replacesSourceRecordId) ?? -1;
      const nextMessage: SessionMessage = {
        role: completed.role,
        content,
        timestamp: completed.timestamp,
        index: replacement >= 0 ? replacement : messages.length,
        sourceTurnId: completed.sourceTurnId,
        phase: completed.phase,
        ...(replacement >= 0 && messages[replacement].attachments
          ? { attachments: messages[replacement].attachments }
          : {}),
      };
      if (replacement >= 0) {
        messages[replacement] = nextMessage;
        messageProvenance[replacement] = {
          messageIndex: replacement,
          sourceRecordId: completed.sourceRecordId,
        };
        provenanceIndexes.delete(completed.replacesSourceRecordId);
        provenanceIndexes.set(completed.sourceRecordId, replacement);
      } else {
        messages.push(nextMessage);
        messageProvenance.push({
          messageIndex: nextMessage.index,
          sourceRecordId: completed.sourceRecordId,
        });
        provenanceIndexes.set(completed.sourceRecordId, nextMessage.index);
      }
      continue;
    }
    const parsed = adapter.parseLine(row);
    if (!parsed || (parsed.role === "user" && !isMeaningfulUserMessage(parsed.content))) continue;
    if (rollout.historyMode === "paginated" && parsed.role === "user") continue;
    const completedRecordId = completedRecordIdFor(context?.sourceRecordId ?? null);
    const completedIndex = completedRecordId ? provenanceIndexes.get(completedRecordId) ?? -1 : -1;
    if (completedIndex >= 0) {
      // 权威的 item_completed 记录已经先行写入，这里只补齐 response_item 独有的附件，
      // 不再追加一条内容相同的消息。
      if (parsed.attachments && !messages[completedIndex].attachments) {
        messages[completedIndex] = { ...messages[completedIndex], attachments: parsed.attachments };
      }
      continue;
    }
    const index = messages.length;
    messages.push({
      ...parsed,
      index,
      sourceTurnId: context?.sourceTurnId ?? null,
      phase: parsed.role === "assistant" ? context?.phase ?? null : null,
    });
    const sourceRecordId = context?.sourceRecordId ?? null;
    messageProvenance.push({ messageIndex: index, sourceRecordId });
    if (sourceRecordId) provenanceIndexes.set(sourceRecordId, index);
  }
  return {
    messages,
    messageProvenance,
    historyMode: rollout.historyMode,
    activeTurnIds: rollout.getActiveTurnIds(),
    agentPath: rollout.agentPath,
    pendingInterAgentCommunication: rollout.getPendingInterAgentCommunication(),
  };
}

const CODEX_RESPONSE_RECORD_PREFIX = "response_item:";

/**
 * Codex 0.149 起，`event_msg/item_completed` 会先于同一条目的 `response_item` 落盘。
 * 两条流描述的是同一条消息，这里由 `response_item:<id>` 反推出对应的
 * `item_completed:<id>`，让后到的 `response_item` 能认出权威记录已经写入。
 */
function completedRecordIdFor(sourceRecordId: string | null): string | null {
  if (!sourceRecordId || !sourceRecordId.startsWith(CODEX_RESPONSE_RECORD_PREFIX)) return null;
  return `item_completed:${sourceRecordId.slice(CODEX_RESPONSE_RECORD_PREFIX.length)}`;
}

function extractTraceEvents(rows: unknown[], format: SessionFormat): SessionTraceEvent[] {
  if (format === "claude") return dedupeTraceEvents(extractClaudeTraceEvents(rows));
  if (format === "codex") return dedupeCodexTraceEvents(extractCodexTraceEvents(rows));
  return [];
}

function subtractTokenUsage(current: TokenUsage, previous: TokenUsage | null): TokenUsage {
  if (!previous) return current;
  return createTokenUsage(
    Math.max(0, current.inputTokens - previous.inputTokens),
    Math.max(0, current.outputTokens - previous.outputTokens),
    Math.max(0, current.cachedInputTokens - previous.cachedInputTokens),
    Math.max(0, current.reasoningOutputTokens - previous.reasoningOutputTokens),
    Math.max(0, (current.cacheCreationInputTokens ?? 0) - (previous.cacheCreationInputTokens ?? 0)),
  );
}

function cumulativeTokenDelta(current: TokenUsage, previousTotals: TokenUsage[]): TokenUsage {
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < previousTotals.length; index += 1) {
    const previous = previousTotals[index];
    if (previous.totalTokens > current.totalTokens) continue;
    const distance = current.totalTokens - previous.totalTokens;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  if (bestIndex < 0) {
    previousTotals.push(current);
    return current;
  }
  const delta = subtractTokenUsage(current, previousTotals[bestIndex]);
  previousTotals[bestIndex] = current;
  return delta;
}

// Codex reports OpenAI-style usage where `input_tokens` already includes cached
// tokens and `output_tokens` already includes reasoning tokens. Split them into
// the distinct buckets createTokenUsage expects (input excludes cached, output
// excludes reasoning) so the summed total matches Codex's own accounting.
function normalizeCodexUsage(usage: Record<string, unknown>): {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
} {
  const cached = numberField(usage, "cached_input_tokens") + numberField(usage, "cache_read_input_tokens");
  const reasoning = numberField(usage, "reasoning_output_tokens");
  return {
    input: Math.max(0, numberField(usage, "input_tokens") - cached),
    output: Math.max(0, numberField(usage, "output_tokens") - reasoning),
    cached,
    reasoning,
  };
}

interface CodexTokenRow {
  row: unknown;
  sourceTurnId: string | null;
}

function collectCodexTokenRows(rows: unknown[]): CodexTokenRow[] {
  const rollout = new CodexRolloutAccumulator();
  const startedTurnIds: string[] = [];
  const tokenRows: CodexTokenRow[] = [];

  for (const row of rows) {
    if (!isRecord(row)) continue;
    const payload = objectField(row, "payload");
    if (row.type === "event_msg" && payload?.type === "thread_rolled_back") {
      const numTurns = payload.num_turns;
      if (Number.isSafeInteger(numTurns) && (numTurns as number) > 0 && (numTurns as number) <= startedTurnIds.length) {
        rollout.discardActiveTurnIds(startedTurnIds.splice(startedTurnIds.length - (numTurns as number), numTurns as number));
      }
      continue;
    }

    const rolloutRecord = rollout.consume(row);
    if (row.type === "event_msg" && payload?.type === "task_started" && rolloutRecord.sourceTurnId) {
      startedTurnIds.push(rolloutRecord.sourceTurnId);
    }
    if (row.type === "turn_context" || (row.type === "event_msg" && stringField(payload, "type") === "token_count")) {
      tokenRows.push({ row, sourceTurnId: rolloutRecord.sourceTurnId });
    }
  }

  return tokenRows;
}

function extractCodexTokenEvents(rows: readonly CodexTokenRow[], initialModel = ""): TokenUsageEvent[] {
  const entries = new Map<string, TokenUsageEvent>();
  const cumulativeEntries = new Map<string, TokenUsageEvent>();
  const previousTotals: TokenUsage[] = [];
  let currentModel = initialModel.trim();
  // Codex carries a running cumulative `total_token_usage` on every token_count
  // event. Convert those cumulative totals into per-event deltas so period stats
  // only count the tokens added inside that period while the full-session sum
  // still matches cumulative accounting. Some Codex logs interleave multiple
  // cumulative sequences in one session file, so match each total to the closest
  // prior sequence rather than assuming one monotonic counter. Fall back to
  // summing last_token_usage only when no cumulative total is present.

  for (const tokenRow of rows) {
    const { row, sourceTurnId } = tokenRow;
    if (!isRecord(row)) continue;
    const payload = objectField(row, "payload");
    if (row.type === "turn_context") {
      currentModel = stringField(payload, "model").trim() || currentModel;
      continue;
    }
    if (row.type !== "event_msg" || stringField(payload, "type") !== "token_count") continue;
    const info = objectField(payload, "info");
    const model = (stringField(info, "model").trim() || currentModel).trim();
    const timestamp = parseTimestampMs(row.timestamp);

    const totalUsage = objectField(info, "total_token_usage");
    if (totalUsage) {
      const t = normalizeCodexUsage(totalUsage);
      const current = createTokenUsage(t.input, t.output, t.cached, t.reasoning);
      const delta = cumulativeTokenDelta(current, previousTotals);
      if (delta.totalTokens > 0) {
        const key = [
          "codex-total",
          model,
          timestamp,
          current.inputTokens,
          current.outputTokens,
          current.cachedInputTokens,
          current.reasoningOutputTokens,
        ].join(":");
        putTokenEvent(
          cumulativeEntries,
          {
            ...delta,
            timestamp,
            dedupeKey: key,
            ...(model ? { model } : {}),
            ...(sourceTurnId ? { sourceTurnId } : {}),
          },
        );
      }
    }

    const lastUsage = objectField(info, "last_token_usage");
    if (lastUsage) {
      const l = normalizeCodexUsage(lastUsage);
      const totalInput = numberField(totalUsage, "input_tokens");
      const totalOutput = numberField(totalUsage, "output_tokens");
      const key = ["codex", model, l.input, l.output, l.cached, l.reasoning, totalInput, totalOutput].join(":");
      putTokenEvent(entries, {
        ...tokenEvent(timestamp, key, l.input, l.output, l.cached, l.reasoning),
        ...(model ? { model } : {}),
        ...(sourceTurnId ? { sourceTurnId } : {}),
      });
    }
  }

  return cumulativeEntries.size > 0 ? [...cumulativeEntries.values()] : [...entries.values()];
}

function extractCodeBuddyTokenEvents(rows: unknown[]): TokenUsageEvent[] {
  const entries = new Map<string, TokenUsageEvent>();

  rows.forEach((row, index) => {
    if (!isRecord(row)) return;
    // CodeBuddy attaches per-request usage to the record that carried the API
    // call. Assistant text turns keep it on the message; tool turns keep it on
    // each `function_call` record, and a single assistant turn can fan out into
    // several parallel tool calls that were each a separately billed request.
    // Scan both so the summed total reflects real consumption, and key each
    // function_call by its unique `callId` so parallel requests are not
    // collapsed into one.
    const isAssistantMessage = row.type === "message" && row.role === "assistant";
    const isFunctionCall = row.type === "function_call";
    if (!isAssistantMessage && !isFunctionCall) return;

    const providerData = objectField(row, "providerData");
    if (!providerData) return;

    const usage = readCodeBuddyUsage(providerData);
    if (!usage) return;

    const entry = createTokenUsage(usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningOutputTokens);
    const key = isFunctionCall
      ? stringField(row, "callId") || stringField(row, "id") || `${index}:${usage.inputTokens}:${usage.outputTokens}`
      : stringField(providerData, "messageId") || stringField(row, "id") || `${index}:${usage.inputTokens}:${usage.outputTokens}`;
    const model = (
      firstStringField(providerData, ["model", "modelId", "modelName"])
      || stringField(row, "model")
    ).trim();
    putTokenEvent(entries, {
      ...entry,
      timestamp: parseTimestampMs(row.timestamp),
      dedupeKey: key.startsWith("codebuddy:") ? key : `codebuddy:${key}`,
      ...(model ? { model } : {}),
    });
  });

  return [...entries.values()];
}

// CodeBuddy reports OpenAI-style usage: the input/prompt total already includes
// cached tokens, and the output/completion total already includes reasoning
// tokens. Split them into the distinct buckets createTokenUsage expects (input
// excludes cached, output excludes reasoning) so the summed total matches
// CodeBuddy's own total. Prefer the camelCase `usage` object, falling back to
// the raw OpenAI `rawUsage` object.
function readCodeBuddyUsage(providerData: Record<string, unknown>): TokenUsage | null {
  let totalInput = 0;
  let totalOutput = 0;
  let cached = 0;
  let reasoning = 0;

  const usage = objectField(providerData, "usage");
  if (usage) {
    totalInput = numberField(usage, "inputTokens");
    totalOutput = numberField(usage, "outputTokens");
    cached = firstDetailNumber(usage.inputTokensDetails, "cached_tokens");
    reasoning = firstDetailNumber(usage.outputTokensDetails, "reasoning_tokens");
  }

  const rawUsage = objectField(providerData, "rawUsage");
  if (!totalInput && !totalOutput && rawUsage) {
    totalInput = numberField(rawUsage, "prompt_tokens");
    totalOutput = numberField(rawUsage, "completion_tokens");
    cached = numberField(objectField(rawUsage, "prompt_tokens_details"), "cached_tokens");
    reasoning = numberField(objectField(rawUsage, "completion_tokens_details"), "reasoning_tokens");
  }

  if (!totalInput && !totalOutput) return null;

  return createTokenUsage(Math.max(0, totalInput - cached), Math.max(0, totalOutput - reasoning), cached, reasoning);
}

// CodeBuddy stores token detail breakdowns as single-element arrays, e.g.
// `inputTokensDetails: [{ cached_tokens: 19567 }]`. Accept either an array
// (read the first entry) or a plain object.
function firstDetailNumber(value: unknown, key: string): number {
  if (Array.isArray(value)) return numberField(value[0], key);
  return numberField(value, key);
}

// CodeBuddy rows do not currently embed gitBranch, so derive it from the
// session working directory when that directory belongs to a Git repository.
function readGitBranchFromCwd(cwd: string): string | null {
  if (!cwd.trim()) return null;

  let current = path.resolve(cwd);
  for (let depth = 0; depth < 64; depth += 1) {
    const branch = readGitBranchAt(path.join(current, ".git"));
    if (branch) return branch;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function readGitBranchAt(gitPath: string): string | null {
  try {
    if (!fs.existsSync(gitPath)) return null;

    let gitDir = gitPath;
    const gitStat = fs.statSync(gitPath);
    if (gitStat.isFile()) {
      const content = fs.readFileSync(gitPath, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/iu.exec(content);
      if (!match?.[1]) return null;
      const gitDirRef = match[1].trim();
      gitDir = path.isAbsolute(gitDirRef)
        ? gitDirRef
        : path.resolve(path.dirname(gitPath), gitDirRef);
    } else if (!gitStat.isDirectory()) {
      return null;
    }

    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/u.exec(head);
    if (refMatch?.[1]) return refMatch[1].trim() || null;
    if (/^[0-9a-f]{40,64}$/iu.test(head)) return "HEAD";
    return null;
  } catch {
    return null;
  }
}

function firstCodeBuddySessionMeta(rows: unknown[], fallbackRawId: string): { rawId: string; projectPath: string; timestamp: number } {
  let rawId = fallbackRawId;
  let projectPath = "";
  let timestamp = 0;

  for (const row of rows) {
    if (!isRecord(row)) continue;
    const sessionId = stringField(row, "sessionId");
    const cwd = stringField(row, "cwd");
    const ts = parseTimestampMs(row.timestamp);
    if (sessionId && rawId === fallbackRawId) rawId = sessionId;
    if (cwd && !projectPath) projectPath = cwd;
    if (ts && !timestamp) timestamp = ts;
    if (rawId !== fallbackRawId && projectPath && timestamp) break;
  }

  return { rawId, projectPath, timestamp };
}

export function loadCodexSessionRows(
  filePath: string,
  rows: unknown[],
  options: {
    title?: string;
    updatedAt?: string;
    sourceOverride?: SessionSource;
    stat?: VirtualSessionFileStat;
    sessionMeta?: NonNullable<ReturnType<typeof parseCodexSessionMetaLine>>;
    includeTraceEvents?: boolean;
  } = {},
): LoadedSession | null {
  if (rows.length === 0) return null;

  const meta = options.sessionMeta ?? findCodexSessionMeta(rows);
  if (!meta || meta.isGuardianReview) return null;

  const visibleRows = codexVisibleConversationRows(rows);
  const extracted = extractCodexMessages(visibleRows);
  const tokenEvents = extractCodexTokenEvents(collectCodexTokenRows(rows));
  const traceEvents = options.includeTraceEvents === false ? [] : extractTraceEvents(visibleRows, "codex");
  return createLoadedCodexSession(filePath, meta, extracted.messages, tokenEvents, traceEvents, options, {
    historyMode: meta.historyMode ?? extracted.historyMode,
    messageProvenance: extracted.messageProvenance,
    activeTurnIds: extracted.activeTurnIds,
    ...(extracted.agentPath === undefined || extracted.agentPath === "/root" ? {} : { agentPath: extracted.agentPath }),
    ...(extracted.pendingInterAgentCommunication
      ? { pendingInterAgentCommunication: extracted.pendingInterAgentCommunication }
      : {}),
  });
}

export function loadCodexSessionFile(filePath: string, title?: string, updatedAt?: string): LoadedSession | null {
  const scanned = scanCodexSessionFile(filePath);
  if (!scanned || scanned.meta.isGuardianReview) return null;
  return createLoadedCodexSession(filePath, scanned.meta, scanned.messages, scanned.tokenEvents, scanned.traceEvents, {
    title,
    updatedAt,
    stat: { ...safeStat(filePath), size: scanned.committedOffset },
  }, scanned.codexIncrementalState);
}

export function loadCodexSessions(codexDir = path.join(os.homedir(), ".codex"), sourceOverride?: SessionSource): LoadedSession[] {
  return [...loadCodexSessionsIterator(codexDir, sourceOverride)];
}

interface StreamedCodexTurn {
  messages: SessionMessage[];
  traceEvents: TraceEventDraft[];
  hasUserMessage: boolean;
  sourceTurnIds: Set<string>;
}

function isCodexInlineImageOutput(line: Buffer): boolean {
  return (
    (
      line.indexOf(CODEX_FUNCTION_OUTPUT_MARKER) >= 0
      || line.indexOf(CODEX_CUSTOM_TOOL_OUTPUT_MARKER) >= 0
    )
    && line.indexOf(CODEX_INLINE_IMAGE_MARKER) >= 0
  );
}

function shouldParseCodexJsonlLine(line: Buffer): boolean {
  return !(line.length > 512 * 1024 && isCodexInlineImageOutput(line));
}

function createLoadedCodexSession(
  filePath: string,
  meta: CodexSessionMeta,
  messages: SessionMessage[],
  tokenEvents: TokenUsageEvent[],
  traceEvents: SessionTraceEvent[],
  options: {
    title?: string;
    updatedAt?: string;
    sourceOverride?: SessionSource;
    stat?: VirtualSessionFileStat;
  },
  codexIncrementalState?: LoadedSession["codexIncrementalState"],
): LoadedSession {
  const tokenUsage = tokenUsageFromEvents(tokenEvents);
  const question = firstQuestion(messages);
  const source = codexSessionSource(meta, options.sourceOverride);
  const session = createIndexedSession({
    keyPrefix: source === "tcodex-cli" ? "tcodex" : "codex",
    rawId: meta.id,
    source,
    projectPath: meta.projectPath,
    filePath,
    originalTitle: cleanTitle(options.title || meta.title || question) || "Untitled Session",
    firstQuestion: question ? cleanTitle(question) : "",
    timestamp: options.updatedAt ? new Date(options.updatedAt).getTime() : meta.ts,
    gitBranch: meta.gitBranch,
    tokenUsage,
    isSubagent: meta.isSubagent,
    parentSessionId: meta.parentSessionId,
    ...(meta.forkedFromId ? {
      forkedFromId: meta.forkedFromId,
      forkedFromOrdinalExclusive: meta.forkedFromOrdinalExclusive ?? null,
    } : {}),
    stat: options.stat,
  });
  return {
    session,
    messages,
    tokenEvents,
    traceEvents,
    codexIncrementalState: codexIncrementalState ?? {
      historyMode: meta.historyMode ?? "legacy",
      messageProvenance: messages.map((message) => ({ messageIndex: message.index, sourceRecordId: null })),
      activeTurnIds: [],
    },
  };
}

interface ScannedCodexSession {
  meta: CodexSessionMeta;
  messages: SessionMessage[];
  tokenEvents: TokenUsageEvent[];
  traceEvents: SessionTraceEvent[];
  codexIncrementalState: NonNullable<LoadedSession["codexIncrementalState"]>;
  committedOffset: number;
}

function createCodexScanAccumulator(base?: { offset: number; loaded: LoadedSession }): {
  onRecord(row: unknown): void;
  finish(committedOffset: number): ScannedCodexSession | null;
  hasInvalidRollback(): boolean;
} {
  const adapter = getAdapter("codex");
  const allMessages: SessionMessage[] = [...(base?.loaded.messages ?? [])];
  const allTraceEvents: TraceEventDraft[] = [...(base?.loaded.traceEvents ?? [])];
  const rollout = new CodexRolloutAccumulator(base ? {
    historyMode: base.loaded.codexIncrementalState?.historyMode ?? "legacy",
    activeTurnIds: base.loaded.codexIncrementalState?.activeTurnIds ?? [],
    agentPath: base.loaded.codexIncrementalState?.agentPath
      ?? (base.loaded.session.isSubagent ? null : "/root"),
    pendingInterAgentCommunication: base.loaded.codexIncrementalState?.pendingInterAgentCommunication,
    sourceTurnIds: [
      ...allMessages.map((message) => message.sourceTurnId),
      ...allTraceEvents.map((event) => event.sourceTurnId),
      ...(base.loaded.tokenEvents ?? []).map((event) => event.sourceTurnId),
    ],
  } : undefined);
  const toolCalls = new CodexToolCallCollector(base?.loaded.codexIncrementalState?.toolCallState);
  const messageProvenance = new Map<SessionMessage, string | null>();
  const provenanceMessages = new Map<string, SessionMessage>();
  const sourceRecordIdByMessageIndex = new Map(
    base?.loaded.codexIncrementalState?.messageProvenance.map((entry) => [entry.messageIndex, entry.sourceRecordId]) ?? [],
  );
  for (const message of allMessages) {
    const sourceRecordId = sourceRecordIdByMessageIndex.get(message.index) ?? null;
    messageProvenance.set(message, sourceRecordId);
    if (sourceRecordId) provenanceMessages.set(sourceRecordId, message);
  }
  const preamble: StreamedCodexTurn = {
    messages: [...allMessages],
    traceEvents: [...allTraceEvents],
    hasUserMessage: false,
    sourceTurnIds: new Set(),
  };
  const turns: StreamedCodexTurn[] = [];
  const tokenRows: CodexTokenRow[] = [];
  let currentTurn: StreamedCodexTurn | null = null;
  let meta: CodexSessionMeta | null = base ? {
    id: base.loaded.session.rawId,
    projectPath: base.loaded.session.projectPath,
    ts: base.loaded.session.timestamp,
    title: base.loaded.session.originalTitle,
    gitBranch: base.loaded.session.gitBranch ?? undefined,
    originator: base.loaded.session.source === "codex-app" ? "Codex Desktop" : undefined,
    isSubagent: base.loaded.session.isSubagent ?? false,
    parentSessionId: base.loaded.session.parentSessionId ?? null,
    forkedFromId: base.loaded.session.forkedFromId,
    forkedFromOrdinalExclusive: base.loaded.session.forkedFromOrdinalExclusive,
    agentPath: base.loaded.codexIncrementalState?.agentPath
      ?? (base.loaded.session.isSubagent ? null : "/root"),
    historyMode: base.loaded.codexIncrementalState?.historyMode ?? "legacy",
  } : null;
  let invalidRollback = false;

  return {
    onRecord: (row) => {
      const parsedMeta = parseCodexSessionMetaLine(row);
      if (parsedMeta) {
        const sameThread = meta?.id === parsedMeta.id;
        if (meta) mergeCodexForkMeta(meta, parsedMeta);
        meta = meta ? {
          ...meta,
          projectPath: usableCodexProjectPath(meta.projectPath) ? meta.projectPath : parsedMeta.projectPath || meta.projectPath,
          ts: meta.ts || parsedMeta.ts,
          title: meta.title || parsedMeta.title,
          gitBranch: meta.gitBranch || parsedMeta.gitBranch,
          originator: meta.originator || parsedMeta.originator,
          isSubagent: meta.isSubagent || (sameThread && parsedMeta.isSubagent),
          ...(meta.isGuardianReview || (sameThread && parsedMeta.isGuardianReview) ? { isGuardianReview: true } : {}),
          parentSessionId: meta.parentSessionId || (sameThread ? parsedMeta.parentSessionId : null),
          agentPath: meta.agentPath || (sameThread ? parsedMeta.agentPath : null),
          historyMode: meta.historyMode === "paginated" || parsedMeta.historyMode === "paginated" ? "paginated" : "legacy",
        } : parsedMeta;
      }
      const turnContextProjectPath = codexTurnContextProjectPath(row);
      if (meta && !usableCodexProjectPath(meta.projectPath) && turnContextProjectPath) {
        meta = { ...meta, projectPath: turnContextProjectPath };
      }
      if (isRecord(row)) {
        const payload = objectField(row, "payload");
        if (row.type === "event_msg" && payload?.type === "thread_rolled_back") {
          const numTurns = payload.num_turns;
          if (!Number.isSafeInteger(numTurns) || (numTurns as number) <= 0 || (numTurns as number) > turns.length) invalidRollback = true;
          else {
            const removedTurns = turns.splice(turns.length - (numTurns as number), numTurns as number);
            rollout.discardActiveTurnIds(removedTurns.flatMap((turn) => [...turn.sourceTurnIds]));
            toolCalls.discardCallIds(new Set(removedTurns.flatMap((turn) =>
              turn.traceEvents.flatMap((event) => event.callId ? [event.callId] : []),
            )));
            currentTurn = turns.at(-1) ?? null;
          }
          return;
        }
      }
      toolCalls.consume(row);
      const rolloutRecord = rollout.consume(row);
      if (
        isRecord(row)
        && (
          row.type === "turn_context"
          || (row.type === "event_msg" && stringField(objectField(row, "payload"), "type") === "token_count")
        )
      ) {
        tokenRows.push({ row, sourceTurnId: rolloutRecord.sourceTurnId });
      }
      const parsedMessage = adapter.parseLine(row);
      let message = parsedMessage
        && !(rollout.historyMode === "paginated" && parsedMessage.role === "user")
        && (parsedMessage.role !== "user" || isMeaningfulUserMessage(parsedMessage.content))
        ? {
            ...parsedMessage,
            index: 0,
            sourceTurnId: rolloutRecord.message?.sourceTurnId ?? null,
            phase: parsedMessage.role === "assistant" ? rolloutRecord.message?.phase ?? null : null,
          }
        : null;
      if (rolloutRecord.completedMessage) {
        const completed = rolloutRecord.completedMessage;
        const content = completed.role === "user"
          ? stripCodexInjectedNoise(completed.content)
          : completed.content;
        const existing = provenanceMessages.get(completed.sourceRecordId)
          ?? provenanceMessages.get(completed.replacesSourceRecordId);
        if (completed.role === "user" && !isMeaningfulUserMessage(content)) {
          if (existing) {
            const messageIndex = allMessages.indexOf(existing);
            if (messageIndex >= 0) allMessages.splice(messageIndex, 1);
            // The visible output is assembled from preamble + turns, so the
            // message must also be removed from the container that owns it or
            // it survives the deletion.
            for (const container of [preamble, ...turns]) {
              const containerIndex = container.messages.indexOf(existing);
              if (containerIndex < 0) continue;
              container.messages.splice(containerIndex, 1);
              break;
            }
            messageProvenance.delete(existing);
            provenanceMessages.delete(completed.sourceRecordId);
            provenanceMessages.delete(completed.replacesSourceRecordId);
          }
          message = null;
        } else if (existing) {
          Object.assign(existing, {
            role: completed.role,
            content,
            timestamp: completed.timestamp,
            sourceTurnId: completed.sourceTurnId,
            phase: completed.phase,
          });
          messageProvenance.set(existing, completed.sourceRecordId);
          provenanceMessages.delete(completed.replacesSourceRecordId);
          provenanceMessages.set(completed.sourceRecordId, existing);
          message = null;
        } else {
          message = {
            role: completed.role,
            content,
            timestamp: completed.timestamp,
            index: 0,
            sourceTurnId: completed.sourceTurnId,
            phase: completed.phase,
          };
        }
      }
      if (message && !rolloutRecord.completedMessage) {
        const completedRecordId = completedRecordIdFor(rolloutRecord.message?.sourceRecordId ?? null);
        const existingCompleted = completedRecordId ? provenanceMessages.get(completedRecordId) : undefined;
        if (existingCompleted) {
          // 同上：item_completed 先到并已成为权威记录，response_item 只补附件。
          if (message.attachments && !existingCompleted.attachments) {
            existingCompleted.attachments = message.attachments;
          }
          message = null;
        }
      }
      const traces = isRecord(row)
        ? [
            ...extractCodexResponseTrace(row, rolloutRecord.sourceTurnId),
            ...extractCodexEventTrace(row, rolloutRecord.sourceTurnId),
            ...rolloutRecord.traceEvents,
          ]
        : [];
      if (message) {
        allMessages.push(message);
        messageProvenance.set(
          message,
          rolloutRecord.completedMessage?.sourceRecordId
            ?? rolloutRecord.message?.sourceRecordId
            ?? null,
        );
        const sourceRecordId = messageProvenance.get(message);
        if (sourceRecordId) provenanceMessages.set(sourceRecordId, message);
      }
      allTraceEvents.push(...traces);

      const payload = isRecord(row) ? objectField(row, "payload") : null;
      const startsTurn = isRecord(row) && row.type === "event_msg" && payload?.type === "task_started";
      let target: StreamedCodexTurn;
      if (startsTurn) {
        currentTurn = {
          messages: [],
          traceEvents: [],
          hasUserMessage: false,
          sourceTurnIds: new Set(),
        };
        turns.push(currentTurn);
        target = currentTurn;
      } else if (message?.role === "user") {
        if (!currentTurn || currentTurn.hasUserMessage) {
          currentTurn = {
            messages: [],
            traceEvents: [],
            hasUserMessage: false,
            sourceTurnIds: new Set(),
          };
          turns.push(currentTurn);
        }
        currentTurn.hasUserMessage = true;
        target = currentTurn;
      } else {
        target = currentTurn ?? preamble;
      }
      if (message) target.messages.push(message);
      target.traceEvents.push(...traces);
      if (rolloutRecord.sourceTurnId) target.sourceTurnIds.add(rolloutRecord.sourceTurnId);
    },
    finish: (committedOffset) => {
      if (!meta) return null;
      const visibleMessages = invalidRollback ? allMessages : [...preamble.messages, ...turns.flatMap((turn) => turn.messages)];
      const visibleTraces = invalidRollback ? allTraceEvents : [...preamble.traceEvents, ...turns.flatMap((turn) => turn.traceEvents)];
      const structuredTraces = dedupeCodexTraceEvents(applyStructuredCodexToolCalls(
        dedupeCodexTraceEvents(visibleTraces),
        toolCalls.finish(),
      ));
      const pendingInterAgentCommunication = rollout.getPendingInterAgentCommunication();
      const tokenEvents = new Map<string, TokenUsageEvent>();
      let initialModel = "";
      for (const event of base?.loaded.tokenEvents ?? []) {
        putTokenEvent(tokenEvents, event);
        if (event.model) initialModel = event.model;
      }
      const newTokenRows = base
        ? tokenRows.map((tokenRow) => ({ ...tokenRow, row: stripCodexCumulativeUsage(tokenRow.row) }))
        : tokenRows;
      for (const event of extractCodexTokenEvents(newTokenRows, initialModel)) {
        putTokenEvent(tokenEvents, event);
      }
      return {
        meta,
        messages: visibleMessages.map((message, index) => ({ ...message, index })),
        tokenEvents: [...tokenEvents.values()],
        traceEvents: structuredTraces,
        codexIncrementalState: {
          historyMode: rollout.historyMode,
          messageProvenance: visibleMessages.map((message, messageIndex) => ({
            messageIndex,
            sourceRecordId: messageProvenance.get(message) ?? null,
          })),
          activeTurnIds: rollout.getActiveTurnIds(),
          toolCallState: toolCalls.state,
          ...(rollout.agentPath === undefined || rollout.agentPath === "/root" ? {} : { agentPath: rollout.agentPath }),
          ...(pendingInterAgentCommunication
            ? { pendingInterAgentCommunication }
            : {}),
        },
        committedOffset,
      };
    },
    hasInvalidRollback: () => invalidRollback,
  };
}

function isCodexRolloutPath(filePath: string): boolean {
  return filePath.endsWith(".jsonl") || filePath.endsWith(".jsonl.zst");
}

function scanCodexSessionFile(filePath: string, base?: { offset: number; loaded: LoadedSession }): ScannedCodexSession | null {
  if (filePath.endsWith(".jsonl.zst")) {
    const accumulator = createCodexScanAccumulator();
    try {
      const result = scanCompleteZstdJsonl(filePath, {
        shouldSkipLinePrefix: isCodexInlineImageOutput,
        shouldParseLine: shouldParseCodexJsonlLine,
        onRecord: accumulator.onRecord,
      });
      return accumulator.finish(result.committedOffset);
    } catch {
      return null;
    }
  }
  if (base && safeStat(filePath).size < base.offset) return scanCodexSessionFile(filePath);
  const accumulator = createCodexScanAccumulator(base);
  try {
    const result = scanCompleteJsonl(filePath, {
      startOffset: base?.offset,
      shouldSkipLinePrefix: isCodexInlineImageOutput,
      shouldParseLine: shouldParseCodexJsonlLine,
      onRecord: accumulator.onRecord,
    });
    if (base && accumulator.hasInvalidRollback()) return scanCodexSessionFile(filePath);
    return accumulator.finish(result.committedOffset);
  } catch {
    return null;
  }
}

async function scanCodexSessionFileAsync(filePath: string, base?: { offset: number; loaded: LoadedSession }): Promise<ScannedCodexSession | null> {
  if (filePath.endsWith(".jsonl.zst")) {
    const accumulator = createCodexScanAccumulator();
    try {
      const result = await scanCompleteZstdJsonlAsync(filePath, {
        shouldSkipLinePrefix: isCodexInlineImageOutput,
        shouldParseLine: shouldParseCodexJsonlLine,
        onRecord: accumulator.onRecord,
      });
      return accumulator.finish(result.committedOffset);
    } catch {
      return null;
    }
  }
  if (base && safeStat(filePath).size < base.offset) return scanCodexSessionFileAsync(filePath);
  const accumulator = createCodexScanAccumulator(base);
  try {
    const result = await scanCompleteJsonlAsync(filePath, {
      startOffset: base?.offset,
      shouldSkipLinePrefix: isCodexInlineImageOutput,
      shouldParseLine: shouldParseCodexJsonlLine,
      onRecord: accumulator.onRecord,
    });
    if (base && accumulator.hasInvalidRollback()) return scanCodexSessionFileAsync(filePath);
    return accumulator.finish(result.committedOffset);
  } catch {
    return null;
  }
}

function stripCodexCumulativeUsage(row: unknown): unknown {
  if (!isRecord(row)) return row;
  const payload = objectField(row, "payload");
  const info = objectField(payload, "info");
  if (!payload || !info || !("total_token_usage" in info)) return row;
  const { total_token_usage: _total, ...nextInfo } = info;
  return { ...row, payload: { ...payload, info: nextInfo } };
}

interface CodexRolloutCandidate {
  filePath: string;
  stat: VirtualSessionFileStat;
  metaHint: CodexSessionMeta | null;
  segmentTime: number;
}

class CodexRolloutCandidates {
  private readonly byId = new Map<string, CodexRolloutCandidate[]>();
  private readonly withoutHint: CodexRolloutCandidate[] = [];

  add(filePath: string, excludedIds: ReadonlySet<string>): void {
    const metaHint = readCodexSessionMetaHint(filePath);
    if (metaHint && (metaHint.isGuardianReview || excludedIds.has(metaHint.id))) return;
    const stat = safeStat(filePath);
    const segment = /^rollout-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-/u.exec(path.basename(filePath));
    const segmentTime = segment ? Date.parse(`${segment[1]}T${segment[2]}:${segment[3]}:${segment[4]}Z`) : NaN;
    const candidate = { filePath, stat, metaHint, segmentTime: Number.isFinite(segmentTime) ? segmentTime : stat.mtimeMs };
    if (!metaHint) {
      this.withoutHint.push(candidate);
      return;
    }
    const group = this.byId.get(metaHint.id);
    if (group) group.push(candidate);
    else this.byId.set(metaHint.id, [candidate]);
  }

  *[Symbol.iterator](): Generator<CodexRolloutCandidate> {
    for (const group of this.byId.values()) {
      // For native filenames the segment timestamp wins over filesystem mtime:
      // copying or touching the interrupted segment must not make it authoritative.
      if (group.length > 1) group.sort((a, b) => b.segmentTime - a.segmentTime
        || b.stat.mtimeMs - a.stat.mtimeMs || b.stat.size - a.stat.size || b.filePath.localeCompare(a.filePath));
      yield* group;
    }
    yield* this.withoutHint;
  }
}

export function* loadCodexSessionsIterator(
  codexDir = path.join(os.homedir(), ".codex"),
  sourceOverride?: SessionSource,
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const databaseIds = new Set<string>();
  const includeArchived = Boolean(options.codexIncludeArchived);
  for (const history of readCodexSqliteHistory(
    codexDir,
    undefined,
    (history) => shouldSkipCodexSqliteHistory(history, options, sourceOverride),
    { includeArchived },
  )) {
    if (history.archived || history.skipped) {
      databaseIds.add(history.rawId);
      continue;
    }
    const isPlainJsonl = history.rolloutPath.endsWith(".jsonl");
    const scanned = isCodexRolloutPath(history.rolloutPath) && fs.existsSync(history.rolloutPath)
      ? scanCodexSessionFile(history.rolloutPath) : null;
    let loaded = mergeCodexSqliteHistory(history, scanned, sourceOverride);
    if (loaded && scanned && isPlainJsonl && history.projectionOffset !== null && history.projectionOffset < scanned.committedOffset) {
      const current = scanCodexSessionFile(history.rolloutPath, { offset: history.projectionOffset, loaded });
      if (current) loaded = adoptCodexSqliteTail(loaded, current);
    }
    if (!loaded) continue;
    databaseIds.add(history.rawId);
    yield loaded;
  }
  const sessionsDir = path.join(codexDir, "sessions");
  const archivedDir = path.join(codexDir, "archived_sessions");
  if (!fs.existsSync(sessionsDir) && !(includeArchived && fs.existsSync(archivedDir))) return;

  const titleMap = new Map<string, { title: string; updatedAt: string }>();
  const indexPath = path.join(codexDir, "session_index.jsonl");
  const indexStat = fs.existsSync(indexPath) ? safeStat(indexPath) : { mtimeMs: 0, size: 0 };
  if (fs.existsSync(indexPath)) {
    for (const row of readJsonl(indexPath) as Array<{ id?: string; thread_name?: string; updated_at?: string }>) {
      if (row.id && row.thread_name) titleMap.set(row.id, { title: row.thread_name, updatedAt: row.updated_at || "" });
    }
  }

  const candidates = new CodexRolloutCandidates();
  if (fs.existsSync(sessionsDir)) {
    for (const filePath of walkJsonlFiles(sessionsDir)) candidates.add(filePath, databaseIds);
  }
  if (includeArchived && fs.existsSync(archivedDir)) {
    for (const filePath of walkCodexArchiveFiles(archivedDir)) candidates.add(filePath, databaseIds);
  }
  for (const { filePath, stat, metaHint } of candidates) {
    if (metaHint && databaseIds.has(metaHint.id)) continue;
    if (shouldSkipFile(
      options,
      filePath,
      stat,
      indexStat.mtimeMs,
      codexSessionSource(metaHint, sourceOverride),
    )) {
      if (metaHint) databaseIds.add(metaHint.id);
      continue;
    }
    const incrementalBase = options.incrementalCodexSessions?.get(filePath);
    const scanned = scanCodexSessionFile(
      filePath,
      incrementalBase?.loaded.session.filePath === filePath
        && (!metaHint || incrementalBase.loaded.session.rawId === metaHint.id)
        && stat.size > incrementalBase.offset ? incrementalBase : undefined,
    );
    if (!scanned || scanned.meta.isGuardianReview || databaseIds.has(scanned.meta.id)) continue;
    databaseIds.add(scanned.meta.id);
    const indexedTitle = titleMap.get(scanned.meta.id);
    const loaded = createLoadedCodexSession(filePath, scanned.meta, scanned.messages, scanned.tokenEvents, scanned.traceEvents, {
      title: indexedTitle?.title,
      updatedAt: indexedTitle?.updatedAt,
      sourceOverride,
      stat: { ...stat, size: scanned.committedOffset },
    }, scanned.codexIncrementalState);
    yield loaded;
  }
}

function* walkCodexArchiveFiles(dir: string): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkCodexArchiveFiles(filePath);
    else if (isCodexRolloutPath(entry.name)) yield filePath;
  }
}

async function* walkCodexArchiveFilesAsync(dir: string): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkCodexArchiveFilesAsync(filePath);
    else if (isCodexRolloutPath(entry.name)) yield filePath;
  }
}

async function* walkCodexSessionFiles(dir: string): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    // A source can disappear during discovery; other failures must remain visible.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkCodexSessionFiles(filePath);
    else if (entry.name.endsWith(".jsonl")) yield filePath;
  }
}

export async function* loadCodexSessionsAsyncIterator(
  codexDir = path.join(os.homedir(), ".codex"),
  sourceOverride?: SessionSource,
  options: SessionLoadOptions = {},
): AsyncGenerator<LoadedSession> {
  const databaseIds = new Set<string>();
  const includeArchived = Boolean(options.codexIncludeArchived);
  let historySliceStartedAt = performance.now();
  for (const history of readCodexSqliteHistory(
    codexDir,
    undefined,
    (history) => shouldSkipCodexSqliteHistory(history, options, sourceOverride),
    { includeArchived },
  )) {
    if (performance.now() - historySliceStartedAt >= 8) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      historySliceStartedAt = performance.now();
    }
    if (history.archived || history.skipped) {
      databaseIds.add(history.rawId);
      continue;
    }
    const isPlainJsonl = history.rolloutPath.endsWith(".jsonl");
    const scanned = isCodexRolloutPath(history.rolloutPath) && fs.existsSync(history.rolloutPath)
      ? await scanCodexSessionFileAsync(history.rolloutPath) : null;
    let loaded = mergeCodexSqliteHistory(history, scanned, sourceOverride);
    if (loaded && scanned && isPlainJsonl && history.projectionOffset !== null && history.projectionOffset < scanned.committedOffset) {
      const current = await scanCodexSessionFileAsync(history.rolloutPath, { offset: history.projectionOffset, loaded });
      if (current) loaded = adoptCodexSqliteTail(loaded, current);
    }
    if (!loaded) continue;
    databaseIds.add(history.rawId);
    yield loaded;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const sessionsDir = path.join(codexDir, "sessions");
  const archivedDir = path.join(codexDir, "archived_sessions");
  if (!fs.existsSync(sessionsDir) && !(includeArchived && fs.existsSync(archivedDir))) return;

  const titleMap = new Map<string, { title: string; updatedAt: string }>();
  const indexPath = path.join(codexDir, "session_index.jsonl");
  const indexStat = fs.existsSync(indexPath) ? safeStat(indexPath) : { mtimeMs: 0, size: 0 };
  if (fs.existsSync(indexPath)) {
    for (const row of readJsonl(indexPath) as Array<{ id?: string; thread_name?: string; updated_at?: string }>) {
      if (row.id && row.thread_name) titleMap.set(row.id, { title: row.thread_name, updatedAt: row.updated_at || "" });
    }
  }

  const candidates = new CodexRolloutCandidates();
  let sliceStartedAt = performance.now();
  if (fs.existsSync(sessionsDir)) {
    for await (const filePath of walkCodexSessionFiles(sessionsDir)) {
      // Header discovery can run across a large catalog without reaching a batch yield.
      if (performance.now() - sliceStartedAt >= 8) {
        await yieldToLoop();
        sliceStartedAt = performance.now();
      }
      candidates.add(filePath, databaseIds);
    }
  }
  if (includeArchived && fs.existsSync(archivedDir)) {
    for await (const filePath of walkCodexArchiveFilesAsync(archivedDir)) {
      if (performance.now() - sliceStartedAt >= 8) {
        await yieldToLoop();
        sliceStartedAt = performance.now();
      }
      candidates.add(filePath, databaseIds);
    }
  }
  for (const { filePath, stat, metaHint } of candidates) {
    if (performance.now() - sliceStartedAt >= 8) {
      await yieldToLoop();
      sliceStartedAt = performance.now();
    }
    if (metaHint && databaseIds.has(metaHint.id)) continue;
    const source = codexSessionSource(metaHint, sourceOverride);
    // The title catalog is shared by all conversations. Refresh its metadata
    // independently so renaming one conversation cannot invalidate every rollout.
    const dependencyMtimeMs = options.refreshCodexSessionMetadata && metaHint ? 0 : indexStat.mtimeMs;
    if (shouldSkipFile(options, filePath, stat, dependencyMtimeMs, source)) {
      if (metaHint) databaseIds.add(metaHint.id);
      if (options.refreshCodexSessionMetadata && metaHint) {
        const indexedTitle = titleMap.get(metaHint.id);
        const timestamp = indexedTitle?.updatedAt ? Date.parse(indexedTitle.updatedAt) : metaHint.ts;
        await options.refreshCodexSessionMetadata({
          filePath,
          rawId: metaHint.id,
          source,
          originalTitle: cleanTitle(indexedTitle?.title || metaHint.title || "") || null,
          timestamp: Number.isFinite(timestamp) ? timestamp : metaHint.ts,
        });
      }
      continue;
    }
    const cached = await options.loadIncrementalCodexSession?.(filePath)
      ?? options.incrementalCodexSessions?.get(filePath);
    const incrementalBase = cached?.loaded.session.filePath === filePath
      && (!metaHint || cached.loaded.session.rawId === metaHint.id) ? cached : undefined;
    if (incrementalBase?.loaded.messageAppend && stat.size > incrementalBase.offset) {
      const base = incrementalBase.loaded;
      const accumulator = createCodexScanAccumulator(incrementalBase);
      let supported = true;
      let timestamp = Date.parse(base.messages.at(-1)!.timestamp);
      const result = await scanCompleteJsonlAsync(filePath, {
        startOffset: incrementalBase.offset,
        onRecord: (row) => {
          const payload = isRecord(row) ? objectField(row, "payload") : null;
          const nextTimestamp = isRecord(row) && typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
          // Lifecycle, usage, tools, compaction and paginated replacements need
          // their owning parser state. Never reinterpret them as a text append.
          if (!isRecord(row) || row.type !== "response_item" || payload?.type !== "message"
            || payload.id || payload.internal_chat_message_metadata_passthrough
            || (payload.role !== "user" && payload.role !== "assistant")
            || !Array.isArray(payload.content)
            || payload.content.some((part: unknown) => !isRecord(part) || !["input_text", "output_text"].includes(String(part.type)))
            || !Number.isFinite(nextTimestamp) || nextTimestamp < timestamp) {
            supported = false;
            return;
          }
          timestamp = nextTimestamp;
          accumulator.onRecord(row);
        },
      });
      const scanned = supported ? accumulator.finish(result.committedOffset) : null;
      if (scanned && !scanned.meta.isGuardianReview && !scanned.traceEvents.length && !scanned.tokenEvents.length) {
        const firstIndex = base.messages[0].index;
        scanned.messages = scanned.messages.map((message) => ({ ...message, index: message.index + firstIndex }));
        scanned.codexIncrementalState.messageProvenance = scanned.codexIncrementalState.messageProvenance.map((entry) => ({
          ...entry, messageIndex: entry.messageIndex + firstIndex,
        }));
        databaseIds.add(scanned.meta.id);
        const indexedTitle = titleMap.get(scanned.meta.id);
        yield {
          ...base,
          session: {
            ...base.session,
            originalTitle: cleanTitle(indexedTitle?.title || base.session.originalTitle),
            timestamp: indexedTitle?.updatedAt ? Date.parse(indexedTitle.updatedAt) : base.session.timestamp,
            fileMtimeMs: stat.mtimeMs,
            fileSize: scanned.committedOffset,
          },
          messages: scanned.messages,
          codexIncrementalState: scanned.codexIncrementalState,
        };
        continue;
      }
    }
    const scanned = await scanCodexSessionFileAsync(
      filePath,
      incrementalBase && !incrementalBase.loaded.messageAppend && stat.size > incrementalBase.offset ? incrementalBase : undefined,
    );
    if (!scanned || scanned.meta.isGuardianReview || databaseIds.has(scanned.meta.id)) continue;
    databaseIds.add(scanned.meta.id);
    const indexedTitle = titleMap.get(scanned.meta.id);
    yield createLoadedCodexSession(filePath, scanned.meta, scanned.messages, scanned.tokenEvents, scanned.traceEvents, {
      title: indexedTitle?.title,
      updatedAt: indexedTitle?.updatedAt,
      sourceOverride,
      stat: { ...stat, size: scanned.committedOffset },
    }, scanned.codexIncrementalState);
  }
}

/** A durable tail can be newer than the projection; retain the database identity and metadata. */
function adoptCodexSqliteTail(loaded: LoadedSession, current: ScannedCodexSession): LoadedSession {
  if (current.meta.id !== loaded.session.rawId) {
    throw new Error("The Codex history tail belongs to a different conversation.");
  }
  return {
    ...loaded,
    ...(current.meta.forkedFromId ? {
      session: {
        ...loaded.session,
        forkedFromId: current.meta.forkedFromId,
        forkedFromOrdinalExclusive: current.meta.forkedFromOrdinalExclusive ?? null,
      },
    } : {}),
    messages: current.messages,
    tokenEvents: current.tokenEvents,
    traceEvents: current.traceEvents,
    codexIncrementalState: current.codexIncrementalState,
  };
}

function shouldSkipCodexSqliteHistory(
  history: CodexSqliteHistory, options: SessionLoadOptions, sourceOverride?: SessionSource,
): boolean {
  if (!options.shouldSkipCodexSqliteSession) return false;
  const meta = parseCodexSessionMetaLine(history.rows[0]);
  if (!meta) throw new Error("Invalid Codex SQLite thread metadata.");
  const rawStat = history.rolloutPath.endsWith(".jsonl") ? safeStat(history.rolloutPath) : { mtimeMs: 0, size: 0 };
  const session = createLoadedCodexSession(history.filePath, meta, [], [], [], {
    sourceOverride,
    stat: { mtimeMs: Math.max(history.stat.mtimeMs, rawStat.mtimeMs), size: history.stat.size + rawStat.size },
  }).session;
  if (!options.shouldSkipCodexSqliteSession(session)) return false;
  options.onSkippedFile?.(history.filePath, { mtimeMs: session.fileMtimeMs, size: session.fileSize });
  return true;
}

function mergeCodexSqliteHistory(
  history: CodexSqliteHistory,
  scanned: ScannedCodexSession | null,
  sourceOverride?: SessionSource,
): LoadedSession | null {
  if (scanned && scanned.meta.id !== history.rawId) {
    throw new Error("Codex history metadata points to a rollout belonging to a different thread.");
  }
  if (scanned?.meta.isGuardianReview) return null;
  const projectedTurnIds = new Set(history.rows.flatMap((row) => {
    const payload = isRecord(row) ? objectField(row, "payload") : null;
    return typeof payload?.turn_id === "string" ? [payload.turn_id] : [];
  }));
  const base = scanned ? createLoadedCodexSession(
    history.rolloutPath, scanned.meta, scanned.messages, scanned.tokenEvents,
    scanned.traceEvents.filter((event) => !event.eventType?.startsWith("codex.turn.")
      || !event.sourceTurnId || !projectedTurnIds.has(event.sourceTurnId)),
    { sourceOverride }, scanned.codexIncrementalState,
  ) : undefined;
  const accumulator = createCodexScanAccumulator(base ? { offset: 0, loaded: base } : undefined);
  for (const row of history.rows) accumulator.onRecord(row);
  const merged = accumulator.finish(0);
  if (!merged) return null;
  const metadata = parseCodexSessionMetaLine(history.rows[0]);
  if (!metadata) throw new Error("Invalid Codex SQLite thread metadata.");
  const rawStat = scanned ? safeStat(history.rolloutPath) : { mtimeMs: 0, size: 0 };
  const tokenEvents = merged.tokenEvents.length === 0 && (history.tokensUsed ?? 0) > 0
    ? [{
        dedupeKey: `codex-sqlite-fallback:${history.rawId}`,
        timestamp: Date.parse(history.updatedAt) || metadata.ts || 0,
        inputTokens: history.tokensUsed!,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: history.tokensUsed!,
        ...(history.model ? { model: history.model } : {}),
      }]
    : merged.tokenEvents;
  return createLoadedCodexSession(
    history.filePath, {
      ...merged.meta,
      projectPath: usableCodexProjectPath(metadata.projectPath) ? metadata.projectPath : merged.meta.projectPath,
      title: metadata.title || merged.meta.title,
      gitBranch: metadata.gitBranch || merged.meta.gitBranch,
      originator: metadata.originator || merged.meta.originator,
    }, merged.messages, tokenEvents, merged.traceEvents,
    {
      sourceOverride,
      stat: { mtimeMs: Math.max(history.stat.mtimeMs, rawStat.mtimeMs), size: history.stat.size + rawStat.size },
      updatedAt: history.updatedAt,
    },
    merged.codexIncrementalState,
  );
}

function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

export function loadClaudeCliSessions(claudeDir = path.join(os.homedir(), ".claude"), source: SessionSource = "claude-cli"): LoadedSession[] {
  return [...loadClaudeCliSessionsIterator(claudeDir, source)];
}

export function* loadClaudeCliSessionsIterator(
  claudeDir = path.join(os.homedir(), ".claude"),
  source: SessionSource = "claude-cli",
  options: SessionLoadOptions = {},
  appSessionIds: ReadonlySet<string> = new Set(),
): Generator<LoadedSession> {
  const sessionsDir = path.join(claudeDir, "sessions");
  const projectsDir = path.join(claudeDir, "projects");
  if (!fs.existsSync(projectsDir)) return;

  const index = new Map<string, ClaudeSessionIndexFile>();
  const indexMtimeBySessionId = new Map<string, number>();
  if (fs.existsSync(sessionsDir)) {
    for (const file of fs.readdirSync(sessionsDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const indexFilePath = path.join(sessionsDir, file);
        const parsed = JSON.parse(fs.readFileSync(indexFilePath, "utf-8")) as ClaudeSessionIndexFile;
        if (parsed.sessionId) {
          index.set(parsed.sessionId, parsed);
          indexMtimeBySessionId.set(parsed.sessionId, safeStat(indexFilePath).mtimeMs);
        }
      } catch {
        // Ignore malformed index files.
      }
    }
  }

  for (const projectDir of fs.readdirSync(projectsDir)) {
    const projectPath = path.join(projectsDir, projectDir);
    if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) continue;
    for (const file of fs.readdirSync(projectPath)) {
      if (!file.endsWith(".jsonl")) continue;
      const rawId = file.replace(/\.jsonl$/, "");
      if (appSessionIds.has(rawId)) continue;
      const filePath = path.join(projectPath, file);
      const stat = safeStat(filePath);
      if (shouldSkipFile(options, filePath, stat, indexMtimeBySessionId.get(rawId) ?? 0, source)) continue;
      const loaded = loadClaudeCliSessionRows(filePath, readJsonl(filePath), {
        rawId,
        cwd: index.get(rawId)?.cwd,
        startedAt: index.get(rawId)?.startedAt,
        source,
        stat,
      });
      if (loaded) yield loaded;
    }

    for (const parentEntry of fs.readdirSync(projectPath, { withFileTypes: true })) {
      if (!parentEntry.isDirectory()) continue;
      const subagentsDir = path.join(projectPath, parentEntry.name, "subagents");
      if (!fs.existsSync(subagentsDir)) continue;
      for (const file of fs.readdirSync(subagentsDir)) {
        if (!file.endsWith(".jsonl")) continue;
        const filePath = path.join(subagentsDir, file);
        const stat = safeStat(filePath);
        if (shouldSkipFile(options, filePath, stat, 0, source)) continue;
        const rows = readJsonl(filePath);
        const relationRow = rows.find(
          (row): row is ClaudeConversationLine => Boolean(row && typeof row === "object" && ("sessionId" in row || "agentId" in row)),
        );
        const rawId = relationRow?.agentId || file.replace(/\.jsonl$/, "").replace(/^agent-?/, "");
        const parentSessionId = relationRow?.sessionId || parentEntry.name;
        const loaded = loadClaudeCliSessionRows(filePath, rows, {
          rawId,
          cwd: index.get(parentSessionId)?.cwd,
          source,
          stat,
          isSubagent: true,
          parentSessionId,
        });
        if (loaded) yield loaded;
      }
    }
  }
}

export async function* loadClaudeCliSessionsAsyncIterator(
  claudeDir = path.join(os.homedir(), ".claude"),
  source: SessionSource = "claude-cli",
  options: SessionLoadOptions = {},
  appSessionIds: ReadonlySet<string> = new Set(),
): AsyncGenerator<LoadedSession> {
  const sessionsDir = path.join(claudeDir, "sessions");
  const projectsDir = path.join(claudeDir, "projects");
  let projectEntries: fs.Dirent[];
  try {
    projectEntries = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return;
  }

  const index = new Map<string, ClaudeSessionIndexFile>();
  const indexMtimeBySessionId = new Map<string, number>();
  try {
    const sessionFiles = await fs.promises.readdir(sessionsDir);
    for (const file of sessionFiles) {
      if (!file.endsWith(".json")) continue;
      try {
        const indexFilePath = path.join(sessionsDir, file);
        const [raw, stat] = await Promise.all([
          fs.promises.readFile(indexFilePath, "utf-8"),
          safeStatAsync(indexFilePath),
        ]);
        const parsed = JSON.parse(raw) as ClaudeSessionIndexFile;
        if (parsed.sessionId) {
          index.set(parsed.sessionId, parsed);
          indexMtimeBySessionId.set(parsed.sessionId, stat.mtimeMs);
        }
      } catch {
        // Ignore malformed or vanished index files.
      }
    }
  } catch {
    // Optional index directory may not exist.
  }

  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue;
    const projectPath = path.join(projectsDir, projectEntry.name);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const rawId = entry.name.replace(/\.jsonl$/, "");
      if (appSessionIds.has(rawId)) continue;
      const filePath = path.join(projectPath, entry.name);
      const stat = await safeStatAsync(filePath);
      if (shouldSkipFile(options, filePath, stat, indexMtimeBySessionId.get(rawId) ?? 0, source)) continue;
      const rows = await readJsonlAsync(filePath);
      const loaded = loadClaudeCliSessionRows(filePath, rows, {
        rawId,
        cwd: index.get(rawId)?.cwd,
        startedAt: index.get(rawId)?.startedAt,
        source,
        stat,
      });
      if (loaded) yield loaded;
    }

    for (const parentEntry of entries) {
      if (!parentEntry.isDirectory()) continue;
      const subagentsDir = path.join(projectPath, parentEntry.name, "subagents");
      let subagentFiles: string[];
      try {
        subagentFiles = await fs.promises.readdir(subagentsDir);
      } catch {
        continue;
      }
      for (const file of subagentFiles) {
        if (!file.endsWith(".jsonl")) continue;
        const filePath = path.join(subagentsDir, file);
        const stat = await safeStatAsync(filePath);
        if (shouldSkipFile(options, filePath, stat, 0, source)) continue;
        const rows = await readJsonlAsync(filePath);
        const relationRow = rows.find(
          (row): row is ClaudeConversationLine => Boolean(row && typeof row === "object" && ("sessionId" in row || "agentId" in row)),
        );
        const rawId = relationRow?.agentId || file.replace(/\.jsonl$/, "").replace(/^agent-?/, "");
        const parentSessionId = relationRow?.sessionId || parentEntry.name;
        const loaded = loadClaudeCliSessionRows(filePath, rows, {
          rawId,
          cwd: index.get(parentSessionId)?.cwd,
          source,
          stat,
          isSubagent: true,
          parentSessionId,
        });
        if (loaded) yield loaded;
      }
    }
  }
}

function deduplicateDirectories(candidates: readonly string[]): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    let canonical = resolved;
    try {
      if (fs.existsSync(resolved)) canonical = fs.realpathSync(resolved);
    } catch {
      // Keep the resolved path when canonicalization is unavailable.
    }
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(resolved);
  }
  return dirs;
}

function resolveClaudeAppSessionsDirs(
  homeDir: string,
  options: Pick<SessionLoadOptions, "homeDir"> = {},
): string[] {
  // Only consult system APPDATA when loading the default system home so synthetic homeDir tests stay isolated.
  const appDataDir = options.homeDir === undefined ? process.env.APPDATA?.trim() || "" : "";
  return deduplicateDirectories([
    path.join(homeDir, "Library", "Application Support", "Claude", "claude-code-sessions"),
    ...(appDataDir ? [path.join(appDataDir, "Claude", "claude-code-sessions")] : []),
    path.join(homeDir, "AppData", "Roaming", "Claude", "claude-code-sessions"),
  ]);
}

export function loadClaudeAppSessions(
  appSessionsDir?: string | readonly string[],
  claudeDir = path.join(os.homedir(), ".claude"),
  options: SessionLoadOptions = {},
): LoadedSession[] {
  return [...loadClaudeAppConversations(findClaudeAppConversations(appSessionsDir, claudeDir, options), options)];
}

interface ClaudeAppConversation {
  appMeta: ClaudeAppSessionFile;
  metaMtimeMs: number;
  rawId: string;
  cwd: string;
  convoPath: string;
}

/**
 * The app and the CLI share one transcript and one session key. The default loaders give these
 * conversations to the app alone: if both sources yielded them, skipping whichever is already
 * indexed would let the other relabel the session on every scan.
 */
function findClaudeAppConversations(
  appSessionsDir: string | readonly string[] | undefined,
  claudeDir: string,
  options: SessionLoadOptions,
): ClaudeAppConversation[] {
  const dirs = appSessionsDir === undefined
    ? resolveClaudeAppSessionsDirs(options.homeDir ?? os.homedir(), options)
    : deduplicateDirectories(typeof appSessionsDir === "string" ? [appSessionsDir] : appSessionsDir);
  const projectsDir = path.join(claudeDir, "projects");
  const metaFiles: string[] = [];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const userDir of fs.readdirSync(dir)) {
      const userPath = path.join(dir, userDir);
      if (!fs.existsSync(userPath) || !fs.statSync(userPath).isDirectory()) continue;
      for (const workspaceDir of fs.readdirSync(userPath)) {
        const workspacePath = path.join(userPath, workspaceDir);
        if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) continue;
        for (const entry of fs.readdirSync(workspacePath)) {
          if (entry.startsWith("local_") && entry.endsWith(".json")) metaFiles.push(path.join(workspacePath, entry));
        }
      }
    }
  }

  const conversations: ClaudeAppConversation[] = [];
  for (const metaPath of metaFiles) {
    const metaMtimeMs = safeStat(metaPath).mtimeMs;
    let appMeta: ClaudeAppSessionFile;
    try {
      appMeta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as ClaudeAppSessionFile;
    } catch {
      continue;
    }
    const rawId = appMeta.cliSessionId || appMeta.sessionId;
    const cwd = appMeta.cwd || appMeta.originCwd || "";
    const convoPath =
      rawId && cwd ? path.join(projectsDir, encodeClaudeProjectDir(cwd), `${rawId}.jsonl`) : metaPath;
    conversations.push({ appMeta, metaMtimeMs, rawId, cwd, convoPath });
  }
  return conversations;
}

function* loadClaudeAppConversations(
  conversations: readonly ClaudeAppConversation[],
  options: SessionLoadOptions,
): Generator<LoadedSession> {
  for (const { appMeta, metaMtimeMs, rawId, cwd, convoPath } of conversations) {
    const stat = safeStat(convoPath);
    if (shouldSkipFile(options, convoPath, stat, metaMtimeMs, "claude-app")) continue;
    const rows = fs.existsSync(convoPath) ? readJsonl(convoPath) : [];
    const visibleRows = claudeVisibleConversationRows(rows);
    const messages = extractMessages(visibleRows, "claude");
    const tokenEvents = extractClaudeTokenEvents(rows);
    const traceEvents = extractTraceEvents(visibleRows, "claude");
    const tokenUsage = tokenUsageFromEvents(tokenEvents);
    const question = firstQuestion(messages);
    const title = appMeta.title && !/^Session\s+\d+$/i.test(appMeta.title) ? appMeta.title : cleanTitle(question);
    const gitBranch = firstClaudeGitBranch(rows);
    yield {
      session: createIndexedSession({
        keyPrefix: "claude",
        rawId,
        source: "claude-app",
        projectPath: cwd,
        filePath: convoPath,
        originalTitle: title || "Untitled Session",
        firstQuestion: cleanTitle(question),
        timestamp: appMeta.lastActivityAt || appMeta.createdAt || 0,
        prUrl: appMeta.prUrl || null,
        prNumber: appMeta.prNumber || null,
        gitBranch,
        tokenUsage,
        stat,
      }),
      messages,
      tokenEvents,
      traceEvents,
    };
  }
}

export function loadCodeBuddyCliSessions(codeBuddyDir = path.join(os.homedir(), CODEBUDDY_DIR)): LoadedSession[] {
  return [...loadCodeBuddyCliSessionsIterator(codeBuddyDir)];
}

export function loadCodeBuddyCliSessionRows(
  filePath: string,
  rows: unknown[],
  stat: VirtualSessionFileStat,
): LoadedSession | null {
  if (rows.length === 0) return null;

  const fallbackRawId = path.basename(filePath, ".jsonl");
  const meta = firstCodeBuddySessionMeta(rows, fallbackRawId);
  const subagent = parseProjectSubagentPath(filePath);
  const messages = extractMessages(rows, "codebuddy");
  const tokenEvents = extractCodeBuddyTokenEvents(rows);
  const traceEvents = extractTraceEvents(rows, "codebuddy");
  const question = firstQuestion(messages);
  const gitBranch = firstClaudeGitBranch(rows) ?? readGitBranchFromCwd(meta.projectPath);

  return {
    session: createIndexedSession({
      keyPrefix: "codebuddy",
      rawId: meta.rawId,
      source: "codebuddy-cli",
      projectPath: meta.projectPath,
      filePath,
      originalTitle: firstAiTitle(rows) || cleanTitle(question) || "Untitled Session",
      firstQuestion: cleanTitle(question),
      timestamp: meta.timestamp,
      gitBranch,
      tokenUsage: tokenUsageFromEvents(tokenEvents),
      stat,
      isSubagent: subagent !== null,
      parentSessionId: subagent?.parentSessionId ?? null,
    }),
    messages,
    tokenEvents,
    traceEvents,
  };
}

export function loadCodeBuddyCliSessionFile(filePath: string, stat = safeStat(filePath)): LoadedSession | null {
  return loadCodeBuddyCliSessionRows(filePath, readJsonl(filePath), stat);
}

export function* loadCodeBuddyCliSessionsIterator(
  codeBuddyDir = path.join(os.homedir(), CODEBUDDY_DIR),
  options: SessionLoadOptions = {},
): Generator<LoadedSession> {
  const projectsDir = path.join(codeBuddyDir, "projects");
  if (!fs.existsSync(projectsDir)) return;

  for (const filePath of walkJsonlFiles(projectsDir)) {
    const stat = safeStat(filePath);
    if (shouldSkipFile(options, filePath, stat, 0, "codebuddy-cli")) continue;
    const loaded = loadCodeBuddyCliSessionFile(filePath, stat);
    if (loaded) yield loaded;
  }
}

export function loadDefaultSessions(options: SessionLoadOptions = {}): LoadedSession[] {
  return [...loadDefaultSessionsIterator(options)];
}

export function* loadDefaultSessionsIterator(options: SessionLoadOptions = {}): Generator<LoadedSession> {
  const homeDir = options.homeDir ?? os.homedir();
  const claudeDir = path.join(homeDir, ".claude");
  const appConversations = findClaudeAppConversations(resolveClaudeAppSessionsDirs(homeDir, options), claudeDir, options);
  yield* loadClaudeCliSessionsIterator(claudeDir, "claude-cli", options, new Set(appConversations.map(({ rawId }) => rawId)));
  yield* loadClaudeAppConversations(appConversations, options);
  yield* loadCodexSessionsIterator(path.join(homeDir, ".codex"), undefined, options);
  if (options.includeOpenClaw) {
    yield* loadOpenClawSessionsIterator(path.join(homeDir, ".openclaw"), options);
    yield* loadOpenClawSessionsIterator(path.join(homeDir, ".clawdbot"), options);
  }
  if (options.includeHermes) yield* loadHermesSessions();
  if (options.includeOpenCode) yield* loadOpenCodeSessions();
  if (options.includeZcode) yield* loadZcodeSessions(path.join(homeDir, ".zcode"));
  if (options.includeCodeWizCli) yield* loadCodeWizSessions(path.join(homeDir, CODEWIZ_SHARE_DIR));
  if (options.includeCursorAgent) yield* loadCursorAgentSessionsIterator(path.join(homeDir, ".cursor"), options);
  if (options.includeTrae) {
    for (const dirName of TRAE_DIR_NAMES) yield* loadTraeSessionsIterator(path.join(homeDir, dirName), options);
  }
  if (options.includeQoder) yield* loadQoderSessionsIterator(path.join(homeDir, QODER_DIR), options);
  if (options.includeQoder) yield* loadQoderIdeSessionsIterator(path.join(homeDir, QODER_DIR), options);
  if (options.includeDeepSeekCli) {
    const deepSeekDir = options.homeDir === undefined
      ? process.env.DSH_HOME?.trim() || path.join(homeDir, DEEPSEEK_HARNESS_DIR)
      : path.join(homeDir, DEEPSEEK_HARNESS_DIR);
    yield* loadDeepSeekCliSessionsIterator(deepSeekDir, options);
  }
  if (options.includePi) yield* loadPiSessionsIterator(path.join(homeDir, PI_SESSIONS_DIR), options);
  if (options.includePiDesktop) {
    yield* loadPiDesktopSessionsIterator(
      resolvePiDesktopDataDir(homeDir, options.homeDir === undefined ? process.env : {}),
      options,
    );
  }
  if (options.includeOmp) yield* loadOmpSessionsIterator(path.join(homeDir, OMP_SESSIONS_DIR), options);
  if (options.includeKimiCli) yield* loadKimiSessionsIterator(
    path.join(homeDir, KIMI_LEGACY_DIR),
    resolveKimiCodeRoot(homeDir, options),
    options,
  );
  if (options.includeQwenCode) {
    yield* loadQwenCodeSessionsIterator(resolveQwenCodeRoot(homeDir, options), options);
  }
  if (options.includeGeminiCli) {
    yield* loadGeminiCliSessionsIterator(resolveGeminiCliRoot(homeDir, options), options);
  }
  if (options.includeAntigravity) {
    yield* loadAntigravitySessionsIterator(path.join(homeDir, GEMINI_DIR, ANTIGRAVITY_DIR), options);
    yield* loadAntigravitySessionsIterator(path.join(homeDir, GEMINI_DIR, ANTIGRAVITY_IDE_DIR), options);
  }
  if (options.includeAntigravityCli) {
    yield* loadAntigravitySessionsIterator(path.join(homeDir, GEMINI_DIR, ANTIGRAVITY_CLI_DIR), options);
  }
  if (options.includeTclaude) yield* loadClaudeCliSessionsIterator(path.join(homeDir, TCLAUDE_DIR), "tclaude-cli", options);
  if (options.includeTcodex) yield* loadCodexSessionsIterator(path.join(homeDir, TCODEX_DIR), "tcodex-cli", options);
  if (options.includeCodeBuddyCli) yield* loadCodeBuddyCliSessionsIterator(path.join(homeDir, CODEBUDDY_DIR), options);
  if (options.includeWorkBuddy) {
    for (const loaded of loadWorkBuddySessionsIterator(path.join(homeDir, WORKBUDDY_DIR), options)) {
      yield normalizeLoadedProjectPath(loaded)!;
    }
  }
}

export async function* loadDefaultSessionsAsyncIterator(options: SessionLoadOptions = {}): AsyncGenerator<LoadedSession> {
  const homeDir = options.homeDir ?? os.homedir();
  const claudeDir = path.join(homeDir, ".claude");
  const appConversations = findClaudeAppConversations(resolveClaudeAppSessionsDirs(homeDir, options), claudeDir, options);
  yield* loadClaudeCliSessionsAsyncIterator(claudeDir, "claude-cli", options, new Set(appConversations.map(({ rawId }) => rawId)));
  yield* loadClaudeAppConversations(appConversations, options);
  yield* loadCodexSessionsAsyncIterator(path.join(homeDir, ".codex"), undefined, options);
  if (options.includeOpenClaw) {
    yield* loadOpenClawSessionsIterator(path.join(homeDir, ".openclaw"), options);
    yield* loadOpenClawSessionsIterator(path.join(homeDir, ".clawdbot"), options);
  }
  if (options.includeHermes) yield* loadHermesSessions();
  if (options.includeOpenCode) yield* loadOpenCodeSessions();
  if (options.includeZcode) yield* loadZcodeSessions(path.join(homeDir, ".zcode"));
  if (options.includeCodeWizCli) yield* loadCodeWizSessions(path.join(homeDir, CODEWIZ_SHARE_DIR));
  if (options.includeCursorAgent) yield* loadCursorAgentSessionsIterator(path.join(homeDir, ".cursor"), options);
  if (options.includeTrae) {
    for (const dirName of TRAE_DIR_NAMES) yield* loadTraeSessionsIterator(path.join(homeDir, dirName), options);
  }
  if (options.includeQoder) yield* loadQoderSessionsIterator(path.join(homeDir, QODER_DIR), options);
  if (options.includeQoder) yield* loadQoderIdeSessionsIterator(path.join(homeDir, QODER_DIR), options);
  if (options.includeDeepSeekCli) {
    const deepSeekDir = options.homeDir === undefined
      ? process.env.DSH_HOME?.trim() || path.join(homeDir, DEEPSEEK_HARNESS_DIR)
      : path.join(homeDir, DEEPSEEK_HARNESS_DIR);
    yield* loadDeepSeekCliSessionsIterator(deepSeekDir, options);
  }
  if (options.includePi) yield* loadPiSessionsIterator(path.join(homeDir, PI_SESSIONS_DIR), options);
  if (options.includePiDesktop) {
    yield* loadPiDesktopSessionsIterator(
      resolvePiDesktopDataDir(homeDir, options.homeDir === undefined ? process.env : {}),
      options,
    );
  }
  if (options.includeOmp) yield* loadOmpSessionsIterator(path.join(homeDir, OMP_SESSIONS_DIR), options);
  if (options.includeKimiCli) yield* loadKimiSessionsIterator(
    path.join(homeDir, KIMI_LEGACY_DIR),
    resolveKimiCodeRoot(homeDir, options),
    options,
  );
  if (options.includeQwenCode) {
    yield* loadQwenCodeSessionsIterator(resolveQwenCodeRoot(homeDir, options), options);
  }
  if (options.includeGeminiCli) {
    yield* loadGeminiCliSessionsIterator(resolveGeminiCliRoot(homeDir, options), options);
  }
  if (options.includeAntigravity) {
    yield* loadAntigravitySessionsIterator(path.join(homeDir, GEMINI_DIR, ANTIGRAVITY_DIR), options);
    yield* loadAntigravitySessionsIterator(path.join(homeDir, GEMINI_DIR, ANTIGRAVITY_IDE_DIR), options);
  }
  if (options.includeAntigravityCli) {
    yield* loadAntigravitySessionsIterator(path.join(homeDir, GEMINI_DIR, ANTIGRAVITY_CLI_DIR), options);
  }
  if (options.includeTclaude) yield* loadClaudeCliSessionsAsyncIterator(path.join(homeDir, TCLAUDE_DIR), "tclaude-cli", options);
  if (options.includeTcodex) yield* loadCodexSessionsAsyncIterator(path.join(homeDir, TCODEX_DIR), "tcodex-cli", options);
  if (options.includeCodeBuddyCli) yield* loadCodeBuddyCliSessionsIterator(path.join(homeDir, CODEBUDDY_DIR), options);
  if (options.includeWorkBuddy) {
    for (const loaded of loadWorkBuddySessionsIterator(path.join(homeDir, WORKBUDDY_DIR), options)) {
      yield normalizeLoadedProjectPath(loaded)!;
    }
  }
}
