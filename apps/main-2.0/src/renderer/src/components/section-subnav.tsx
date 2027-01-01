import type { ReactElement } from "react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import type { LanguageMode } from "../language";
import type { AppPage } from "./app-navigation";

type AppSection = "library";

const SECTION_PAGES: Record<AppSection, readonly AppPage[]> = {
  library: ["skills", "mcp", "memories"],
};

/** The navigation rail shows one entry per section; the subnav switches between that section's pages. */
export function sectionOfPage(page: AppPage): AppSection | null {
  if (SECTION_PAGES.library.includes(page)) return "library";
  return null;
}

function isMacPlatform(platform?: NodeJS.Platform): boolean {
  if (platform) return platform === "darwin";
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function SectionSubnav({
  activePage,
  language,
  platform,
  sidebarCollapsed = false,
  onToggleSidebar,
  onNavigate,
}: {
  activePage: AppPage;
  language: LanguageMode;
  platform?: NodeJS.Platform;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onNavigate(page: AppPage): void;
}): ReactElement | null {
  const l = (en: string, zh: string): string => language === "zh" ? zh : en;
  const section = sectionOfPage(activePage);
  if (!section) return null;

  const tabLabels: Partial<Record<AppPage, string>> = { skills: "Skills", mcp: "MCP", memories: l("Memory", "经验卡") };
  const shortcutHint = isMacPlatform(platform) ? "⌘B" : "Ctrl+B";
  const toggleLabel = sidebarCollapsed
    ? l(`Show list (${shortcutHint})`, `展开列表 (${shortcutHint})`)
    : l(`Hide list (${shortcutHint})`, `收起列表 (${shortcutHint})`);

  return (
    <nav className="section-subnav" aria-label={l("Library sections", "资产库分区")}>
      {onToggleSidebar ? (
        <button
          type="button"
          className="section-subnav-toggle"
          aria-pressed={!sidebarCollapsed}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={onToggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
        </button>
      ) : null}
      <span className="section-subnav-title">{l("Library", "资产库")}</span>
      <div className="section-subnav-tabs">
        {SECTION_PAGES[section].map((page) => (
          <button
            key={page}
            type="button"
            aria-current={activePage === page ? "page" : undefined}
            className={`section-subnav-tab${activePage === page ? " is-active" : ""}`}
            onClick={() => onNavigate(page)}
          >
            {tabLabels[page]}
          </button>
        ))}
      </div>
    </nav>
  );
}
