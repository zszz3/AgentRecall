import { z } from "zod";
import { defineIpcRequest } from "./contract";

export const THEME_SOURCES = ["system", "light", "dark"] as const;
export type ThemeSource = (typeof THEME_SOURCES)[number];

export const APPEARANCE_IPC = {
  /**
   * Native surfaces (the macOS vibrancy material, window chrome, context menus) follow
   * Electron's theme source rather than the renderer's CSS theme, so the renderer mirrors
   * its theme choice here to keep them in step.
   */
  setThemeSource: defineIpcRequest("appearance:set-theme-source", z.tuple([z.enum(THEME_SOURCES)])),
} as const;
