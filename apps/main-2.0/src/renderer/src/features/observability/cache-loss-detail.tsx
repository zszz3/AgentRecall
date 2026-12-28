import { Fragment, type ReactElement } from "react";
import type { IssueModelCall, IssueOccurrence, IssueStepsTarget, ObservabilityIssueStep, ObservabilityIssueSteps } from "../../../../core/observability-issues";
import { formatTokenCount } from "../../format-count";
import { localize, type LanguageMode } from "../../language";
import { formatUsd } from "../workbench/workbench-economics";
import { cacheLossSubject, formatWait, promptEditLabel, toolNote } from "./issue-copy";

/** The steps to ask for: what ran since the previous model call, what caused the change and what came of it. */
export function cacheLossStepsTarget({ turnId, spanId, at }: IssueOccurrence, { gapMs, isSubagent, cause, change }: IssueModelCall): IssueStepsTarget {
  const callIds = [change?.loadedBy, ...(change?.edits ?? []).map((edit) => edit.callId)].filter((id) => id !== undefined);
  return { turnId, spanId, around: { at, previousAt: at - gapMs, isSubagent, callIds: [...new Set(callIds)], toolNames: (cause === "tools" && change?.toolNames) || [] } };
}

/** Where a change sits in the request, in the order it is sent, which is the order a cache matches it in; null when nothing in it is known to have changed. */
export function CacheLossPlace({ call, language }: { call: IssueModelCall; language: LanguageMode }): ReactElement | null {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { cause } = call;
  if (cause !== "tools" && cause !== "toolset" && cause !== "instructions" && cause !== "settings") return null;
  const { label, isCode } = cacheLossSubject(call, language);
  const isTool = cause === "tools" || cause === "toolset";
  const changed = `${cause === "tools" ? "+ " : ""}${label}`;
  const prompt = l("System prompt", "系统提示");
  return (
    <div className="cache-loss-place">
      <span>{l("Tools", "工具定义")}</span>
      {isTool ? null : <span>{prompt}</span>}
      {isCode ? <code data-changed>{changed}</code> : <span data-changed>{changed}</span>}
      {isTool ? <span data-lost>{prompt}</span> : null}
      <span data-lost>{l("History", "历史对话")}</span>
      <em>{l("Billed again from here on", "从这里往后重新计费")}</em>
    </div>
  );
}

/** Cached tokens before and at the loss. */
export function cachedTokensLost({ previousCachedTokens, cachedTokens, promptTokens }: IssueModelCall): string {
  // A previous call that only wrote the cache shows no hit to compare with; the size of this one says what was lost.
  return previousCachedTokens > cachedTokens
    ? `${formatTokenCount(previousCachedTokens)} → ${formatTokenCount(cachedTokens)}`
    : `${formatTokenCount(cachedTokens)} / ${formatTokenCount(promptTokens)}`;
}

interface TimelineRow {
  key: string;
  at: number;
  name: string;
  isTool: boolean;
  text: string;
  /** The text is a command, a path or a name rather than a sentence. */
  isCode: boolean;
  value: string;
  isCause: boolean;
  isFailed: boolean;
}

function timeline(occurrence: IssueOccurrence, call: IssueModelCall, { question, questionAt, steps, causeSpanIds }: ObservabilityIssueSteps, language: LanguageMode): TimelineRow[] {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { at } = occurrence;
  const previousAt = at - call.gapMs;
  const callRow = (key: string, time: number, cachedTokens: number, costUsd: number, model: string | null): TimelineRow => ({
    key, at: time, isTool: false, isCode: false, isCause: key === "call", isFailed: false,
    name: call.isSubagent ? l("Subagent call", "子代理调用") : l("Model call", "模型调用"),
    text: [
      ...(call.cause === "model" ? [model ?? "?"] : []),
      l(`${formatTokenCount(cachedTokens)} from cache`, `缓存命中 ${formatTokenCount(cachedTokens)}`),
    ].join(" · "),
    value: costUsd > 0 ? formatUsd(costUsd) : "",
  });
  const stepRow = (step: ObservabilityIssueStep): TimelineRow => {
    const isCause = causeSpanIds.includes(step.spanId);
    const isEdit = isCause && call.cause === "instructions" && !step.failed;
    return {
      key: step.spanId, at: step.startedAt ?? previousAt, name: step.name, isTool: true, isCode: !isEdit, isCause, isFailed: step.failed,
      text: step.failed ? step.result.split("\n", 1)[0]!
        : isEdit ? l(`Edited ${cacheLossSubject(call, language).full}`, `修改 ${cacheLossSubject(call, language).full}`)
          : step.input.replace(/\s+/gu, " "),
      value: step.failed ? l("Failed", "失败") : step.durationMs === null ? "" : formatWait(step.durationMs, language),
    };
  };
  const rows = [
    ...steps.map(stepRow),
    ...(question && questionAt !== null && questionAt >= previousAt && questionAt <= at
      ? [{ key: "question", at: questionAt, name: l("Your message", "你的提问"), isTool: false, text: question, isCode: false, value: "", isCause: false, isFailed: false }]
      : []),
  ];
  // Sorting is stable: a step recorded in the same millisecond follows the model call that asked for it.
  return [
    callRow("previous", previousAt, call.previousCachedTokens, call.previousCostUsd, call.previousModel),
    callRow("call", at, call.cachedTokens, call.costUsd, call.model),
    ...rows,
  ].sort((a, b) => a.at - b.at);
}

/** What one lost cache went through: the lines that changed and what ran since the previous model call. */
export function CacheLossSteps({ occurrence, call, steps, isAllTime, language }: {
  occurrence: IssueOccurrence;
  call: IssueModelCall;
  steps: ObservabilityIssueSteps;
  isAllTime: boolean;
  language: LanguageMode;
}): ReactElement {
  const day = new Date(occurrence.at).toDateString();
  const time = (at: number) => {
    const date = new Date(at);
    const clock = date.toLocaleTimeString("en-GB");
    return date.toDateString() === day ? clock : `${date.getMonth() + 1}/${date.getDate()} ${clock.slice(0, 5)}`;
  };
  const isPromptChange = call.cause === "instructions" || call.cause === "settings";
  const edits = (isPromptChange ? call.change?.edits ?? [] : []).filter((edit) => edit.lines.length > 0);
  const note = toolNote(call, isAllTime, language);
  return (
    <>
      {edits.length > 0 ? (
        <div className="issue-box cache-loss-lines">
          {edits.map((edit, editIndex) => (
            <Fragment key={editIndex}>
              {edits.length > 1 ? <span>{promptEditLabel(edit, language)}</span> : null}
              {edit.lines.map((line, index) => <code key={index} title={line} data-added={line.startsWith("+") || undefined}>{line}</code>)}
            </Fragment>
          ))}
        </div>
      ) : null}
      <div className="issue-box">
        {timeline(occurrence, call, steps, language).map((row) => (
          <div key={row.key} className="cache-loss-step" data-cause={row.isCause || undefined} data-failed={row.isFailed || undefined}>
            <time dateTime={new Date(row.at).toISOString()}>{time(row.at)}</time>
            {row.isTool ? <code title={row.name}>{row.name}</code> : <b>{row.name}</b>}
            {row.isCode ? <code title={row.text}>{row.text}</code> : <span title={row.text}>{row.text}</span>}
            <i>{row.value}</i>
          </div>
        ))}
      </div>
      {note ? <p>{note}</p> : null}
    </>
  );
}
