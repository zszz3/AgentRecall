// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppNavigation, type AppPage } from "./app-navigation";
import { ResizableSplit } from "./resizable-split";
import { SectionSubnav } from "./section-subnav";
import { TitlebarControls } from "./titlebar-controls";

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
    const library = railButton("Library (Skills, MCP, Memory)");
    expect(library.getAttribute("aria-current")).toBe("page");

    await renderRail("observability", onNavigate);
    expect(railButton("Observability").getAttribute("aria-current")).toBe("page");
    expect(library.getAttribute("aria-current")).toBeNull();
    expect(container.querySelector(".nav-rail-logo")).toBeNull();
    expect([...container.querySelectorAll(".nav-rail-label")].map((el) => el.textContent)).toContain("Home");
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
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Skills", "MCP", "Memory"]);
    expect(tabs[1].getAttribute("aria-current")).toBe("page");
    await act(async () => tabs[0].click());
    expect(onNavigate).toHaveBeenCalledWith("skills");

    await act(async () => root.render(createElement(SectionSubnav, { activePage: "workbench", language: "en", onNavigate })));
    expect(container.innerHTML).toBe("");
  });

  it("renders titlebar leading controls with primary navigation toggle always enabled", async () => {
    const onTogglePrimaryNav = vi.fn();
    const onGoBack = vi.fn();
    const onGoForward = vi.fn();
    const onOpenSearch = vi.fn();
    await act(async () => root.render(createElement(TitlebarControls, {
      platform: "darwin",
      language: "en",
      primaryNavExpanded: true,
      canGoBack: true,
      canGoForward: false,
      onTogglePrimaryNav,
      onGoBack,
      onGoForward,
      onOpenSearch,
    })));
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".titlebar-control-btn")];
    expect(buttons).toHaveLength(4);
    expect(buttons[0].disabled).toBe(false);
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
    expect(buttons[1].disabled).toBe(false);
    expect(buttons[2].disabled).toBe(true);
    await act(async () => buttons[0].click());
    await act(async () => buttons[1].click());
    await act(async () => buttons[3].click());
    expect(onTogglePrimaryNav).toHaveBeenCalledTimes(1);
    expect(onGoBack).toHaveBeenCalledTimes(1);
    expect(onOpenSearch).toHaveBeenCalledTimes(1);

    await renderRail("sessions", vi.fn(), { expanded: true, liveSessionCount: 3 });
    expect(container.querySelector(".nav-rail")?.getAttribute("data-expanded")).toBe("true");
    expect(container.querySelector(".nav-rail-count")?.textContent).toBe("3");

    await renderRail("sessions", vi.fn(), { expanded: false, liveSessionCount: 3 });
    expect(container.querySelector(".nav-rail")?.getAttribute("data-expanded")).toBe("false");
    expect([...container.querySelectorAll(".nav-rail-label")].map((el) => el.textContent)).toContain("Sessions");

    const onToggleCollapse = vi.fn();
    await act(async () => root.render(createElement(
      ResizableSplit,
      {
        className: "sessions-layout",
        label: "Resize session sidebar",
        storageKey: "test-split",
        initialWidth: 300,
        collapsed: true,
        onToggleCollapse,
        expandLabel: "Show session list",
        children: [
          createElement("aside", { key: "left" }, "Sidebar"),
          createElement("div", { key: "right", className: "detail-pane" }, "Detail"),
        ],
      },
    )));
    const reopenButton = container.querySelector<HTMLButtonElement>(".resizable-split-reopen");
    const detailPane = container.querySelector<HTMLDivElement>(".detail-pane");
    expect(reopenButton).not.toBeNull();
    expect(detailPane).not.toBeNull();
    // Reopen control must come after the right pane so macOS app-region traversal
    // never lets right-pane drag headers swallow clicks on it.
    expect(Boolean(detailPane!.compareDocumentPosition(reopenButton!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    await act(async () => reopenButton!.click());
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
  });
});
