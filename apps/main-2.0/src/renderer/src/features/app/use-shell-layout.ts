import { useCallback, useEffect, useState } from "react";
import type { AppPage } from "../../components/app-navigation";

const PRIMARY_NAV_STORAGE_KEY = "agent-recall-primary-nav-mode";
const PRIMARY_NAV_AUTO_EXPAND_WIDTH = 1280;
const SECONDARY_SIDEBAR_STORAGE_KEY = "agent-recall-secondary-sidebar-collapsed";
const PAGES_WITH_SECONDARY_SIDEBAR = new Set<AppPage>(["sessions", "skills", "mcp", "memories"]);

function readStoredPrimaryNavOverride(): "expanded" | "collapsed" | null {
  try {
    const raw = window.localStorage.getItem(PRIMARY_NAV_STORAGE_KEY);
    if (raw === "expanded" || raw === "collapsed") return raw;
  } catch {
    // Optional UI preference persistence.
  }
  return null;
}

function readStoredSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SECONDARY_SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export interface ShellLayoutState {
  windowWidth: number;
  primaryNavExpanded: boolean;
  secondarySidebarCollapsed: boolean;
  togglePrimaryNav: () => void;
  toggleSecondarySidebar: () => void;
}

/** Owns responsive primary rail expansion and secondary context sidebar collapse state. */
export function useShellLayout(activePage: AppPage): ShellLayoutState {
  const [windowWidth, setWindowWidth] = useState<number>(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );
  const [primaryNavOverride, setPrimaryNavOverride] = useState<"expanded" | "collapsed" | null>(
    readStoredPrimaryNavOverride,
  );
  const [secondarySidebarCollapsed, setSecondarySidebarCollapsed] = useState<boolean>(
    readStoredSidebarCollapsed,
  );

  useEffect(() => {
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const primaryNavExpanded = primaryNavOverride !== null
    ? primaryNavOverride === "expanded"
    : windowWidth >= PRIMARY_NAV_AUTO_EXPAND_WIDTH;

  const togglePrimaryNav = useCallback(() => {
    const nextExpanded = primaryNavOverride !== null
      ? primaryNavOverride !== "expanded"
      : windowWidth < PRIMARY_NAV_AUTO_EXPAND_WIDTH;
    const nextMode = nextExpanded ? "expanded" : "collapsed";
    setPrimaryNavOverride(nextMode);
    try {
      window.localStorage.setItem(PRIMARY_NAV_STORAGE_KEY, nextMode);
    } catch {
      // Optional UI preference persistence.
    }
  }, [primaryNavOverride, windowWidth]);

  const toggleSecondarySidebar = useCallback(() => {
    if (!PAGES_WITH_SECONDARY_SIDEBAR.has(activePage)) return;
    setSecondarySidebarCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(SECONDARY_SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Optional UI preference persistence.
      }
      return next;
    });
  }, [activePage]);

  return {
    windowWidth,
    primaryNavExpanded,
    secondarySidebarCollapsed,
    togglePrimaryNav,
    toggleSecondarySidebar,
  };
}
