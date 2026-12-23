import type { GatewayRequestRecord } from "../shared/ipc/model-gateway";
import { canonicalModelName, lookupModelPrice } from "./model-pricing";
import type { SessionContextComponents } from "./session-context-components";
import { tracePresentation } from "./trace-presentation";
import type {
  AgentDiagnostic,
  DiagnosticEvidence,
  SessionContextSample,
  SessionTraceSpan,
  SessionTurnDetail,
} from "./types";

const CHARS_PER_TOKEN_ESTIMATE = 3.8;
const PAYLOAD_WALK_CHAR_CAP = 320_000;
const LARGE_OUTPUT_CHARS = 18_000;
const CACHE_TTL_EXPIRY_MS = 5 * 60 * 1_000;

export type SessionAnomalyKind = "doom_loop" | "error_storm";
export type SessionAnomalySeverity = "critical" | "warning";

export interface SessionAnomaly {
  id: string;
  rule: AgentDiagnostic["rule"];
  kind: SessionAnomalyKind;
  severity: SessionAnomalySeverity;
  /** Short target or tool signature (e.g. "Bash · npm test" or "Read · gateway-protocol.ts"). */
  targetLabel: string;
  /** Primary Turn where the anomaly occurred or peaked. */
  primaryTurnId: string;
  primaryTurnIndex: number;
  /** Primary Span to open in the inspector when clicked, if applicable. */
  primarySpanId: string | null;
  turnIds: string[];
  spanIds: string[];
  /** Separate runs in a tool-wide rate finding. The rate itself is not an occurrence. */
  failureRuns?: string[][];
  /** Repeat count, edit cycles or distinct failing calls. */
  count: number;
  /** Estimated tokens wasted or injected by this anomaly. */
  estimatedTokens: number;
  /** Wall-clock milliseconds spent inside the offending spans, when measurable. */
  wastedDurationMs: number;
  /** Concise evidence detail (e.g. sample error text or byte/file counts). */
  detail: string;
}

export interface SessionAnomalyReport {
  anomalies: SessionAnomaly[];
  byTurnId: ReadonlyMap<string, SessionAnomaly[]>;
  bySpanId: ReadonlyMap<string, SessionAnomaly[]>;
  healthScore: number;
}

export type CacheBustReason =
  | "ttl_expired"
  | "model_switch"
  | "prefix_mutation"
  | "compaction_rebuild";

export interface CacheBustEvent {
  /** Index into `SessionContextSample[]` / `ContextChart.points`. */
  sampleIndex: number;
  turnId: string | null;
  turnIndex: number | null;
  occurredAt: string;
  reason: CacheBustReason;
  idleGapMs: number | null;
  fromModel: string | null;
  toModel: string | null;
  /** Tokens rewritten to cache or re-sent uncached after warm prefix loss. */
  rebuiltTokens: number;
  previousCachedTokens: number;
  currentCachedTokens: number;
  /** Extra USD paid compared with reading `rebuiltTokens` from a warm prompt cache. */
  extraCostUsd: number | null;
}

export type WaterfallBarKind = "llm" | "tool" | "subagent" | "event";

export interface WaterfallSpanBar {
  id: string;
  turnId: string;
  spanId: string | null;
  kind: WaterfallBarKind;
  label: string;
  detail: string;
  status: SessionTraceSpan["status"];
  lane: number;
  /** Normalized 0..1 offset within the Turn's timeline track. */
  startRatio: number;
  /** Normalized 0..1 width within the Turn's timeline track. */
  widthRatio: number;
  durationMs: number | null;
  /** Optional TTFT marker position (0..1 within this bar) for the first LLM inference bar. */
  ttftRatio: number | null;
  isCriticalPath: boolean;
  isBottleneck: boolean;
  anomalyKind: SessionAnomalyKind | null;
}

export interface WaterfallTurnTrack {
  turn: SessionTurnDetail;
  wallDurationMs: number | null;
  llmInferenceMs: number | null;
  toolBusyMs: number;
  parallelSavedMs: number;
  maxConcurrency: number;
  laneCount: number;
  timingPrecision: "exact" | "estimated";
  bars: WaterfallSpanBar[];
  anomalies: SessionAnomaly[];
}

export interface TrajectoryWaterfallModel {
  turns: WaterfallTurnTrack[];
  totalWallDurationMs: number;
  totalLlmInferenceMs: number;
  totalToolBusyMs: number;
  totalParallelSavedMs: number;
  llmSharePercent: number | null;
  toolSharePercent: number | null;
  slowestBar: {
    turnId: string;
    turnIndex: number;
    spanId: string;
    label: string;
    durationMs: number;
  } | null;
}

export type ContextAttributionBucketId =
  | "system_and_instructions"
  | "tool_and_mcp_schemas"
  | "dialogue_and_reasoning"
  | "tool_outputs";

export interface ContextAttributionBucket {
  id: ContextAttributionBucketId;
  estimatedTokens: number;
  sharePercent: number;
  itemCount: number;
}

export interface ContextTopOffender {
  id: string;
  turnId: string;
  turnIndex: number;
  spanId: string;
  toolName: string;
  targetLabel: string;
  charCount: number;
  estimatedTokens: number;
  shareOfPeakPercent: number;
  status: SessionTraceSpan["status"];
}

export interface CorrelatedGatewaySummary {
  matchedRequests: number;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  avgTokensPerSec: number | null;
  fallbackCount: number;
  hasWireAttribution: boolean;
}

export interface SessionContextAttribution {
  precision: "wire" | "derived";
  referencePromptTokens: number;
  buckets: ContextAttributionBucket[];
  topOffenders: ContextTopOffender[];
  gateway: CorrelatedGatewaySummary | null;
}

type ToolRole = "edit" | "exec" | "read" | "mcp" | "subagent" | "other";

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function estimatePayloadChars(value: unknown, budget = PAYLOAD_WALK_CHAR_CAP): number {
  if (value === null || value === undefined || budget <= 0) return 0;
  if (typeof value === "string") return Math.min(budget, value.length);
  if (typeof value === "number" || typeof value === "boolean") return Math.min(budget, String(value).length);
  if (Array.isArray(value)) {
    let total = 2;
    for (const item of value) {
      if (total >= budget) return budget;
      total += estimatePayloadChars(item, budget - total) + 1;
    }
    return Math.min(budget, total);
  }
  if (typeof value === "object") {
    let total = 2;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (total >= budget) return budget;
      total += key.length + 2 + estimatePayloadChars(entry, budget - total);
    }
    return Math.min(budget, total);
  }
  return 0;
}

function basenameLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  const last = parts.at(-1) ?? trimmed;
  const parent = parts.length >= 2 ? parts.at(-2) : null;
  return parent && parent !== "." ? `${parent}/${last}` : last;
}

function normalizeShellCommand(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, "")
    .slice(0, 140);
}

function extractSpanTarget(span: SessionTraceSpan): {
  rawTarget: string;
  shortTarget: string;
} {
  const input = span.input;
  if (!input) {
    return { rawTarget: "", shortTarget: "" };
  }

  for (const pathKey of ["file_path", "path", "target_file", "notebook_path", "filePath", "Path"]) {
    const val = input[pathKey];
    if (typeof val === "string" && val.trim()) {
      const clean = val.trim();
      return {
        rawTarget: clean,
        shortTarget: basenameLabel(clean),
      };
    }
  }

  for (const cmdKey of ["cmd", "command", "CommandLine"]) {
    const val = input[cmdKey];
    const cmdText = typeof val === "string"
      ? val
      : Array.isArray(val) && val.every((item) => typeof item === "string")
        ? val.join(" ")
        : "";
    if (cmdText.trim()) {
      const normalized = normalizeShellCommand(cmdText);
      return {
        rawTarget: normalized,
        shortTarget: normalized.length > 56 ? `${normalized.slice(0, 56)}…` : normalized,
      };
    }
  }

  for (const queryKey of ["query", "pattern", "url", "prompt", "recipient"]) {
    const val = input[queryKey];
    if (typeof val === "string" && val.trim()) {
      const clean = val.trim().replace(/\s+/g, " ").slice(0, 120);
      return {
        rawTarget: clean,
        shortTarget: clean.length > 52 ? `${clean.slice(0, 52)}…` : clean,
      };
    }
  }

  const fallback = JSON.stringify(input).slice(0, 160);
  return {
    rawTarget: fallback,
    shortTarget: fallback.length > 48 ? `${fallback.slice(0, 48)}…` : fallback,
  };
}

function classifyToolRole(span: SessionTraceSpan): ToolRole {
  const lower = span.name.toLowerCase();
  const eventType = typeof span.attributes.eventType === "string" ? span.attributes.eventType.toLowerCase() : "";
  if (
    lower.startsWith("mcp__")
    || lower.startsWith("mcp_")
    || eventType === "codex.mcp_tool"
    || lower.includes("call_mcp_tool")
  ) {
    return "mcp";
  }
  if (
    lower === "task"
    || lower.includes("subagent")
    || lower.includes("spawn_agent")
    || eventType.includes("collaboration")
  ) {
    return "subagent";
  }
  if (
    lower === "edit"
    || lower === "write"
    || lower === "multiedit"
    || lower === "notebookedit"
    || lower === "edit_file"
    || lower === "write_file"
    || lower.includes("apply_patch")
    || lower.includes("str_replace")
    || lower.includes("create_file")
    || eventType === "codex.file_change"
  ) {
    return "edit";
  }
  if (
    lower === "bash"
    || lower === "shell"
    || lower === "run_command"
    || lower === "exec_command"
    || lower.includes("terminal")
    || eventType === "codex.command_execution"
    || eventType === "codex.local_shell"
  ) {
    return "exec";
  }
  if (
    lower === "read"
    || lower === "read_file"
    || lower === "view"
    || lower === "grep"
    || lower === "glob"
    || lower === "ls"
    || lower.includes("search")
    || lower.includes("find_by_name")
    || lower.includes("list_dir")
  ) {
    return "read";
  }
  return "other";
}

function isExecutableToolSpan(span: SessionTraceSpan): boolean {
  const toolAttr = span.attributes.tool;
  if (toolAttr && typeof toolAttr === "object" && !Array.isArray(toolAttr)) {
    const evidence = (toolAttr as Record<string, unknown>).executionEvidence;
    if (evidence === "static-only") return false;
  }
  if (span.kind === "tool") return true;
  const traceKind = span.attributes.traceKind;
  const kind = traceKind === "tool_call" || traceKind === "tool_result" ? traceKind : "event";
  const eventType = typeof span.attributes.eventType === "string" ? span.attributes.eventType : null;
  return tracePresentation({ kind, eventType }).category === "tool";
}

function isSpanFailed(span: SessionTraceSpan): boolean {
  return span.status === "failed" || Boolean(span.error && span.error.trim().length > 0);
}

export type DiagnosticTurn = Pick<SessionTurnDetail,
  "id" | "turnIndex" | "spans" | "startedAt"
>;

function outputSize(span: SessionTraceSpan): number {
  return span.diagnostics?.outputChars ?? (estimatePayloadChars(span.output) || span.error?.length || 0);
}

function spanDurationMs(span: SessionTraceSpan): number {
  const start = parseTimestampMs(span.startedAt);
  const end = parseTimestampMs(span.endedAt);
  if (start === null || end === null || end <= start) return 0;
  return end - start;
}

/**
 * Deterministically inspects a Session's Turn & Span trajectory for concrete behavioral
 * anti-patterns: doom loops, edit-test thrashing and tool/MCP error storms.
 */
export function analyzeSessionAnomalies(
  turns: readonly DiagnosticTurn[],
): SessionAnomalyReport {
  const anomalies: SessionAnomaly[] = [];
  const doomLoopCoveredSpanIds = new Set<string>();

  interface FlatToolCall {
    turn: DiagnosticTurn;
    span: SessionTraceSpan;
    role: ToolRole;
    failed: boolean;
    rawTarget: string;
    shortTarget: string;
    callSignature: string | null;
    outputChars: number;
    durationMs: number;
  }

  const flatCalls: FlatToolCall[] = [];
  for (const turn of turns) {
    for (const span of turn.spans) {
      if (!isExecutableToolSpan(span)) continue;
      const target = extractSpanTarget(span);
      const features = span.diagnostics;
      const path = features?.path;
      const input = features ? features.inputKey : span.input && JSON.stringify(span.input);
      const result = features ? features.resultKey : span.error || (span.output && JSON.stringify(span.output));
      const call = {
        turn, span,
        role: classifyToolRole(span),
        failed: isSpanFailed(span),
        rawTarget: features ? path || features.inputKey || "" : target.rawTarget,
        shortTarget: path ? basenameLabel(path) : target.shortTarget,
        callSignature: input && result ? JSON.stringify([span.name, span.status, input, result]) : null,
        outputChars: outputSize(span),
        durationMs: spanDurationMs(span),
      };
      flatCalls.push(call);
    }
  }

  // 1a. Consecutive identical tool + signature loops (>= 3 identical calls in a row, or >= 4 for reads).
  let streakStart = 0;
  while (streakStart < flatCalls.length) {
    const first = flatCalls[streakStart]!;
    let streakEnd = streakStart + 1;
    while (
      streakEnd < flatCalls.length
      && first.callSignature !== null && first.role !== "edit" && first.role !== "subagent"
      && flatCalls[streakEnd]!.callSignature === first.callSignature
    ) {
      streakEnd += 1;
    }
    const streakLen = streakEnd - streakStart;
    const streakSlice = flatCalls.slice(streakStart, streakEnd);
    const failedInStreak = streakSlice.filter((item) => item.failed).length;
    const minRequired = first.role === "read" && failedInStreak === 0 ? 4 : 3;
    if (streakLen >= minRequired) {
      const turnIds = [...new Set(streakSlice.map((item) => item.turn.id))];
      const spanIds = streakSlice.map((item) => item.span.id);
      for (const id of spanIds) doomLoopCoveredSpanIds.add(id);
      const wastedChars = streakSlice.reduce((sum, item) => sum + item.outputChars, 0);
      const wastedDurationMs = streakSlice.reduce((sum, item) => sum + item.durationMs, 0);
      const label = first.shortTarget ? `${first.span.name} · ${first.shortTarget}` : first.span.name;
      anomalies.push({
        rule: "repeat",
        id: `doom-streak:${first.span.id}`,
        kind: "doom_loop",
        severity: streakLen >= 5 || failedInStreak >= 2 ? "critical" : "warning",
        targetLabel: label,
        primaryTurnId: first.turn.id,
        primaryTurnIndex: first.turn.turnIndex,
        primarySpanId: first.span.id,
        turnIds,
        spanIds,
        count: streakLen,
        estimatedTokens: Math.round(wastedChars / CHARS_PER_TOKEN_ESTIMATE),
        wastedDurationMs,
        detail: failedInStreak > 0
          ? `同一调用连续重复 ${streakLen} 次（失败 ${failedInStreak} 次）`
          : `同一参数调用连续重复执行 ${streakLen} 次`,
      });
    }
    streakStart = streakEnd;
  }

  // 1b. Edit-Test Thrashing: editing the same file >= 3 times interleaved with failing exec commands.
  interface EditRun {
    filePath: string;
    shortFile: string;
    cycles: Array<{ edit: FlatToolCall; failExec: FlatToolCall }>;
  }
  const editRuns: EditRun[] = [];
  const editCyclesByFile = new Map<string, EditRun>();
  const pendingEditsByFile = new Map<string, FlatToolCall>();
  for (const call of flatCalls) {
    if (call.role === "edit" && call.rawTarget && !call.failed && (!call.span.diagnostics || call.span.diagnostics.path)) {
      pendingEditsByFile.set(call.rawTarget, call);
    } else if (call.role === "exec" && call.failed && pendingEditsByFile.size > 0) {
      for (const [filePath, editCall] of pendingEditsByFile.entries()) {
        let entry = editCyclesByFile.get(filePath);
        if (!call.callSignature) {
          editCyclesByFile.delete(filePath);
          continue;
        }
        if (!entry || entry.cycles.at(-1)?.failExec.callSignature !== call.callSignature) {
          entry = { filePath, shortFile: editCall.shortTarget || basenameLabel(filePath), cycles: [] };
          editRuns.push(entry);
          editCyclesByFile.set(filePath, entry);
        }
        entry.cycles.push({ edit: editCall, failExec: call });
      }
      pendingEditsByFile.clear();
    } else if (call.role === "exec" && !call.failed) {
      editCyclesByFile.clear();
      pendingEditsByFile.clear();
    }
  }
  for (const record of editRuns) {
    // One failed command can follow edits to several files or start a repeat streak.
    const cycles = record.cycles.filter(({ failExec }) => !doomLoopCoveredSpanIds.has(failExec.span.id));
    if (cycles.length < 3) continue;
    const spanIds: string[] = [];
    const turnIdSet = new Set<string>();
    let wastedDurationMs = 0;
    let wastedChars = 0;
    for (const cycle of cycles) {
      spanIds.push(cycle.edit.span.id, cycle.failExec.span.id);
      turnIdSet.add(cycle.edit.turn.id);
      turnIdSet.add(cycle.failExec.turn.id);
      wastedDurationMs += cycle.edit.durationMs + cycle.failExec.durationMs;
      wastedChars += cycle.edit.outputChars + cycle.failExec.outputChars;
    }
    for (const id of spanIds) doomLoopCoveredSpanIds.add(id);
    const firstEdit = cycles[0]!.edit;
    const lastFailCmd = cycles.at(-1)!.failExec.shortTarget;
    anomalies.push({
      rule: "editRetry",
      id: `doom-thrash:${record.filePath}:${firstEdit.span.id}`,
      kind: "doom_loop",
      severity: "critical",
      targetLabel: record.shortFile,
      primaryTurnId: firstEdit.turn.id,
      primaryTurnIndex: firstEdit.turn.turnIndex,
      primarySpanId: firstEdit.span.id,
      turnIds: [...turnIdSet],
      spanIds: [...new Set(spanIds)],
      count: cycles.length,
      estimatedTokens: Math.round(wastedChars / CHARS_PER_TOKEN_ESTIMATE),
      wastedDurationMs,
      detail: lastFailCmd
        ? `围绕 ${record.shortFile} 反复「修改 → 报错 (${lastFailCmd})」${cycles.length} 轮`
        : `围绕 ${record.shortFile} 反复修改并执行失败 ${cycles.length} 轮`,
    });
  }

  // 2. Tool / MCP Error Storms: >= 3 consecutive failed tool calls, or a tool failing >= 4 times (>= 50% rate).
  // Already attributed calls break a run. Never attach them to another diagnosis.
  const coveredErrorSpans = new Set<string>(doomLoopCoveredSpanIds);
  const unclaimedFailure = (item: FlatToolCall) => item.failed && !coveredErrorSpans.has(item.span.id);
  let errIdx = 0;
  while (errIdx < flatCalls.length) {
    if (!unclaimedFailure(flatCalls[errIdx]!)) {
      errIdx += 1;
      continue;
    }
    let endIdx = errIdx + 1;
    while (endIdx < flatCalls.length && unclaimedFailure(flatCalls[endIdx]!)) {
      endIdx += 1;
    }
    const burst = flatCalls.slice(errIdx, endIdx);
    if (burst.length >= 3) {
      for (const item of burst) coveredErrorSpans.add(item.span.id);
      const first = burst[0]!;
      const distinctTools = [...new Set(burst.map((item) => item.span.name))];
      const label = distinctTools.length === 1
        ? distinctTools[0]!
        : `${distinctTools[0]!} +${distinctTools.length - 1}`;
      const sampleErr = (first.span.error ?? "").replace(/\s+/g, " ").trim().slice(0, 96);
      anomalies.push({
        rule: "errors",
        id: `error-burst:${first.span.id}`,
        kind: "error_storm",
        severity: burst.length >= 5 ? "critical" : "warning",
        targetLabel: label,
        primaryTurnId: first.turn.id,
        primaryTurnIndex: first.turn.turnIndex,
        primarySpanId: first.span.id,
        turnIds: [...new Set(burst.map((item) => item.turn.id))],
        spanIds: burst.map((item) => item.span.id),
        count: burst.length,
        estimatedTokens: Math.round(
          burst.reduce((sum, item) => sum + item.outputChars, 0) / CHARS_PER_TOKEN_ESTIMATE,
        ),
        wastedDurationMs: burst.reduce((sum, item) => sum + item.durationMs, 0),
        detail: sampleErr
          ? `连续 ${burst.length} 次工具调用失败：${sampleErr}`
          : `连续 ${burst.length} 次工具调用执行报错`,
      });
    }
    errIdx = endIdx;
  }

  const statsByTool = new Map<string, { total: number; failed: number; runs: FlatToolCall[][] }>();
  let previous: FlatToolCall | undefined;
  for (const call of flatCalls) {
    const entry = statsByTool.get(call.span.name) ?? { total: 0, failed: 0, runs: [] };
    entry.total += 1;
    if (call.failed) entry.failed += 1;
    if (unclaimedFailure(call)) {
      if (previous?.span.name !== call.span.name) entry.runs.push([]);
      entry.runs.at(-1)!.push(call);
      previous = call;
    } else {
      previous = undefined;
    }
    statsByTool.set(call.span.name, entry);
  }
  for (const [toolName, stat] of statsByTool.entries()) {
    // The rate uses all executions, but only unclaimed failures supply evidence and impact.
    const uncovered = stat.runs.flat();
    if (stat.failed >= 4 && stat.failed / stat.total >= 0.5 && uncovered.length >= 2) {
      const first = uncovered[0]!;
      const ratePct = Math.round((stat.failed / stat.total) * 100);
      anomalies.push({
        rule: "errors",
        id: `error-tool:${toolName}:${first.span.id}`,
        kind: "error_storm",
        severity: ratePct >= 75 ? "critical" : "warning",
        targetLabel: toolName,
        primaryTurnId: first.turn.id,
        primaryTurnIndex: first.turn.turnIndex,
        primarySpanId: first.span.id,
        turnIds: [...new Set(uncovered.map((item) => item.turn.id))],
        spanIds: uncovered.map((item) => item.span.id),
        failureRuns: stat.runs.map((run) => run.map((item) => item.span.id)),
        count: uncovered.length,
        estimatedTokens: Math.round(
          uncovered.reduce((sum, item) => sum + item.outputChars, 0) / CHARS_PER_TOKEN_ESTIMATE,
        ),
        wastedDurationMs: uncovered.reduce((sum, item) => sum + item.durationMs, 0),
        detail: `${toolName} 累计报错 ${stat.failed}/${stat.total} 次（失败率 ${ratePct}%），其中 ${uncovered.length} 次未归入其他问题`,
      });
    }
  }

  anomalies.sort((left, right) => {
    if (left.severity !== right.severity) return left.severity === "critical" ? -1 : 1;
    const kindOrder: Record<SessionAnomalyKind, number> = {
      doom_loop: 0,
      error_storm: 1,
    };
    return (
      kindOrder[left.kind] - kindOrder[right.kind]
      || right.estimatedTokens - left.estimatedTokens
      || left.primaryTurnIndex - right.primaryTurnIndex
    );
  });

  const byTurnId = new Map<string, SessionAnomaly[]>();
  const bySpanId = new Map<string, SessionAnomaly[]>();
  for (const anomaly of anomalies) {
    for (const turnId of anomaly.turnIds) {
      const list = byTurnId.get(turnId) ?? [];
      list.push(anomaly);
      byTurnId.set(turnId, list);
    }
    for (const spanId of anomaly.spanIds) {
      const list = bySpanId.get(spanId) ?? [];
      list.push(anomaly);
      bySpanId.set(spanId, list);
    }
  }

  let penalty = 0;
  for (const anomaly of anomalies) {
    if (anomaly.kind === "doom_loop") penalty += anomaly.severity === "critical" ? 24 : 14;
    else penalty += anomaly.severity === "critical" ? 18 : 10;
  }
  const healthScore = Math.max(15, 100 - Math.min(85, penalty));

  return {
    anomalies,
    byTurnId,
    bySpanId,
    healthScore,
  };
}

/** Keep payloads, paths and error text out of the cross-session report. */
export function diagnoseTurns(turns: readonly DiagnosticTurn[]) {
  const largeOutputs: DiagnosticEvidence[] = [];
  const { anomalies, bySpanId } = analyzeSessionAnomalies(turns);
  const evidence = new Map<string, DiagnosticEvidence>();
  const times = new Map<string, number>();
  for (const turn of turns) {
    for (const span of turn.spans) {
      const outputChars = outputSize(span);
      const large = outputChars >= LARGE_OUTPUT_CHARS && isExecutableToolSpan(span);
      if (!large && !bySpanId.has(span.id)) continue;
      const startedAt = parseTimestampMs(span.startedAt);
      times.set(span.id, startedAt ?? parseTimestampMs(turn.startedAt) ?? 0);
      const item = {
        spanId: span.id, turnId: turn.id, turnIndex: turn.turnIndex, tool: span.name,
        failed: isSpanFailed(span), startedAt, endedAt: parseTimestampMs(span.endedAt),
        outputChars,
      };
      evidence.set(span.id, item);
      if (large) largeOutputs.push(item);
    }
  }
  const diagnostics: AgentDiagnostic[] = [];
  for (const { rule, severity, count, spanIds, failureRuns } of anomalies) {
    for (const ids of failureRuns ?? [spanIds]) {
      diagnostics.push({
        rule, severity, count: failureRuns ? ids.length : count, occurredAt: times.get(ids[0]!)!,
        evidence: ids.map((id) => evidence.get(id)!),
      });
    }
  }
  return { diagnostics, largeOutputs };
}

export function diagnosticImpact(findings: readonly AgentDiagnostic[]) {
  const spans = new Map<string, DiagnosticEvidence>();
  for (const finding of findings) for (const item of finding.evidence) spans.set(item.spanId, item);
  const intervals = [];
  let chars = 0;
  for (const item of spans.values()) {
    chars += item.outputChars;
    const { startedAt, endedAt } = item;
    if (startedAt !== null && endedAt !== null && endedAt >= startedAt && endedAt - startedAt <= 1_800_000) {
      intervals.push({ start: startedAt, end: endedAt });
    }
  }
  return {
    tokens: chars ? Math.round(chars / CHARS_PER_TOKEN_ESTIMATE) : null,
    duration: intervals.length ? mergeIntervals(intervals, 0).reduce((ms, i) => ms + i.end - i.start, 0) : null,
  };
}

/**
 * Identifies calls where a warm provider prompt cache was unexpectedly invalidated or rebuilt,
 * classifies the root cause (5m TTL expiry, model switch, compaction rebuild, or prefix mutation),
 * and quantifies the incremental USD penalty.
 */
export function analyzeCacheBustEvents(
  samples: readonly SessionContextSample[],
): CacheBustEvent[] {
  if (samples.length < 2) return [];
  const events: CacheBustEvent[] = [];

  for (let index = 1; index < samples.length; index += 1) {
    const prev = samples[index - 1]!;
    const curr = samples[index]!;
    const prevWarm = prev.cachedInputTokens + prev.cacheCreationInputTokens;
    const prevTotal = prev.inputTokens + prevWarm;
    const currTotal = curr.inputTokens + curr.cachedInputTokens + curr.cacheCreationInputTokens;

    if (prevTotal < 4_000 || currTotal < 4_000) continue;

    const explicitCacheRewrite =
      curr.cacheCreationInputTokens >= 4_000
      && prevWarm >= 4_000
      && curr.cacheCreationInputTokens >= currTotal * 0.35
      && curr.cachedInputTokens < prevWarm * 0.65;

    const implicitCacheDrop =
      curr.cacheCreationInputTokens === 0
      && prev.cachedInputTokens >= 6_000
      && prev.cachedInputTokens >= prevTotal * 0.45
      && curr.cachedInputTokens < prev.cachedInputTokens * 0.3
      && curr.inputTokens >= 5_000;

    if (!explicitCacheRewrite && !implicitCacheDrop) continue;

    const prevMs = parseTimestampMs(prev.occurredAt);
    const currMs = parseTimestampMs(curr.occurredAt);
    const idleGapMs = prevMs !== null && currMs !== null && currMs > prevMs ? currMs - prevMs : null;
    const fromModel = canonicalModelName(prev.model);
    const toModel = canonicalModelName(curr.model);

    let reason: CacheBustReason;
    if (currTotal < prevTotal * 0.6) {
      reason = "compaction_rebuild";
    } else if (fromModel && toModel && fromModel !== toModel) {
      reason = "model_switch";
    } else if (idleGapMs !== null && idleGapMs >= CACHE_TTL_EXPIRY_MS) {
      reason = "ttl_expired";
    } else {
      reason = "prefix_mutation";
    }

    const rebuiltTokens = curr.cacheCreationInputTokens > 0
      ? curr.cacheCreationInputTokens
      : Math.max(0, Math.min(prev.cachedInputTokens, curr.inputTokens) - curr.cachedInputTokens);

    if (rebuiltTokens < 2_500) continue;

    let extraCostUsd: number | null = null;
    const rate = lookupModelPrice(curr.model ?? prev.model);
    if (rate) {
      const warmRate = rate.cacheRead ?? rate.input * 0.1;
      const actualRate = curr.cacheCreationInputTokens > 0
        ? (rate.cacheWrite ?? rate.input * 1.25)
        : rate.input;
      const delta = ((actualRate - warmRate) * rebuiltTokens) / 1_000_000;
      if (delta > 0) extraCostUsd = delta;
    }

    events.push({
      sampleIndex: index,
      turnId: curr.turnId,
      turnIndex: curr.turnIndex,
      occurredAt: curr.occurredAt,
      reason,
      idleGapMs,
      fromModel,
      toModel,
      rebuiltTokens,
      previousCachedTokens: prev.cachedInputTokens,
      currentCachedTokens: curr.cachedInputTokens,
      extraCostUsd,
    });
  }

  return events;
}

interface RawSpanInterval {
  span: SessionTraceSpan;
  barKind: Exclude<WaterfallBarKind, "llm">;
  startMs: number;
  endMs: number;
  exactDurationMs: number | null;
}

function mergeIntervals(intervals: ReadonlyArray<{ start: number; end: number }>, tolerance = 10): Array<{ start: number; end: number }> {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (current.start <= last.end + tolerance) {
      last.end = Math.max(last.end, current.end);
    } else {
      merged.push({ ...current });
    }
  }
  return merged;
}

/**
 * Builds a multi-lane Turn & Span execution waterfall flamegraph model with critical-path
 * highlighting, parallel concurrency detection, and LLM inference vs tool execution attribution.
 */
export function buildTrajectoryWaterfall(
  turns: readonly SessionTurnDetail[],
  anomalyReport?: SessionAnomalyReport,
): TrajectoryWaterfallModel {
  const report = anomalyReport ?? analyzeSessionAnomalies(turns);
  const tracks: WaterfallTurnTrack[] = [];

  let totalWallDurationMs = 0;
  let totalLlmInferenceMs = 0;
  let totalToolBusyMs = 0;
  let totalParallelSavedMs = 0;
  let slowestCandidate: TrajectoryWaterfallModel["slowestBar"] = null;

  for (const turn of turns) {
    const visibleSpans = turn.spans.filter((span) => {
      const toolAttr = span.attributes.tool;
      if (toolAttr && typeof toolAttr === "object" && !Array.isArray(toolAttr)) {
        if ((toolAttr as Record<string, unknown>).executionEvidence === "static-only") return false;
      }
      if (span.kind === "tool") return true;
      const eventType = typeof span.attributes.eventType === "string" ? span.attributes.eventType : null;
      const category = tracePresentation({ kind: "event", eventType }).category;
      return category === "tool" || category === "collaboration";
    });

    const turnStartParsed = parseTimestampMs(turn.startedAt);
    const turnEndParsed = parseTimestampMs(turn.endedAt);
    let minTs = turnStartParsed ?? Infinity;
    let maxTs = turnEndParsed ?? -Infinity;

    for (const msg of turn.messages) {
      const ts = parseTimestampMs(msg.timestamp);
      if (ts !== null) {
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      }
    }
    for (const span of visibleSpans) {
      const s = parseTimestampMs(span.startedAt);
      const e = parseTimestampMs(span.endedAt);
      if (s !== null) {
        if (s < minTs) minTs = s;
        if (s > maxTs) maxTs = s;
      }
      if (e !== null) {
        if (e < minTs) minTs = e;
        if (e > maxTs) maxTs = e;
      }
    }

    const explicitTurnDuration = typeof turn.durationMs === "number" && turn.durationMs > 0
      ? turn.durationMs
      : (Number.isFinite(minTs) && Number.isFinite(maxTs) && maxTs > minTs ? maxTs - minTs : null);

    let exactSpanCount = 0;
    for (const span of visibleSpans) {
      const s = parseTimestampMs(span.startedAt);
      const e = parseTimestampMs(span.endedAt);
      if (s !== null && e !== null && e > s) exactSpanCount += 1;
    }

    const timingPrecision: "exact" | "estimated" =
      (visibleSpans.length === 0 && explicitTurnDuration !== null)
      || (visibleSpans.length > 0 && exactSpanCount >= Math.ceil(visibleSpans.length * 0.5))
        ? "exact"
        : "estimated";

    const baseStartMs = Number.isFinite(minTs) ? minTs : 0;
    const syntheticTotalMs = Math.max(explicitTurnDuration ?? 0, Math.max(1, visibleSpans.length + 1) * 1_000);
    const effectiveEndMs = explicitTurnDuration !== null && explicitTurnDuration > 0
      ? Math.max(Number.isFinite(maxTs) ? maxTs : baseStartMs + explicitTurnDuration, baseStartMs + explicitTurnDuration)
      : baseStartMs + syntheticTotalMs;
    const trackSpanMs = Math.max(1, effectiveEndMs - baseStartMs);

    const rawIntervals: RawSpanInterval[] = [];
    const slotCount = visibleSpans.length + 1;
    const slotWidthMs = trackSpanMs / Math.max(2, slotCount);

    for (let idx = 0; idx < visibleSpans.length; idx += 1) {
      const span = visibleSpans[idx]!;
      const role = classifyToolRole(span);
      const barKind: Exclude<WaterfallBarKind, "llm"> =
        role === "subagent" ? "subagent" : isExecutableToolSpan(span) ? "tool" : "event";
      const s = parseTimestampMs(span.startedAt);
      const e = parseTimestampMs(span.endedAt);
      if (s !== null && e !== null && e > s && Number.isFinite(minTs)) {
        const clampedStart = Math.max(baseStartMs, Math.min(effectiveEndMs, s));
        const clampedEnd = Math.max(clampedStart + 1, Math.min(effectiveEndMs, e));
        const exactDur = e - s;
        rawIntervals.push({
          span,
          barKind,
          startMs: clampedStart,
          endMs: clampedEnd,
          exactDurationMs: exactDur,
        });
        if (!slowestCandidate || exactDur > slowestCandidate.durationMs) {
          const target = extractSpanTarget(span);
          slowestCandidate = {
            turnId: turn.id,
            turnIndex: turn.turnIndex,
            spanId: span.id,
            label: target.shortTarget ? `${span.name} · ${target.shortTarget}` : span.name,
            durationMs: exactDur,
          };
        }
      } else {
        // Synthesize visual position when source format lacks sub-second span timestamps.
        const anchor = s !== null && Number.isFinite(minTs) && s >= baseStartMs && s < effectiveEndMs
          ? s
          : baseStartMs + (idx + 0.5) * slotWidthMs;
        const synthEnd = Math.min(effectiveEndMs, anchor + slotWidthMs * 0.72);
        rawIntervals.push({
          span,
          barKind,
          startMs: Math.min(anchor, synthEnd - 1),
          endMs: Math.max(anchor + 1, synthEnd),
          exactDurationMs: null,
        });
      }
    }

    rawIntervals.sort((a, b) => a.startMs - b.startMs || (b.endMs - b.startMs) - (a.endMs - a.startMs));

    // Assign non-overlapping lanes (max 6 visual lanes).
    const MAX_LANES = 6;
    const laneEnds: number[] = [];
    const spanLaneMap = new Map<string, number>();
    let maxConcurrency = rawIntervals.length > 0 ? 1 : 0;
    for (const item of rawIntervals) {
      let chosenLane = -1;
      for (let lane = 0; lane < laneEnds.length; lane += 1) {
        if (laneEnds[lane]! <= item.startMs + 15) {
          chosenLane = lane;
          laneEnds[lane] = item.endMs;
          break;
        }
      }
      if (chosenLane === -1) {
        if (laneEnds.length < MAX_LANES) {
          chosenLane = laneEnds.length;
          laneEnds.push(item.endMs);
        } else {
          let earliestLane = 0;
          for (let lane = 1; lane < laneEnds.length; lane += 1) {
            if (laneEnds[lane]! < laneEnds[earliestLane]!) earliestLane = lane;
          }
          chosenLane = earliestLane;
          laneEnds[earliestLane] = Math.max(laneEnds[earliestLane]!, item.endMs);
        }
      }
      const activeLanes = laneEnds.filter((end) => end > item.startMs + 15).length;
      if (activeLanes > maxConcurrency) maxConcurrency = activeLanes;
      spanLaneMap.set(item.span.id, chosenLane);
    }

    const exactIntervals = rawIntervals
      .filter((item) => item.exactDurationMs !== null)
      .map((item) => ({ start: item.startMs, end: item.endMs }));
    const mergedBusy = mergeIntervals(
      timingPrecision === "exact"
        ? exactIntervals
        : rawIntervals.map((item) => ({ start: item.startMs, end: item.endMs })),
    );

    const sumExactToolMs = rawIntervals.reduce((sum, item) => sum + (item.exactDurationMs ?? 0), 0);
    const exactBusyMs = mergeIntervals(exactIntervals).reduce((sum, seg) => sum + Math.max(0, seg.end - seg.start), 0);
    const parallelSavedMs = timingPrecision === "exact" ? Math.max(0, sumExactToolMs - exactBusyMs) : 0;

    const wallDurationMs = explicitTurnDuration !== null && explicitTurnDuration > 0
      ? Math.max(explicitTurnDuration, exactBusyMs)
      : (exactBusyMs > 0 ? exactBusyMs : null);
    const llmInferenceMs = wallDurationMs !== null ? Math.max(0, wallDurationMs - exactBusyMs) : null;

    if (wallDurationMs !== null) {
      totalWallDurationMs += wallDurationMs;
      totalToolBusyMs += exactBusyMs;
      totalLlmInferenceMs += llmInferenceMs ?? 0;
      totalParallelSavedMs += parallelSavedMs;
    }

    // Identify critical-path spans: within each merged busy cluster, pick the span with longest duration.
    const criticalSpanIds = new Set<string>();
    for (const cluster of mergedBusy) {
      let best: RawSpanInterval | null = null;
      for (const item of rawIntervals) {
        if (item.endMs < cluster.start || item.startMs > cluster.end) continue;
        const dur = item.endMs - item.startMs;
        if (!best || dur > best.endMs - best.startMs) best = item;
      }
      if (best && (best.endMs - best.startMs) >= trackSpanMs * 0.12) {
        criticalSpanIds.add(best.span.id);
      }
    }

    const bars: WaterfallSpanBar[] = [];

    // Synthesize LLM inference gap bars on lane 0 around merged busy tool clusters.
    const minLlmGapMs = Math.max(80, trackSpanMs * 0.045);
    let cursor = baseStartMs;
    let firstLlmAdded = false;
    const gapSegments: Array<{ start: number; end: number }> = [];
    for (const cluster of mergedBusy) {
      if (cluster.start - cursor >= minLlmGapMs) {
        gapSegments.push({ start: cursor, end: cluster.start });
      }
      cursor = Math.max(cursor, cluster.end);
    }
    if (effectiveEndMs - cursor >= minLlmGapMs || (mergedBusy.length === 0 && turn.messages.length > 0)) {
      gapSegments.push({ start: cursor, end: effectiveEndMs });
    }

    for (let gIdx = 0; gIdx < gapSegments.length; gIdx += 1) {
      const seg = gapSegments[gIdx]!;
      const segDur = seg.end - seg.start;
      const startRatio = Math.max(0, Math.min(1, (seg.start - baseStartMs) / trackSpanMs));
      const widthRatio = Math.max(0.018, Math.min(1 - startRatio, segDur / trackSpanMs));
      let ttftRatio: number | null = null;
      if (!firstLlmAdded && typeof turn.timeToFirstTokenMs === "number" && turn.timeToFirstTokenMs > 0 && wallDurationMs) {
        firstLlmAdded = true;
        if (turn.timeToFirstTokenMs <= segDur) {
          ttftRatio = Math.max(0.05, Math.min(0.95, turn.timeToFirstTokenMs / segDur));
        }
      } else {
        firstLlmAdded = true;
      }
      const modelLabel = turn.models?.[0] ? canonicalModelName(turn.models[0]) ?? turn.models[0] : "LLM";
      bars.push({
        id: `llm:${turn.id}:${gIdx}`,
        turnId: turn.id,
        spanId: null,
        kind: "llm",
        label: modelLabel,
        detail: gIdx === 0 && turn.timeToFirstTokenMs
          ? `TTFT ${turn.timeToFirstTokenMs}ms`
          : "Model inference",
        status: turn.status === "failed" && gIdx === gapSegments.length - 1 ? "failed" : "completed",
        lane: 0,
        startRatio,
        widthRatio,
        durationMs: timingPrecision === "exact" && wallDurationMs !== null ? Math.round(segDur) : null,
        ttftRatio,
        isCriticalPath: segDur >= trackSpanMs * 0.25,
        isBottleneck: false,
        anomalyKind: null,
      });
    }

    for (const item of rawIntervals) {
      const target = extractSpanTarget(item.span);
      const spanAnomalies = report.bySpanId.get(item.span.id);
      const startRatio = Math.max(0, Math.min(0.985, (item.startMs - baseStartMs) / trackSpanMs));
      const rawWidth = (item.endMs - item.startMs) / trackSpanMs;
      const widthRatio = Math.max(0.02, Math.min(1 - startRatio, rawWidth));
      const lane = spanLaneMap.get(item.span.id) ?? 0;
      bars.push({
        id: `span:${item.span.id}`,
        turnId: turn.id,
        spanId: item.span.id,
        kind: item.barKind,
        label: item.span.name,
        detail: target.shortTarget,
        status: item.span.status,
        lane,
        startRatio,
        widthRatio,
        durationMs: item.exactDurationMs,
        ttftRatio: null,
        isCriticalPath: criticalSpanIds.has(item.span.id),
        isBottleneck: false,
        anomalyKind: spanAnomalies?.[0]?.kind ?? null,
      });
    }

    bars.sort((a, b) => a.lane - b.lane || a.startRatio - b.startRatio);
    const maxLaneUsed = bars.reduce((max, bar) => Math.max(max, bar.lane), 0);

    tracks.push({
      turn,
      wallDurationMs,
      llmInferenceMs,
      toolBusyMs: exactBusyMs,
      parallelSavedMs,
      maxConcurrency,
      laneCount: bars.length > 0 ? maxLaneUsed + 1 : 1,
      timingPrecision,
      bars,
      anomalies: [...(report.byTurnId.get(turn.id) ?? [])],
    });
  }

  if (slowestCandidate) {
    for (const track of tracks) {
      if (track.turn.id !== slowestCandidate.turnId) continue;
      for (const bar of track.bars) {
        if (bar.spanId === slowestCandidate.spanId) {
          bar.isBottleneck = true;
        }
      }
    }
  }

  const denom = totalLlmInferenceMs + totalToolBusyMs;
  const llmSharePercent = denom > 0 ? Math.round((totalLlmInferenceMs / denom) * 100) : null;
  const toolSharePercent = llmSharePercent !== null ? 100 - llmSharePercent : null;

  return {
    turns: tracks,
    totalWallDurationMs,
    totalLlmInferenceMs,
    totalToolBusyMs,
    totalParallelSavedMs,
    llmSharePercent,
    toolSharePercent,
    slowestBar: slowestCandidate,
  };
}

function percentile(sortedValues: readonly number[], p: number): number | null {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[idx]!);
}

/**
 * Attributes a Session's context window footprint across 4 structural buckets
 * (System & Instructions, Tool & MCP Schemas, Dialogue & Reasoning, Tool Outputs),
 * ranks the top token-consuming tool spans, and correlates wire-level Gateway telemetry.
 */
export function analyzeContextAttribution({
  turns,
  samples,
  components,
  gatewayRequests,
  sessionRawId,
  sessionKey,
}: {
  turns: readonly SessionTurnDetail[];
  samples: readonly SessionContextSample[];
  components?: SessionContextComponents | null;
  gatewayRequests?: readonly GatewayRequestRecord[] | null;
  sessionRawId?: string | null;
  sessionKey?: string | null;
}): SessionContextAttribution {
  let peakPromptTokens = 0;
  let latestPromptTokens = 0;
  let minSampleTs = Infinity;
  let maxSampleTs = -Infinity;
  const sessionModels = new Set<string>();

  for (const sample of samples) {
    const prompt = sample.inputTokens + sample.cachedInputTokens + sample.cacheCreationInputTokens;
    if (prompt > peakPromptTokens) peakPromptTokens = prompt;
    latestPromptTokens = prompt;
    const ts = parseTimestampMs(sample.occurredAt);
    if (ts !== null) {
      if (ts < minSampleTs) minSampleTs = ts;
      if (ts > maxSampleTs) maxSampleTs = ts;
    }
    const model = canonicalModelName(sample.model);
    if (model) sessionModels.add(model);
  }

  for (const turn of turns) {
    const turnPrompt = turn.inputTokens + turn.cachedInputTokens + (turn.cacheCreationInputTokens ?? 0);
    if (turnPrompt > peakPromptTokens && samples.length === 0) {
      peakPromptTokens = turnPrompt;
      latestPromptTokens = turnPrompt;
    }
    const s = parseTimestampMs(turn.startedAt);
    const e = parseTimestampMs(turn.endedAt);
    if (s !== null && s < minSampleTs) minSampleTs = s;
    if (e !== null && e > maxSampleTs) maxSampleTs = e;
    for (const m of turn.models ?? []) {
      const canonical = canonicalModelName(m);
      if (canonical) sessionModels.add(canonical);
    }
  }

  // Correlate Gateway wire-level requests by explicit sessionId or time-window + canonical model.
  const matchedGateway: GatewayRequestRecord[] = [];
  if (gatewayRequests && gatewayRequests.length > 0) {
    const rawIdClean = sessionRawId?.trim() || null;
    const keyClean = sessionKey?.trim() || null;
    for (const req of gatewayRequests) {
      if (req.statusCode >= 400) continue;
      if (req.sessionId) {
        if (
          (rawIdClean && (req.sessionId === rawIdClean || req.sessionId.includes(rawIdClean)))
          || (keyClean && req.sessionId === keyClean)
        ) {
          matchedGateway.push(req);
        }
        continue;
      }
      if (
        Number.isFinite(minSampleTs)
        && Number.isFinite(maxSampleTs)
        && req.timestamp >= minSampleTs - 15_000
        && req.timestamp <= maxSampleTs + 30_000
      ) {
        const reqModel = canonicalModelName(req.upstreamModel) ?? canonicalModelName(req.requestedModel);
        if (reqModel && sessionModels.has(reqModel)) {
          matchedGateway.push(req);
        }
      }
    }
  }

  let gatewaySummary: CorrelatedGatewaySummary | null = null;
  let richestWireReq: GatewayRequestRecord | null = null;
  if (matchedGateway.length > 0) {
    const ttfts = matchedGateway
      .map((r) => r.ttftMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0)
      .sort((a, b) => a - b);
    const speeds = matchedGateway
      .map((r) => r.outputTokensPerSec)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    for (const req of matchedGateway) {
      if (!req.wirePrompt) continue;
      const reqSum =
        req.wirePrompt.systemChars
        + req.wirePrompt.toolSchemaChars
        + req.wirePrompt.dialogueChars
        + req.wirePrompt.toolResultChars;
      const bestSum = richestWireReq?.wirePrompt
        ? richestWireReq.wirePrompt.systemChars
          + richestWireReq.wirePrompt.toolSchemaChars
          + richestWireReq.wirePrompt.dialogueChars
          + richestWireReq.wirePrompt.toolResultChars
        : 0;
      if (reqSum > bestSum) richestWireReq = req;
    }
    gatewaySummary = {
      matchedRequests: matchedGateway.length,
      p50TtftMs: percentile(ttfts, 50),
      p95TtftMs: percentile(ttfts, 95),
      avgTokensPerSec: speeds.length > 0
        ? Math.round((speeds.reduce((sum, v) => sum + v, 0) / speeds.length) * 10) / 10
        : null,
      fallbackCount: matchedGateway.filter((r) => r.fallbackUsed).length,
      hasWireAttribution: richestWireReq !== null,
    };
  }

  // Collect trajectory message chars, span output chars, and top offenders.
  let dialogueChars = 0;
  let dialogueItemCount = 0;
  let toolOutputChars = 0;
  let toolCallArgChars = 0;
  let toolSpanCount = 0;
  const offenderCandidates: Array<{
    turn: SessionTurnDetail;
    span: SessionTraceSpan;
    targetLabel: string;
    charCount: number;
  }> = [];

  for (const turn of turns) {
    for (const msg of turn.messages) {
      dialogueChars += msg.content.length;
      dialogueItemCount += 1;
    }
    for (const span of turn.spans) {
      if (!isExecutableToolSpan(span)) {
        const eventType = typeof span.attributes.eventType === "string" ? span.attributes.eventType : null;
        if (tracePresentation({ kind: "event", eventType }).category === "reasoning") {
          dialogueChars += estimatePayloadChars(span.output, 80_000);
        }
        continue;
      }
      toolSpanCount += 1;
      const inChars = estimatePayloadChars(span.input, 80_000);
      const outChars = estimatePayloadChars(span.output, PAYLOAD_WALK_CHAR_CAP) + (span.error ? span.error.length : 0);
      toolCallArgChars += inChars;
      toolOutputChars += outChars;
      const combinedChars = inChars + outChars;
      if (combinedChars >= 600) {
        const target = extractSpanTarget(span);
        offenderCandidates.push({
          turn,
          span,
          targetLabel: target.shortTarget,
          charCount: combinedChars,
        });
      }
    }
  }

  let systemChars = 0;
  let systemItemCount = 0;
  let schemaChars = 0;
  let schemaItemCount = 0;

  if (components?.status === "ok") {
    for (const comp of components.components) {
      const textLen = comp.text?.length ?? 0;
      const listingCount = comp.items?.length ?? 0;
      if (
        comp.kind === "system_instructions"
        || comp.kind === "developer_instructions"
        || comp.kind === "skill_listing"
        || comp.kind === "agent_listing"
      ) {
        systemChars += textLen > 0 ? textLen : listingCount * 220;
        systemItemCount += Math.max(1, listingCount);
      } else {
        // tool_inventory, mcp_instructions, deferred_tools: each full JSON tool schema averages ~650 chars on the wire.
        schemaChars += textLen > 0 ? textLen : listingCount * 650;
        schemaItemCount += Math.max(1, listingCount);
      }
    }
  }

  let precision: "wire" | "derived" = "derived";
  let rawWeights: Record<ContextAttributionBucketId, { chars: number; items: number }>;

  if (richestWireReq?.wirePrompt) {
    precision = "wire";
    const wp = richestWireReq.wirePrompt;
    rawWeights = {
      system_and_instructions: { chars: wp.systemChars, items: systemItemCount || (wp.systemChars > 0 ? 1 : 0) },
      tool_and_mcp_schemas: { chars: wp.toolSchemaChars, items: wp.toolCount },
      dialogue_and_reasoning: { chars: wp.dialogueChars, items: wp.messageCount },
      tool_outputs: { chars: wp.toolResultChars, items: toolSpanCount },
    };
  } else {
    // When source logs do not store system/tool schema headers verbatim, infer unattributed baseline prompt prefix
    // from the first model call's prompt tokens minus Turn 1 user message + tool tokens!
    const firstSample = samples[0];
    const firstCallPromptTokens = firstSample
      ? firstSample.inputTokens + firstSample.cachedInputTokens + firstSample.cacheCreationInputTokens
      : 0;
    const firstTurnUserChars = turns[0]?.messages
      .filter((m) => m.role === "user")
      .reduce((sum, m) => sum + m.content.length, 0) ?? 0;
    const firstTurnUserTokens = Math.round(firstTurnUserChars / CHARS_PER_TOKEN_ESTIMATE);
    const inferredPrefixOverheadChars = Math.max(
      0,
      Math.round(Math.max(0, firstCallPromptTokens - firstTurnUserTokens - 300) * CHARS_PER_TOKEN_ESTIMATE),
    );

    if (systemChars + schemaChars < inferredPrefixOverheadChars) {
      const missingChars = inferredPrefixOverheadChars - (systemChars + schemaChars);
      if (systemChars === 0 && schemaChars === 0) {
        // Typical Claude Code / Codex baseline split: ~45% system/CLAUDE.md/AGENTS.md, ~55% tool + MCP schemas.
        systemChars = Math.round(missingChars * 0.45);
        schemaChars = missingChars - systemChars;
      } else if (schemaChars === 0) {
        schemaChars = missingChars;
      } else {
        systemChars += Math.round(missingChars * 0.4);
        schemaChars += missingChars - Math.round(missingChars * 0.4);
      }
    }

    rawWeights = {
      system_and_instructions: { chars: systemChars, items: systemItemCount },
      tool_and_mcp_schemas: { chars: schemaChars, items: schemaItemCount },
      dialogue_and_reasoning: { chars: dialogueChars + toolCallArgChars, items: dialogueItemCount },
      tool_outputs: { chars: toolOutputChars, items: toolSpanCount },
    };
  }

  const totalRawChars =
    rawWeights.system_and_instructions.chars
    + rawWeights.tool_and_mcp_schemas.chars
    + rawWeights.dialogue_and_reasoning.chars
    + rawWeights.tool_outputs.chars;

  const referencePromptTokens = peakPromptTokens > 0
    ? peakPromptTokens
    : latestPromptTokens > 0
      ? latestPromptTokens
      : Math.round(totalRawChars / CHARS_PER_TOKEN_ESTIMATE);

  const bucketOrder: ContextAttributionBucketId[] = [
    "tool_outputs",
    "dialogue_and_reasoning",
    "tool_and_mcp_schemas",
    "system_and_instructions",
  ];

  const buckets: ContextAttributionBucket[] = bucketOrder.map((id) => {
    const entry = rawWeights[id];
    const ratio = totalRawChars > 0 ? entry.chars / totalRawChars : 0;
    const estimatedTokens = referencePromptTokens > 0
      ? Math.round(referencePromptTokens * ratio)
      : Math.round(entry.chars / CHARS_PER_TOKEN_ESTIMATE);
    return {
      id,
      estimatedTokens,
      sharePercent: Math.round(ratio * 1_000) / 10,
      itemCount: entry.items,
    };
  });

  const topOffenders: ContextTopOffender[] = offenderCandidates
    .sort((left, right) => right.charCount - left.charCount)
    .slice(0, 6)
    .map((item) => {
      const estimatedTokens = Math.max(1, Math.round(item.charCount / CHARS_PER_TOKEN_ESTIMATE));
      const denom = Math.max(referencePromptTokens, estimatedTokens, 1);
      return {
        id: item.span.id,
        turnId: item.turn.id,
        turnIndex: item.turn.turnIndex,
        spanId: item.span.id,
        toolName: item.span.name,
        targetLabel: item.targetLabel,
        charCount: item.charCount,
        estimatedTokens,
        shareOfPeakPercent: Math.min(100, Math.round((estimatedTokens / denom) * 1_000) / 10),
        status: item.span.status,
      };
    });

  return {
    precision,
    referencePromptTokens,
    buckets,
    topOffenders,
    gateway: gatewaySummary,
  };
}
