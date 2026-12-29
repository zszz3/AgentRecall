import { useState, type ReactElement } from "react";
import { ChevronRight } from "lucide-react";
import type { McpProblem, McpServerUsage, McpSessionUsage } from "../../../../shared/ipc/agent-mcp";
import { DayChart } from "../../components/day-chart";
import { localize, type LanguageMode } from "../../language";
import { Button } from "../../ui/primitives";
import { issueExplanation, issueKindLabel } from "../observability/issue-copy";
import { AgentIcon } from "../sessions/agent-icon";
import { allowedFolders } from "./mcp-entries";

const PAGE = 50;

function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function ago(time: number, language: LanguageMode): string {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(time).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days <= 0) return localize(language, "Today", "今天");
  return days === 1 ? localize(language, "Yesterday", "昨天") : localize(language, `${days} days ago`, `${days} 天前`);
}

export function McpUsageChart({ usage, language }: { usage: McpServerUsage; language: LanguageMode }): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  return (
    <DayChart days={new Map(usage.days.map(({ day, ...counts }) => [day, counts]))} label={l("Calls per day", "每天调用次数")} language={language}>
      <strong>{usage.calls.toLocaleString()}</strong>{l("calls", "次调用")}
      {usage.failures ? <><strong className="is-bad">{usage.failures.toLocaleString()}</strong>{l("failed", "次失败")}</> : null}
    </DayChart>
  );
}

export function McpSessionList({ sessions, language, showFailures = false, onOpen }: {
  sessions: readonly McpSessionUsage[];
  language: LanguageMode;
  showFailures?: boolean;
  onOpen(sessionKey: string, spanId: string): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [shown, setShown] = useState(PAGE);
  const time = (value: number) => new Date(value).toLocaleString(language === "zh" ? "zh-CN" : "en-US", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  return (
    <div className="skill-history mcp-sessions">
      <ul>
        {sessions.slice(0, shown).map((session) => (
          <li key={session.sessionKey}>
            <button type="button" onClick={() => onOpen(session.sessionKey, session.spanId)}>
              <time dateTime={new Date(session.lastAt).toISOString()}>{time(session.lastAt)}</time>
              <AgentIcon source={session.source} size={16} />
              <span className="skill-history-title">{session.title}</span>
              <span className="skill-history-prompt mcp-tools">{session.tools.slice(0, 3).join("  ")}{session.tools.length > 3 ? `  +${session.tools.length - 3}` : ""}</span>
              <span className="skill-history-project">{folderName(session.projectPath)}</span>
              {showFailures && session.failures ? <span className="mcp-failed">{l(`${session.failures} failed`, `${session.failures} 失败`)}</span> : null}
              <span className="mcp-count">{l(`${session.count}×`, `${session.count} 次`)}</span>
            </button>
          </li>
        ))}
      </ul>
      {sessions.length > shown ? <Button size="sm" onClick={() => setShown(shown + PAGE)}>{l("Show earlier", "显示更早的")}</Button> : null}
    </div>
  );
}

function problemText(problem: McpProblem, serverCommand: string | null, language: LanguageMode): { title: string; detail: string | null; advice: string | null } {
  const l = (en: string, zh: string) => localize(language, en, zh);
  if (problem.kind === "other") return { title: problem.message, detail: null, advice: null };
  if (problem.kind === "toolMissing") {
    return {
      title: l("Called a tool that does not exist", "调用了不存在的工具"), detail: problem.message,
      advice: l("The server has no tool with that name. It may have been renamed by an update.", "这个 MCP 里没有这个名字的工具，可能是更新后改名了。"),
    };
  }
  const folders = allowedFolders(problem);
  const advice = !folders ? issueExplanation(problem.kind, language)
    : serverCommand === null ? l(`It could only use ${folders}.`, `它当时只能访问 ${folders}。`)
    : serverCommand.includes("server-filesystem")
    ? l(`It may only use ${folders}. To let it read files elsewhere, add that folder to the end of its command and restart the agent.`, `它只能访问 ${folders}。要让它读别处的文件，把那个目录加到启动命令的最后，再重启 Agent。`)
    : l(`It could only use ${folders}. To let it use files elsewhere, allow that folder in its settings.`, `它当时只能访问 ${folders}。要让它用别处的文件，在它的配置里允许那个目录。`);
  return { title: issueKindLabel(problem.kind, language), detail: problem.message, advice };
}

/** Why calls failed, each reason with what to do about it and the Sessions it happened in. */
export function McpProblemList({ problems, command, language, onOpen }: {
  problems: readonly McpProblem[];
  /** How the server is started; null when no agent has it any more. */
  command: string | null;
  language: LanguageMode;
  onOpen(sessionKey: string, spanId: string): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [open, setOpen] = useState<string | null>(problems[0]?.key ?? null);
  return (
    <ul className="mcp-problems">
      {problems.map((problem) => {
        const { title, detail, advice } = problemText(problem, command, language);
        const isOpen = problem.key === open;
        return (
          <li key={problem.key}>
            <button type="button" className="mcp-problem-head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : problem.key)}>
              <ChevronRight size={14} aria-hidden="true" />
              <strong title={title}>{title}</strong>
              <span title={detail ?? undefined}>{detail}</span>
              <em>{l(`${problem.count}×`, `${problem.count} 次`)}</em>
              <time dateTime={new Date(problem.lastAt).toISOString()}>{ago(problem.lastAt, language)}</time>
            </button>
            {isOpen ? (
              <div className="mcp-problem-body">
                {advice ? <p>{advice}</p> : null}
                <McpSessionList sessions={problem.sessions} language={language} onOpen={onOpen} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
