// @vitest-environment happy-dom

import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppShortcuts, type AppShortcutsOptions } from "./use-app-shortcuts";

function Harness(props: AppShortcutsOptions): null {
  useAppShortcuts(props);
  return null;
}

describe("useAppShortcuts command palette", () => {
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
      onOpenSession: vi.fn(),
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
});
