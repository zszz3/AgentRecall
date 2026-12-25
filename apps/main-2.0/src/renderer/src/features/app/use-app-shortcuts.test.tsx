// @vitest-environment happy-dom

import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSearchResult } from "../../../../core/types";
import { useAppShortcuts, type AppShortcutsOptions } from "./use-app-shortcuts";

function Harness(props: AppShortcutsOptions): null {
  useAppShortcuts(props);
  return null;
}

describe("useAppShortcuts", () => {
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

  const render = async (overrides: Partial<AppShortcutsOptions>) => {
    const props: AppShortcutsOptions = {
      platform: "darwin",
      activePage: "sessions",
      openSession: null,
      bulkSelectionActive: false,
      searchRef: createRef<HTMLInputElement>(),
      navigateToPage: vi.fn(async () => true),
      displayedResults: [],
      selectedKey: null,
      setSelectedKey: vi.fn(),
      actionStatus: null,
      anyOverlayOpen: false,
      modalOverlayOpen: false,
      commandPaletteOpen: false,
      onToggleCommandPalette: vi.fn(),
      onOpenSettingsShortcut: vi.fn(),
      onEscapeOverlay: vi.fn(() => false),
      onResumeSession: vi.fn(),
      ...overrides,
    };
    await act(async () => root.render(createElement(Harness, props)));
    return props;
  };
  const pressKey = (init: KeyboardEventInit): KeyboardEvent => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    window.dispatchEvent(event);
    return event;
  };

  it("toggles the palette with Cmd+K and Ctrl+K and leaves Cmd+F to session search", async () => {
    const props = await render({});
    expect(pressKey({ key: "k", metaKey: true }).defaultPrevented).toBe(true);
    pressKey({ key: "K", ctrlKey: true });
    expect(props.onToggleCommandPalette).toHaveBeenCalledTimes(2);

    pressKey({ key: "f", metaKey: true });
    expect(props.onToggleCommandPalette).toHaveBeenCalledTimes(2);
    expect(props.navigateToPage).toHaveBeenCalledWith("sessions");
  });

  it("does not open the palette over another overlay but still closes an open palette", async () => {
    const blocked = await render({ anyOverlayOpen: true });
    expect(pressKey({ key: "k", metaKey: true }).defaultPrevented).toBe(false);
    expect(blocked.onToggleCommandPalette).not.toHaveBeenCalled();

    const open = await render({ anyOverlayOpen: true, commandPaletteOpen: true });
    pressKey({ key: "k", metaKey: true });
    expect(open.onToggleCommandPalette).toHaveBeenCalledTimes(1);
  });

  describe("session list keys", () => {
    let page: HTMLDivElement;
    const activated = vi.fn();
    const session = (sessionKey: string) => ({ sessionKey, source: "codex-cli" }) as SessionSearchResult;

    beforeEach(() => {
      activated.mockReset();
      page = document.createElement("div");
      page.innerHTML = `<div class="sessions-sidebar-body"><button>Folder</button>
        <article class="session-row" data-session-key="b"></article>
        <article class="session-row" data-session-key="a"></article></div>
        <section class="detail-inline"><button>Turn</button></section><select></select>`;
      for (const row of page.querySelectorAll<HTMLElement>(".session-row")) {
        row.scrollIntoView = vi.fn();
        row.addEventListener("click", () => activated(row.dataset.sessionKey));
      }
      document.body.append(page);
    });
    afterEach(() => page.remove());

    it("moves the highlight through the rows as shown and opens the highlighted one with Space", async () => {
      // The loaded results are in another order and lack rows that only the project tree loaded.
      const props = await render({ displayedResults: [session("a")], selectedKey: "b" });
      expect(pressKey({ key: "ArrowDown" }).defaultPrevented).toBe(true);
      expect(props.setSelectedKey).toHaveBeenCalledExactlyOnceWith("a");
      expect(activated).not.toHaveBeenCalled();
      pressKey({ key: " " });
      expect(activated).toHaveBeenCalledExactlyOnceWith("b");
    });

    it("switches the open session with the arrows, but not while selecting several", async () => {
      await render({ openSession: session("b"), selectedKey: "b" });
      pressKey({ key: "ArrowDown" });
      expect(activated).toHaveBeenCalledExactlyOnceWith("a");

      const props = await render({ openSession: session("b"), selectedKey: "b", bulkSelectionActive: true });
      pressKey({ key: "ArrowDown" });
      expect(activated).toHaveBeenCalledTimes(1);
      expect(props.setSelectedKey).toHaveBeenCalledWith("a");
    });

    it("leaves keys alone outside the session list and on other pages", async () => {
      const displayedResults = [session("b"), session("a")];
      const props = await render({ displayedResults, openSession: session("b"), selectedKey: "b" });
      for (const selector of [".detail-inline button", "select"]) {
        const event = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
        page.querySelector(selector)!.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      page.querySelector(".sessions-sidebar-body button")!.dispatchEvent(space);
      expect(space.defaultPrevented).toBe(false);

      const elsewhere = await render({ activePage: "workbench", displayedResults, openSession: session("b"), selectedKey: "b" });
      expect(pressKey({ key: "ArrowDown" }).defaultPrevented).toBe(false);
      pressKey({ key: "Enter", metaKey: true });
      expect(elsewhere.onResumeSession).not.toHaveBeenCalled();
      expect(props.setSelectedKey).not.toHaveBeenCalled();
      expect(activated).not.toHaveBeenCalled();
    });

    it("resumes the session being read, even when the list has not loaded it", async () => {
      const open = session("tree-only");
      const props = await render({ openSession: open, selectedKey: open.sessionKey, displayedResults: [session("a")] });
      pressKey({ key: "Enter", metaKey: true });
      expect(props.onResumeSession).toHaveBeenCalledExactlyOnceWith(open);
    });

    it("backs out one layer when something in front already handled Escape", async () => {
      const props = await render({});
      const handled = (event: KeyboardEvent) => event.preventDefault();
      window.addEventListener("keydown", handled, true);
      pressKey({ key: "Escape" });
      window.removeEventListener("keydown", handled, true);
      expect(props.onEscapeOverlay).not.toHaveBeenCalled();
    });
  });
});
