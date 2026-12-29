import type { ReactElement } from "react";
import type { LanguageMode } from "../language";
import type { AppPage } from "./app-navigation";

type AppSection = "library";

const SECTION_PAGES: Record<AppSection, readonly AppPage[]> = {
  library: ["skills", "mcp", "instructions", "memories"],
};

/** The navigation rail shows one entry per section; the subnav switches between that section's pages. */
export function sectionOfPage(page: AppPage): AppSection | null {
  if (SECTION_PAGES.library.includes(page)) return "library";
  return null;
}

export function SectionSubnav({
  activePage,
  language,
  onNavigate,
}: {
  activePage: AppPage;
  language: LanguageMode;
  onNavigate(page: AppPage): void;
}): ReactElement | null {
  const l = (en: string, zh: string): string => language === "zh" ? zh : en;
  const section = sectionOfPage(activePage);
  if (!section) return null;

  const tabLabels: Partial<Record<AppPage, string>> = { skills: "Skill", mcp: "MCP", instructions: l("Instructions", "指令"), memories: "Memory" };

  return (
    <nav className="section-subnav" aria-label={l("Library sections", "资产库分区")}>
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
