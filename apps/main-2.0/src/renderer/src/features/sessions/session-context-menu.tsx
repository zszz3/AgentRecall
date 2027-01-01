import type { ReactElement } from "react";
import {
  AppWindow,
  ArrowRightLeft,
  Copy,
  Download,
  Ellipsis,
  Eye,
  EyeOff,
  FolderOpen,
  ListChecks,
  Pencil,
  Play,
  Share2,
  Star,
  Tag,
  Terminal,
  Trash2,
} from "lucide-react";
import type { ContextMenuState } from "../../app-types";
import { localize, type LanguageMode } from "../../language";
import {
  isRemoteSession,
  remoteMigrationTitle,
  remoteOpenAppTitle,
  remoteRevealTitle,
  SOURCE_LABEL,
  unsupportedMigrationTitle,
} from "../../session-ui";
import { canDeleteSessionLocally } from "../../../../core/session-environment";
import { ContextMenu, type ContextMenuAction } from "../../ui/context-menu";

const ICON_SIZE = 14;

export function SessionContextMenu({
  state,
  language,
  revealLabel,
  showMacActions,
  canResume,
  canOpenApp,
  canMigrate,
  onShareTeam,
  onRename,
  onAddTag,
  onToggleFavorite,
  onToggleHidden,
  onSelectMultiple,
  onResume,
  onResumeIterm,
  onOpenApp,
  onMigrate,
  onCopyResume,
  onCopyMarkdown,
  onCopyPlain,
  onExportMarkdown,
  onExportJson,
  onDelete,
  onReveal,
  onClose,
}: {
  state: ContextMenuState;
  language: LanguageMode;
  revealLabel: string;
  showMacActions: boolean;
  canResume: boolean;
  canOpenApp: boolean;
  canMigrate: boolean;
  onShareTeam(): void;
  onRename(): void;
  onAddTag(): void;
  onToggleFavorite?(): void;
  onToggleHidden?(): void;
  onSelectMultiple(): void;
  onResume(): void;
  onResumeIterm(): void;
  onOpenApp(): void;
  onMigrate(): void;
  onCopyResume(): void;
  onCopyMarkdown(): void;
  onCopyPlain(): void;
  onExportMarkdown(includeToolTrace: boolean): void;
  onExportJson(): void;
  onDelete(): void;
  onReveal(): void;
  onClose(): void;
}): ReactElement {
  const l = (en: string, zh: string): string => localize(language, en, zh);
  const { session } = state;
  const remote = isRemoteSession(session);
  const cached = session.sourceAvailable === false;
  const sourceLabel = SOURCE_LABEL[session.source];

  const promoteOpenApp = !canResume && canOpenApp && showMacActions;
  const openAppLabel = session.source === "antigravity"
    ? l("Open in Antigravity", "在 Antigravity 中打开")
    : l(`Open in ${sourceLabel}`, `在 ${sourceLabel} 中打开`);

  const more: ContextMenuAction[] = [
    ...(canResume && showMacActions && session.source !== "codex-app"
      ? [{ key: "iterm", label: l("Resume in iTerm", "在 iTerm 中恢复"), icon: <Terminal size={ICON_SIZE} />, onSelect: onResumeIterm }]
      : []),
    ...(canOpenApp && showMacActions && !promoteOpenApp
      ? [{ key: "app", label: l("Open native app", "打开原生应用"), icon: <AppWindow size={ICON_SIZE} />, unavailable: remote ? remoteOpenAppTitle(language) : undefined, onSelect: onOpenApp }]
      : []),
    {
      key: "migrate", label: l("Migrate to…", "迁移到…"), icon: <ArrowRightLeft size={ICON_SIZE} />,
      unavailable: canMigrate ? undefined : remote ? remoteMigrationTitle(language) : unsupportedMigrationTitle(language),
      onSelect: onMigrate,
    },
    {
      key: "team", label: l("Upload to team…", "上传到团队…"), icon: <Share2 size={ICON_SIZE} />,
      unavailable: remote
        ? l("Only local sessions can be uploaded", "仅支持上传本机会话")
        : cached ? l("The original session is no longer available", "原始会话已不可用") : undefined,
      onSelect: onShareTeam,
    },
    {
      key: "reveal", label: l(`Show in ${revealLabel}`, `在 ${revealLabel} 中显示`), icon: <FolderOpen size={ICON_SIZE} />,
      unavailable: remote ? remoteRevealTitle(language) : undefined,
      onSelect: onReveal,
    },
    { key: "select", label: l("Select multiple", "多选"), icon: <ListChecks size={ICON_SIZE} />, onSelect: onSelectMultiple },
  ];

  return (
    <ContextMenu
      point={state}
      label={l("Session actions", "会话操作")}
      onClose={onClose}
      items={[
        promoteOpenApp
          ? {
              key: "open-app",
              label: openAppLabel,
              icon: <AppWindow size={ICON_SIZE} />,
              unavailable: remote ? remoteOpenAppTitle(language) : undefined,
              onSelect: onOpenApp,
            }
          : {
              key: "resume",
              label: session.source === "codex-app"
                ? l("Open in Codex", "在 Codex 中打开")
                : canResume ? l("Resume in terminal", "在终端恢复") : l("Resume", "恢复"),
              icon: <Play size={ICON_SIZE} />,
              unavailable: canResume ? undefined : l(`${sourceLabel} sessions cannot be resumed`, `暂不支持恢复 ${sourceLabel} 会话`),
              onSelect: onResume,
            },
        { key: "rename", label: l("Rename…", "重命名…"), icon: <Pencil size={ICON_SIZE} />, onSelect: onRename },
        { key: "tag", label: l("Add tag…", "添加标签…"), icon: <Tag size={ICON_SIZE} />, onSelect: onAddTag },
        ...(onToggleFavorite
          ? [{
              key: "favorite",
              label: session.favorited ? l("Remove favorite", "取消收藏") : l("Favorite", "收藏"),
              icon: <Star size={ICON_SIZE} />,
              onSelect: onToggleFavorite,
            }]
          : []),
        ...(onToggleHidden
          ? [{
              key: "hidden",
              label: session.hidden ? l("Unhide session", "取消隐藏") : l("Hide session", "隐藏会话"),
              icon: session.hidden ? <Eye size={ICON_SIZE} /> : <EyeOff size={ICON_SIZE} />,
              onSelect: onToggleHidden,
            }]
          : []),
        "separator",
        {
          key: "copy", label: l("Copy", "复制"), icon: <Copy size={ICON_SIZE} />,
          items: [
            ...(canResume ? [{ key: "copy-command", label: l("Terminal command", "终端命令"), onSelect: onCopyResume }] : []),
            { key: "copy-markdown", label: "Markdown", onSelect: onCopyMarkdown },
            { key: "copy-plain", label: l("Plain text", "纯文本"), onSelect: onCopyPlain },
          ],
        },
        {
          key: "export", label: l("Export", "导出"), icon: <Download size={ICON_SIZE} />,
          items: [
            { key: "export-conversation", label: l("Markdown (conversation only)", "Markdown（仅对话）"), onSelect: () => onExportMarkdown(false) },
            { key: "export-complete", label: l("Markdown (with tool calls)", "Markdown（含工具调用）"), onSelect: () => onExportMarkdown(true) },
            { key: "export-json", label: "JSON", onSelect: onExportJson },
          ],
        },
        { key: "more", label: l("More", "更多"), icon: <Ellipsis size={ICON_SIZE} />, items: more },
        "separator",
        {
          key: "delete",
          label: cached ? l("Delete cache…", "删除缓存…") : l("Delete session…", "删除会话…"),
          icon: <Trash2 size={ICON_SIZE} />,
          danger: true,
          unavailable: canDeleteSessionLocally(session)
            ? undefined
            : remote
              ? l("Remote sessions cannot be deleted from here", "不能从本机删除远程会话")
              : l(`${sourceLabel} sessions cannot be deleted`, `暂不支持删除 ${sourceLabel} 会话`),
          onSelect: onDelete,
        },
      ]}
    />
  );
}
