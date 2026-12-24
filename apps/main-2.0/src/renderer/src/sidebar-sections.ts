export type SidebarSectionId = "projects" | "remaining" | "environments" | "sources";

export type SidebarSectionsState = Record<SidebarSectionId, boolean>;

export const DEFAULT_SIDEBAR_SECTIONS: SidebarSectionsState = {
  projects: true,
  environments: true,
  remaining: true,
  sources: true,
};

export function readSidebarSections(value: string | null): SidebarSectionsState {
  if (!value) return { ...DEFAULT_SIDEBAR_SECTIONS };
  try {
    const parsed = JSON.parse(value) as Partial<Record<SidebarSectionId, unknown>>;
    return {
      projects:
        typeof parsed.projects === "boolean" ? parsed.projects : DEFAULT_SIDEBAR_SECTIONS.projects,
      environments:
        typeof parsed.environments === "boolean" ? parsed.environments : DEFAULT_SIDEBAR_SECTIONS.environments,
      remaining: typeof parsed.remaining === "boolean" ? parsed.remaining : DEFAULT_SIDEBAR_SECTIONS.remaining,
      sources: typeof parsed.sources === "boolean" ? parsed.sources : DEFAULT_SIDEBAR_SECTIONS.sources,
    };
  } catch {
    return { ...DEFAULT_SIDEBAR_SECTIONS };
  }
}

export function serializeSidebarSections(state: SidebarSectionsState): string {
  return JSON.stringify(state);
}

export function toggleSidebarSection(state: SidebarSectionsState, section: SidebarSectionId): SidebarSectionsState {
  return { ...state, [section]: !state[section] };
}
