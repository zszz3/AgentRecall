import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { LANGUAGE_STORAGE_KEY, localize, readInitialLanguage, type LanguageMode } from "../../language";
import {
  MESSAGE_FONT_SIZE_STORAGE_KEY,
  applyMessageFontSize,
  readInitialMessageFontSize,
  type MessageFontSizeScale,
} from "../../message-font-size";
import { readInitialTheme, resolveTheme, THEME_STORAGE_KEY, useSystemPrefersDark, type ThemeMode } from "../../theme";

export function useAppPreferences() {
  const [theme, setTheme] = useState<ThemeMode>(() => readInitialTheme());
  const resolvedTheme = resolveTheme(theme, useSystemPrefersDark());
  const [language, setLanguage] = useState<LanguageMode>(() => readInitialLanguage());
  const [messageFontSize, setMessageFontSize] = useState<MessageFontSizeScale>(() => readInitialMessageFontSize());
  const t = useCallback((en: string, zh: string) => localize(language, en, zh), [language]);
  const initializedThemeRef = useRef(false);
  const prevResolvedThemeRef = useRef(resolvedTheme);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const vtActiveRef = useRef(false);

  useLayoutEffect(() => {
    if (!initializedThemeRef.current) {
      initializedThemeRef.current = true;
      prevResolvedThemeRef.current = resolvedTheme;
      document.documentElement.dataset.theme = resolvedTheme;
      return;
    }
    if (prevResolvedThemeRef.current === resolvedTheme) {
      document.documentElement.dataset.theme = resolvedTheme;
      return;
    }
    prevResolvedThemeRef.current = resolvedTheme;
    const prefersReduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
    const startVT = !prefersReduced && typeof document.startViewTransition === "function"
      ? document.startViewTransition.bind(document)
      : null;

    if (startVT) {
      vtActiveRef.current = true;
      const transition = startVT(() => {
        document.documentElement.dataset.theme = resolvedTheme;
      });
      void transition.finished.finally(() => {
        vtActiveRef.current = false;
        // Because the macOS frame is opaque var(--sidebar), deferring nativeTheme keeps AppKit's
        // synchronous NSAppearance rebuild out of the 280ms GPU cross-fade with zero visible flash.
        void window.sessionSearch?.setThemeSource?.(themeRef.current);
      });
      return;
    }

    document.documentElement.dataset.theme = resolvedTheme;
    void window.sessionSearch?.setThemeSource?.(theme);
  }, [resolvedTheme, theme]);

  useEffect(() => {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    if (!vtActiveRef.current) {
      void window.sessionSearch?.setThemeSource?.(theme);
    }
  }, [theme]);

  useLayoutEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  }, [language]);

  useLayoutEffect(() => {
    applyMessageFontSize(messageFontSize, (factor) => {
      void window.sessionSearch?.setInterfaceZoomFactor?.(factor);
    });
    window.localStorage.setItem(MESSAGE_FONT_SIZE_STORAGE_KEY, messageFontSize);
  }, [messageFontSize]);

  return {
    theme,
    resolvedTheme,
    setTheme,
    language,
    setLanguage,
    messageFontSize,
    setMessageFontSize,
    t,
  };
}
