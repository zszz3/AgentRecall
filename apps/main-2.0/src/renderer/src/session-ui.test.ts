import { describe, expect, it } from "vitest";
import { formatUsageDelta, usageDelta } from "./session-ui";

describe("usage deltas", () => {
  it("shows a change against a near-empty period as a short multiple instead of a long percentage", () => {
    expect(formatUsageDelta(usageDelta(120, 100)!)).toBe("+20%");
    expect(formatUsageDelta(usageDelta(25, 100)!)).toBe("-75%");
    expect(formatUsageDelta(usageDelta(1_000, 100)!)).toBe("×10");
    expect(formatUsageDelta(usageDelta(1_804_170, 1_000)!)).toBe("×1.8K");
    expect(formatUsageDelta(usageDelta(5, 0)!)).toBe("NEW");
  });
});
