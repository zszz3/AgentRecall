import { GitBranch } from "lucide-react";
import type { ProjectSummary, SessionEnvironment, SessionModelFilter } from "../../../../core/types";
import type { LanguageMode } from "../../language";
import { displayTagName, isBranchTag, statsPeriodLabel } from "../../session-ui";
import { environmentTarget } from "../environments/environment-display";
import type { SessionScopeFilter } from "./sessions-page";

/** The removable scope chips shown above the session list. */
export function buildSessionScopeFilters(input: {
  language: LanguageMode;
  environment: SessionEnvironment | null;
  project: ProjectSummary | null;
  tag: string | undefined;
  modelUsage?: SessionModelFilter;
  clearModelUsage(): void;
  clearEnvironment(): void;
  clearProject(): void;
  clearTag(): void;
}): SessionScopeFilter[] {
  const filters: SessionScopeFilter[] = [];
  if (input.modelUsage) {
    const { model, range } = input.modelUsage;
    const label = `${model} · ${statsPeriodLabel(range.period, input.language)}`;
    filters.push({
      key: "model",
      label,
      title: input.language === "zh" ? `清除模型筛选（${label}）` : `Clear model filter (${label})`,
      onClear: input.clearModelUsage,
    });
  }
  if (input.environment) {
    filters.push({
      key: "environment",
      label: input.environment.label,
      title: environmentTarget(input.environment, input.language),
      onClear: input.clearEnvironment,
    });
  }
  if (input.project) {
    filters.push({
      key: "project",
      label: input.project.label,
      title: input.project.path,
      onClear: input.clearProject,
    });
  }
  if (input.tag) {
    filters.push({
      key: "tag",
      label: displayTagName(input.tag),
      prefix: isBranchTag(input.tag) ? <GitBranch size={12} /> : "#",
      title: displayTagName(input.tag),
      onClear: input.clearTag,
    });
  }
  return filters;
}
