// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppPreferences } from "./use-app-preferences";

function Harness({ nextThemeRef }: { nextThemeRef: { current: ((mode: "light" | "dark" | "system") => void) | null } }) {
  const prefs = useAppPreferences();
  nextThemeRef.current = prefs.setTheme;
  return <div data-theme-mode={prefs.theme} data-resolved={prefs.resolvedTheme} />;
}

describe("useAppPreferences theme transitions", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const storage = new Map<string, string>();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    });
    window.localStorage.setItem("agent-recall-theme", "dark");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    delete (document as { startViewTransition?: unknown }).startViewTransition;
    vi.restoreAllMocks();
  });

  it("uses View Transitions on theme change after mount and defers setThemeSource until finished", async () => {
    let finishVt!: () => void;
    const startViewTransition = vi.fn((update: () => void) => {
      update();
      return {
        finished: new Promise<void>((resolve) => { finishVt = resolve; }),
      };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: startViewTransition });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const setThemeSource = vi.fn(async () => undefined);
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: { setThemeSource, setInterfaceZoomFactor: vi.fn(async () => undefined) },
    });

    const ref: { current: ((mode: "light" | "dark" | "system") => void) | null } = { current: null };
    await act(async () => root.render(<Harness nextThemeRef={ref} />));
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe("dark");
    setThemeSource.mockClear();

    await act(async () => { ref.current?.("light"); });
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(setThemeSource).not.toHaveBeenCalled();

    await act(async () => { finishVt(); });
    expect(setThemeSource).toHaveBeenCalledWith("light");
  });

  it("skips View Transitions when prefers-reduced-motion is enabled", async () => {
    const startViewTransition = vi.fn((update: () => void) => {
      update();
      return { finished: Promise.resolve() };
    });
    Object.defineProperty(document, "startViewTransition", { configurable: true, value: startViewTransition });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const setThemeSource = vi.fn(async () => undefined);
    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: { setThemeSource, setInterfaceZoomFactor: vi.fn(async () => undefined) },
    });

    const ref: { current: ((mode: "light" | "dark" | "system") => void) | null } = { current: null };
    await act(async () => root.render(<Harness nextThemeRef={ref} />));
    await act(async () => { ref.current?.("light"); });
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(setThemeSource).toHaveBeenCalledWith("light");
  });
});
