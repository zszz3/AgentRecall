import type { SessionContextSample } from "../../../../core/types";

/** A call that sends less than this share of the previous call's context ran after a compaction. */
const COMPACTION_RATIO = 0.6;

export interface ContextPoint {
  sample: SessionContextSample;
  /** Everything the call sent: cache reads, cache writes and uncached input. */
  total: number;
  compacted: boolean;
}

export interface ContextChart {
  points: ContextPoint[];
  /** Indices into `points` where a compaction occurred, precomputed once per chart. */
  compactionIndices: number[];
  /** The first call of each Turn, by its position in `points`. */
  turns: Array<{ index: number; turnId: string | null; turnIndex: number | null }>;
  summary: {
    calls: number;
    peak: number;
    last: number;
    /** Share of all sent context the provider read from its cache. */
    cacheShare: number;
    compactions: number;
    output: number;
  };
}

export function contextChart(samples: readonly SessionContextSample[]): ContextChart {
  const points: ContextPoint[] = [];
  const compactionIndices: number[] = [];
  const turns: ContextChart["turns"] = [];
  let sent = 0;
  let cached = 0;
  let output = 0;
  let peak = 0;
  let compactions = 0;
  for (const sample of samples) {
    const total = sample.inputTokens + sample.cachedInputTokens + sample.cacheCreationInputTokens;
    const previous = points.at(-1);
    const compacted = previous !== undefined && total < previous.total * COMPACTION_RATIO;
    if (previous === undefined || previous.sample.turnId !== sample.turnId) {
      turns.push({ index: points.length, turnId: sample.turnId, turnIndex: sample.turnIndex });
    }
    if (compacted) {
      compactions += 1;
      compactionIndices.push(points.length);
    }
    points.push({ sample, total, compacted });
    sent += total;
    cached += sample.cachedInputTokens;
    output += sample.outputTokens;
    peak = Math.max(peak, total);
  }
  return {
    points,
    compactionIndices,
    turns,
    summary: {
      calls: points.length,
      peak,
      last: points.at(-1)?.total ?? 0,
      cacheShare: sent > 0 ? cached / sent : 0,
      compactions,
      output,
    },
  };
}

/**
 * Downsamples dense model-call series to at most ~`maxVertices` indices for SVG rendering while
 * preserving endpoints, per-bucket min/max envelope, and every compaction point.
 */
export function sampleContextIndices(points: readonly ContextPoint[], maxVertices: number): number[] {
  const count = points.length;
  if (count === 0) return [];
  const budget = Math.max(4, Math.floor(maxVertices));
  if (count <= budget) {
    return Array.from({ length: count }, (_, index) => index);
  }
  const buckets = Math.max(1, Math.floor((budget - 2) / 2));
  const interior = count - 2;
  const bucketSize = interior / buckets;
  const chosen = new Set<number>([0, count - 1]);
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const start = 1 + Math.floor(bucket * bucketSize);
    const end = Math.min(count - 1, 1 + Math.floor((bucket + 1) * bucketSize));
    if (start >= end) continue;
    let minIdx = start;
    let maxIdx = start;
    let minVal = points[start].total;
    let maxVal = minVal;
    for (let index = start; index < end; index += 1) {
      const point = points[index];
      if (point.compacted) chosen.add(index);
      if (point.total < minVal) {
        minVal = point.total;
        minIdx = index;
      }
      if (point.total > maxVal) {
        maxVal = point.total;
        maxIdx = index;
      }
    }
    chosen.add(minIdx);
    chosen.add(maxIdx);
  }
  return [...chosen].sort((left, right) => left - right);
}

/** Turns visible at once before the reader zooms; longer Sessions scroll sideways. */
const VISIBLE_TURNS = 100;
const MIN_CALL_WIDTH = 0.5;
const CALL_WIDTH_BEFORE_LAYOUT = 6;

/**
 * Horizontal room for one model call. The chart opens with about a hundred Turns in view and fills the
 * width when the Session is shorter; `zoom` multiplies that so the reader can widen or narrow it.
 */
export function contextCallWidth({ calls, turns, viewport, zoom }: { calls: number; turns: number; viewport: number; zoom: number }): number {
  if (calls === 0 || viewport <= 0) return CALL_WIDTH_BEFORE_LAYOUT;
  const visibleCalls = Math.min(calls, (calls / Math.max(turns, 1)) * VISIBLE_TURNS);
  return Math.max(MIN_CALL_WIDTH, (viewport / visibleCalls) * zoom);
}
