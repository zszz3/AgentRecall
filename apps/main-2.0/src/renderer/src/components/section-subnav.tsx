import type { ReactElement } from "react";
import { Beaker, BrainCircuit, Cpu, FileText, Library, PackageSearch, PlugZap } from "lucide-react";
import type { LanguageMode } from "../language";
import type { AppPage } from "./app-navigation";

type AppSection = "library" | "automation";

const SECTION_PAGES: Record<AppSection, readonly AppPage[]> = {
  library: ["skills", "mcp", "instructions", "memories"],
  automation: ["evaluation", "runtimes"],
};

/** The navigation rail shows one entry per section; the subnav switches between that section's pages. */
export function sectionOfPage(page: AppPage): AppSection | null {
  if (SECTION_PAGES.library.includes(page)) return "library";
  if (SECTION_PAGES.automation.includes(page)) return "automation";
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

  const title = section === "library"
    ? { icon: <Library size={15} aria-hidden="true" />, label: l("Library", "资产库"), region: l("Library sections", "资产库分区") }
    : { icon: <Beaker size={15} aria-hidden="true" />, label: l("Evaluation & Runtime", "评测与运行"), region: l("Evaluation sections", "评测与运行分区") };
  const tabLabels: Record<string, { label: string; icon: ReactElement }> = {
    skills: { label: "Skills", icon: <PackageSearch size={13} aria-hidden="true" /> },
    mcp: { label: "MCP", icon: <PlugZap size={13} aria-hidden="true" /> },
    instructions: { label: l("Instructions", "指令"), icon: <FileText size={13} aria-hidden="true" /> },
    memories: { label: "Memory", icon: <BrainCircuit size={13} aria-hidden="true" /> },
    evaluation: { label: "Eval", icon: <Beaker size={13} aria-hidden="true" /> },
    runtimes: { label: "Runtime", icon: <Cpu size={13} aria-hidden="true" /> },
  };

  return (
    <nav className="section-subnav" aria-label={title.region}>
      <div className="section-subnav-title">
        {title.icon}
        <span>{title.label}</span>
      </div>
      <div className="section-subnav-tabs">
        {SECTION_PAGES[section].map((page) => (
          <button
            key={page}
            type="button"
            aria-current={activePage === page ? "page" : undefined}
            className={`section-subnav-tab${activePage === page ? " is-active" : ""}`}
            onClick={() => onNavigate(page)}
          >
            {tabLabels[page].icon}
            <span>{tabLabels[page].label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}
