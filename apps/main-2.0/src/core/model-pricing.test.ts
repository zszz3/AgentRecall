import { describe, expect, it } from "vitest";
import {
  estimateTokenUsageCostUsd,
  lookupModelPrice,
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
  });

  it("matches specific model tiers before broader family prefixes", () => {
    expect(lookupModelPrice("claude-opus-4-6")).toMatchObject({ input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 });
    expect(lookupModelPrice("claude-opus-4-1")).toMatchObject({ input: 15, output: 75 });
    expect(lookupModelPrice("gpt-5.4")).toMatchObject({ input: 2.5, output: 15, cacheRead: 0.25 });
    expect(lookupModelPrice("gpt-5-mini")).toMatchObject({ input: 0.25, output: 2 });
    expect(lookupModelPrice("gpt-5-codex")).toMatchObject({ input: 1.25, output: 10 });
    expect(lookupModelPrice("deepseek-chat")).toMatchObject({ input: 0.28, output: 0.42, cacheRead: 0.028 });
    expect(lookupModelPrice("local/custom-llama-8b")).toBeNull();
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
});
