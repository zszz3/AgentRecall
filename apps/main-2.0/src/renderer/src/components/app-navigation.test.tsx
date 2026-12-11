// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppNavigation, type AppPage } from "./app-navigation";
import { SectionSubnav } from "./section-subnav";

describe("navigation rail and section subnav", () => {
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

  const renderRail = (activePage: AppPage, onNavigate: (page: AppPage) => void, extra: Partial<Parameters<typeof AppNavigation>[0]> = {}) =>
    act(async () => root.render(createElement(AppNavigation, {
      activePage,
      settingsOpen: false,
      signalUpdate: false,
      language: "en",
      onNavigate,
      onOpenSettings: vi.fn(),
      ...extra,
    })));
  const railButton = (title: string): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;

  it("highlights the section entry and reopens the section page used last", async () => {
    const onNavigate = vi.fn();
    await renderRail("mcp", onNavigate);
    const library = railButton("Library (Skills, MCP, Instructions, Memory)");
    expect(library.getAttribute("aria-current")).toBe("page");

    await renderRail("observability", onNavigate);
    expect(railButton("Observability").getAttribute("aria-current")).toBe("page");
    expect(library.getAttribute("aria-current")).toBeNull();
    await act(async () => library.click());
    expect(onNavigate).toHaveBeenLastCalledWith("mcp");
  });

  it("shows gateway, indexing and update state and toggles the theme", async () => {
    const onSelectTheme = vi.fn();
    await renderRail("workbench", vi.fn(), { gatewayOffline: true, indexingRunning: true, signalUpdate: true, resolvedTheme: "dark", onSelectTheme });
    expect(container.querySelector('[aria-label="Local gateway is off"]')).not.toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Sync");
    expect(container.querySelector('[aria-label="Update available"]')).not.toBeNull();
    await act(async () => railButton("Switch to light theme").click());
    expect(onSelectTheme).toHaveBeenCalledWith("light");
  });

  it("renders section tabs only for Library pages", async () => {
    const onNavigate = vi.fn();
    await act(async () => root.render(createElement(SectionSubnav, { activePage: "mcp", language: "en", onNavigate })));
    const tabs = [...container.querySelectorAll<HTMLButtonElement>(".section-subnav-tab")];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Skills", "MCP", "Instructions", "Memory"]);
    expect(tabs[1].getAttribute("aria-current")).toBe("page");
    await act(async () => tabs[0].click());
    expect(onNavigate).toHaveBeenCalledWith("skills");

    await act(async () => root.render(createElement(SectionSubnav, { activePage: "workbench", language: "en", onNavigate })));
    expect(container.innerHTML).toBe("");
  });
});
