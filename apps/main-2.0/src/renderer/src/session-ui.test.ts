import { describe, expect, it } from "vitest";
import type { SearchOptions } from "../../core/types";
import { detectedSourceFilters, formatUsageDelta, usageDelta } from "./session-ui";

describe("usage deltas", () => {
  it("shows a change against a near-empty period as a short multiple instead of a long percentage", () => {
    expect(formatUsageDelta(usageDelta(120, 100)!)).toBe("+20%");
    expect(formatUsageDelta(usageDelta(25, 100)!)).toBe("-75%");
    expect(formatUsageDelta(usageDelta(1_000, 100)!)).toBe("×10");
    expect(formatUsageDelta(usageDelta(1_804_170, 1_000)!)).toBe("×1.8K");
    expect(formatUsageDelta(usageDelta(5, 0)!)).toBe("NEW");
  });
});

describe("source filter list", () => {
  const enabled: Array<{ label: string; value: SearchOptions["source"] }> = [
    { label: "All", value: "all" },
    { label: "Claude Code", value: "claude" },
    { label: "Codex", value: "codex" },
    { label: "Gemini CLI", value: "gemini-cli" },
    { label: "Kimi Code", value: "kimi-cli" },
  ];
  const values = (items: Array<{ value: SearchOptions["source"] }>) => items.map(({ value }) => value);

  it("always lists the core sources and otherwise only enabled sources the index holds", () => {
    expect(values(detectedSourceFilters(enabled, { status: "ready", sources: ["kimi-cli", "pi-cli"] }, "all")))
      .toEqual(["all", "claude", "codex", "kimi-cli"]);
  });

  it("keeps the active source visible when it is not detected, including a source that is not enabled", () => {
    const none = { status: "ready", sources: [] } as const;
    expect(values(detectedSourceFilters(enabled, none, "gemini-cli"))).toEqual(["all", "claude", "codex", "gemini-cli"]);
    expect(detectedSourceFilters(enabled, none, "pi-cli").at(-1)).toEqual({ label: "Pi", value: "pi-cli" });
  });

  it("starts with the core sources and the selection, and falls back to every enabled source when detection fails", () => {
    expect(values(detectedSourceFilters(enabled, { status: "loading" }, "kimi-cli")))
      .toEqual(["all", "claude", "codex", "kimi-cli"]);
    expect(values(detectedSourceFilters(enabled, { status: "failed" }, "all"))).toEqual(values(enabled));
  });
});
