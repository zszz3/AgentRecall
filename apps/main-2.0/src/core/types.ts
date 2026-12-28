import type {
  AgentRecallInvocationSurface,
  SessionInvocationSurfaceFilter,
} from "../shared/runtime-invocation";

export type { SessionInvocationSurfaceFilter } from "../shared/runtime-invocation";

export type SessionSource =
  | "claude-cli"
  | "claude-app"
  | "codex-cli"
  | "codex-app"
  | "tclaude-cli"
  | "tcodex-cli"
  | "codebuddy-cli"
  | "workbuddy-cli"
  | "codewiz-cli"
  | "openclaw"
  | "hermes"
  | "opencode-cli"
  | "zcode-cli"
  | "cursor-agent"
  | "trae"
  | "qoder"
  | "qoder-ide"
  | "pi-cli"
  | "pi-desktop"
  | "omp-cli"
  | "deepseek-cli"
  | "kimi-cli"
  | "qwen-code"
  | "gemini-cli"
  | "antigravity"
  | "antigravity-cli";
export type SessionFormat = "claude" | "codex" | "codebuddy" | "workbuddy" | "codewiz" | "openclaw" | "hermes" | "opencode" | "zcode" | "cursor" | "trae" | "qoder" | "pi" | "pi-desktop" | "deepseek" | "kimi" | "qwen" | "gemini" | "antigravity" | "antigravity-cli";
export type SessionSortBy = "smart" | "activity" | "created";
export type EnvironmentKind = "local" | "wsl" | "ssh";
export type EnvironmentSyncState = "idle" | "syncing" | "watching" | "polling" | "disconnected" | "error";
export type SshAuthMode = "none" | "identityFile" | "password";

export interface SessionEnvironment {
  id: string;
  kind: EnvironmentKind;
  label: string;
  wslDistribution?: string | null;
  hostAlias: string | null;
  host: string | null;
  user: string | null;
  port: number | null;
  authMode: SshAuthMode;
  identityFile: string | null;
  /** Total collection command timeout; older environment snapshots use 90 seconds. */
  collectionTimeoutSeconds?: number;
  /** Collection output buffer in MiB; older environment snapshots use 128 MiB. */
  collectionMaxBufferMiB?: number;
  enabled: boolean;
  syncState: EnvironmentSyncState;
  lastSyncedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EnvironmentUpsertInput {
  id?: string;
  kind: EnvironmentKind;
  label: string;
  wslDistribution?: string | null;
  hostAlias?: string | null;
  host?: string | null;
  user?: string | null;
  port?: number | null;
  authMode?: SshAuthMode;
  identityFile?: string | null;
  password?: string | null;
  collectionTimeoutSeconds?: number;
  collectionMaxBufferMiB?: number;
  enabled?: boolean;
}

export interface SessionMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  index: number;
  sourceTurnId?: string | null;
  phase?: "commentary" | "final_answer" | null;
  attachments?: SessionAttachment[];
}

export type SessionAttachmentStatus = "available" | "unsafe" | "missing" | "too_large";
export type SessionAttachmentPreviewKind = "image" | "pdf" | "text" | "file";

export interface SessionAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
  previewKind: SessionAttachmentPreviewKind;
  status: SessionAttachmentStatus;
  source?: {
    kind: "inline" | "path";
    value: string;
  };
  remoteObjectKey?: string;
  sha256?: string;
}

export type SshSearchCheckpoint = {
  digest: string;
  count: number;
};

export interface SshSearchUpdate {
  previousDigest: string | null;
  digest: string;
  offset: number;
  messages: Array<Pick<SessionMessage, "role" | "content">>;
}

export interface SessionMessageEvent {
  index: number;
  timestamp: number;
}

export type MigrationAgent = "claude" | "codex" | "codebuddy" | "codewiz" | "cursor" | "deepseek" | "omp";
// Local migration sources are independent of remote session sync support.
export type MigrationSourceAgent = MigrationAgent | "zcode" | "antigravity";
export type MigrationTarget = MigrationAgent | "tclaude" | "tcodex" | "zcode" | "antigravity";
export type RemoteSessionAgent = MigrationAgent | "hermes" | "pi";
export type SessionMigrationStrategy = "complete" | "ai-compressed" | "locally-truncated";
export type SessionMigrationStage = "reading" | "compressing" | "writing" | "indexing" | "launching";

// Granular progress emitted from inside the AI compression loop. The compressor
// summarizes the transcript chunk-by-chunk, then makes one final handoff call;
// each completed unit reports back so the UI can render a percentage.
export type MigrationCompressionPhase = "chunk" | "handoff";

export interface MigrationCompressionEvent {
  // Number of chunk summaries completed so far (0..totalChunks). Monotonic
  // whether chunks are summarized sequentially or concurrently, so the percent
  // bar never moves backwards. Reaches totalChunks when the final handoff begins.
  completed: number;
  // Number of chunk-summary calls (>=1); the final handoff is the +1th unit.
  totalChunks: number;
  phase: MigrationCompressionPhase;
}

export interface PortableSession {
  sourceSessionKey: string;
  sourceSessionId?: string;
  sourceAgent: RemoteSessionAgent | MigrationSourceAgent;
  title: string;
  projectPath: string;
  startedAt: string;
  messages: SessionMessage[];
  turnBoundaries?: number[];
  isSubagent?: boolean;
  parentSessionId?: string | null;
  subagentDepth?: number;
  subagentPath?: string;
  subagents?: PortableSession[];
}

export interface SessionMigrationProgress {
  sessionKey: string;
  target: MigrationTarget;
  stage: SessionMigrationStage;
  // 0-100 progress within the current stage. Only meaningful during
  // "compressing" (the only stage with multiple discrete units of work).
  percent?: number;
  // Structured compression detail; the renderer localizes this into text.
  compression?: MigrationCompressionEvent;
}

export interface SessionMigrationResult {
  operationId?: string;
  target: MigrationTarget;
  targetSessionId: string;
  targetFilePath: string;
  strategy: SessionMigrationStrategy;
  resumeCommand: string;
  indexed: boolean;
  launched: boolean;
  restoredSubagentCount?: number;
  warning?: string;
  completedStages?: SessionMigrationStage[];
  partial?: boolean;
}

export interface SessionMigrationRequest {
  sessionKey: string;
  target: MigrationTarget;
  targetProjectPath?: string;
  throughTurnId?: string;
  targetEnvironmentId?: string;
}

export interface SessionMigrationRecord {
  id: string;
  sourceSessionKey: string;
  sourceAgent: RemoteSessionAgent | MigrationSourceAgent;
  targetAgent: MigrationTarget;
  targetSessionId: string;
  targetFilePath: string;
  strategy: SessionMigrationStrategy;
  createdAt: number;
}

export type SessionTraceKind = "tool_call" | "tool_result" | "event";
export type SessionTraceStatus = "running" | "completed" | "failed" | "aborted" | "unknown";
export type SessionTraceCategory = "tool" | "lifecycle" | "reasoning" | "collaboration" | "annotation" | "context";
export type SessionTraceVisibility = "timeline" | "turn_summary" | "hidden";
export type CodexTraceEventType =
  | "codex.turn.started"
  | "codex.turn.completed"
  | "codex.turn.aborted"
  | "codex.function_call"
  | "codex.custom_tool"
  | "codex.local_shell"
  | "codex.command_execution"
  | "codex.dynamic_tool"
  | "codex.mcp_tool"
  | "codex.tool_search"
  | "codex.web_search"
  | "codex.image_generation"
  | "codex.image_view"
  | "codex.extension.sleep"
  | "codex.file_change"
  | "codex.reasoning_summary"
  | "codex.plan"
  | "codex.review.entered"
  | "codex.review.exited"
  | "codex.goal.updated"
  | "codex.context.compaction"
  | "codex.collaboration.tool"
  | "codex.collaboration.activity"
  | "codex.collaboration.message"
  | "codex.thread.settings"
  | "codex.thread.rolled_back";

export interface SessionTraceEvent {
  index: number;
  kind: SessionTraceKind;
  source: SessionFormat;
  title: string;
  detail: string;
  timestamp: string;
  callId?: string | null;
  eventType?: string | null;
  status?: SessionTraceStatus | null;
  sourceTurnId?: string | null;
  attributes?: Record<string, unknown>;
}

export type CodexHistoryMode = "legacy" | "paginated";

export interface CodexMessageProvenance {
  messageIndex: number;
  sourceRecordId: string | null;
}

export interface CodexIncrementalState {
  historyMode: CodexHistoryMode;
  messageProvenance: CodexMessageProvenance[];
  activeTurnIds: string[];
  toolCallState?: import("./session-loaders/codex-tool-calls").CodexToolCallCollectorState;
  agentPath?: string | null;
  pendingInterAgentCommunication?: {
    triggerTurn: boolean;
  };
}

export type SessionTurnStatus = "running" | "completed" | "failed" | "aborted";

export interface SessionTurnSummary {
  id: string;
  turnIndex: number;
  sourceMessageIndex: number | null;
  sourceTurnId?: string | null;
  agentTriggered?: boolean;
  subagentExecutionStart?: boolean;
  synthetic: boolean;
  status: SessionTurnStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationMs?: number | null;
  timeToFirstTokenMs?: number | null;
  abortReason?: string | null;
  userPreview: string;
  assistantPreview: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  /** Estimated USD cost for this Turn based on model API rates, or null when unpriced. */
  estimatedCostUsd?: number | null;
  /** Distinct model identifiers used during this Turn, ordered by token share. */
  models?: string[];
  errorCount: number;
  toolNames: string[];
  messageCount: number;
  spanCount: number;
}

export interface SessionTurnMessage {
  messageIndex: number;
  sourceMessageIndex: number | null;
  role: SessionMessage["role"];
  content: string;
  timestamp: string;
  sourceTurnId?: string | null;
  phase?: SessionMessage["phase"];
  attachments?: SessionAttachment[];
}

/**
 * One model call of a Session: the prompt tokens it sent, split the way the provider billed them,
 * the tokens it returned, and the Turn that was running when it happened.
 */
export interface SessionContextSample {
  /** Null when the call happened before the first Turn with a start time. */
  turnId: string | null;
  turnIndex: number | null;
  occurredAt: string;
  /** Prompt tokens not read from or written to the provider's cache. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  model?: string | null;
  estimatedCostUsd?: number | null;
  /** Context window the agent reported for this call's Turn; absent when the agent does not report one. */
  reportedWindow?: number;
}

export interface SessionTraceSpan {
  id: string;
  parentSpanId: string | null;
  spanIndex: number;
  kind: "tool" | "event";
  name: string;
  status: "running" | "completed" | "failed" | "aborted" | "unknown";
  startedAt: string | null;
  endedAt: string | null;
  callId: string | null;
  /** Compact comparisons for trajectory previews, independent of display truncation. */
  diagnostics?: {
    inputKey: string | null;
    resultKey: string | null;
    path: string | null;
    outputChars: number;
  };
  input: Record<string, unknown> | null;
  output: Record<string, unknown> | null;
  error: string | null;
  attributes: Record<string, unknown>;
}

export interface SessionTurnDetail extends SessionTurnSummary {
  messages: SessionTurnMessage[];
  spans: SessionTraceSpan[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Tokens written to a provider prompt cache. Omitted by sources that do not report cache writes. */
  cacheCreationInputTokens?: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  /** Estimated USD cost across priced calls in this scope, omitted/null when unpriced. */
  estimatedCostUsd?: number | null;
}

/** One part of the system prompt that changed, with a few of its changed lines. */
export interface PromptEdit {
  /** A project instruction file, a list the agent writes into its prompt, or anything else in it. */
  part: "file" | "models" | "toolCatalog" | "skills" | "other";
  /** Name of the instruction file as the prompt shows it. */
  file?: string;
  added: number;
  removed: number;
  /** The first changed lines, shortened around the difference and marked `- ` or `+ `. */
  lines: string[];
  /** The tool call that wrote the change, when this session made it. */
  callId?: string;
}

/** What the agent changed at the start of its request since the previous model call. */
export interface ModelCallChange {
  toolsAdded?: number;
  toolsRemoved?: number;
  /** Tools whose definition was replaced; they count as neither added nor removed. */
  toolsUpdated?: number;
  /** Names of the first updated tools or, when none was updated, of the first added ones. */
  toolNames?: string[];
  /** The tool call that loaded the added tools. */
  loadedBy?: string;
  /** Provider the call went through, recorded with added tools: providers differ in what that does to the cache. */
  route?: string;
  /** Changed parts of the system prompt, as the source names them. */
  sections?: string[];
  edits?: PromptEdit[];
  /** The same model is now reached through another provider. */
  provider?: boolean;
}

export interface TokenUsageEvent extends TokenUsage {
  timestamp: number;
  dedupeKey: string;
  sourceTurnId?: string | null;
  /** Raw model identifier recorded by the source for this call, when available. */
  model?: string | null;
  /** The subagent conversation this call belongs to when the source stores it inside its parent session. */
  conversationId?: string;
  /** Present only when the source records that something changed. */
  contextChange?: ModelCallChange;
}

export interface IndexedSession {
  sessionKey: string;
  rawId: string;
  source: SessionSource;
  projectPath: string;
  filePath: string;
  originalTitle: string;
  firstQuestion: string;
  timestamp: number;
  fileMtimeMs: number;
  fileSize: number;
  prUrl: string | null;
  prNumber: number | null;
  gitBranch?: string | null;
  tokenUsage?: TokenUsage;
  environmentId?: string;
  storageEnvironmentId?: string;
  environmentKind?: EnvironmentKind;
  environmentLabel?: string;
  isSubagent?: boolean;
  parentSessionId?: string | null;
  forkedFromId?: string | null;
  /** Exclusive source rollout record boundary, not a visible Turn index. */
  forkedFromOrdinalExclusive?: number | null;
}

export interface IndexedSessionFileState {
  sessionKey: string;
  source: SessionSource;
  filePath: string;
  fileMtimeMs: number;
  fileSize: number;
  contentIndexedMtimeMs: number;
  contentIndexedSize: number;
  turnDerivationCurrent: boolean;
  indexedAt: number;
}

/** Source metadata can change without changing the conversation file. */
export type SessionSourceMetadata = Pick<IndexedSession, "filePath" | "rawId" | "source" | "timestamp"> & {
  originalTitle: string | null;
};

/** A checked, message-only suffix; commit it against the exact source cursor. */
export interface SessionMessageAppend {
  expectedSize: number;
  expectedMtimeMs: number;
  turnIndex: number;
  rawEventIndex: number;
}

export interface LoadedSession {
  messageAppend?: SessionMessageAppend;
  session: IndexedSession;
  messages: SessionMessage[];
  tokenEvents?: TokenUsageEvent[];
  traceEvents?: SessionTraceEvent[];
  codexIncrementalState?: CodexIncrementalState;
  executionEnvironmentHint?: {
    kind: "ssh";
    label: string;
    hostAlias: string;
  };
}

export type SessionSourceFilter = SessionSource | "claude" | "codex" | "all";
/** Automated tasks are kept separate from confirmed AgentRecall invocations. */
export type SessionOriginFilter = "ordinary" | "agentrecall" | "automatic" | "all";
/** Model spend row and the exact time window displayed by the workbench. */
export interface SessionModelFilter {
  model: string;
  range: SessionStats["range"];
}

export interface SearchOptions {
  /** Local CLI and MCP knowledge search, independent of desktop list ordering. */
  agentSearch?: boolean;
  /** Native IDs of the conversation asking. Its own text matches its query, so it is listed last. */
  callerSessionIds?: readonly string[];
  modelUsage?: SessionModelFilter;
  query?: string;
  tag?: string;
  projectPath?: string;
  environmentId?: string | "all";
  source?: SessionSourceFilter;
  liveStatus?: "open" | "closed";
  liveSessionKeys?: string[];
  visibility?: "default" | "favorites" | "hidden";
  sortBy?: SessionSortBy;
  dateFrom?: number;
  dateTo?: number;
  limit?: number;
  offset?: number;
  excludeSubagents?: boolean;
  excludeEmptyCodexSessions?: boolean;
  prioritizeFavorites?: boolean;
  origin?: SessionOriginFilter;
  invocationSurface?: SessionInvocationSurfaceFilter;
}

export interface ProjectQueryOptions {
  excludeSubagents?: boolean;
  environmentId?: string;
  origin?: SessionOriginFilter;
}

export interface TagListOptions {
  environmentId?: string;
  projectPath?: string;
  projectEnvironmentId?: string;
  excludeSubagents?: boolean;
}

export interface ProjectTagEntry {
  environmentId: string;
  projectPath: string;
  tags: string[];
}

export type ProjectLabelKind = "path" | "codex-task-title" | "codex-task-untitled";

export interface ProjectSummary {
  path: string;
  label: string;
  labelKind: ProjectLabelKind;
  labelSuffix: string | null;
  sessionCount: number;
  environmentId: string;
  environmentLabel: string;
  createdAt: number;
  lastActivityAt: number;
}

/** Aggregated usage for one model inside a Session, ordered by token share. */
export interface SessionModelUsage {
  model: string;
  calls: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

export interface SessionSearchResult extends IndexedSession {
  environmentId: string;
  environmentKind: EnvironmentKind;
  environmentLabel: string;
  tokenUsage: TokenUsage;
  /** Per-model usage breakdown for this Session, ordered by total tokens descending. */
  models?: SessionModelUsage[];
  customTitle: string | null;
  displayTitle: string;
  favorited: boolean;
  hidden: boolean;
  sourceAvailable?: boolean;
  availableSources?: SessionSource[];
  tags: string[];
  matchSnippet: string | null;
  lastOpenedAt: number | null;
  lastResumedAt: number | null;
  lastActivityAt: number;
  messageCount: number;
  aiSummary: string | null;
  aiSummaryStale: boolean;
  summaryContentDigest?: string | null;
  matchHits?: SessionMatchHit[];
  messageMatchCount?: number;
  metadataMatch?: "title" | "project" | "summary" | null;
  bestTurn?: SessionTurnMatch | null;
  turnMatchCount?: number;
  createdByAgentRecall?: boolean;
  runtimeInvocations?: RuntimeInvocationSummary[];
}

/** Runtime invocation history attached to an indexed Session. */
export interface RuntimeInvocationSummary {
  /** Durable invocation identifier. */
  invocationId: string;
  /** Caller surface, including unknown future values preserved as text. */
  surface: string;
  /** Optional caller role. */
  role: string | null;
  /** Exact owner identifiers for returning to the source page. */
  ownerReference: Record<string, string>;
  /** Runtime that owns the native Session. */
  runtimeId: string;
  /** Optional Runtime channel. */
  channelId: string | null;
  /** Execution environment containing the Session. */
  environmentId: string;
  /** Terminal or in-progress invocation state. */
  status: "pending" | "completed" | "failed" | "cancelled" | "timed_out";
  /** Unix epoch timestamp when dispatch started. */
  startedAt: number;
  /** Unix epoch timestamp when dispatch reached a terminal state. */
  finishedAt: number | null;
  /** Whether this invocation created or continued the Session. */
  relation: "created" | "continued";
  /** Native Runtime Session identifier. */
  runtimeSessionId: string;
  /** Optional native Runtime Turn identifier. */
  runtimeTurnId: string | null;
}

/** Outcome of resolving a business record to its Runtime Session. */
export type RuntimeInvocationSessionResolution =
  | { status: "found"; session: SessionSearchResult }
  | { status: "not_indexed"; invocationId: string }
  | {
      status: "no_session_reference";
      invocationId: string;
      invocationStatus: RuntimeInvocationSummary["status"];
    }
  | { status: "not_recorded" };

/** Exact ledger selector used to navigate from a business record to its Runtime Session. */
export interface RuntimeInvocationLookup {
  invocationId?: string;
  surface?: AgentRecallInvocationSurface;
  role?: string;
  ownerReference?: Record<string, string>;
}

export interface SessionMatchHit {
  messageIndex: number;
  role: SessionMessage["role"];
  timestamp: string;
  snippet: string;
  matchedTerms: string[];
  turnId?: string;
  turnIndex?: number;
}

export interface SessionTurnMatch {
  turnId: string;
  turnIndex: number;
  sourceMessageIndex: number | null;
  startedAt: number | null;
  snippet: string;
  matchedTerms: string[];
}

export interface SessionSearchPage {
  sessions: SessionSearchResult[];
  totalCount: number;
  hasMore: boolean;
  /** Counts for each origin under the active non-origin filters. */
  originCounts: {
    ordinary: number;
    agentRecall: number;
    automatic: number;
    all: number;
  };
  /** AgentRecall-created Session counts under active non-origin and non-surface filters. */
  invocationSurfaceCounts: Record<SessionInvocationSurfaceFilter, number>;
}

export interface SessionStatsSummary extends TokenUsage {
  sessionCount: number;
  messageCount: number;
}

export interface SessionSourceStats extends SessionStatsSummary {
  source: SessionSource;
}

export interface SessionPeriodModelStats extends TokenUsage {
  model: string;
  sessionCount: number;
  callCount: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  /** Total tool execution spans across prompt turns attributed to this model in the period. */
  toolCallCount?: number;
  /** Number of prompt turns that finished cleanly without failed status or tool errors. */
  cleanTurnCount?: number;
  /** Number of prompt turns evaluated for behavioral health metrics. */
  evaluatedTurnCount?: number;
  /** Average active Turn duration in milliseconds across measured turns for this model. */
  avgTurnDurationMs?: number | null;
}

export interface SessionDailyTokenUsage extends TokenUsage {
  dayStart: number;
  dayEndExclusive: number;
}

export type SessionStatsPeriod = "today" | "sevenDay" | "thirtyDay" | "allTime";
export type SessionStatsTrendGranularity = "day" | "week" | "month";

export interface SessionStatsOptions {
  period?: SessionStatsPeriod;
  /** Daily history for the V2 workbench; independent of summary period. */
  dailyHistoryDays?: 7 | 30 | 90 | 180 | 365;
  excludeSubagents?: boolean;
  origin?: SessionOriginFilter;
  /** Includes per-session context sparklines, subagent cost attribution, and global tool/MCP telemetry for the Observability page. */
  includeObservability?: boolean;
}

export interface SessionStatsTrendBucket {
  start: number;
  end: number;
  label: string;
  totalTokens: number;
}

export interface SessionStatsTrend {
  period: SessionStatsPeriod;
  granularity: SessionStatsTrendGranularity | null;
  buckets: SessionStatsTrendBucket[];
}

export interface HarnessScorePart {
  key: "cache" | "lean" | "pace" | "reliable";
  points: number;
  maxPoints: number;
}

export interface HarnessDiagnosticTag {
  key:
    | "cache-friendly"
    | "cache-misses"
    | "lean-start"
    | "heavy-baseline"
    | "fast-bloat"
    | "pause-5m-window"
    | "frequent-compact";
  tone: "good" | "warn" | "info";
  value: number;
}

export interface HarnessCompactionTune {
  currentThresholdTokens: number;
  recommendedThresholdTokens: number;
  windowTokens: number;
  estimatedSavingsPercent: number;
  estimatedSavingsUsd: number;
  currentCompactions: number;
  recommendedCompactions: number;
  configSnippet: string | null;
  curve: Array<{
    thresholdTokens: number;
    estimatedCostUsd: number;
    compactions: number;
  }>;
}

export interface HarnessCacheTtlTune {
  recommendedTtl: "5m" | "1h";
  cost5mUsd: number;
  cost1hUsd: number;
  estimatedSavingsUsd: number;
  estimatedSavingsPercent: number;
}

export interface HarnessObservabilityCard {
  harnessId: string;
  label: string;
  iconSource: SessionSource;
  sessionCount: number;
  callCount: number;
  topModels: string[];
  windowTokens: number;
  /** Turn-1 cold-start prompt footprint (system prompt + rules + built-in & MCP tool schemas). */
  baselineTokens: number;
  medianPromptTokens: number;
  p90PromptTokens: number;
  peakPromptTokens: number;
  peakFillPercent: number;
  /** Median positive token delta added per model call within a session. */
  medianGrowthTokens: number;
  compactionCount: number;
  cacheHitPercent: number | null;
  cleanTurnPercent: number | null;
  pauseProfile: {
    quickUnder5mPercent: number;
    pause5mTo1hPercent: number;
    awayOver1hPercent: number;
  } | null;
  /** Composite 0–100 Harness context & loop architecture score. */
  score: number;
  subScores: HarnessScorePart[];
  tags: HarnessDiagnosticTag[];
  compactionTune: HarnessCompactionTune | null;
  cacheTtlTune: HarnessCacheTtlTune | null;
  estimatedCostUsd?: number;
  cacheSavingsUsd?: number;
}

/**
 * Why a call lost the cache its predecessor had built, checked in this order: a different model never
 * shares a cache, a gap longer than the lifetime observed for that agent and model lets it expire, and any
 * other loss happened mid-conversation.
 */
export type CacheBreakCause = "model-switch" | "idle-expired" | "prefix-changed";

/** A main-conversation call whose cached prefix collapsed although its prompt did not shrink. */
export interface ObservabilityCacheBreak {
  /** 1-based position in its conversation. */
  callIndex: number;
  occurredAtMs: number;
  /** Time since the previous main-conversation call. */
  gapMs: number;
  cause: CacheBreakCause;
  /** The inline subagent conversation the call belongs to; null for the session's own. */
  conversationId: string | null;
  contextChange: ModelCallChange | null;
  /** Tokens of the previous prompt and reply that are missing from this prompt. */
  removedTokens: number;
  previousCachedTokens: number;
  previousCostUsd: number;
  /** How long this agent and model have been keeping their cache. */
  lifetimeMs: number;
  model: string | null;
  previousModel: string | null;
  promptTokens: number;
  cachedTokens: number;
  /** Prefix the call could have reused: the smaller of this prompt and the previous one. */
  expectedCachedTokens: number;
  costUsd: number;
  /** Median cost of the session's other main-conversation calls; null when there are none. */
  typicalCostUsd: number | null;
  /** Price of the lost prefix at the rate actually paid minus the cache-read rate; 0 for a model without a known price. */
  extraCostUsd: number;
}

/** One main session active in the observed period; its subagents are merged into it. */
export interface ObservabilitySessionRow {
  sessionKey: string;
  rawId: string;
  source: SessionSource;
  harnessId: string;
  harnessLabel: string;
  iconSource: SessionSource;
  title: string;
  projectPath: string;
  lastActivityAt: number;
  primaryModel: string | null;
  windowTokens: number;
  /** Prompt size of the first main-conversation call in the period. */
  baselinePromptTokens: number;
  /** Median prompt growth between consecutive non-compacting calls. */
  medianGrowthTokens: number;
  peakPromptTokens: number;
  latestPromptTokens: number;
  peakFillPercent: number;
  callCount: number;
  compactionCount: number;
  /** Cached share of prompt tokens after the first call; null when the source reports no cache reads at all. */
  steadyCacheHitPercent: number | null;
  /** Prompt tokens across all main-session calls, and the cached share of them. */
  promptTokens: number;
  cachedPromptTokens: number;
  /** Empty when the source reports no cache reads, because a miss cannot be told from missing data. */
  cacheBreaks: ObservabilityCacheBreak[];
  /** Main-session estimated cost only; subagent cost is in `subagentCostUsd`. */
  estimatedCostUsd: number;
  /** Main plus subagent cost split by canonical model, summing to `estimatedCostUsd + subagentCostUsd`. */
  costByModel: Array<{ model: string; costUsd: number }>;
  turnCount: number;
  /** Turns that ended in an error without an answer; a tool error the agent recovered from does not count. */
  errorTurnCount: number;
  interruptedTurnCount: number;
  toolCallCount: number;
  toolErrorCount: number;
  /** Calls after the first in diagnosed consecutive repeat runs. */
  repeatedToolCallCount: number;
  subagentCount: number;
  subagentTotalTokens: number;
  subagentCostUsd: number;
  /** Chronological prompt token sizes (up to 32 points) for sparkline rendering. */
  points: number[];
}

/** Tool usage within one scope: a harness id, or `"all"` for every harness combined. */
export interface ObservabilityToolStat {
  scope: string;
  name: string;
  /** MCP server name parsed from `mcp__server__tool` or `server:tool`; null for built-in tools. */
  mcpServer: string | null;
  callCount: number;
  errorCount: number;
  timedCallCount: number;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  estimatedOutputTokens: number;
}

export interface AgentObservabilityDetail {
  sessions: ObservabilitySessionRow[];
  tools: ObservabilityToolStat[];
  /** True when the period had more model calls than the analysis reads; the oldest calls were skipped. */
  callLimitReached: boolean;
}

/**
 * Health input for the agents used most recently, independent of any period: each agent covers its
 * own latest main sessions long enough to score, so a rarely used agent is judged on the same number
 * of sessions as a busy one.
 */
export interface RecentAgentObservability {
  agents: Array<{
    harnessId: string;
    /** Newest first; `detail.sessions` holds only these sessions. */
    sessionKeys: string[];
    detail: AgentObservabilityDetail;
  }>;
}

export interface SessionStats {
  total: SessionStatsSummary;
  bySource: SessionSourceStats[];
  byModel?: SessionPeriodModelStats[];
  byHarness?: HarnessObservabilityCard[];
  observability?: AgentObservabilityDetail;
  dailyTokenUsage: SessionDailyTokenUsage[];
  range: {
    period: SessionStatsPeriod;
    since: number | null;
    until: number;
  };
  // Totals for the immediately preceding comparable period (today→yesterday,
  // 7d→prior 7d, 30d→prior 30d). Null for allTime, which has no comparison.
  previousTotal: SessionStatsSummary | null;
}

export type UsageQuotaProvider = "codex" | "claude-code" | "antigravity";
export type UsageQuotaStatus = "supported" | "unsupported_api_key" | "not_configured" | "error";
export type UsageQuotaFreshness = "fresh" | "stale" | "auth-required" | "unavailable";
export type UsageQuotaFailureKind = "transient" | "auth" | "rate_limit" | "permanent";

export interface UsageQuota {
  key: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  usedDisplay: string;
  remainingDisplay: string;
  resetsAt?: string;
  stale?: boolean;
  /** Model group sharing this limit; set when one subscription has separate limits per group (Antigravity). */
  group?: string;
}

export interface UsageQuotaCard {
  provider: UsageQuotaProvider;
  displayName: string;
  status: UsageQuotaStatus;
  source?: string;
  plan?: string;
  quotas: UsageQuota[];
  detail?: string;
  errorKind?: UsageQuotaFailureKind;
}

export interface UsageQuotaSnapshot {
  generatedAt: string;
  providers: UsageQuotaCard[];
  freshness?: UsageQuotaFreshness;
  lastSuccessfulAt?: string;
  error?: string;
}

export type LiveSessionFamily =
  | "claude"
  | "codex"
  | "tclaude"
  | "tcodex"
  | "codebuddy"
  | "codewiz"
  | "openclaw"
  | "hermes"
  | "opencode"
  | "zcode"
  | "cursor"
  | "trae"
  | "qoder"
  | "omp";

export interface LiveSession {
  family: LiveSessionFamily;
  rawId: string;
  pid: number;
  environmentId?: string;
}

export interface LiveSessionSnapshot {
  generatedAt: string;
  sessions: LiveSession[];
  error?: string;
}

export interface ClaudeSessionIndexFile {
  sessionId: string;
  cwd: string;
  startedAt: number;
}

export interface ClaudeAppSessionFile {
  sessionId: string;
  cliSessionId?: string;
  cwd?: string;
  originCwd?: string;
  createdAt?: number;
  lastActivityAt?: number;
  title?: string;
  prNumber?: number;
  prUrl?: string;
}

export interface ClaudeConversationLine {
  type: "user" | "assistant" | string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  agentId?: string;
  sessionId?: string;
  isSidechain?: boolean;
  message?: {
    role: "user" | "assistant";
    content?:
      | string
      | Array<{
          type?: string;
          text?: string;
          id?: string;
          name?: string;
          input?: unknown;
          tool_use_id?: string;
          content?: unknown;
        }>;
  };
}

export interface CodexConversationLine {
  type?: string;
  timestamp?: string;
  id?: string;
  instructions?: string | null;
  git?: {
    cwd?: string;
    branch?: string;
    commit_hash?: string;
    repository_url?: string;
  };
  role?: "user" | "assistant" | string;
  content?: Array<{ type?: string; text?: string }>;
  payload?: {
    type?: string;
    role?: "user" | "assistant" | "developer" | "system" | string;
    content?: Array<{ type?: string; text?: string }>;
    id?: string;
    cwd?: string;
    agent_recall_project_path?: string;
    title?: string;
    git?: {
      branch?: string;
      commit_hash?: string;
      repository_url?: string;
    };
    originator?: string;
    session_id?: string;
    forked_from_id?: string;
    forked_from_ordinal_exclusive?: number;
    thread_source?: string;
    parent_thread_id?: string;
    agent_path?: string;
    source?:
      | string
      | {
          subagent?:
            | string
            | {
                other?: string;
                guardian?: unknown;
                thread_spawn?: {
                  parent_thread_id?: string;
                  depth?: number;
                  agent_path?: string | null;
                  agent_nickname?: string;
                  agent_role?: string | null;
                };
              };
          internal?: string | Record<string, unknown>;
        };
    name?: string;
    input?: unknown;
    arguments?: unknown;
    call_id?: string;
    output?: unknown;
    command?: string;
    parsed_cmd?: unknown;
    stdout?: string;
    stderr?: string;
    aggregated_output?: string;
    formatted_output?: string;
    exit_code?: number;
    status?: string;
    success?: boolean;
    changes?: unknown;
    invocation?: unknown;
    plugin_id?: string;
    result?: unknown;
    query?: string;
    action?: unknown;
    message?: string;
    codex_error_info?: unknown;
  };
}

export interface CodeBuddyConversationLine {
  id?: string;
  parentId?: string;
  timestamp?: number;
  type?: string;
  role?: "user" | "assistant" | string;
  content?: Array<{ type?: string; text?: string }>;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  providerData?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cached_input_tokens?: number;
      cache_read_input_tokens?: number;
      reasoning_output_tokens?: number;
    };
    rawUsage?: {
      input_tokens?: number;
      output_tokens?: number;
      cached_input_tokens?: number;
      cache_read_input_tokens?: number;
      reasoning_output_tokens?: number;
    };
    model?: string;
    messageId?: string;
  };
}
