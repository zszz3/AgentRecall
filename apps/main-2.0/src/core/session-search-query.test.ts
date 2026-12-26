import { describe, expect, it } from "vitest";
import { parseSearchClauses } from "./session-search-query";

describe("search query parsing", () => {
  it.each([
    ["", []], ["ab AND ab 中 x", ["ab", "中"]], ['"中" "a" "retry timeout"', ["中", "a", "retry timeout"]],
    ['搜 "搜" 𠀀 7 a', ["搜", "𠀀"]],
    ['"AND" and', []], ["😀 🐱猫", ["🐱猫"]], [String.raw`a_b 25% C:\tmp`, ["a_b", "25%", String.raw`C:\tmp`]],
  ] as const)("parses %s", (query, expected) => {
    expect(parseSearchClauses(query)).toEqual(expected);
  });
});
