import type { ReactElement } from "react";
import { ArrowLeft, ArrowRight, PanelLeft, Search } from "lucide-react";
import { localize, type LanguageMode } from "../language";

export interface TitlebarControlsProps {
  platform: NodeJS.Platform;
  language: LanguageMode;
  primaryNavExpanded: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onTogglePrimaryNav(): void;
  onGoBack(): void;
  onGoForward(): void;
  onOpenSearch(): void;
}

/**
 * Leading window controls rendered inside the 36px titlebar strip right beside macOS traffic lights.
 * The sidebar button controls the global primary navigation on every page.
 */
export function TitlebarControls({
  platform,
  language,
  primaryNavExpanded,
  canGoBack,
  canGoForward,
  onTogglePrimaryNav,
  onGoBack,
  onGoForward,
  onOpenSearch,
}: TitlebarControlsProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const isMac = platform === "darwin";
  const navHint = isMac ? "⌘⌥S" : "Ctrl+Alt+S";
  const backHint = isMac ? "⌘[" : "Alt+←";
  const forwardHint = isMac ? "⌘]" : "Alt+→";
  const searchHint = isMac ? "⌘K" : "Ctrl+K";

  const navTitle = primaryNavExpanded
    ? l(`Hide navigation (${navHint})`, `收起主导航 (${navHint})`)
    : l(`Show navigation (${navHint})`, `展开主导航 (${navHint})`);

  return (
    <div className="titlebar-controls" role="toolbar" aria-label={l("Window controls", "窗口导航")}>
      <button
        type="button"
        className="titlebar-control-btn"
        aria-pressed={primaryNavExpanded}
        aria-label={navTitle}
        title={navTitle}
        onClick={onTogglePrimaryNav}
      >
        <PanelLeft size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="titlebar-control-btn"
        disabled={!canGoBack}
        aria-label={l(`Back (${backHint})`, `后退 (${backHint})`)}
        title={l(`Back (${backHint})`, `后退 (${backHint})`)}
        onClick={onGoBack}
      >
        <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="titlebar-control-btn"
        disabled={!canGoForward}
        aria-label={l(`Forward (${forwardHint})`, `前进 (${forwardHint})`)}
        title={l(`Forward (${forwardHint})`, `前进 (${forwardHint})`)}
        onClick={onGoForward}
      >
        <ArrowRight size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="titlebar-control-btn"
        aria-label={l(`Search sessions or jump to a page (${searchHint})`, `搜索会话或跳转页面 (${searchHint})`)}
        title={l(`Search sessions or jump to a page (${searchHint})`, `搜索会话或跳转页面 (${searchHint})`)}
        onClick={onOpenSearch}
      >
        <Search size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}
