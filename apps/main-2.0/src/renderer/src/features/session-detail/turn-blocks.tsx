import { createContext, useContext, useCallback, useMemo, useState } from "react";
import type { ReactElement } from "react";
import { AlertCircle, BotMessageSquare, Brain, ChevronRight, Paperclip, Wrench, X } from "lucide-react";

import { formatMessageTime } from "../../../../core/format-session";
import { traceCompactionSummary, tracePresentation } from "../../../../core/trace-presentation";
import type {
  SessionTraceSpan,
  SessionTurnDetail,
  SessionTurnMessage,
} from "../../../../core/types";
import { HighlightedSearchText, searchHighlightTerms } from "../../search-highlight";
import { localize, type LanguageMode } from "../../language";
import { Markdown } from "../../markdown";
import { markdownPreview } from "../../markdown-preview";
import { MessageHead } from "./message-shell";
import { collaborationMessageMetadata } from "./collaboration-message";
import {
  askFormHtml,
  buildTurnTimeline,
  durationLabel,
  durationMs,
  parsedToolSummary,
  payloadText,
  spanDisplayName,
  spanExecutionEvidence,
  shouldShowSpanStatus,
  spanStatusLabel,
  spanStatusSymbol,
  type TurnMessageRoleFilter,
  type TurnTimelineSpanNode,
} from "./turn-timeline";

const MESSAGE_TRUNCATE_LIMIT = 3_000;
const SPAN_PAYLOAD_PREVIEW_LIMIT = 2_400;

export const TurnDisplayState = createContext<Map<string, boolean> | null>(null);
function useTurnExpansion(key: string): [boolean, (value: boolean) => void] {
  const remembered = useContext(TurnDisplayState);
  const [expanded, setExpanded] = useState(() => remembered?.get(key) ?? false);
  const update = useCallback((value: boolean) => {
    remembered?.set(key, value);
    setExpanded(value);
  }, [key, remembered]);
  return [expanded, update];
}

function TurnSpanPayload({
  stateKey,
  label,
  payload,
  previewLimit,
  query = "",
  target = false,
  language,
}: {
  stateKey: string;
  label: string;
  payload: Record<string, unknown>;
  previewLimit?: number;
  query?: string;
  target?: boolean;
  language: LanguageMode;
}): ReactElement {
  const [expanded, setExpanded] = useTurnExpansion(`${stateKey}:full`);
  const [open, setOpen] = useTurnExpansion(`${stateKey}:open`);
  const text = useMemo(() => payloadText(payload), [payload]);
  const terms = useMemo(() => (query ? searchHighlightTerms(query) : []), [query]);
  const truncated = previewLimit !== undefined && text.length > previewLimit;
  const matchInPayload = useMemo(() => {
    if (terms.length === 0) return false;
    const lowered = text.toLowerCase();
    return terms.some((term) => lowered.includes(term));
  }, [text, terms]);
  const matchPastPreview = useMemo(() => {
    if (!truncated || previewLimit === undefined || terms.length === 0) return false;
    const tail = text.slice(previewLimit).toLowerCase();
    return terms.some((term) => tail.includes(term));
  }, [truncated, previewLimit, text, terms]);
  const autoExpanded = Boolean(target && matchPastPreview);
  const autoOpened = Boolean(target && matchInPayload);
  const effectiveExpanded = expanded || autoExpanded;
  const effectiveOpen = open || autoOpened;
  const visibleText = truncated && !effectiveExpanded
    ? `${text.slice(0, previewLimit)}${localize(language, "...(truncated)", "...（已截断）")}`
    : text;

  return (
    <details
      className="msg-tool-payload"
      open={effectiveOpen}
      data-no-animate={autoOpened ? "true" : undefined}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{label}</summary>
      <pre>
        {terms.length > 0 && matchInPayload
          ? <HighlightedSearchText text={visibleText} terms={terms} />
          : visibleText}
      </pre>
      {truncated ? (
        <button
          type="button"
          className="expand-toggle"
          aria-expanded={effectiveExpanded}
          onClick={() => setExpanded(!effectiveExpanded)}
        >
          <ChevronRight size={14} className={`motion-chevron${effectiveExpanded ? " is-open" : ""}`} />
          {effectiveExpanded
            ? localize(language, "Collapse detail", "收起详情")
            : localize(language, "Show full detail", "展开详情")}
        </button>
      ) : null}
    </details>
  );
}

function TurnMessageBlock({
  sessionKey,
  message,
  query,
  language,
  target = false,
  attachmentAccess,
}: {
  sessionKey: string;
  attachmentAccess: "session" | "download";
  message: SessionTurnMessage;
  query: string;
  language: LanguageMode;
  target?: boolean;
}): ReactElement {
  const [expanded, setExpanded] = useTurnExpansion(`message:${message.messageIndex}`);
  const [attachmentPreview, setAttachmentPreview] = useState<{
    name: string;
    kind: "image" | "text";
    data: string;
  } | null>(null);
  const truncated = message.content.length > MESSAGE_TRUNCATE_LIMIT;
  const content = useMemo(() => {
    if (!truncated || expanded) return message.content;
    return markdownPreview(
      message.content,
      MESSAGE_TRUNCATE_LIMIT,
      localize(language, "...(truncated)", "...（已截断）"),
    );
  }, [expanded, language, message.content, truncated]);
  const terms = useMemo(() => searchHighlightTerms(query), [query]);
  const useMarkdown = terms.length === 0;

  return (
    <div className={`msg ${message.role} ${message.phase === "commentary" ? "commentary" : ""} ${target ? "match-target" : ""}`} data-message-index={message.sourceMessageIndex ?? undefined}>
      <MessageHead
        role={message.role}
        phase={message.phase}
        timestamp={message.timestamp}
        language={language}
      />
      {useMarkdown ? (
        <div className="msg-body">
          <Markdown text={content} language={language} />
        </div>
      ) : (
        <pre className="msg-body msg-body-plain"><HighlightedSearchText text={content} terms={terms} /></pre>
      )}
      {(message.attachments?.length ?? 0) > 0 ? (
        <div className="message-attachments">
          {message.attachments?.map((attachment) => (
            <button
              type="button"
              key={attachment.id}
              disabled={attachmentAccess === "download" || attachment.status !== "available"}
              title={attachmentAccess === "download" ? localize(language, "Download the shared package to view this attachment", "下载分享包查看此附件") : attachment.status === "available"
                ? attachment.fileName
                : localize(language, "Attachment unavailable", "附件不可用")}
              onClick={() => {
                if (attachmentAccess === "download") return;
                const previewRequest = attachment.remoteObjectKey && attachment.sha256
                  ? window.sessionSearch.previewRemoteSessionAttachment(
                    attachment.remoteObjectKey,
                    attachment.sha256,
                    attachment.mimeType,
                    attachment.previewKind,
                  )
                  : window.sessionSearch.previewAttachment(sessionKey, attachment.id);
                void previewRequest
                  .then((preview) => {
                    if ((preview.kind === "image" || preview.kind === "text") && preview.data) {
                      setAttachmentPreview({
                        name: attachment.fileName,
                        kind: preview.kind,
                        data: preview.data,
                      });
                    }
                  })
                  .catch(() => undefined);
              }}
            >
              <Paperclip size={14} />
              <span>{attachment.fileName}</span>
              {attachment.sizeBytes ? <small>{Math.ceil(attachment.sizeBytes / 1024)} KB</small> : null}
            </button>
          ))}
        </div>
      ) : null}
      {truncated ? (
        <button className="expand-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <ChevronRight size={14} className={`motion-chevron${expanded ? " is-open" : ""}`} />
          {expanded ? localize(language, "Collapse", "收起") : localize(language, "Show full content", "展开全文")}
        </button>
      ) : null}
      {attachmentPreview ? (
        <div className="attachment-preview-backdrop" onClick={() => setAttachmentPreview(null)}>
          <div className="attachment-preview-dialog" onClick={(event) => event.stopPropagation()}>
            <header>
              <strong>{attachmentPreview.name}</strong>
              <button
                type="button"
                onClick={() => setAttachmentPreview(null)}
                aria-label={localize(language, "Close", "关闭")}
              >
                <X size={16} />
              </button>
            </header>
            {attachmentPreview.kind === "image"
              ? <img src={attachmentPreview.data} alt={attachmentPreview.name} />
              : <pre>{attachmentPreview.data}</pre>}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function TurnSpanBlock({
  span,
  children = [],
  query = "",
  language,
  target = false,
}: {
  span: SessionTraceSpan;
  children?: TurnTimelineSpanNode[];
  query?: string;
  language: LanguageMode;
  target?: boolean;
}): ReactElement {
  const [open, setOpen] = useTurnExpansion(`${span.id}:open`);
  const elapsed = durationLabel(durationMs(span.startedAt, span.endedAt));
  const collaboration = collaborationMessageMetadata(span.attributes);
  const compactionSummary = traceCompactionSummary(span.attributes);
  const eventType = typeof span.attributes.eventType === "string" ? span.attributes.eventType : null;
  const traceKind = span.attributes.traceKind;
  const kind = traceKind === "tool_call" || traceKind === "tool_result" ? traceKind : "event";
  const category = tracePresentation({ kind, eventType }).category;
  const agentRelated = category === "collaboration" || span.name.startsWith("collaboration.");
  const reasoningRelated = category === "reasoning";
  const SpanIcon = agentRelated ? BotMessageSquare : reasoningRelated ? Brain : Wrench;
  const showStatus = shouldShowSpanStatus(span);
  const evidence = spanExecutionEvidence(span);
  const terminal = span.status === "completed" || span.status === "failed" || span.status === "aborted";
  const evidenceClass = evidence === "static-only" || (evidence === "recorded-request" && !terminal)
    ? `evidence-${evidence}`
    : "";
  const autoOpened = Boolean(target && query);
  const effectiveOpen = open || autoOpened;
  return (
    <details
      className={`msg tool ${span.status} ${children.length > 0 ? "msg-tool-group" : ""} ${evidenceClass} ${target ? "match-target" : ""}`}
      open={effectiveOpen}
      data-no-animate={autoOpened ? "true" : undefined}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="msg-tool-summary">
        <span className="msg-avatar" aria-hidden>
          <SpanIcon size={agentRelated || reasoningRelated ? 13 : 11} />
        </span>
        <span className="msg-head">
          <strong>{spanDisplayName(span)}</strong>
          {showStatus ? (
            <span className="msg-tool-status">
              {spanStatusSymbol(span)} {spanStatusLabel(span, language)}
            </span>
          ) : null}
          <span className="msg-time">
            {elapsed ? <span>{elapsed}</span> : null}
            {span.startedAt ? <span>{formatMessageTime(span.startedAt, language)}</span> : null}
          </span>
        </span>
      </summary>
      <div className="msg-tool-body">
        {span.callId ? <code className="msg-tool-call-id">{span.callId}</code> : null}
        {collaboration?.author || collaboration?.recipient
          ? <code className="msg-tool-call-id">{collaboration.author || "?"} → {collaboration.recipient || "?"}</code>
          : null}
        {compactionSummary ? (
          <div className="trace-meta">
            <span>{localize(
              language,
              `${compactionSummary.itemCount} ${compactionSummary.itemCount === 1 ? "item" : "items"}`,
              `共 ${compactionSummary.itemCount} 项`,
            )}</span>
            {compactionSummary.itemTypes.map(({ type, count }) => (
              <span key={type}>{type} {count}</span>
            ))}
          </div>
        ) : null}
        {span.input ? (
          <TurnSpanPayload
            stateKey={`${span.id}:input`}
            label={localize(language, "Input", "输入")}
            payload={span.input}
            previewLimit={SPAN_PAYLOAD_PREVIEW_LIMIT}
            query={query}
            target={target}
            language={language}
          />
        ) : null}
        {span.output ? (
          <TurnSpanPayload
            stateKey={`${span.id}:output`}
            label={localize(language, "Output", "输出")}
            payload={span.output}
            previewLimit={SPAN_PAYLOAD_PREVIEW_LIMIT}
            query={query}
            target={target}
            language={language}
          />
        ) : null}
        {span.error ? (
          <div className="msg-tool-error">
            <AlertCircle size={13} />
            <pre>{span.error}</pre>
          </div>
        ) : null}
      </div>
      {children.length > 0 ? (
        <div className="msg-tool-child-results">
          <div className="msg-tool-code-mode-origin" role="note">
            <strong>{localize(
              language,
              `AST static parse · ${children.length} ${children.length === 1 ? "call" : "calls"}`,
              `AST 静态解析 · ${children.length} 个调用`,
            )}</strong>
            <span>{localize(
              language,
              "Call ownership and code arguments come from the exec AST; status and output come from runtime records.",
              "调用归属与代码参数来自 exec AST；状态和输出来自运行时记录",
            )}</span>
          </div>
          {children.map((child) => {
            const summary = parsedToolSummary(child.span);
            const staticOnly = spanExecutionEvidence(child.span) === "static-only";
            return (
              <div className="msg-tool-child-result" key={child.span.id}>
                {!staticOnly ? (
                  <TurnSpanBlock span={child.span} children={child.children} query={query} language={language} target={target} />
                ) : null}
                <div className="msg-tool-parsed-result">
                  <span className="msg-tool-parsed-result-label">
                    {localize(language, "AST parsed", "AST 解析")}
                  </span>
                  <strong>{spanDisplayName(child.span)}</strong>
                  <code>{summary || localize(language, "Arguments not statically resolved", "参数未能静态解析")}</code>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </details>
  );
}

/** Reads the visible text of a form without rendering its markup; DOMParser documents run no scripts and load nothing. */
function formText(html: string): string {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  for (const element of body.querySelectorAll("script, style")) element.remove();
  for (const element of body.querySelectorAll("p, legend, label, li, option, h1, h2, h3, h4, tr, pre, div")) {
    if (element.matches("li, option, label:has(input[type=radio], input[type=checkbox])")) element.prepend("- ");
    element.prepend("\n");
    element.append("\n");
  }
  return (body.textContent ?? "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}

function TurnQuestionBlock({
  span,
  html,
  query,
  language,
  target,
}: {
  span: SessionTraceSpan;
  html: string;
  query: string;
  language: LanguageMode;
  target: boolean;
}): ReactElement {
  const question = useMemo(() => formText(html), [html]);
  const terms = useMemo(() => searchHighlightTerms(query), [query]);
  const answers = Array.isArray(span.output?.answers)
    ? span.output.answers as Array<{ question: string; answer: string }>
    : [];
  const result = span.status === "aborted"
    ? localize(language, "Cancelled without an answer", "已取消，未回答")
    : span.error
      ? span.error
      : answers.length > 0
        ? answers.map(({ question: label, answer }) =>
            `${label}: ${answer || localize(language, "(blank)", "（未填写）")}`).join("\n")
        : span.output
          ? payloadText(span.output)
          : localize(language, "No answer recorded", "没有记录到回答");
  return (
    <div className={`msg assistant turn-question ${target ? "match-target" : ""}`}>
      <MessageHead role="assistant" timestamp={span.startedAt ?? ""} language={language} />
      <pre className="msg-body msg-body-plain"><HighlightedSearchText text={question} terms={terms} /></pre>
      <div className="msg-body turn-question-result">
        <strong>{localize(language, "Your answer", "你的回答")}</strong>
        <pre className="msg-body-plain"><HighlightedSearchText text={result} terms={terms} /></pre>
      </div>
    </div>
  );
}

export function TurnDetailTimeline({
  sessionKey,
  turnId,
  detail,
  showTools,
  roleFilter,
  query,
  language,
  matchedMessageIndex,
  activeFindMatchKey,
  attachmentAccess,
}: {
  sessionKey: string;
  turnId: string;
  detail: SessionTurnDetail;
  showTools: boolean;
  roleFilter: TurnMessageRoleFilter;
  query: string;
  language: LanguageMode;
  matchedMessageIndex: number | null;
  activeFindMatchKey: string | null;
  attachmentAccess: "session" | "download";
}): ReactElement {
  const timeline = useMemo(
    () => buildTurnTimeline(detail, showTools, roleFilter),
    [detail, roleFilter, showTools],
  );
  const interruptedWithoutReply = detail.status === "aborted"
    && roleFilter !== "user"
    && !detail.messages.some((message) => message.role === "assistant" && message.phase !== "commentary");
  return (
    <div className="turn-timeline">
      {timeline.map((item) => {
        const findKey = `${turnId}:${item.key}`;
        const questionHtml = item.kind === "span" ? askFormHtml(item.span) : null;
        const target = activeFindMatchKey === findKey;
        return (
          <div
            key={item.key}
            className={`turn-timeline-item ${item.kind}`}
            data-timeline-key={item.key}
            data-find-key={findKey}
          >
            {item.kind === "message" ? (
              <TurnMessageBlock
                sessionKey={sessionKey}
                attachmentAccess={attachmentAccess}
                message={item.message}
                query={query}
                language={language}
                target={target || (matchedMessageIndex !== null && item.message.sourceMessageIndex === matchedMessageIndex)}
              />
            ) : questionHtml !== null ? (
              <TurnQuestionBlock span={item.span} html={questionHtml} query={query} language={language} target={target} />
            ) : (
              <TurnSpanBlock span={item.span} children={item.childSpans} query={query} language={language} target={target} />
            )}
          </div>
        );
      })}
      {interruptedWithoutReply ? (
        <div className="turn-interrupted-note" role="note">
          {localize(language, "Interrupted before the model replied", "已中断，模型未回复")}
        </div>
      ) : null}
    </div>
  );
}
