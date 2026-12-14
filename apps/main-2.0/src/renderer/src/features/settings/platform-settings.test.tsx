// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { defaultSettings } from "../../../../core/platform/app-settings";
import { ShortcutSettings } from "./shortcut-settings";
import { TerminalSettings } from "./terminal-settings";

it("keeps Linux defaults selected while loading and saves an explicit terminal choice", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  const root = createRoot(container);
  const save = vi.fn();
  try {
    for (const settings of [null, { ...defaultSettings, defaultTerminal: "SystemTerminal" as const, globalShortcut: "Ctrl+Alt+Space" as const }]) {
      const props = { settings, language: "en" as const, platform: "linux" as const, saving: false, onSettingsChange: save };
      await act(async () => root.render(createElement(Fragment, null, createElement(TerminalSettings, props), createElement(ShortcutSettings, props))));
      const terminal = container.querySelector<HTMLSelectElement>("#default-terminal")!;
      expect(terminal.disabled).toBe(!settings);
      expect(terminal.value).toBe("SystemTerminal");
      expect(container.querySelector<HTMLSelectElement>("#global-shortcut")!.value).toBe("Ctrl+Alt+Space");
      if (settings) {
        terminal.value = "Konsole";
        await act(async () => { terminal.dispatchEvent(new Event("change", { bubbles: true })); });
        expect(save).toHaveBeenCalledWith({ defaultTerminal: "Konsole" });
      }
    }
  } finally {
    await act(async () => root.unmount());
  }
});
