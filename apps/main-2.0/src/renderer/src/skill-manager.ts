import type { SkillSource } from "../../core/skill-manager";
import { AGENT_SKILL_REGISTRY } from "../../core/agent-skill-registry";

export function skillSourceLabel(source: SkillSource): string {
  if (source === "agent-recall-v2") return "AgentRecall";
  if (source === "codex-system") return "Codex System";
  if (source === "codex-shared") return "Shared (.agents)";
  if (source === "claude-plugin") return "Claude Plugin";
  const isProject = source.endsWith("-project");
  const agentName = source.split("-")[0];
  const entry = AGENT_SKILL_REGISTRY.find((candidate) => candidate.id === agentName);
  const label = entry ? entry.label : agentName;
  return isProject ? `${label} · Project` : label;
}
