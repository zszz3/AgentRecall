import { useSyncExternalStore } from "react";

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "agent-recall-theme";
export const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

/**
 * Reads the saved choice. New installs default to "dark" (Obsidian Flight Deck);
 * "warm" was a third palette in releases up to 0.41 and maps to "light".
 * index.html and quick-search.html repeat this rule in their pre-paint scripts.
 */
export function readStoredTheme(value: string | null): ThemeMode {
  if (value === "light" || value === "dark" || value === "system") return value;
  return value === "warm" ? "light" : "dark";
}

export function resolveTheme(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === "system") return systemPrefersDark ? "dark" : "light";
  return mode;
}

export function readInitialTheme(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  return readStoredTheme(window.localStorage?.getItem?.(THEME_STORAGE_KEY) ?? null);
}

function subscribeToSystemTheme(onChange: () => void): () => void {
  const query = window.matchMedia(DARK_SCHEME_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

export function useSystemPrefersDark(): boolean {
  return useSyncExternalStore(subscribeToSystemTheme, () => window.matchMedia(DARK_SCHEME_QUERY).matches, () => false);
}
