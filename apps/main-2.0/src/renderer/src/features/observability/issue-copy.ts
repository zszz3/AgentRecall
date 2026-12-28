import {
  issueCostUnit,
  summarizeCacheLossCauses,
  type CacheLossCause,
  type IssueKind,
  type IssueModelCall,
  type IssueOccurrence,
  type IssueSummary,
  type ObservabilityIssue,
} from "../../../../core/observability-issues";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import type { PromptEdit } from "../../../../core/types";
import { formatUsd } from "../workbench/workbench-economics";

/** Title of each kind of problem and, where its occurrences do not say it themselves, what it means. */
const COPY: Record<IssueKind, { title: [string, string]; explanation?: [string, string] }> = {
  cacheLost: { title: ["Cache lost mid-conversation", "缓存中途失效"] },
  cacheIdle: { title: ["Away too long, cache expired", "离开太久，缓存过期"] },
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
  other: { title: ["Other tool errors", "其他报错"] },
};

const CAUSE_LABELS: Record<CacheLossCause, [string, string]> = {
  model: ["Model switched", "换了模型"],
  provider: ["Provider switched", "换了渠道"],
  tools: ["Tools loaded", "加载了工具"],
  toolset: ["Tools updated", "更新了工具"],
  instructions: ["Project instructions changed", "改了项目说明"],
  settings: ["Settings changed", "改了设置"],
  history: ["History got shorter", "历史对话变短"],
  server: ["Probably lost by the provider", "疑似服务端丢失"],
  start: ["Nothing was reused", "从开头就没命中"],
  unknown: ["Cause unknown", "原因不明"],
};

export function cacheLossCauseLabel(cause: CacheLossCause, language: LanguageMode): string {
  return localize(language, ...CAUSE_LABELS[cause]);
}

const PROMPT_PART_LABELS: Record<Exclude<PromptEdit["part"], "file">, [string, string]> = {
  models: ["List of models", "可用模型列表"],
  toolCatalog: ["List of tools", "可用工具列表"],
  skills: ["List of Skills", "Skill 列表"],
  other: ["Rules", "运行规则"],
};

export function promptEditLabel(edit: PromptEdit, language: LanguageMode): string {
  return edit.part === "file" ? edit.file ?? "" : localize(language, ...PROMPT_PART_LABELS[edit.part]);
}

const isFileEdit = (edit: PromptEdit): boolean => edit.part === "file";

export interface IssueSubject {
  label: string;
  /** Everything `label` stands for. */
  full: string;
  /** A name or a path rather than words. */
  isCode: boolean;
}

/** What caused a lost cache: the tools, files, settings or models that changed, or else the model that lost it. */
export function cacheLossSubject({ cause, change, model, previousModel }: IssueModelCall, language: LanguageMode): IssueSubject {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const separator = l(", ", "、");
  const plain = (text: string, isCode = true): IssueSubject => ({ label: text, full: text, isCode });
  const edits = (isWanted: (edit: PromptEdit) => boolean) =>
    [...new Set((change?.edits ?? []).filter(isWanted).map((edit) => promptEditLabel(edit, language)))].join(separator);
  switch (cause) {
    case "model":
      return plain(`${previousModel ?? "?"} → ${model ?? "?"}`);
    case "tools":
    case "toolset": {
      const { toolNames = [], toolsAdded = 0, toolsRemoved = 0, toolsUpdated = 0 } = change ?? {};
      if (toolNames.length === 0) return plain(toolsRemoved > 0 ? l(`${toolsRemoved} removed`, `移除 ${toolsRemoved} 个`) : l("List of tools", "工具列表"), false);
      const total = toolsUpdated || toolsAdded;
      const more = (names: string, shown: number) => (total > shown ? l(`${names} and ${total - shown} more`, `${names} 等 ${total} 个`) : names);
      return { label: more(toolNames[0]!, 1), full: more(toolNames.join(separator), toolNames.length), isCode: true };
    }
    case "instructions":
      return plain(edits(isFileEdit));
    case "settings":
      return plain(edits(() => true) || l("System prompt", "系统提示"), false);
    default:
      return model === null ? plain(l("Unknown model", "未知模型"), false) : plain(model);
  }
}

const isAgentEdit = ({ modelCall }: IssueOccurrence): boolean => modelCall?.change?.edits?.some((edit) => edit.callId) ?? false;

/** What holds for all of these lost caches, as far as the record shows it. */
export function cacheLossFact(occurrences: readonly IssueOccurrence[], language: LanguageMode): string {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { cause } = occurrences[0]!.modelCall!;
  const count = occurrences.length;
  const sessions = new Set(occurrences.map((item) => item.sessionKey)).size;
  switch (cause) {
    case null: {
      const lifetimes = [...new Set(occurrences.map((item) => item.modelCall!.lifetimeMs))].sort((a, b) => a - b).map((ms) => formatWait(ms, language));
      return lifetimes.length === 1
        ? l(`The cache lasts about ${lifetimes[0]}.`, `缓存大约保留 ${lifetimes[0]}。`)
        : l(`The cache lasts about ${lifetimes.join(" or ")}, depending on the model.`, `缓存大约保留 ${lifetimes.join("或 ")}，不同模型不一样。`);
    }
    case "model":
      return l("Models do not share a cache.", "不同模型的缓存不通用。");
    case "provider":
      return l("Providers do not share a cache.", "不同渠道的缓存不通用。");
    case "tools":
      return l(`Loaded mid-conversation in ${sessions} sessions; the cache was lost ${count}×.`, `${sessions} 个会话在对话中途加载它，共丢了 ${count} 次缓存。`);
    case "toolset":
      return l(`The tool definitions changed mid-conversation in ${sessions} sessions; the cache was lost ${count}×.`, `${sessions} 个会话的工具定义在对话中途变了，共丢了 ${count} 次缓存。`);
    case "instructions": {
      const byAgent = occurrences.filter(isAgentEdit).length;
      return l(`Changes to it in ${sessions} sessions lost the cache ${count}×`, `${sessions} 个会话因为它改动，共丢了 ${count} 次缓存`)
        + (byAgent > 0 ? l(`; the agent is known to have made ${byAgent} of them.`, `，其中 ${byAgent} 次查到是 Agent 改的。`) : l(".", "。"));
    }
    case "settings":
      return l("It is part of the system prompt, which changed mid-conversation.", "它写在系统提示里，对话中途变了。");
    case "history":
      return l("The session does not record which part is missing.", "会话里没有记录少了哪一段。");
    case "server":
      return l("No change to the tools or the system prompt was found. The provider's logs are not visible here, so this is not certain.", "没有查到工具定义或系统提示的改动。看不到服务端日志，无法确认。");
    case "start":
      return l("Not even the start of the request was reused. This agent's sessions do not record what its requests hold, so the cause cannot be found.", "连请求开头都没有命中。这个 Agent 的会话不记录请求内容，查不到原因。");
    case "unknown":
      return l("The session shows no cause.", "会话里查不到原因。");
  }
}

/** The column that tells lost caches of the same cause apart; null when time, session and cost already do. */
export function cacheLossColumn(cause: CacheLossCause | null, language: LanguageMode): { label: string; value: (occurrence: IssueOccurrence) => string } | null {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const gap = ({ modelCall }: IssueOccurrence) => formatWait(modelCall!.gapMs, language);
  switch (cause) {
    case null:
      return { label: l("Away", "离开"), value: gap };
    case "instructions":
    case "settings":
      return {
        label: l("Change", "改动"),
        value: (occurrence) => {
          const edits = occurrence.modelCall!.change?.edits ?? [];
          const lines = (cause === "instructions" ? edits.filter(isFileEdit) : edits).reduce((sum, { added, removed }) => sum + Math.max(added, removed), 0);
          return [
            ...(lines > 0 ? [l(lines === 1 ? "1 line" : `${lines} lines`, `${lines} 行`)] : []),
            ...(isAgentEdit(occurrence) ? [l("by the agent", "Agent 改的")] : []),
          ].join(" · ");
        },
      };
    case "history":
      return { label: l("Missing", "少了"), value: ({ modelCall }) => l(`${formatTokenCount(modelCall!.removedTokens)} tokens`, `${formatTokenCount(modelCall!.removedTokens)} token`) };
    case "server":
    case "start":
    case "unknown":
      return { label: l("Since last call", "距上次调用"), value: gap };
    case "model":
    case "provider":
    case "tools":
    case "toolset":
      return null;
  }
}

/** How many tools an update touched, or how often loading tools lost the cache, which it does not always do. */
export function toolNote({ cause, change, model, toolLoads }: IssueModelCall, isAllTime: boolean, language: LanguageMode): string | null {
  if (cause === "toolset" && change?.toolsUpdated) {
    const { toolsUpdated, toolsAdded, toolsRemoved } = change;
    const l = (en: string, zh: string) => localize(language, en, zh);
    return [
      l(`${toolsUpdated} tools updated`, `更新了 ${toolsUpdated} 个工具`),
      ...(toolsAdded ? [l(`${toolsAdded} added`, `新增 ${toolsAdded} 个`)] : []),
      ...(toolsRemoved ? [l(`${toolsRemoved} removed`, `移除 ${toolsRemoved} 个`)] : []),
    ].join(l(", ", "，")) + l(".", "。");
  }
  if (!toolLoads) return null;
  const { total, lost } = toolLoads;
  return localize(
    language,
    `${isAllTime ? "In all" : "In the last 30 days"}, ${model ?? "this model"} on this provider loaded tools mid-conversation ${total}× and lost the cache ${lost}×.`,
    `${isAllTime ? "一共" : "近 30 天"}，这个渠道的 ${model ?? "模型"} 中途加载工具 ${total} 次，${lost} 次丢了缓存。`,
  );
}

export function issueKindLabel(kind: IssueKind, language: LanguageMode): string {
  return localize(language, ...COPY[kind].title);
}

export function issueTitle({ kind, tool }: ObservabilityIssue, language: LanguageMode): string {
  return tool === null ? issueKindLabel(kind, language) : localize(language, `${tool} failed`, `${tool} 报错`);
}

export function issueExplanation(kind: IssueKind, language: LanguageMode): string | null {
  const { explanation } = COPY[kind];
  return explanation ? localize(language, ...explanation) : null;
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

/** Names the measured cost of a problem. */
export function issueCostLabel(kind: IssueKind, language: LanguageMode): string | null {
  switch (issueCostUnit(kind)) {
    case "usd":
      return localize(language, "Extra spend", "多花");
    case "ms":
      return localize(language, "Waited", "白等");
    case "chars":
      return localize(language, "Read again", "重复读");
    case null:
      return null;
  }
}
