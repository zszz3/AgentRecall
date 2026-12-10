import type { ReactElement, ReactNode } from "react";
import { ArrowRightLeft, ChevronDown, CloudUpload, Copy, Download, FolderOpen, Play, Sparkles, Tag, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { canDeleteSessionLocally } from "../../../../core/session-environment";
import { isSessionSource, sessionSourceDescriptor, supportsAiSummarySource } from "../../../../core/session-sources";
import type { RuntimeInvocationSummary, SessionSearchResult } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { isRemoteSession, remoteRevealTitle } from "../../session-ui";
import { MenuButton } from "../../ui/menu";
import { InvocationOwnerActions } from "./invocation-owner";

/**
 * Session action bar: every action is a visible button grouped by purpose; only the
 * two Markdown export variants share a menu. Capability rules (local-only reveal, AI summary support, remote
 * sync, local deletion) are derived from the session here.
 */
export function DetailActions({
  session,
  language,
  actionRunning,
  revealLabel,
  showItermAction,
  canResume,
  canMigrate,
  migrationTitle,
  summarizing,
  remoteUploadDisabled,
  onResume,
  onResumeIterm,
  onReveal,
  onSummarize,
  onAddTag,
  onMigrate,
  onUploadRemote,
  onCopyResume,
  onCopyMarkdown,
  onExportMarkdown,
  onExportJson,
  onCopyPlain,
  onDelete,
  onOpenInvocationOwner,
  trailing,
}: {
  session: SessionSearchResult;
  language: LanguageMode;
  actionRunning: boolean;
  revealLabel: string;
  showItermAction: boolean;
  canResume: boolean;
  canMigrate: boolean;
  migrationTitle: string;
  summarizing: boolean;
  remoteUploadDisabled: boolean;
  onResume: () => void;
  onResumeIterm: () => void;
  onReveal: () => void;
  onSummarize: () => void;
  onAddTag: () => void;
  onMigrate: () => void;
  onUploadRemote?: () => void;
  onCopyResume: () => void;
  onCopyMarkdown: () => void;
  onExportMarkdown: (includeToolTrace: boolean) => void;
  onExportJson: () => void;
  onCopyPlain: () => void;
  onDelete: () => void;
  onOpenInvocationOwner?: (invocation: RuntimeInvocationSummary) => void;
  trailing?: ReactNode;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const localOnlyDisabled = isRemoteSession(session);
  const canDelete = canDeleteSessionLocally(session);
  const canSyncSession = isSessionSource(session.source)
    && sessionSourceDescriptor(session.source).capabilities.sessionSync;
  const revealTitle = localOnlyDisabled ? remoteRevealTitle(language) : l(`Show in ${revealLabel}`, `在${revealLabel}中显示`);

  return (
    <div className="detail-actions">
      <div className="detail-action-group">
        {canResume ? (
          <button className="primary" onClick={onResume} disabled={actionRunning}>
            <Play size={12} /> {session.source === "codex-app" ? l("Open in Codex", "在 Codex 中打开") : "Resume"}
          </button>
        ) : null}
        {canResume && showItermAction ? (
          <button onClick={onResumeIterm} disabled={actionRunning}>
            <TerminalIcon size={12} /> iTerm
          </button>
        ) : null}
        <button onClick={onReveal} disabled={actionRunning || localOnlyDisabled} title={revealTitle}>
          <FolderOpen size={12} /> {revealLabel}
        </button>
      </div>
      <div className="detail-action-group">
        {supportsAiSummarySource(session.source) ? (
          <button onClick={onSummarize} disabled={actionRunning || summarizing}>
            <Sparkles size={12} />{" "}
            {summarizing
              ? l("Summarizing...", "摘要中...")
              : session.aiSummary
                ? l("Re-summarize", "重新摘要")
                : l("AI Summary", "AI 摘要")}
          </button>
        ) : null}
        <button onClick={onMigrate} disabled={actionRunning || !canMigrate} title={migrationTitle}>
          <ArrowRightLeft size={12} /> {l("Migrate to…", "迁移")}
        </button>
        <button onClick={onAddTag} disabled={actionRunning}>
          <Tag size={12} /> {l("Add Tag", "标签")}
        </button>
        {onUploadRemote && canSyncSession ? (
          <button
            onClick={onUploadRemote}
            disabled={actionRunning || remoteUploadDisabled}
            title={remoteUploadDisabled ? l("This session cannot be saved to cloud.", "此会话不能保存到云端。") : undefined}
          >
            <CloudUpload size={12} /> {l("Save to Remote", "存云端")}
          </button>
        ) : null}
      </div>
      <div className="detail-action-group">
        {canResume ? (
          <button onClick={onCopyResume} disabled={actionRunning}>
            <Copy size={12} /> {l("Copy Cmd", "复制命令")}
          </button>
        ) : null}
        <button onClick={onCopyMarkdown} disabled={actionRunning}>Markdown</button>
        <MenuButton
          label={l("Export Markdown", "导出 Markdown")}
          icon={<Download size={12} />}
          text={<>{l("Export MD", "导出 MD")} <ChevronDown size={11} /></>}
          disabled={actionRunning}
          items={[
            { key: "export-conversation", label: l("Conversation only", "仅导出会话内容"), hint: l("No Tool Trace", "不含 Tool Trace"), onSelect: () => onExportMarkdown(false) },
            { key: "export-complete", label: l("Complete record", "导出完整记录"), hint: l("Include Tool Trace", "包含 Tool Trace"), onSelect: () => onExportMarkdown(true) },
          ]}
        />
        <button onClick={onExportJson} disabled={actionRunning}>
          <Download size={12} /> {l("Export JSON", "JSON")}
        </button>
        <button onClick={onCopyPlain} disabled={actionRunning}>{l("Plain Text", "纯文本")}</button>
      </div>
      {onOpenInvocationOwner ? (
        <InvocationOwnerActions session={session} language={language} onOpen={onOpenInvocationOwner} />
      ) : null}
      {canDelete ? (
        <div className="detail-action-group detail-action-group-end">
          <button className="danger" onClick={onDelete} disabled={actionRunning} title={session.sourceAvailable === false ? l("Delete Cache", "删除缓存") : l("Delete", "删除会话")}>
            <Trash2 size={12} /> {session.sourceAvailable === false ? l("Delete Cache", "删缓存") : l("Delete", "删除")}
          </button>
        </div>
      ) : null}
      {trailing ? <div className="detail-actions-trailing">{trailing}</div> : null}
    </div>
  );
}
