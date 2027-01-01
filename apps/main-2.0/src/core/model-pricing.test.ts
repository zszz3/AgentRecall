import { describe, expect, it } from "vitest";
import {
  canonicalModelName,
  estimateTokenCostBreakdown,
  estimateTokenUsageCostUsd,
  lookupModelPrice,
  mergeSessionModelUsages,
  normalizeModelIdentifier,
  sumEstimatedCostUsd,
} from "./model-pricing";

describe("model pricing", () => {
  it("normalizes provider prefixes, Bedrock prefixes, dotted Claude versions, and date/effort suffixes", () => {
    expect(normalizeModelIdentifier("anthropic/claude-opus-4-6-20260205")).toBe("claude-opus-4-6");
    expect(normalizeModelIdentifier("openrouter/anthropic/claude-sonnet-4.6")).toBe("claude-sonnet-4-6");
    expect(normalizeModelIdentifier("us.anthropic.claude-3-7-sonnet-20250219-v1:0")).toBe("claude-3-7-sonnet");
    expect(normalizeModelIdentifier("openai/gpt-5.4-high")).toBe("gpt-5.4");
    expect(normalizeModelIdentifier("deepseek/deepseek-v3.2-preview")).toBe("deepseek-v3.2");
    expect(normalizeModelIdentifier("openrouter/google/gemini-2.5-flash:free")).toBeNull();
    expect(canonicalModelName("claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(canonicalModelName("anthropic/claude-opus-5.5")).toBe("claude-opus-5-5");
    expect(canonicalModelName("openrouter/google/gemini-2.5-flash:free")).toBe("gemini-2.5-flash:free");
    expect(canonicalModelName("qmodel_latest")).toBe("qwen4-max");
    expect(canonicalModelName("qmodel")).toBe("qwen3.7-plus");
    expect(canonicalModelName("mmodel_latest")).toBe("mmodel_latest");

    expect(mergeSessionModelUsages([
      { model: "claude-opus-5.5", calls: 1822, totalTokens: 306_000_000, estimatedCostUsd: 328.73 },
      { model: "claude-opus-5-5", calls: 1241, totalTokens: 214_000_000, estimatedCostUsd: 317.11 },
      { model: "deepseek-flash", calls: 10, totalTokens: 500_000, estimatedCostUsd: 0.08 },
    ])).toEqual([
      { model: "claude-opus-5-5", calls: 3063, totalTokens: 520_000_000, estimatedCostUsd: 645.84 },
      { model: "deepseek-flash", calls: 10, totalTokens: 500_000, estimatedCostUsd: 0.08 },
    ]);
  });

  it("matches specific model tiers before broader family prefixes", () => {
    expect(lookupModelPrice("claude-opus-4-6")).toMatchObject({ input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 });
    expect(lookupModelPrice("claude-opus-4-1")).toMatchObject({ input: 15, output: 75 });
    expect(lookupModelPrice("gpt-5.4")).toMatchObject({ input: 2.5, output: 15, cacheRead: 0.25 });
    expect(lookupModelPrice("gpt-5.5")).toMatchObject({ input: 1.75, output: 14, cacheRead: 0.175 });
    expect(lookupModelPrice("gpt-5.6-sol")).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 });
    expect(lookupModelPrice("gpt-5.6-terra")).toMatchObject({ input: 1, output: 5, cacheRead: 0.05 });
    expect(lookupModelPrice("gpt-5.6-luna")).toMatchObject({ input: 0.1, output: 0.5, cacheRead: 0.01 });
    expect(lookupModelPrice("gpt-5-mini")).toMatchObject({ input: 0.25, output: 2 });
    expect(lookupModelPrice("gpt-5-codex")).toMatchObject({ input: 1.25, output: 10 });
    expect(lookupModelPrice("deepseek-chat")).toMatchObject({ input: 0.28, output: 0.42, cacheRead: 0.028 });
    expect(lookupModelPrice("claude-opus-5.5")).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
    expect(lookupModelPrice("claude-opus-5-5")).toMatchObject({ input: 4, output: 20 });
    expect(lookupModelPrice("gpt-6-astra")).toMatchObject({ input: 10, output: 50, cacheRead: 1 });
    expect(lookupModelPrice("gemini-4-neon-xhigh")).toMatchObject({ input: 3, output: 15, cacheRead: 0.15 });
    expect(lookupModelPrice("gemini-4-hydrogen-tiered-high")).toMatchObject({ input: 1.5, output: 7.5 });
    expect(lookupModelPrice("gemini-4-argon")).toMatchObject({ input: 4, output: 20 });
    expect(lookupModelPrice("gemini-4-helium")).toMatchObject({ input: 0.5, output: 2.5 });
    expect(lookupModelPrice("gemini-helium-tiered-xhigh")).toMatchObject({ input: 0.5, output: 2.5 });
    expect(lookupModelPrice("gemini-hydrogen-high")).toMatchObject({ input: 1.5, output: 7.5 });
    expect(lookupModelPrice("gpt-6.3-astra")).toMatchObject({ input: 8, output: 40 });
    expect(lookupModelPrice("gemini-3.8-flash-low")).toMatchObject({ input: 0.5, output: 3 });
    expect(lookupModelPrice("glm-5.3-flash")).toMatchObject({ input: 0.2, output: 0.8 });
    expect(lookupModelPrice("deepseek-flash")).toMatchObject({ input: 0.15, output: 0.6, cacheRead: 0.003 });
    expect(lookupModelPrice("deepseek-v4.1-flash-1017")).toMatchObject({ input: 0.15, output: 0.6 });
    expect(lookupModelPrice("deepseek-v4-pro-ioa")).toMatchObject({ input: 0.66, output: 1.98 });
    expect(lookupModelPrice("step-5-preview")).toMatchObject({ input: 1, output: 2.7, cacheRead: 0.1 });
    expect(lookupModelPrice("local/custom-llama-8b")).toBeNull();
  });

  it("prices a model behind a relay channel, but not one that is free or runs locally", () => {
    expect(lookupModelPrice("gpt/gpt-6.2-sol")).toEqual(lookupModelPrice("gpt-6.2-sol"));
    expect(lookupModelPrice("claude-3/claude-opus-5.5")).toEqual(lookupModelPrice("claude-opus-5-5"));
    expect(lookupModelPrice("openrouter/my-relay/deepseek-r1")).toEqual(lookupModelPrice("deepseek-r1"));
    expect(lookupModelPrice("my-relay/deepseek-r1:free")).toBeNull();
    expect(lookupModelPrice("ollama/deepseek-r1")).toBeNull();
    expect(lookupModelPrice("my-relay/unknown-model")).toBeNull();
  });

  it("computes disjoint-bucket costs accurately and honors explicit reported costs", () => {
    // Claude Sonnet 4.6: 1M input ($3) + 500k output + 500k reasoning ($15) + 1M cacheWrite ($3.75) + 2M cacheRead ($0.60) = $22.35
    expect(estimateTokenUsageCostUsd({
      model: "claude-sonnet-4-6",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      reasoningOutputTokens: 500_000,
      cacheCreationInputTokens: 1_000_000,
      cachedInputTokens: 2_000_000,
    })).toBe(22.35);

    // Explicit reported cost overrides catalog lookup (e.g. Pi/omp reported cost)
    expect(estimateTokenUsageCostUsd({
      model: "unknown-private-model",
      inputTokens: 1_000,
      outputTokens: 500,
      reasoningOutputTokens: 0,
      cachedInputTokens: 0,
      estimatedCostUsd: 0.0425,
    })).toBe(0.0425);

    // Unknown model without reported cost returns null instead of inventing $0
    expect(estimateTokenUsageCostUsd({
      model: "ollama/qwen-local",
      inputTokens: 10_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 0,
      cachedInputTokens: 0,
    })).toBeNull();
  });

  it("sums known costs and returns null when no event is priced", () => {
    expect(sumEstimatedCostUsd([
      { model: null, inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0, reasoningOutputTokens: 0 },
    ])).toBeNull();

    expect(sumEstimatedCostUsd([
      { model: "gpt-5.4", inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0 },
      { model: "unknown-model", inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0, reasoningOutputTokens: 0 },
      { model: "deepseek-chat", inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0, reasoningOutputTokens: 0 },
    ])).toBe(3.2);
  });

  it("computes per-bucket cost breakdown and cache savings for priced models", () => {
    expect(estimateTokenCostBreakdown({
      inputTokens: 100_000,
      outputTokens: 20_000,
      reasoningOutputTokens: 0,
      cacheCreationInputTokens: 50_000,
      cachedInputTokens: 1_000_000,
    }, "claude-sonnet-4-6")).toEqual({
      inputUsd: 0.3,
      outputUsd: 0.3,
      cacheWriteUsd: 0.1875,
      cacheReadUsd: 0.3,
      totalUsd: 1.0875,
      cacheSavingsUsd: 2.7,
    });
    expect(estimateTokenCostBreakdown({
      inputTokens: 10_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 0,
      cachedInputTokens: 0,
    }, "ollama/local")).toBeNull();
  });
});
