import type { ReactElement, ReactNode } from "react";
import { ArrowRightLeft, ChevronDown, CloudUpload, Copy, Download, ExternalLink, Eye, EyeOff, FolderOpen, MoreHorizontal, Play, Star, Tag, Terminal as TerminalIcon, Trash2 } from "lucide-react";
import { canDeleteSessionLocally } from "../../../../core/session-environment";
import { isSessionSource, sessionSourceDescriptor } from "../../../../core/session-sources";
import type { SessionSearchResult } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { isRemoteSession, remoteRevealTitle } from "../../session-ui";
import { MenuButton, type MenuItem } from "../../ui/menu";

/**
 * Session action bar: keeps high-frequency controls top-level and moves secondary copy,
 * export, migration, and delete actions into a compact overflow menu.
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
  onToggleFavorite,
  onToggleHidden,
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
  onToggleFavorite?: () => void;
  onToggleHidden?: () => void;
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

  const resumeLabel = session.source === "codex-app"
    ? l("Open in Codex", "在 Codex 中打开")
    : session.source === "antigravity"
      ? l("Open in Antigravity", "在 Antigravity 中打开")
      : l("Resume", "恢复");

  const openAppLabel = session.source === "antigravity"
    ? l("Open in Antigravity", "在 Antigravity 中打开")
    : session.source === "claude-app"
      ? l("Open in Claude", "在 Claude 中打开")
      : l("Open App", "打开应用");

  const moreItems: MenuItem[] = [
    ...(onToggleFavorite
      ? [{
          key: "favorite",
          section: l("Organize", "整理"),
          label: session.favorited ? l("Remove favorite", "取消收藏") : l("Favorite", "收藏"),
          icon: <Star size={13} />,
          disabled: actionRunning,
          onSelect: onToggleFavorite,
        }]
      : []),
    ...(onToggleHidden
      ? [{
          key: "hidden",
          section: l("Organize", "整理"),
          label: session.hidden ? l("Unhide session", "取消隐藏") : l("Hide session", "隐藏会话"),
          icon: session.hidden ? <Eye size={13} /> : <EyeOff size={13} />,
          disabled: actionRunning,
          onSelect: onToggleHidden,
        }]
      : []),
    {
      key: "migrate",
      section: l("Organize", "整理"),
      label: l("Migrate to…", "迁移"),
      icon: <ArrowRightLeft size={13} />,
      hint: !canMigrate ? migrationTitle : undefined,
      disabled: actionRunning || !canMigrate,
      onSelect: onMigrate,
    },
    ...(onUploadRemote && canSyncSession
      ? [{
          key: "upload-remote",
          section: l("Organize", "整理"),
          label: l("Save to Remote", "存云端"),
          icon: <CloudUpload size={13} />,
          hint: remoteUploadDisabled ? l("This session cannot be saved to cloud.", "此会话不能保存到云端。") : undefined,
          disabled: actionRunning || remoteUploadDisabled,
          onSelect: onUploadRemote,
        }]
      : []),
    ...(canResume
      ? [{
          key: "copy-resume",
          section: l("Copy", "复制"),
          label: l("Copy Command", "复制命令"),
          icon: <Copy size={13} />,
          disabled: actionRunning,
          onSelect: onCopyResume,
        }]
      : []),
    {
      key: "copy-md",
      section: l("Copy", "复制"),
      label: l("Copy MD", "复制 MD"),
      icon: <Copy size={13} />,
      disabled: actionRunning,
      onSelect: onCopyMarkdown,
    },
    {
      key: "copy-plain",
      section: l("Copy", "复制"),
      label: l("Copy Text", "复制文本"),
      icon: <Copy size={13} />,
      disabled: actionRunning,
      onSelect: onCopyPlain,
    },
    {
      key: "export-conversation",
      section: l("Export", "导出"),
      label: l("Export MD (Conversation only)", "导出 MD（仅会话）"),
      icon: <Download size={13} />,
      hint: l("No Tool Trace", "不含 Tool Trace"),
      disabled: actionRunning,
      onSelect: () => onExportMarkdown(false),
    },
    {
      key: "export-complete",
      section: l("Export", "导出"),
      label: l("Export MD (Complete record)", "导出 MD（完整记录）"),
      icon: <Download size={13} />,
      hint: l("Include Tool Trace", "包含 Tool Trace"),
      disabled: actionRunning,
      onSelect: () => onExportMarkdown(true),
    },
    {
      key: "export-json",
      section: l("Export", "导出"),
      label: l("Export JSON", "导出 JSON"),
      icon: <Download size={13} />,
      disabled: actionRunning,
      onSelect: onExportJson,
    },
    ...(canDelete
      ? [{
          key: "delete",
          section: l("Danger", "危险操作"),
          label: session.sourceAvailable === false ? l("Delete Cache", "删缓存") : l("Delete", "删除"),
          icon: <Trash2 size={13} />,
          danger: true,
          disabled: actionRunning,
          onSelect: onDelete,
        }]
      : []),
  ];

  return (
    <div className="detail-actions">
      <div className="detail-action-group">
        {canResume ? (
          <button className="primary" onClick={onResume} disabled={actionRunning}>
            <Play size={12} /> {resumeLabel}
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
        <button onClick={onAddTag} disabled={actionRunning}>
          <Tag size={12} /> {l("Add Tag", "标签")}
        </button>
      </div>
      <div className="detail-action-group detail-action-group-end">
        <MenuButton
          className="detail-more"
          label={l("More actions", "更多操作")}
          icon={<MoreHorizontal size={13} />}
          text={<>{l("More", "更多")} <ChevronDown size={11} /></>}
          disabled={actionRunning}
          items={moreItems}
        />
      </div>
      {trailing ? <div className="detail-actions-trailing">{trailing}</div> : null}
    </div>
  );
}
