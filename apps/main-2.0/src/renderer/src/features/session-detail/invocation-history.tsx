import type { ReactElement } from "react";
import type { RuntimeInvocationSummary, SessionSearchResult } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";

function invocationSurfaceLabel(surface: string, language: LanguageMode): string {
  const labels: Record<string, [string, string]> = {
    workflow: ["Workflow", "工作流"],
    evaluation: ["Evaluation", "评测"],
    team_chat: ["Team Chat", "团队会话"],
    agent: ["Agent", "智能体"],
    skill: ["Skill", "技能"],
    system: ["System", "系统"],
  };
  const label = labels[surface];
  return label ? localize(language, label[0], label[1]) : surface;
}

function invocationRoleLabel(role: string | null, language: LanguageMode): string | null {
  if (!role) return null;
  const labels: Record<string, [string, string]> = {
    recovery_manager: ["Recovery manager", "恢复管理"],
    reviewer: ["Reviewer", "审核"],
    node: ["Node", "节点"],
    draft: ["Draft", "草稿生成"],
    chat: ["Chat", "对话"],
    task: ["Task", "任务"],
    subject: ["Subject", "受测对象"],
    judge: ["Judge", "裁判"],
    member: ["Member", "成员"],
    discovery: ["Discovery", "探索"],
    channel_test: ["Connection test", "连接测试"],
  };
  const label = labels[role];
  return label ? localize(language, label[0], label[1]) : role;
}

function invocationStatusLabel(status: RuntimeInvocationSummary["status"], language: LanguageMode): string {
  const labels: Record<RuntimeInvocationSummary["status"], [string, string]> = {
    pending: ["Running", "进行中"],
    completed: ["Completed", "已完成"],
    failed: ["Failed", "失败"],
    cancelled: ["Cancelled", "已取消"],
    timed_out: ["Timed out", "已超时"],
  };
  const label = labels[status];
  return localize(language, label[0], label[1]);
}

/** Read-only list of the AgentRecall Runtime invocations that created or continued this session. */
export function RuntimeInvocationHistory({
  session,
  language,
}: {
  session: SessionSearchResult;
  language: LanguageMode;
}): ReactElement | null {
  const invocations = session.runtimeInvocations ?? [];
  if (invocations.length === 0) return null;
  const l = (en: string, zh: string) => localize(language, en, zh);
  return (
    <section className="runtime-invocation-history" aria-label={l("AgentRecall invocation history", "AgentRecall 调用记录")}>
      <div className="runtime-invocation-history-title">
        <strong>{session.createdByAgentRecall
          ? l("Created by AgentRecall", "由 AgentRecall 创建")
          : l("Continued by AgentRecall", "曾由 AgentRecall 续接")}</strong>
        <span>{l(
          `${invocations.length} invocations`,
          `${invocations.length} 次调用`,
        )}</span>
      </div>
      <div className="runtime-invocation-history-list">
        {invocations.map((invocation) => (
          <div className="runtime-invocation-history-item" key={invocation.invocationId}>
            <span>{invocationSurfaceLabel(invocation.surface, language)}
              {invocationRoleLabel(invocation.role, language)
                ? ` · ${invocationRoleLabel(invocation.role, language)}`
                : ""}</span>
            <span>{invocationStatusLabel(invocation.status, language)} · {new Date(invocation.startedAt).toLocaleString(
              language === "zh" ? "zh-CN" : "en-US",
            )}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
