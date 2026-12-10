// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSearchResult } from "../../../core/types";
import { CommandPalette } from "./command-palette";

function session(sessionKey: string, displayTitle: string, projectPath: string): SessionSearchResult {
  return {
    sessionKey,
    source: "codex-cli",
    sourceAvailable: true,
    displayTitle,
    projectPath,
    filePath: `/fixtures/${sessionKey}.jsonl`,
    lastActivityAt: Date.now() - 60_000,
  } as SessionSearchResult;
}

const SESSIONS = [
  session("a", "Fix login redirect", "/work/web-app"),
  session("b", "Tune indexer batches", "/work/recall"),
];

describe("CommandPalette", () => {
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

  const render = async (overrides: Partial<Parameters<typeof CommandPalette>[0]> = {}) => {
    const props = {
      open: true,
      language: "en" as const,
      sessions: SESSIONS,
      onClose: vi.fn(),
      onNavigate: vi.fn<(page: string) => void>(),
      onOpenSettings: vi.fn(),
      onOpenSession: vi.fn(),
    };
    Object.assign(props, overrides);
    await act(async () => root.render(createElement(CommandPalette, props)));
    return props;
  };

  const input = (): HTMLInputElement => container.querySelector<HTMLInputElement>(".cmd-palette-input")!;
  const optionTitles = (): string[] =>
    [...container.querySelectorAll('[role="option"] .cmd-palette-item-title')].map((node) => node.textContent ?? "");
  const type = async (value: string): Promise<void> => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(), value);
    await act(async () => { input().dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const press = async (key: string): Promise<void> => {
    await act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  };

  it("renders nothing while closed", async () => {
    await render({ open: false });
    expect(container.innerHTML).toBe("");
  });

  it("focuses the query and lists recent sessions before every page, including Observability", async () => {
    await render();
    expect(document.activeElement).toBe(input());
    const titles = optionTitles();
    expect(titles.slice(0, 2)).toEqual(["Fix login redirect", "Tune indexer batches"]);
    expect(titles).toEqual(expect.arrayContaining(["Workbench", "Observability", "Library · MCP", "Settings"]));
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toContain("Fix login redirect");
  });

  it("filters sessions by project and pages by keyword, and shows an empty state", async () => {
    await render();
    await type("recall");
    expect(optionTitles()).toEqual(["Tune indexer batches"]);

    await type("gateway");
    expect(optionTitles()).toEqual(["Models & Gateway"]);

    await type("zzz-no-match");
    expect(optionTitles()).toEqual([]);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("No matching pages or sessions.");
  });

  it("moves the selection with wrapping arrows and runs it with Enter after closing", async () => {
    const props = await render();
    await type("trajectory");
    expect(optionTitles()).toEqual(["Session"]);
    await type("library");
    expect(optionTitles()).toEqual(["Library · Skills", "Library · MCP", "Library · Instructions", "Library · Memory"]);

    await press("ArrowUp");
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toContain("Library · Memory");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Enter");

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onNavigate).toHaveBeenCalledWith("mcp");
    expect(props.onClose.mock.invocationCallOrder[0]).toBeLessThan(props.onNavigate.mock.invocationCallOrder[0]);
  });

  it("opens a clicked session and routes Settings to its own handler", async () => {
    const props = await render();
    const sessionButton = [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find((button) => button.textContent?.includes("Fix login redirect"));
    await act(async () => { sessionButton?.click(); });
    expect(props.onOpenSession).toHaveBeenCalledWith(SESSIONS[0]);

    await type("preferences");
    await press("Enter");
    expect(props.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(props.onNavigate).not.toHaveBeenCalled();
  });

  it("closes on Escape and on a backdrop press, but not on a press inside the panel", async () => {
    const props = await render();
    await press("Escape");
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await act(async () => { input().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      container.querySelector(".cmd-palette-backdrop")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});
