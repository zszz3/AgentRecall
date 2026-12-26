import {
  issueCostUnit,
  summarizeCacheLossCauses,
  type CacheLossCause,
  type IssueKind,
  type IssueModelCall,
  type IssueSummary,
  type ObservabilityIssue,
} from "../../../../core/observability-issues";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "../workbench/workbench-economics";

/** Title and plain explanation of each kind of problem; the second pair says only what the record shows. */
const COPY: Record<IssueKind, { title: [string, string]; explanation: [string, string] }> = {
  cacheLost: {
    title: ["Cache lost mid-conversation", "缓存中途失效"],
    explanation: [
      "The cache should still have been there, yet the context before this call was billed again.",
      "缓存本来还没到期，之前的上下文却又重新计费了一遍。",
    ],
  },
  cacheIdle: {
    title: ["Away too long, cache expired", "离开太久，缓存过期"],
    explanation: [
      "The cache expired while nothing was sent, so the first call afterwards paid for the whole context again. The longer the context, the more it costs. How long a cache lasts depends on the channel; it is estimated from this agent's own calls.",
      "离开的时间超过了缓存能保留的时间，回来后的第一次调用要把之前的上下文重新计费一遍。上下文越长越贵。缓存能留多久由渠道决定，这里按这个 Agent 的实际调用记录推算。",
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

const CAUSE_COPY: Record<CacheLossCause, { label: [string, string]; explanation: [string, string] }> = {
  model: {
    label: ["Model switched", "换了模型"],
    explanation: [
      "The new model has no cache of the conversation, so the whole context is billed again. Switching when starting a new session avoids this.",
      "新模型没有之前的缓存，整段上下文要重新计费。想换模型，趁新开会话时换更省。",
    ],
  },
  provider: {
    label: ["Channel switched", "换了渠道"],
    explanation: [
      "The model is the same, but the new channel has no cache of the conversation, so the whole context is billed again.",
      "模型没变，但换了一个渠道，新渠道没有之前的缓存，整段上下文要重新计费。",
    ],
  },
  tools: {
    label: ["Tools loaded", "加载了工具"],
    explanation: [
      "Tools come first in every request, so changing them bills everything after them again. Load the tools you need at the start of a session where you can.",
      "工具列表排在每次请求的最前面，中途加载或移除工具，后面的内容都要重新计费。需要的工具尽量在对话开头就加载。",
    ],
  },
  instructions: {
    label: ["Instructions or settings changed", "改了项目说明或设置"],
    explanation: [
      "Project instructions such as AGENTS.md, Skills, the list of available tools or the agent's own settings changed during the session, so everything after the change was billed again.",
      "项目说明（如 AGENTS.md）、Skill、可用工具清单或 Agent 自身的设置在对话中途变了，从改动处往后都要重新计费。",
    ],
  },
  history: {
    label: ["Earlier content removed", "历史内容被删改"],
    explanation: [
      "This request holds less than the previous one: earlier content, such as old reasoning, was dropped or rewritten, and everything after it was billed again.",
      "这次请求比上一次还短，说明之前的内容（例如旧的思考过程）被去掉或改过，从改动处往后都要重新计费。",
    ],
  },
  server: {
    label: ["Probably lost by the provider", "疑似服务端丢失"],
    explanation: [
      "Not even the unchanging start of the request was reused, and the record shows no change. The provider or relay probably lost the cache, for example by moving to another upstream account. Its logs are not visible here, so this is not certain.",
      "连请求开头不变的部分都没命中，会话记录里也没有改动。多半是服务端或中转站丢了缓存，比如换了上游账号。这里看不到它们的日志，不能完全确定。",
    ],
  },
  start: {
    label: ["Nothing was reused", "从开头就没命中"],
    explanation: [
      "Not even the start of the request was reused. Either the agent changed its system prompt or tools, or the provider lost the cache. Such changes cannot be read from this agent's sessions, so the two cannot be told apart.",
      "连请求开头都没命中。可能是系统提示或工具变了，也可能是服务端丢了缓存。从这个 Agent 的会话记录里读不到这类改动，分不清是哪一种。",
    ],
  },
  unknown: {
    label: ["Cause unknown", "原因不明"],
    explanation: [
      "The start of the request was reused, but the conversation after it was not. The record does not show why.",
      "请求开头命中了缓存，后面的对话没有命中，会话记录里看不出原因。",
    ],
  },
};

export function cacheLossCauseLabel(cause: CacheLossCause, language: LanguageMode): string {
  return localize(language, ...CAUSE_COPY[cause].label);
}

export function cacheLossCauseExplanation(cause: CacheLossCause, language: LanguageMode): string {
  return localize(language, ...CAUSE_COPY[cause].explanation);
}

/** What the record shows about one model call that paid for its context again. */
export function describeModelCall(call: IssueModelCall, language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const parts = [l(
    `Sent ${formatTokenCount(call.promptTokens)} tokens of context, ${call.cachedTokens > 0 ? `only ${formatTokenCount(call.cachedTokens)}` : "none"} of them from cache.`,
    `带着 ${formatTokenCount(call.promptTokens)} token 上下文，${call.cachedTokens > 0 ? `只有 ${formatTokenCount(call.cachedTokens)} ` : "完全没有"}命中缓存。`,
  )];
  const { toolsAdded = 0, toolsRemoved = 0, toolNames = [] } = call.change ?? {};
  if (call.cause === null) {
    parts.push(l(
      `The previous call was ${formatWait(call.gapMs, language)} earlier; the cache lasts about ${formatWait(call.lifetimeMs, language)}.`,
      `距上一次调用 ${formatWait(call.gapMs, language)}，缓存大约能留 ${formatWait(call.lifetimeMs, language)}。`,
    ));
  } else if (call.cause === "model") {
    parts.push(l(`Switched from ${call.previousModel ?? "?"} to ${call.model ?? "?"}.`, `从 ${call.previousModel ?? "?"} 换成了 ${call.model ?? "?"}。`));
  } else if (call.cause === "tools" && toolsAdded + toolsRemoved > 0) {
    if (toolsAdded > 0) {
      const names = toolNames.join(l(", ", "、"));
      const more = toolsAdded > toolNames.length;
      parts.push(l(
        `${toolsAdded} tools were loaded just before${names ? ` (${names}${more ? " and more" : ""})` : ""}.`,
        `之前刚加载了 ${toolsAdded} 个工具${names ? `（${names}${more ? " 等" : ""}）` : ""}。`,
      ));
    }
    if (toolsRemoved > 0) parts.push(l(`${toolsRemoved} tools were removed just before.`, `之前刚移除了 ${toolsRemoved} 个工具。`));
  } else if (call.cause === "history") {
    parts.push(l(`About ${formatTokenCount(call.removedTokens)} tokens of earlier content are missing.`, `之前的内容少了约 ${formatTokenCount(call.removedTokens)} token。`));
  }
  return parts.join(language === "zh" ? "" : " ");
}

export function issueKindLabel(kind: IssueKind, language: LanguageMode): string {
  return localize(language, ...COPY[kind].title);
}

export function issueTitle({ kind, tool }: ObservabilityIssue, language: LanguageMode): string {
  return tool === null ? issueKindLabel(kind, language) : localize(language, `${tool} failed`, `${tool} 报错`);
}

export function issueExplanation(kind: IssueKind, language: LanguageMode): string {
  return localize(language, ...COPY[kind].explanation);
}

const SUBTITLE_CAUSES = 3;

/** The line under a title; `isRecorded` marks text copied from the record. */
export function issueSubtitle({ issue: { kind, message }, occurrences }: Pick<IssueSummary, "issue" | "occurrences">, language: LanguageMode): { text: string; isRecorded: boolean } {
  switch (kind) {
    case "cacheLost":
      return {
        text: summarizeCacheLossCauses(occurrences).slice(0, SUBTITLE_CAUSES)
          .map(({ cause, count }) => localize(language, `${cacheLossCauseLabel(cause, language)} ${count}×`, `${cacheLossCauseLabel(cause, language)} ${count} 次`))
          .join(" · "),
        isRecorded: false,
      };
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
  if (minutes < 120 && minutes !== 60) return localize(language, `${minutes} min`, `${minutes} 分钟`);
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
