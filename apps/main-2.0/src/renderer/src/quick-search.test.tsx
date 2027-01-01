// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QuickSearch } from "./quick-search";

const row = (sessionKey: string) => ({ sessionKey, displayTitle: sessionKey, lastActivityAt: Date.now() });
const open = vi.fn();
const search = vi.fn(async ({ query }: { query: string }) => [row(query || "recent")]);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let input: HTMLInputElement;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("sessionSearch", { searchSessions: search, openQuickSearchSession: open });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<QuickSearch />));
  input = container.querySelector("input")!;
  await advance(0);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function change(value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function enter(isComposing = false): void {
  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing }));
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

it("blocks previous results during debounce and pending searches and ignores late responses", async () => {
  const old = container.querySelector("button")!;
  let finishAlpha!: () => void;
  search.mockReturnValueOnce(new Promise((resolve) => {
    finishAlpha = () => resolve([row("alpha")]);
  }));
  change("alpha");
  enter();
  old.click();
  expect(open).not.toHaveBeenCalled();
  await advance(100);
  expect(search).toHaveBeenLastCalledWith({ query: "alpha", limit: 8, sortBy: "smart" });
  enter();
  old.click();
  expect(open).not.toHaveBeenCalled();
  change("beta");
  await advance(100);
  await act(async () => finishAlpha());
  expect(container.querySelector("button")?.textContent).toContain("beta");
  enter();
  expect(open).toHaveBeenCalledExactlyOnceWith("beta");
  change("");
  enter();
  expect(open).toHaveBeenCalledTimes(1);
  await advance(0);
  container.querySelector("button")!.click();
  expect(open).toHaveBeenLastCalledWith("recent");
});

it("ignores Enter during IME composition", () => {
  enter(true);
  expect(open).not.toHaveBeenCalled();
  enter();
  expect(open).toHaveBeenCalledExactlyOnceWith("recent");
});

it("names the words a partial match lacks", async () => {
  search.mockResolvedValueOnce([{ ...row("close"), missingTerms: ["probe"] }] as never);
  change("stress probe");
  await advance(100);
  expect(container.querySelector("button")?.textContent).toContain("没有「probe」");
});
