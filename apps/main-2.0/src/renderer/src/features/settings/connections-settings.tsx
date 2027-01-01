import { useEffect, useRef, useState, type ReactElement } from "react";
import { Activity, Container, Laptop, Plus, RefreshCw, Server, SlidersHorizontal, Trash2, X } from "lucide-react";

import { formatRelativeTime } from "../../../../core/format-session";
import type { RemoteHealthReport } from "../../../../core/remote-health";
import type { EnvironmentUpsertInput, SessionEnvironment } from "../../../../core/types";
import { EnvironmentSyncSettingsDialog } from "./environment-sync-settings-dialog";
import { localize, type LanguageMode } from "../../language";
import {
  environmentStatus,
  environmentStatusLabel,
  environmentTarget,
} from "../environments/environment-display";

export function ConnectionsSettings({
  language,
  platform,
  environments,
  environmentHealthReports,
  diagnosingEnvironmentId,
  onAddSsh,
  onAddWsl,
  onRefreshEnvironment,
  onDiagnoseEnvironment,
  onDeleteEnvironment,
  onSaveEnvironment,
}: {
  language: LanguageMode;
  platform: NodeJS.Platform;
  environments: SessionEnvironment[];
  environmentHealthReports: Record<string, RemoteHealthReport>;
  diagnosingEnvironmentId: string | null;
  onAddSsh: () => void;
  onAddWsl?: () => void;
  onRefreshEnvironment: (environment: SessionEnvironment) => void;
  onDiagnoseEnvironment: (environment: SessionEnvironment) => void;
  onDeleteEnvironment: (environment: SessionEnvironment) => void;
  onSaveEnvironment: (input: EnvironmentUpsertInput) => Promise<void>;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [editingEnvironment, setEditingEnvironment] = useState<SessionEnvironment | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<SessionEnvironment | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const handleConfirmDelete = (): void => {
    if (!confirmDelete || deletingId) return;
    const target = confirmDelete;
    setDeletingId(target.id);
    void Promise.resolve(onDeleteEnvironment(target)).finally(() => {
      if (!aliveRef.current) return;
      setDeletingId(null);
      setConfirmDelete(null);
    });
  };

  return (
    <section className="settings-pane connections-pane">
      <header className="settings-pane-head settings-pane-head-row">
        <div>
          <h3>{l("Connections", "连接")}</h3>
          <p>{l("Local, WSL, and SSH environments indexed by session search.", "会话搜索索引的本地、WSL 和 SSH 环境。")}</p>
        </div>
        {platform === "win32" && onAddWsl ? (
          <button className="settings-action-button" onClick={onAddWsl}>
            <Container size={14} />
            <span>{l("Add WSL", "添加 WSL")}</span>
          </button>
        ) : null}
        <button className="settings-action-button" onClick={onAddSsh}>
          <Plus size={14} />
          <span>{l("Add SSH", "添加 SSH")}</span>
        </button>
      </header>
      <div className="connection-list">
        {environments.map((environment) => {
          const report = environmentHealthReports[environment.id];
          const diagnosing = diagnosingEnvironmentId === environment.id;
          const deleting = deletingId === environment.id;
          return (
            <div key={environment.id} className={`connection-row ${environmentStatus(environment)} ${report ? "with-diagnostics" : ""}`}>
              <div className="connection-icon">{environment.kind === "local" ? <Laptop size={15} /> : environment.kind === "wsl" ? <Container size={15} /> : <Server size={15} />}</div>
              <div className="connection-main">
                <span className="connection-title">{environment.label}</span>
                <span className="connection-target">{environmentTarget(environment, language)}</span>
                {environment.lastError ? <span className="connection-error">{environment.lastError}</span> : null}
              </div>
              <span className="connection-status">{environmentStatusLabel(environment, language)}</span>
              {environment.kind !== "local" ? (
                <div className="connection-actions">
                  <button type="button" className="icon-button" disabled={deleting} onClick={() => setEditingEnvironment(environment)}
                    title={l("Sync settings", "同步设置")} aria-label={l(`Sync settings ${environment.label}`, `同步设置 ${environment.label}`)}>
                    <SlidersHorizontal size={14} />
                  </button>
                  <button
                    className="icon-button"
                    disabled={diagnosing || deleting}
                    onClick={() => onDiagnoseEnvironment(environment)}
                    title={l("Diagnose", "诊断")}
                    aria-label={l(`Diagnose ${environment.label}`, `诊断 ${environment.label}`)}
                  >
                    <Activity size={14} />
                  </button>
                  <button
                    className="icon-button"
                    disabled={deleting}
                    onClick={() => onRefreshEnvironment(environment)}
                    title={l("Refresh", "刷新")}
                    aria-label={l(`Refresh ${environment.label}`, `刷新 ${environment.label}`)}
                  >
                    <RefreshCw size={14} />
                  </button>
                  <button
                    className="icon-button danger"
                    disabled={deleting || deletingId !== null}
                    onClick={() => setConfirmDelete(environment)}
                    title={l("Delete", "删除")}
                    aria-label={l(`Delete ${environment.label}`, `删除 ${environment.label}`)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ) : null}
              {report ? (
                <div className="connection-diagnostics">
                  <div className="connection-diagnostics-head">
                    <span>{report.summary}</span>
                    <time>{formatRelativeTime(report.checkedAt, language)}</time>
                  </div>
                  <div className="connection-diagnostic-list">
                    {report.checks.map((check) => (
                      <div key={check.id} className={`connection-diagnostic-check ${check.status}`}>
                        <span className="connection-diagnostic-dot" />
                        <span className="connection-diagnostic-label">{check.label}</span>
                        <span className="connection-diagnostic-message" title={check.detail ?? check.message}>
                          {check.message}
                          {check.suggestion ? <small style={{ display: "block" }}>{check.suggestion}</small> : null}
                          {check.repairCommand ? <code style={{ display: "block", userSelect: "text" }}>{check.repairCommand}</code> : null}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {editingEnvironment ? <EnvironmentSyncSettingsDialog key={editingEnvironment.id} environment={editingEnvironment}
        language={language} onSaveEnvironment={onSaveEnvironment} onClose={() => setEditingEnvironment(null)} /> : null}
      {confirmDelete ? (
        <div className="dialog-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !deletingId) setConfirmDelete(null); }}>
          <section
            className="command-dialog delete-session-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-label={l("Remove environment", "移除环境")}
          >
            <div className="dialog-title">
              <span>{l("Remove environment", "移除环境")}</span>
              <button
                type="button"
                className="icon-button"
                disabled={Boolean(deletingId)}
                onClick={() => setConfirmDelete(null)}
                aria-label={l("Close", "关闭")}
              >
                <X size={16} />
              </button>
            </div>
            <p className="dialog-copy">
              {l(
                `Remove "${confirmDelete.label}" from AgentRecall? Remote session files on the host are not deleted.`,
                `确定从 AgentRecall 中移除「${confirmDelete.label}」吗？远端主机上的原始会话文件不会被删除。`,
              )}
            </p>
            <div className="dialog-actions">
              <button type="button" disabled={Boolean(deletingId)} onClick={() => setConfirmDelete(null)}>
                {l("Cancel", "取消")}
              </button>
              <button type="button" className="danger-action" disabled={Boolean(deletingId)} onClick={handleConfirmDelete}>
                {deletingId ? l("Removing…", "移除中…") : l("Remove", "移除")}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  );
}
