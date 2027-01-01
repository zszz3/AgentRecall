import { useCallback, useEffect, type RefObject } from "react";
import type { SessionSearchResult } from "../../../../core/types";
import type { ActionStatus } from "../../app-types";
import type { AppPage } from "../../components/app-navigation";
import { supportsResumeSource } from "../../session-ui";
import { useMainSearchShortcut } from "../search/use-main-search-shortcut";

export interface AppShortcutsOptions {
  platform: NodeJS.Platform;
  activePage: AppPage;
  searchRef: RefObject<HTMLInputElement | null>;
  navigateToPage: (page: AppPage) => void;
  displayedResults: SessionSearchResult[];
  /** Session shown in the reading pane. */
  openSession: SessionSearchResult | null;
  selectedKey: string | null;
  setSelectedKey: (sessionKey: string) => void;
  bulkSelectionActive: boolean;
  actionStatus: ActionStatus | null;
  anyOverlayOpen: boolean;
  modalOverlayOpen: boolean;
  commandPaletteOpen: boolean;
  onToggleCommandPalette: () => void;
  onTogglePrimaryNav?: () => void;
  onToggleSidebar?: () => void;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onOpenSettingsShortcut: () => void;
  onEscapeOverlay: () => boolean;
  onResumeSession: (session: SessionSearchResult) => void;
}

/**
 * Session rows in the order shown. Grouping, folding and per-folder loading decide that order,
 * so it is read from the list instead of being derived again from the loaded results.
 */
function shownSessionRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(".sessions-sidebar-body:not([hidden]) .session-row")];
}

export function useAppShortcuts(options: AppShortcutsOptions): void {
  const {
    platform,
    activePage,
    searchRef,
    navigateToPage,
    displayedResults,
    openSession,
    selectedKey,
    setSelectedKey,
    bulkSelectionActive,
    actionStatus,
    anyOverlayOpen,
    modalOverlayOpen,
    commandPaletteOpen,
    onToggleCommandPalette,
    onTogglePrimaryNav,
    onToggleSidebar,
    onGoBack,
    onGoForward,
    onOpenSettingsShortcut,
    onEscapeOverlay,
    onResumeSession,
  } = options;

  const focusMainSearch = useCallback(() => {
    navigateToPage("sessions");
    window.requestAnimationFrame(() => {
      searchRef.current?.focus();
      searchRef.current?.select();
    });
  }, [navigateToPage, searchRef]);

  useMainSearchShortcut(!anyOverlayOpen, focusMainSearch);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A menu, find bar or list in front already used this key.
      if (event.defaultPrevented) return;

      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        if (!anyOverlayOpen) {
          event.preventDefault();
          onOpenSettingsShortcut();
        }
        return;
      }

      // Cmd/Ctrl+K closes an open palette, but never stacks it over another overlay.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (commandPaletteOpen || !anyOverlayOpen) {
          event.preventDefault();
          onToggleCommandPalette();
        }
        return;
      }

      if (event.key === "Escape") {
        if (onEscapeOverlay()) {
          event.preventDefault();
        }
        return;
      }

      if (!anyOverlayOpen) {
        const isMac = platform === "darwin";
        const isModAltS = isMac
          ? event.metaKey && event.altKey && !event.ctrlKey && event.code === "KeyS"
          : event.ctrlKey && event.altKey && !event.metaKey && event.code === "KeyS";
        if (isModAltS && onTogglePrimaryNav) {
          event.preventDefault();
          onTogglePrimaryNav();
          return;
        }
        const isModB = isMac
          ? event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "b"
          : event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "b";
        if (isModB && onToggleSidebar) {
          event.preventDefault();
          onToggleSidebar();
          return;
        }
        const targetEl = event.target instanceof HTMLElement ? event.target : null;
        const inEditable = Boolean(targetEl && (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.tagName === "SELECT" || targetEl.isContentEditable));
        if (!inEditable) {
          const isBack = isMac
            ? event.metaKey && !event.ctrlKey && !event.altKey && event.key === "["
            : event.altKey && !event.metaKey && !event.ctrlKey && event.key === "ArrowLeft";
          const isForward = isMac
            ? event.metaKey && !event.ctrlKey && !event.altKey && event.key === "]"
            : event.altKey && !event.metaKey && !event.ctrlKey && event.key === "ArrowRight";
          if (isBack && onGoBack) {
            event.preventDefault();
            onGoBack();
            return;
          }
          if (isForward && onGoForward) {
            event.preventDefault();
            onGoForward();
            return;
          }
        }
      }

      // Leave list navigation alone while an overlay or menu is in front.
      if (anyOverlayOpen || activePage !== "sessions") return;

      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        if (actionStatus?.kind === "running" || !selectedKey) return;
        const session = openSession ?? displayedResults.find((item) => item.sessionKey === selectedKey);
        if (session && supportsResumeSource(session.source)) {
          onResumeSession(session);
        }
        return;
      }

      const target = event.target instanceof HTMLElement ? event.target : document.body;
      const inSearch = target === searchRef.current;
      if (target !== document.body && !inSearch && !target.closest(".sessions-sidebar-body")) return;

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const rows = shownSessionRows();
        if (rows.length === 0) return;
        event.preventDefault();
        const currentIndex = rows.findIndex((row) => row.dataset.sessionKey === selectedKey);
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex =
          currentIndex < 0
            ? platform === "darwin" && delta === -1
              ? rows.length - 1
              : 0
            : Math.min(rows.length - 1, Math.max(0, currentIndex + delta));
        if (nextIndex === currentIndex) return;
        // With a Session open the arrows switch it, as clicking the next row would.
        if (openSession && !bulkSelectionActive) rows[nextIndex].click();
        else setSelectedKey(rows[nextIndex].dataset.sessionKey ?? "");
        return;
      }

      if (event.key === " " && selectedKey && !inSearch && target.tagName !== "BUTTON" && target.tagName !== "INPUT") {
        const row = shownSessionRows().find((item) => item.dataset.sessionKey === selectedKey);
        if (!row) return;
        event.preventDefault();
        row.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    platform,
    activePage,
    searchRef,
    displayedResults,
    openSession,
    selectedKey,
    setSelectedKey,
    bulkSelectionActive,
    actionStatus,
    anyOverlayOpen,
    commandPaletteOpen,
    onToggleCommandPalette,
    onTogglePrimaryNav,
    onToggleSidebar,
    onGoBack,
    onGoForward,
    onOpenSettingsShortcut,
    onEscapeOverlay,
    onResumeSession,
  ]);

  useEffect(() => {
    if (!selectedKey) return;
    document.querySelector(".session-row.selected")?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  useEffect(() => {
    document.body.classList.toggle("overlay-open", modalOverlayOpen);
    return () => document.body.classList.remove("overlay-open");
  }, [modalOverlayOpen]);
}
