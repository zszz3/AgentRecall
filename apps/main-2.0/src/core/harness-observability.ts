import { canonicalModelName, estimateTokenCostBreakdown, lookupModelPrice } from "./model-pricing";
import type { SessionContextComponents } from "./session-context-components";
import type { ContextTopOffender, SessionContextAttribution } from "./session-observability";
import type {
  SessionContextSample,
  SessionSource,
  ModelCallChange,
  ObservabilityCacheBreak,
} from "./types";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const FIVE_MINUTES_MS = 5 * 60 * 1_000;
const ONE_HOUR_MS = 60 * 60 * 1_000;
const COMPACTION_DROP_RATIO = 0.6;

export interface HarnessFamilyInfo {
  id: string;
  label: string;
  iconSource: SessionSource;
}

export function normalizeHarnessFamily(source: SessionSource): HarnessFamilyInfo {
  switch (source) {
    case "claude-cli":
    case "claude-app":
    case "tclaude-cli":
      return { id: "claude-code", label: "Claude Code", iconSource: "claude-cli" };
    case "codex-cli":
    case "codex-app":
    case "tcodex-cli":
      return { id: "codex", label: "Codex", iconSource: "codex-cli" };
    case "deepseek-cli":
      return { id: "deepseek-harness", label: "DeepSeek Harness", iconSource: "deepseek-cli" };
    case "antigravity":
    case "antigravity-cli":
      return { id: "antigravity", label: "Antigravity", iconSource: "antigravity" };
    case "cursor-agent":
      return { id: "cursor", label: "Cursor", iconSource: "cursor-agent" };
    case "opencode-cli":
      return { id: "opencode", label: "OpenCode", iconSource: "opencode-cli" };
    case "pi-cli":
      return { id: "pi", label: "Pi", iconSource: "pi-cli" };
    case "pi-desktop":
      return { id: "pi-desktop", label: "PI-Desktop", iconSource: "pi-desktop" };
    case "omp-cli":
      return { id: "omp", label: "Oh My Pi", iconSource: "omp-cli" };
    case "gemini-cli":
      return { id: "gemini-cli", label: "Gemini CLI", iconSource: "gemini-cli" };
    case "kimi-cli":
      return { id: "kimi-code", label: "Kimi Code", iconSource: "kimi-cli" };
    case "qwen-code":
      return { id: "qwen-code", label: "Qwen Code", iconSource: "qwen-code" };
    case "zcode-cli":
      return { id: "zcode", label: "ZCode", iconSource: "zcode-cli" };
    case "trae":
      return { id: "trae", label: "Trae", iconSource: "trae" };
    case "qoder":
    case "qoder-ide":
      return { id: "qoder", label: "Qoder", iconSource: "qoder" };
    case "codebuddy-cli":
    case "workbuddy-cli":
    case "codewiz-cli":
      return { id: "codebuddy", label: "CodeBuddy", iconSource: "codebuddy-cli" };
    case "openclaw":
      return { id: "openclaw", label: "OpenClaw", iconSource: "openclaw" };
    case "hermes":
      return { id: "hermes", label: "Hermes", iconSource: "hermes" };
  }
}

/**
 * Resolves the nominal prompt context window (in tokens) for a model identifier.
 */
export function lookupModelContextWindow(rawModel: string | null | undefined): number {
  if (!rawModel) return DEFAULT_CONTEXT_WINDOW;
  const lower = rawModel.trim().toLowerCase();
  if (!lower) return DEFAULT_CONTEXT_WINDOW;
  if (/(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/u.test(lower)) return 1_000_000;
  const canonical = (canonicalModelName(lower) ?? lower).toLowerCase();
  if (canonical.includes("gemini")) return 1_000_000;
  if (canonical.includes("gpt-5") || canonical.includes("codex")) return 272_000;
  if (canonical.startsWith("gpt-4.1")) return 1_000_000;
  if (canonical.startsWith("deepseek")) return 128_000;
  if (canonical.startsWith("kimi") || canonical.includes("moonshot")) return 256_000;
  if (canonical.startsWith("claude")) return 200_000;
  return DEFAULT_CONTEXT_WINDOW;
}

export interface RawHarnessCallRecord {
  source: SessionSource;
  sessionKey: string;
  occurredAtMs: number;
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
  estimatedCostUsd?: number | null;
  isSubagent: boolean;
  /** Set for calls of a subagent whose record is part of this session. */
  conversationId?: string | null;
  contextChange?: ModelCallChange | null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function medianInt(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)]!);
}

function isReportedWindow(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

interface StreamCall {
  occurredAtMs: number;
  prompt: number;
  cached: number;
  wrote: number;
  output: number;
  model: string | null;
}

/**
 * Filters out isolated side/helper calls (such as Haiku title generation or auto-mode classifiers)
 * that emit a tiny prompt inside a large conversation and immediately rebound on the next call,
 * so that they do not look like lost caches.
 */
function filterMainConversationCalls<T extends StreamCall>(calls: readonly T[]): T[] {
  if (calls.length < 3) return [...calls];
  const maxPrompt = calls.reduce((m, c) => Math.max(m, c.prompt), 0);
  if (maxPrompt < 15_000) return [...calls];
  const filtered: T[] = [];
  for (let i = 0; i < calls.length; i += 1) {
    const curr = calls[i]!;
    const prev = filtered.at(-1);
    const next = calls[i + 1];
    if (
      prev
      && next
      && prev.prompt >= 20_000
      && curr.prompt < Math.min(6_000, prev.prompt * 0.25)
      && next.prompt >= prev.prompt * 0.85
    ) {
      continue;
    }
    filtered.push(curr);
  }
  return filtered;
}

export interface SessionPromptStreamSummary {
  callCount: number;
  /** Cached share of prompt tokens excluding the first call, which can never hit a cache. */
  steadyCacheHitPercent: number | null;
  promptTokens: number;
  cachedPromptTokens: number;
  totalTokens: number;
  cacheBreaks: ObservabilityCacheBreak[];
  estimatedCostUsd: number;
  lastCallAtMs: number;
}

/** Smaller predecessors are too cheap for a lost cache to matter. */
const CACHE_BREAK_MIN_PREVIOUS_PROMPT = 10_000;
/** A prompt shrinking below this share of its predecessor is a compaction, which rewrites the prefix by design. */
const CACHE_BREAK_MIN_KEPT_RATIO = 0.7;
const CACHE_BREAK_MAX_HIT_RATIO = 0.5;

type PricedStreamCall = StreamCall & {
  costUsd: number;
  /** As recorded: channels and effort levels of one model have separate caches. */
  rawModel: string | null;
  conversationId: string | null;
  contextChange: ModelCallChange | null;
};

/** Providers keep a prompt cache for one of these lifetimes after its last use. */
const SHORT_CACHE_LIFETIME_MS = FIVE_MINUTES_MS;
const LONG_CACHE_LIFETIME_MS = ONE_HOUR_MS;
const CACHE_LIFETIME_MIN_SAMPLES = 5;
/** Reply tokens are counted by different tokenizers; smaller differences are not missing content. */
const REMOVED_CONTENT_MIN_TOKENS = 100;

/** Cache lifetime per agent and recorded model name. */
export type CacheLifetimes = ReadonlyMap<string, number>;

function cacheLifetimeKey(source: SessionSource, model: string | null): string {
  return `${normalizeHarnessFamily(source).id}\u0000${model ?? ""}`;
}

function groupByConversation<T extends { conversationId?: string | null }>(calls: readonly T[]): Map<string | null, T[]> {
  const groups = new Map<string | null, T[]>();
  for (const call of calls) {
    const key = call.conversationId ?? null;
    const group = groups.get(key);
    if (group) group.push(call);
    else groups.set(key, [call]);
  }
  return groups;
}

function promptTokensOf(call: RawHarnessCallRecord): number {
  return Math.max(0, call.inputTokens) + Math.max(0, call.cachedInputTokens) + Math.max(0, call.cacheCreationInputTokens);
}

interface CallPair {
  prev: RawHarnessCallRecord;
  curr: RawHarnessCallRecord;
  gapMs: number;
  isHit: boolean;
}

/** Consecutive calls of one conversation that could have shared a cache. */
function* pairsSharingCache(sessions: Iterable<readonly RawHarnessCallRecord[]>): Iterable<CallPair> {
  for (const calls of sessions) {
    for (const conversation of groupByConversation([...calls].sort((a, b) => a.occurredAtMs - b.occurredAtMs)).values()) {
      for (let i = 1; i < conversation.length; i += 1) {
        const prev = conversation[i - 1]!;
        const curr = conversation[i]!;
        const prevPrompt = promptTokensOf(prev);
        const prompt = promptTokensOf(curr);
        if (prev.model !== curr.model || prevPrompt < CACHE_BREAK_MIN_PREVIOUS_PROMPT || prompt < prevPrompt * CACHE_BREAK_MIN_KEPT_RATIO) continue;
        yield {
          prev, curr, gapMs: curr.occurredAtMs - prev.occurredAtMs,
          isHit: curr.cachedInputTokens >= Math.min(prevPrompt, prompt) * CACHE_BREAK_MAX_HIT_RATIO,
        };
      }
    }
  }
}

/**
 * Tells the short and the long lifetime apart from what happened when each agent and model was used
 * again after more than the short but less than the long one. The lifetime is a setting of the agent
 * and the channel that no source records.
 */
export function observeCacheLifetimes(sessions: Iterable<readonly RawHarnessCallRecord[]>): CacheLifetimes {
  const returns = new Map<string, { survived: number; total: number }>();
  for (const { curr, gapMs, isHit } of pairsSharingCache(sessions)) {
    if (gapMs < SHORT_CACHE_LIFETIME_MS || gapMs >= LONG_CACHE_LIFETIME_MS || curr.contextChange) continue;
    const key = cacheLifetimeKey(curr.source, curr.model);
    const entry = returns.get(key) ?? { survived: 0, total: 0 };
    entry.total += 1;
    if (isHit) entry.survived += 1;
    returns.set(key, entry);
  }
  return new Map([...returns].map(([key, { survived, total }]) => [
    key, total >= CACHE_LIFETIME_MIN_SAMPLES && survived * 2 >= total ? LONG_CACHE_LIFETIME_MS : SHORT_CACHE_LIFETIME_MS,
  ]));
}

export function toolLoadKey(model: string | null, route: string | undefined): string {
  return JSON.stringify([model, route ?? null]);
}

/** How often loading tools in mid-conversation lost the cache, by recorded model and provider. */
export function countToolLoads(sessions: Iterable<readonly RawHarnessCallRecord[]>, lifetimes: CacheLifetimes): Map<string, { total: number; lost: number }> {
  const loads = new Map<string, { total: number; lost: number }>();
  for (const { curr, gapMs, isHit } of pairsSharingCache(sessions)) {
    const { contextChange, source, model } = curr;
    if (!contextChange?.toolsAdded || contextChange.toolsUpdated || contextChange.provider) continue;
    if (gapMs >= (lifetimes.get(cacheLifetimeKey(source, model)) ?? SHORT_CACHE_LIFETIME_MS)) continue;
    const key = toolLoadKey(model, contextChange.route);
    const entry = loads.get(key) ?? { total: 0, lost: 0 };
    entry.total += 1;
    if (!isHit) entry.lost += 1;
    loads.set(key, entry);
  }
  return loads;
}

/** `stream` is one conversation in chronological order. */
function findCacheBreaks(stream: readonly PricedStreamCall[], source: SessionSource, lifetimes: CacheLifetimes): ObservabilityCacheBreak[] {
  const breaks: ObservabilityCacheBreak[] = [];
  for (let i = 1; i < stream.length; i += 1) {
    const prev = stream[i - 1]!;
    const curr = stream[i]!;
    if (prev.prompt < CACHE_BREAK_MIN_PREVIOUS_PROMPT) continue;
    if (curr.prompt < prev.prompt * CACHE_BREAK_MIN_KEPT_RATIO) continue;
    const expected = Math.min(prev.prompt, curr.prompt);
    if (curr.cached >= expected * CACHE_BREAK_MAX_HIT_RATIO) continue;
    const gapMs = Math.max(0, curr.occurredAtMs - prev.occurredAtMs);
    const lifetimeMs = lifetimes.get(cacheLifetimeKey(source, curr.rawModel)) ?? SHORT_CACHE_LIFETIME_MS;
    const cause = prev.rawModel !== curr.rawModel
      ? "model-switch"
      : gapMs >= lifetimeMs ? "idle-expired" : "prefix-changed";
    const rate = lookupModelPrice(curr.model);
    const lost = expected - Math.min(curr.cached, expected);
    // The missed prefix costs what the call was billed: a premium for the part written back to the cache, plain input for the rest.
    const rewritten = Math.min(lost, curr.wrote);
    const extraCostUsd = rate
      ? (rewritten * (rate.cacheWrite ?? rate.input) + (lost - rewritten) * rate.input - lost * (rate.cacheRead ?? rate.input)) / 1_000_000
      : 0;
    const missing = prev.prompt + prev.output - curr.prompt;
    breaks.push({
      callIndex: i + 1,
      occurredAtMs: curr.occurredAtMs,
      gapMs,
      cause,
      conversationId: curr.conversationId,
      contextChange: curr.contextChange,
      removedTokens: missing >= REMOVED_CONTENT_MIN_TOKENS ? missing : 0,
      previousCachedTokens: prev.cached,
      previousCostUsd: prev.costUsd,
      lifetimeMs,
      model: curr.rawModel,
      previousModel: prev.rawModel,
      promptTokens: curr.prompt,
      cachedTokens: curr.cached,
      costUsd: curr.costUsd,
      extraCostUsd,
    });
  }
  return breaks;
}

/**
 * Summarizes one session's model calls. Cost covers every call; the cache share uses the main
 * conversation, so helper calls do not count as misses.
 */
export function summarizeSessionPromptCalls(calls: readonly RawHarnessCallRecord[], lifetimes: CacheLifetimes = new Map()): SessionPromptStreamSummary {
  const sorted = [...calls].sort((a, b) => a.occurredAtMs - b.occurredAtMs);
  let estimatedCostUsd = 0;
  let promptTokens = 0;
  let cachedPromptTokens = 0;
  let totalTokens = 0;
  let reportsCacheReads = false;
  const stream: PricedStreamCall[] = [];
  for (const call of sorted) {
    const canonical = canonicalModelName(call.model);
    const cached = Math.max(0, call.cachedInputTokens);
    if (cached > 0) reportsCacheReads = true;
    const reasoningOutput = Math.max(0, call.reasoningOutputTokens ?? 0);
    const storedCost = call.estimatedCostUsd;
    const costUsd = typeof storedCost === "number" && Number.isFinite(storedCost) && storedCost >= 0
      ? storedCost
      : estimateTokenCostBreakdown(
          {
            inputTokens: Math.max(0, call.inputTokens),
            outputTokens: Math.max(0, call.outputTokens),
            cachedInputTokens: cached,
            cacheCreationInputTokens: Math.max(0, call.cacheCreationInputTokens),
            reasoningOutputTokens: reasoningOutput,
          },
          canonical ?? call.model,
        )?.totalUsd ?? 0;
    estimatedCostUsd += costUsd;
    const prompt = promptTokensOf(call);
    const callTotal = typeof call.totalTokens === "number" && Number.isFinite(call.totalTokens) && call.totalTokens > 0
      ? call.totalTokens
      : prompt + Math.max(0, call.outputTokens) + reasoningOutput;
    totalTokens += callTotal;
    if (prompt <= 0) continue;
    promptTokens += prompt;
    cachedPromptTokens += Math.min(prompt, cached);
    stream.push({
      occurredAtMs: call.occurredAtMs,
      prompt,
      cached,
      wrote: Math.max(0, call.cacheCreationInputTokens),
      output: Math.max(0, call.outputTokens),
      model: canonical ?? call.model ?? "unknown",
      costUsd,
      rawModel: call.model,
      conversationId: call.conversationId ?? null,
      contextChange: call.contextChange ?? null,
    });
  }

  const conversations = groupByConversation(stream);
  let steadyPrompt = 0;
  let steadyCached = 0;
  for (const { prompt, cached } of filterMainConversationCalls(conversations.get(null) ?? []).slice(1)) {
    steadyPrompt += prompt;
    steadyCached += Math.min(prompt, cached);
  }
  return {
    callCount: sorted.length,
    steadyCacheHitPercent: reportsCacheReads && steadyPrompt > 0 ? Math.round((steadyCached / steadyPrompt) * 100) : null,
    promptTokens,
    cachedPromptTokens,
    totalTokens,
    cacheBreaks: reportsCacheReads
      ? [...conversations.values()]
          .flatMap((conversation) => findCacheBreaks(filterMainConversationCalls(conversation), sorted[0]!.source, lifetimes))
          .sort((a, b) => a.occurredAtMs - b.occurredAtMs)
      : [],
    estimatedCostUsd,
    lastCallAtMs: sorted.at(-1)?.occurredAtMs ?? 0,
  };
}

export type HarnessWaffleLayerId =
  | "system_prompt"
  | "project_instructions"
  | "builtin_tools"
  | "mcp_tools"
  | "skills_and_memory"
  | "dialogue"
  | "tool_outputs"
  | "free_space";

export interface HarnessWaffleSegment {
  id: HarnessWaffleLayerId;
  tokens: number;
  shareOfWindowPercent: number;
  cellCount: number;
  items: string[];
}

export interface SessionContextWaffleModel {
  usedTokens: number;
  windowTokens: number;
  usedPercent: number;
  freeTokens: number;
  cells: HarnessWaffleLayerId[];
  segments: HarnessWaffleSegment[];
  headroom: {
    medianGrowthTokens: number;
    estimatedCallsRemaining: number | null;
    healthTone: "good" | "warn" | "danger";
  };
}

const WAFFLE_TOTAL_CELLS = 100;

/**
 * Builds a 100-cell Context Window Waffle Map (separating System Prompt, CLAUDE.md/AGENTS.md,
 * Built-in Tools, MCP Schemas, Skills/Memory, Dialogue, Tool Outputs, and Free Window Space)
 * plus a per-call growth headroom predictor ("~N calls remaining before auto-compaction").
 */
export function buildSessionContextWaffle({
  samples,
  attribution,
  components,
  primaryModel,
}: {
  samples: readonly SessionContextSample[];
  attribution: Pick<SessionContextAttribution, "referencePromptTokens" | "buckets">;
  components?: SessionContextComponents | null;
  primaryModel?: string | null;
}): SessionContextWaffleModel {
  let latestPrompt = 0;
  let peakPrompt = 0;
  const growths: number[] = [];
  let resolvedModel = primaryModel ?? null;
  // The waffle shows the current context, so the latest reported window wins over the session peak's.
  let reportedWindow: number | null = null;

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    const total = Math.max(0, s.inputTokens + s.cachedInputTokens + s.cacheCreationInputTokens);
    latestPrompt = total;
    if (total > peakPrompt) peakPrompt = total;
    if (s.model) resolvedModel = s.model;
    if (isReportedWindow(s.reportedWindow)) reportedWindow = s.reportedWindow;
    if (i > 0) {
      const prev = samples[i - 1]!;
      const prevTotal = Math.max(0, prev.inputTokens + prev.cachedInputTokens + prev.cacheCreationInputTokens);
      if (total > prevTotal && total >= prevTotal * COMPACTION_DROP_RATIO) {
        growths.push(total - prevTotal);
      }
    }
  }

  const usedTokens = latestPrompt > 0 ? latestPrompt : attribution.referencePromptTokens;
  const windowTokens = Math.max(reportedWindow ?? lookupModelContextWindow(resolvedModel), usedTokens, 1);
  const freeTokens = Math.max(0, windowTokens - usedTokens);
  const usedRatio = clamp01(usedTokens / windowTokens);
  const usedPercent = Math.round(usedRatio * 100);

  // Split the 4 coarse attribution buckets into 7 Harness-aware layers when SessionContextComponents is present.
  const bucketMap = new Map(attribution.buckets.map((b) => [b.id, b.estimatedTokens]));
  const scaleFactor = attribution.referencePromptTokens > 0
    ? usedTokens / attribution.referencePromptTokens
    : 1;

  const totalSysAndInst = Math.round((bucketMap.get("system_and_instructions") ?? 0) * scaleFactor);
  const totalSchemas = Math.round((bucketMap.get("tool_and_mcp_schemas") ?? 0) * scaleFactor);
  const dialogueTokens = Math.round((bucketMap.get("dialogue_and_reasoning") ?? 0) * scaleFactor);
  const toolOutputsTokens = Math.round((bucketMap.get("tool_outputs") ?? 0) * scaleFactor);

  let sysWeight = 0;
  let projWeight = 0;
  let skillsWeight = 0;
  let builtinToolWeight = 0;
  let mcpToolWeight = 0;

  const sysItems: string[] = [];
  const projItems: string[] = [];
  const skillItems: string[] = [];
  const toolItems: string[] = [];
  const mcpItems: string[] = [];

  if (components?.status === "ok" && components.components.length > 0) {
    for (const comp of components.components) {
      const chars = (comp.text?.length ?? 0) || (comp.items?.length ?? 0) * 320;
      if (comp.kind === "system_instructions") {
        sysWeight += Math.max(200, chars);
        sysItems.push(comp.title);
      } else if (comp.kind === "developer_instructions") {
        projWeight += Math.max(200, chars);
        projItems.push(comp.sourceHint || comp.title);
      } else if (comp.kind === "skill_listing" || comp.kind === "agent_listing") {
        skillsWeight += Math.max(150, chars);
        skillItems.push(...(comp.items?.slice(0, 4) ?? [comp.title]));
      } else if (comp.kind === "mcp_instructions") {
        mcpToolWeight += Math.max(300, chars);
        mcpItems.push(comp.title);
      } else if (comp.kind === "tool_inventory" || comp.kind === "deferred_tools") {
        const items = comp.items ?? [];
        const mcpCount = items.filter((name) => name.startsWith("mcp__") || name.includes(":")).length;
        const builtinCount = Math.max(0, items.length - mcpCount);
        if (items.length > 0) {
          mcpToolWeight += mcpCount * 680;
          builtinToolWeight += builtinCount * 520;
          for (const item of items) {
            if (item.startsWith("mcp__") || item.includes(":")) {
              if (mcpItems.length < 5) mcpItems.push(item);
            } else if (toolItems.length < 5) {
              toolItems.push(item);
            }
          }
        } else {
          builtinToolWeight += Math.max(400, chars);
        }
      }
    }
  }

  const sysDenom = sysWeight + projWeight + skillsWeight;
  const systemTokens = sysDenom > 0
    ? Math.round(totalSysAndInst * (sysWeight / sysDenom))
    : totalSysAndInst;
  const projectInstTokens = sysDenom > 0
    ? Math.round(totalSysAndInst * (projWeight / sysDenom))
    : 0;
  const skillsTokens = sysDenom > 0
    ? Math.max(0, totalSysAndInst - systemTokens - projectInstTokens)
    : 0;

  const schemaDenom = builtinToolWeight + mcpToolWeight;
  const builtinToolTokens = schemaDenom > 0
    ? Math.round(totalSchemas * (builtinToolWeight / schemaDenom))
    : totalSchemas;
  const mcpToolTokens = schemaDenom > 0
    ? Math.max(0, totalSchemas - builtinToolTokens)
    : 0;

  type UsedWafflePart = { id: Exclude<HarnessWaffleLayerId, "free_space">; tokens: number; items: string[] };
  const allUsedParts: UsedWafflePart[] = [
    { id: "system_prompt", tokens: systemTokens, items: sysItems },
    { id: "project_instructions", tokens: projectInstTokens, items: projItems },
    { id: "builtin_tools", tokens: builtinToolTokens, items: toolItems },
    { id: "mcp_tools", tokens: mcpToolTokens, items: mcpItems },
    { id: "skills_and_memory", tokens: skillsTokens, items: skillItems },
    { id: "dialogue", tokens: dialogueTokens, items: [] },
    { id: "tool_outputs", tokens: toolOutputsTokens, items: [] },
  ];
  const rawUsedParts = allUsedParts.filter((part) => part.tokens > 0);

  const usedCellsTarget = usedTokens > 0
    ? Math.max(1, Math.min(WAFFLE_TOTAL_CELLS, Math.round((usedTokens / windowTokens) * WAFFLE_TOTAL_CELLS)))
    : 0;

  const partTokenSum = rawUsedParts.reduce((sum, p) => sum + p.tokens, 0) || 1;
  const exactCells = rawUsedParts.map((p) => (p.tokens / partTokenSum) * usedCellsTarget);
  const allocated = exactCells.map((val) => (usedCellsTarget >= rawUsedParts.length ? Math.max(1, Math.floor(val)) : Math.floor(val)));
  let remainder = usedCellsTarget - allocated.reduce((sum, n) => sum + n, 0);

  const orderByFrac = exactCells
    .map((val, idx) => ({ idx, frac: val - Math.floor(val) }))
    .sort((a, b) => b.frac - a.frac);
  let cursor = 0;
  while (remainder > 0 && orderByFrac.length > 0) {
    allocated[orderByFrac[cursor % orderByFrac.length]!.idx]! += 1;
    cursor += 1;
    remainder -= 1;
  }
  for (let idx = allocated.length - 1; remainder < 0 && idx >= 0; idx -= 1) {
    while (remainder < 0 && allocated[idx]! > 1) {
      allocated[idx]! -= 1;
      remainder += 1;
    }
  }

  const cells: HarnessWaffleLayerId[] = [];
  const segments: HarnessWaffleSegment[] = [];

  rawUsedParts.forEach((part, idx) => {
    const cellCount = allocated[idx] ?? 0;
    for (let c = 0; c < cellCount; c += 1) cells.push(part.id);
    segments.push({
      id: part.id,
      tokens: part.tokens,
      shareOfWindowPercent: Math.round((part.tokens / windowTokens) * 1_000) / 10,
      cellCount,
      items: part.items,
    });
  });

  const freeCells = Math.max(0, WAFFLE_TOTAL_CELLS - cells.length);
  for (let c = 0; c < freeCells; c += 1) cells.push("free_space");
  if (freeTokens > 0) {
    segments.push({
      id: "free_space",
      tokens: freeTokens,
      shareOfWindowPercent: Math.round((freeTokens / windowTokens) * 1_000) / 10,
      cellCount: freeCells,
      items: [],
    });
  }

  const medianGrowthTokens = growths.length > 0 ? medianInt(growths) : 0;
  const estimatedCallsRemaining = medianGrowthTokens > 0 && freeTokens > 0
    ? Math.floor(freeTokens / medianGrowthTokens)
    : null;
  const healthTone: "good" | "warn" | "danger" =
    usedRatio < 0.72 ? "good" : usedRatio < 0.88 ? "warn" : "danger";

  return {
    usedTokens,
    windowTokens,
    usedPercent,
    freeTokens,
    cells: cells.slice(0, WAFFLE_TOTAL_CELLS),
    segments,
    headroom: {
      medianGrowthTokens,
      estimatedCallsRemaining,
      healthTone,
    },
  };
}

export interface ContextTreemapTile {
  key: string;
  layerId: HarnessWaffleLayerId;
  label: string;
  tokens: number;
  shareOfWindowPercent: number;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  isFree: boolean;
  turnId: string | null;
}

interface SquarifyNode<T> {
  v: number;
  payload: T;
}

interface SquarifyRect<T> {
  payload: T;
  x: number;
  y: number;
  w: number;
  h: number;
}

function squarifyLayout<T>(
  nodes: ReadonlyArray<SquarifyNode<T>>,
  x0: number,
  y0: number,
  w0: number,
  h0: number,
): Array<SquarifyRect<T>> {
  const valid = nodes.filter((item) => item.v > 0);
  const total = valid.reduce((sum, item) => sum + item.v, 0);
  if (total <= 0 || w0 <= 0 || h0 <= 0) return [];

  let x = x0;
  let y = y0;
  let w = w0;
  let h = h0;
  const k = (w0 * h0) / total;
  const out: Array<SquarifyRect<T>> = [];

  const worstAspect = (row: ReadonlyArray<SquarifyNode<T>>, side: number): number => {
    let sum = 0;
    let hi = 0;
    let lo = Infinity;
    for (const item of row) {
      const area = item.v * k;
      sum += area;
      if (area > hi) hi = area;
      if (area < lo) lo = area;
    }
    if (sum <= 0 || lo <= 0 || side <= 0) return Infinity;
    return Math.max((side * side * hi) / (sum * sum), (sum * sum) / (side * side * lo));
  };

  const commitRow = (row: ReadonlyArray<SquarifyNode<T>>) => {
    const areaSum = row.reduce((sum, item) => sum + item.v * k, 0);
    if (w >= h) {
      const colW = h > 0 ? areaSum / h : 0;
      let cy = y;
      for (const item of row) {
        const cellH = colW > 0 ? (item.v * k) / colW : 0;
        out.push({ payload: item.payload, x, y: cy, w: colW, h: cellH });
        cy += cellH;
      }
      x += colW;
      w = Math.max(0, w - colW);
    } else {
      const rowH = w > 0 ? areaSum / w : 0;
      let cx = x;
      for (const item of row) {
        const cellW = rowH > 0 ? (item.v * k) / rowH : 0;
        out.push({ payload: item.payload, x: cx, y, w: cellW, h: rowH });
        cx += cellW;
      }
      y += rowH;
      h = Math.max(0, h - rowH);
    }
  };

  let row: Array<SquarifyNode<T>> = [];
  for (const item of valid) {
    const side = Math.min(w, h);
    if (row.length === 0 || worstAspect([...row, item], side) <= worstAspect(row, side)) {
      row.push(item);
    } else {
      commitRow(row);
      row = [item];
    }
  }
  if (row.length > 0) commitRow(row);
  return out;
}

/**
 * Lays out a Session's Context Window as a nested Bruls-Huizing-van Wijk Squarified Treemap
 * on a normalized [0..100] × [0..100] percentage canvas (with an eased used/free split so
 * lightly-filled prompts remain legible, and named sub-tiles for top tool/file/MCP offenders).
 */
export function buildContextTreemapTiles({
  waffle,
  topOffenders = [],
  layerLabels,
}: {
  waffle: SessionContextWaffleModel;
  topOffenders?: ReadonlyArray<
    Pick<ContextTopOffender, "id" | "turnId" | "toolName" | "targetLabel" | "estimatedTokens">
  >;
  layerLabels: Record<HarnessWaffleLayerId, string>;
}): ContextTreemapTile[] {
  const scale = Math.max(waffle.windowTokens, waffle.usedTokens, 1);
  const usedSegments = waffle.segments.filter((seg) => seg.id !== "free_space" && seg.tokens > 0);
  if (usedSegments.length === 0) {
    return [
      {
        key: "free_space",
        layerId: "free_space",
        label: layerLabels.free_space,
        tokens: scale,
        shareOfWindowPercent: 100,
        xPct: 0,
        yPct: 0,
        wPct: 100,
        hPct: 100,
        isFree: true,
        turnId: null,
      },
    ];
  }

  // Gentle power curve (`ratio^0.42`) keeps small prompts readable while full prompts occupy 100%.
  const rawUsedRatio = clamp01(waffle.usedTokens / scale);
  const usedWidthPct = waffle.usedTokens >= scale
    ? 100
    : Math.min(92, Math.max(30, Math.pow(rawUsedRatio, 0.42) * 100));

  const minFloorArea = 45; // out of (usedWidthPct * 100)
  const usedArea = usedWidthPct * 100;
  const segSum = usedSegments.reduce((sum, s) => sum + s.tokens, 0) || 1;
  const minTokenFloor = (segSum * minFloorArea) / Math.max(1, usedArea);

  const partNodes = usedSegments.map((seg) => ({
    v: Math.max(seg.tokens, minTokenFloor),
    payload: seg,
  }));
  let partRects = squarifyLayout(partNodes, 0, 0, usedWidthPct, 100);
  for (let pass = 0; pass < 4; pass += 1) {
    const thin = partRects.filter((r) => Math.min(r.w, r.h) < 9);
    if (thin.length === 0) break;
    for (const r of thin) {
      const node = partNodes.find((n) => n.payload.id === r.payload.id);
      if (node) node.v *= (9 / Math.max(1, Math.min(r.w, r.h))) * 1.05;
    }
    partRects = squarifyLayout(partNodes, 0, 0, usedWidthPct, 100);
  }

  const tiles: ContextTreemapTile[] = [];
  const round2 = (n: number) => Math.round(n * 100) / 100;

  for (const rect of partRects) {
    const seg = rect.payload;
    const rectArea = rect.w * rect.h;

    if (seg.id === "tool_outputs" && topOffenders.length >= 2 && rectArea >= 900) {
      const top = topOffenders.slice(0, 4).filter((o) => o.estimatedTokens > 0);
      const topSum = top.reduce((sum, o) => sum + o.estimatedTokens, 0);
      const restTokens = Math.max(0, seg.tokens - topSum);
      const subItems: Array<{ key: string; label: string; tokens: number; turnId: string | null }> = top.map((o) => ({
        key: `offender:${o.id}`,
        label: o.targetLabel ? `${o.toolName} · ${o.targetLabel.split("/").pop() || o.targetLabel}` : o.toolName,
        tokens: o.estimatedTokens,
        turnId: o.turnId,
      }));
      if (restTokens > seg.tokens * 0.08) {
        subItems.push({
          key: "tool_outputs:rest",
          label: layerLabels.tool_outputs,
          tokens: restTokens,
          turnId: null,
        });
      }
      const subSum = subItems.reduce((sum, item) => sum + item.tokens, 0) || 1;
      const subFloor = (subSum * 75) / Math.max(1, rectArea);
      const subRects = squarifyLayout(
        subItems.map((item) => ({ v: Math.max(item.tokens, subFloor), payload: item })),
        rect.x,
        rect.y,
        rect.w,
        rect.h,
      );
      if (subRects.every((sr) => Math.min(sr.w, sr.h) >= 8)) {
        for (const sr of subRects) {
          const scaledTokens = Math.round((sr.payload.tokens / subSum) * seg.tokens);
          tiles.push({
            key: sr.payload.key,
            layerId: "tool_outputs",
            label: sr.payload.label,
            tokens: scaledTokens,
            shareOfWindowPercent: Math.round((scaledTokens / scale) * 1_000) / 10,
            xPct: round2(sr.x),
            yPct: round2(sr.y),
            wPct: round2(sr.w),
            hPct: round2(sr.h),
            isFree: false,
            turnId: sr.payload.turnId,
          });
        }
        continue;
      }
    }

    const itemSuffix = seg.items.length > 0 && rect.w >= 18
      ? ` · ${seg.items[0]!.split("/").pop() || seg.items[0]}`
      : "";
    tiles.push({
      key: seg.id,
      layerId: seg.id,
      label: `${layerLabels[seg.id]}${itemSuffix}`,
      tokens: seg.tokens,
      shareOfWindowPercent: seg.shareOfWindowPercent,
      xPct: round2(rect.x),
      yPct: round2(rect.y),
      wPct: round2(rect.w),
      hPct: round2(rect.h),
      isFree: false,
      turnId: null,
    });
  }

  if (waffle.freeTokens > 0 && usedWidthPct < 100) {
    tiles.push({
      key: "free_space",
      layerId: "free_space",
      label: layerLabels.free_space,
      tokens: waffle.freeTokens,
      shareOfWindowPercent: Math.round((waffle.freeTokens / scale) * 1_000) / 10,
      xPct: round2(usedWidthPct),
      yPct: 0,
      wPct: round2(100 - usedWidthPct),
      hPct: 100,
      isFree: true,
      turnId: null,
    });
  }

  return tiles;
}
