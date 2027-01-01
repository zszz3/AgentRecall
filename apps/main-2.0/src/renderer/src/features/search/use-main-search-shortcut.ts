import { useEffect } from "react";

export function useMainSearchShortcut(enabled: boolean, focusSearch: () => void): void {
  useEffect(() => {
    if (!enabled) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      if (!(event.metaKey || event.ctrlKey) || key !== "f") return;
      event.preventDefault();
      focusSearch();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, focusSearch]);
}
