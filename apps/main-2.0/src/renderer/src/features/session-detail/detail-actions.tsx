import type { ReactElement, ReactNode } from "react";
import { ArrowRightLeft, ChevronDown, CloudUpload, Copy, Download, ExternalLink, FolderOpen, Play, Tag, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { canDeleteSessionLocally } from "../../../../core/session-environment";
import { isSessionSource, sessionSourceDescriptor } from "../../../../core/session-sources";
import type { SessionSearchResult } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { isRemoteSession, remoteRevealTitle } from "../../session-ui";
import { MenuButton } from "../../ui/menu";

/**
 * Session action bar: every action is a visible button grouped by purpose; only the
 * two Markdown export variants share a menu. Capability rules (local-only reveal, remote sync,
 * local deletion) are derived from the session here.
 */
export function DetailActions({
  session,
  language,
  actionRunning,
  revealLabel,
  showItermAction,
  canResume,
  canOpenApp = false,
  canMigrate,
  migrationTitle,
  remoteUploadDisabled,
  onResume,
  onResumeIterm,
  onOpenApp,
  onReveal,
  onAddTag,
  onMigrate,
  onUploadRemote,
  onCopyResume,
  onCopyMarkdown,
  onExportMarkdown,
  onExportJson,
  onCopyPlain,
  onDelete,
  trailing,
}: {
  session: SessionSearchResult;
  language: LanguageMode;
  actionRunning: boolean;
  revealLabel: string;
  showItermAction: boolean;
  canResume: boolean;
  canOpenApp?: boolean;
  canMigrate: boolean;
  migrationTitle: string;
  remoteUploadDisabled: boolean;
  onResume: () => void;
  onResumeIterm: () => void;
  onOpenApp?: () => void;
  onReveal: () => void;
  onAddTag: () => void;
  onMigrate: () => void;
  onUploadRemote?: () => void;
  onCopyResume: () => void;
  onCopyMarkdown: () => void;
  onExportMarkdown: (includeToolTrace: boolean) => void;
  onExportJson: () => void;
  onCopyPlain: () => void;
  onDelete: () => void;
  trailing?: ReactNode;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const localOnlyDisabled = isRemoteSession(session);
  const canDelete = canDeleteSessionLocally(session);
  const canSyncSession = isSessionSource(session.source)
    && sessionSourceDescriptor(session.source).capabilities.sessionSync;
  const revealTitle = localOnlyDisabled
    ? remoteRevealTitle(language)
    : session.filePath
      ? `${l(`Show session file in ${revealLabel}`, `在 ${revealLabel} 中定位会话文件`)}\n${session.filePath}`
      : l(`Show in ${revealLabel}`, `在 ${revealLabel} 中显示`);

  const openAppLabel = session.source === "antigravity"
    ? l("Open in Antigravity", "在 Antigravity 中打开")
    : session.source === "claude-app"
      ? l("Open in Claude", "在 Claude 中打开")
      : l("Open App", "打开应用");

  return (
    <div className="detail-actions">
      <div className="detail-action-group">
        {canResume ? (
          <button className="primary" onClick={onResume} disabled={actionRunning}>
            <Play size={12} /> {session.source === "codex-app" ? l("Open in Codex", "在 Codex 中打开") : l("Resume", "恢复")}
          </button>
        ) : canOpenApp && onOpenApp ? (
          <button className="primary" onClick={onOpenApp} disabled={actionRunning}>
            <ExternalLink size={12} /> {openAppLabel}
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
          <button onClick={onCopyResume} disabled={actionRunning} title={l("Copy resume command", "复制恢复命令")}>
            <Copy size={12} /> {l("Copy Command", "复制命令")}
          </button>
        ) : null}
        <button onClick={onCopyMarkdown} disabled={actionRunning} title={l("Copy Markdown", "复制 Markdown")}>{l("Copy MD", "复制 MD")}</button>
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
          <Download size={12} /> {l("Export JSON", "导出 JSON")}
        </button>
        <button onClick={onCopyPlain} disabled={actionRunning} title={l("Copy plain text", "复制纯文本")}>{l("Copy Text", "复制文本")}</button>
      </div>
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
