import { issueCostUnit, type IssueKind, type ObservabilityIssue } from "../../../../core/observability-issues";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "../workbench/workbench-economics";

/** Title and plain explanation of each kind of problem; the second pair says only what the record shows. */
const COPY: Record<IssueKind, { title: [string, string]; explanation: [string, string] }> = {
  cacheLost: {
    title: ["Cache suddenly lost", "缓存突然失效"],
    explanation: [
      "The previous call was less than five minutes earlier and used the same model, yet the context before it was billed again. The cause is unknown: the record does not show whether the agent changed earlier content or the provider dropped the cache.",
      "距上一次调用不到 5 分钟，也没换模型，之前的上下文却又重新计费了一遍。原因未知：会话记录里看不出是 Agent 改了前面的内容，还是服务端提前清掉了缓存。",
    ],
  },
  cacheIdle: {
    title: ["Away over 5 minutes, cache expired", "离开超过 5 分钟，缓存过期"],
    explanation: [
      "More than five minutes passed since the previous call, so the first call afterwards paid for the whole context again. The longer the context, the more it costs.",
      "距上一次调用超过 5 分钟，缓存多半已经过期，回来后的第一次调用要把之前的上下文重新计费一遍。上下文越长越贵。",
    ],
  },
  reread: {
    title: ["Read unchanged content again", "重复读没变过的文件"],
    explanation: [
      "The same read in the same session returned exactly the same content, which took up context a second time. It is expected when the context was compacted in between.",
      "同一个会话里，同样的内容又读了一遍，重复的部分再次占用上下文。如果中间压缩过上下文，重读是正常的。",
    ],
  },
  permission: {
    title: ["Blocked by permission mode", "命令被权限模式拦下"],
    explanation: [
      "The call was not allowed and did not run. If the agent should be able to do this, change its permission mode or allow this kind of call in advance.",
      "这次操作没有得到允许，没有执行。如果希望 Agent 能做，可以换一个权限模式，或提前允许这类操作。",
    ],
  },
  timeout: {
    title: ["Command timed out", "命令超时"],
    explanation: [
      "The command did not finish in time and was stopped. The agent only waited meanwhile.",
      "命令没在限定时间内跑完，被强制结束。这段时间 Agent 一直在等。",
    ],
  },
  editUnread: {
    title: ["Edit failed: lines not read yet", "编辑失败：改了没读过的行"],
    explanation: [
      "The agent tried to change lines it had not read in this session, so the edit was refused.",
      "Agent 想改的内容在这个会话里还没读过，编辑被拒绝，要先读再改。",
    ],
  },
  editNoMatch: {
    title: ["Edit failed: text to replace not found", "编辑失败：要替换的内容找不到"],
    explanation: [
      "The text the agent wanted to replace does not match the file, including spaces and indentation.",
      "Agent 给出的原文和文件里的对不上，空格、缩进不一致也算。",
    ],
  },
  editEmpty: {
    title: ["Edit failed: nothing was changed", "编辑失败：一处都没改成"],
    explanation: [
      "At least one of the edits sent together was invalid, so none of them took effect and all had to be sent again.",
      "一次提交的多处修改里有不合格的，整次都没有生效，要改好后全部重发。",
    ],
  },
  taskMissing: {
    title: ["Used a task that does not exist", "操作了不存在的任务"],
    explanation: [
      "The agent waited for or controlled a task that could not be found.",
      "Agent 去等待或操作一个任务，但找不到这个任务。",
    ],
  },
  fileMissing: {
    title: ["Read a file that does not exist", "读了不存在的文件"],
    explanation: [
      "Nothing exists at the path the agent used: the path is wrong, or the file was moved or deleted.",
      "Agent 用的路径下没有文件：路径写错了，或文件已经被移动、删除。",
    ],
  },
  pathDenied: {
    title: ["Used a folder that is not allowed", "访问了不允许的目录"],
    explanation: [
      "The path is outside the folders this tool may use, so the call was refused. Add the folder to the tool's allowed list if it should have access.",
      "路径不在这个工具允许访问的目录里，操作被拒绝。需要的话，把目录加进这个工具的允许范围。",
    ],
  },
  appClosed: {
    title: ["AgentRecall was not running", "AgentRecall 没启动"],
    explanation: [
      "The agent called an AgentRecall tool while the desktop app was closed.",
      "Agent 调用 AgentRecall 的工具时，桌面应用没有打开。",
    ],
  },
  pageClosed: {
    title: ["Browser page not connected", "浏览器页面没连上"],
    explanation: [
      "The agent used the browser before any page was open in this session.",
      "这个会话里还没有打开的页面，Agent 就去操作浏览器了。",
    ],
  },
  pageHidden: {
    title: ["Browser needs the session on screen", "会话不在前台，用不了浏览器"],
    explanation: [
      "The browser panel was showing another conversation, so this session could not use it.",
      "浏览器面板当时显示的是另一个会话，这个会话用不了它。",
    ],
  },
  pageAmbiguous: {
    title: ["Several page elements matched", "页面元素匹配到多个"],
    explanation: [
      "The agent's description fits several elements on the page, so nothing was clicked or typed.",
      "Agent 给出的定位在页面上对应多个元素，操作没有执行。",
    ],
  },
  searchEmpty: {
    title: ["Search returned nothing", "搜索没有返回内容"],
    explanation: ["The search ended without any content.", "搜索结束了，但没有返回任何内容。"],
  },
  compactFailed: {
    title: ["Could not compact the context", "压缩上下文失败"],
    explanation: [
      "The agent asked to compact its context, but the request was invalid and nothing was compacted.",
      "Agent 想压缩上下文，但请求不合格，没有压缩成。",
    ],
  },
  arguments: {
    title: ["Wrong tool arguments", "参数格式不对"],
    explanation: [
      "The arguments did not meet the tool's requirements, so the tool did not run.",
      "Agent 调用工具时参数不符合要求，工具没有执行。",
    ],
  },
  other: {
    title: ["Other tool errors", "其他报错"],
    explanation: [
      "The tool reported an error. The step on the left shows its original text.",
      "工具返回了报错，原文见左侧的步骤。",
    ],
  },
};

export function issueKindLabel(kind: IssueKind, language: LanguageMode): string {
  return localize(language, ...COPY[kind].title);
}

export function issueTitle({ kind, tool }: ObservabilityIssue, language: LanguageMode): string {
  return tool === null ? issueKindLabel(kind, language) : localize(language, `${tool} failed`, `${tool} 报错`);
}

export function issueExplanation(kind: IssueKind, language: LanguageMode): string {
  return localize(language, ...COPY[kind].explanation);
}

/** The line under a title; `isRecorded` marks text copied from the record. */
export function issueSubtitle({ kind, message }: ObservabilityIssue, language: LanguageMode): { text: string; isRecorded: boolean } {
  switch (kind) {
    case "cacheLost":
      return { text: localize(language, "Same model, no pause, yet the earlier context was billed again", "没离开也没换模型，之前的上下文却重新计费"), isRecorded: false };
    case "cacheIdle":
      return { text: localize(language, "The earlier context was billed again on return", "回来接着聊时，之前的上下文重新计费"), isRecorded: false };
    case "reread":
      return {
        text: message
          ? localize(language, `Read again in the same session, most recently ${message}`, `同一个会话里又读了一遍，最近是 ${message}`)
          : localize(language, "Read again in the same session", "同一个会话里又读了一遍"),
        isRecorded: false,
      };
    default:
      return { text: message, isRecorded: true };
  }
}

export function formatWait(ms: number, language: LanguageMode): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return localize(language, `${Math.round(ms / 100) / 10}s`, `${Math.round(ms / 100) / 10} 秒`);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 120) return localize(language, `${minutes} min`, `${minutes} 分钟`);
  const hours = Math.round(minutes / 6) / 10;
  return localize(language, `${hours} h`, `${hours} 小时`);
}

export function formatCharacters(count: number, language: LanguageMode): string {
  if (language !== "zh") return `${formatTokenCount(count)} chars`;
  if (count < 10_000) return `${count.toLocaleString()} 字`;
  const tenThousands = count / 10_000;
  return `${tenThousands < 10 ? Math.round(tenThousands * 10) / 10 : Math.round(tenThousands)} 万字`;
}

/** A dash when the problem has no measurable cost, or the model has no known price. */
export function formatIssueCost(kind: IssueKind, cost: number, language: LanguageMode): string {
  const unit = issueCostUnit(kind);
  if (unit === null || cost <= 0) return "—";
  if (unit === "usd") return formatUsd(cost);
  return unit === "ms" ? formatWait(cost, language) : formatCharacters(cost, language);
}

export function issueCostLabel(kind: IssueKind, language: LanguageMode): { total: string; worst: string } | null {
  switch (issueCostUnit(kind)) {
    case "usd":
      return { total: localize(language, "Extra spend", "多花"), worst: localize(language, "Most expensive", "最贵一次") };
    case "ms":
      return { total: localize(language, "Waited", "白等"), worst: localize(language, "Longest", "最长一次") };
    case "chars":
      return { total: localize(language, "Read again", "重复读"), worst: localize(language, "Largest", "最多一次") };
    case null:
      return null;
  }
}
