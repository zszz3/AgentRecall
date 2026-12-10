// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDailyTokenUsage } from "../../../../core/types";
import { DailyBarChart } from "./daily-bar-chart";

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 10, 1, 12);

function days(totals: Array<[total: number, cached: number]>): SessionDailyTokenUsage[] {
  return totals.map(([totalTokens, cachedInputTokens], index) => ({
    dayStart: START + index * DAY_MS,
    dayEndExclusive: START + (index + 1) * DAY_MS,
    inputTokens: totalTokens - cachedInputTokens,
    outputTokens: 0,
    cachedInputTokens,
    reasoningOutputTokens: 0,
    totalTokens,
  }));
}

describe("DailyBarChart", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const render = async (overrides: Partial<Parameters<typeof DailyBarChart>[0]> = {}) => {
    const onSelectDay = vi.fn();
    await act(async () => root.render(createElement(DailyBarChart, {
      points: [],
      loading: false,
      failed: false,
      language: "en",
      onSelectDay,
      ...overrides,
    })));
    return onSelectDay;
  };
  const bars = (): HTMLButtonElement[] => [...container.querySelectorAll<HTMLButtonElement>(".workbench-daily-bar")];

  it("shows loading, error and empty states without bars", async () => {
    await render({ loading: true });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading daily usage…");

    await render({ loading: true, failed: true });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Refresh usage to retry");

    await render({ points: days([[0, 0], [0, 0]]) });
    expect(container.textContent).toContain("No token usage in the last 30 days.");
    expect(bars()).toHaveLength(0);
  });

  it("plots the last 30 days scaled to the peak, splits fresh from cache reads, and filters by a clicked day", async () => {
    const totals: Array<[number, number]> = Array.from({ length: 35 }, () => [0, 0]);
    totals[33] = [1_000_000, 750_000];
    totals[34] = [500_000, 0];
    const points = days(totals);
    const onSelectDay = await render({ points });

    expect(bars()).toHaveLength(30);
    expect(container.textContent).toContain("2/30 days active");
    const peak = bars()[28]!;
    expect(peak.classList.contains("is-peak")).toBe(true);
    expect(peak.querySelector<HTMLElement>(".workbench-daily-stack")?.style.height).toBe("100%");
    expect(peak.querySelector<HTMLElement>(".workbench-daily-fresh")?.style.height).toBe("25%");
    expect(bars()[29]!.querySelector<HTMLElement>(".workbench-daily-stack")?.style.height).toBe("50%");
    expect(bars()[0]!.classList.contains("is-zero")).toBe(true);

    await act(async () => peak.dispatchEvent(new Event("focusin", { bubbles: true })));
    expect(container.querySelector(".workbench-daily-readout")?.textContent).toContain("1M total · 750K cache read · 250K fresh");

    await act(async () => peak.click());
    expect(onSelectDay).toHaveBeenCalledWith(points[33]);
    expect(container.querySelector(".workbench-daily-axis")?.lastElementChild?.textContent).toBe("Today");
  });
});
