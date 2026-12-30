import { useState, type ReactElement } from "react";
import { ChevronRight } from "lucide-react";
import type { McpProblem, McpServerUsage, McpSessionUsage } from "../../../../shared/ipc/agent-mcp";
import { DayChart } from "../../components/day-chart";
import { localize, type LanguageMode } from "../../language";
import { Button } from "../../ui/primitives";
import { issueKindLabel } from "../observability/issue-copy";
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

function problemText({ kind, message }: McpProblem, language: LanguageMode): { title: string; detail: string | null } {
  if (kind === "other") return { title: message, detail: null };
  if (kind === "toolMissing") return { title: localize(language, "Called a tool that does not exist", "调用了不存在的工具"), detail: message };
  if (kind === "timeout") return { title: localize(language, "Timed out", "超时"), detail: message };
  return { title: issueKindLabel(kind, language), detail: message };
}

/** What to change so that it stops happening; null when that is not known. */
function problemFix(problem: McpProblem, command: string, language: LanguageMode): string | null {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const folders = allowedFolders(problem);
  if (command.includes("@playwright/mcp") && (folders || problem.message.startsWith('Access to "file:" protocol is blocked'))) {
    return l(
      "By default it may only use files of the project it was started in. To let it use others, add --allow-unrestricted-file-access to the end of its command and restart the agent. It can then read every file on this machine.",
      "它默认只能用启动时所在项目里的文件。要让它用别处的，在启动命令最后加上 --allow-unrestricted-file-access，再重启 Agent。加上后它能读这台电脑上的所有文件。",
    );
  }
  if (!folders) return null;
  return command.includes("server-filesystem")
    ? l(`It may only use ${folders}. To let it read files elsewhere, add that folder to the end of its command and restart the agent.`, `它只能访问 ${folders}。要让它读别处的文件，把那个目录加到启动命令的最后，再重启 Agent。`)
    : l(`It could only use ${folders}. To let it use files elsewhere, allow that folder in its settings.`, `它当时只能访问 ${folders}。要让它用别处的文件，在它的配置里允许那个目录。`);
}

/** More reasons than this are folded into one line, unless they say what to change. */
const SHOWN_REASONS = 3;

/** Why calls failed, each reason with what to change, if known, and the Sessions it happened in. */
export function McpProblemList({ problems, command, language, onOpen }: {
  problems: readonly McpProblem[];
  /** How the server is started; null when no agent has it any more. */
  command: string | null;
  language: LanguageMode;
  onOpen(sessionKey: string, spanId: string): void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [open, setOpen] = useState<string | null>(problems[0]?.key ?? null);
  const [showAll, setShowAll] = useState(false);
  const reasons = problems.map((problem) => ({ problem, fix: command === null ? null : problemFix(problem, command, language) }));
  const rest = reasons.filter(({ fix }, index) => index >= SHOWN_REASONS && !fix);
  const folded = showAll || rest.length < 2 ? [] : rest;
  return (
    <ul className="mcp-problems">
      {reasons.filter((reason) => !folded.includes(reason)).map(({ problem, fix }) => {
        const { title, detail } = problemText(problem, language);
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
                {fix ? <p>{fix}</p> : null}
                <McpSessionList sessions={problem.sessions} language={language} onOpen={onOpen} />
              </div>
            ) : null}
          </li>
        );
      })}
      {folded.length ? (
        <li>
          <button type="button" className="mcp-problem-head is-rest" aria-expanded={false} onClick={() => setShowAll(true)}>
            <ChevronRight size={14} aria-hidden="true" />
            <strong>{l(`${folded.length} other errors`, `其他 ${folded.length} 种报错`)}</strong>
            <span />
            <em>{l(`${folded.reduce((sum, { problem }) => sum + problem.count, 0)}×`, `${folded.reduce((sum, { problem }) => sum + problem.count, 0)} 次`)}</em>
            <time />
          </button>
        </li>
      ) : null}
    </ul>
  );
}
