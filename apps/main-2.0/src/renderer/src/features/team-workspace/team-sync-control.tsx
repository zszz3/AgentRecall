import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { AlertCircle, ArrowDown, ArrowUp, CheckCircle2, LoaderCircle, ShieldAlert, X } from "lucide-react";
import type { TeamPullReport, TeamSpace, TrustDecision, TrustItem } from "@agentrecall/workspace-core";
import { TeamTrustDialog } from "./team-trust-dialog";
import type { TeamWorkspaceApi } from "../../../../preload/team-workspace";
import type { LanguageMode } from "../../language";

export function TeamSyncControl({
  team,
  enabled,
  externalBusy,
  language,
  api,
  onBusy,
  onSynced,
  onPush,
  pendingCount = 0,
  pullTriggerRef,
}: {
  pendingCount?: number;
  pullTriggerRef?: MutableRefObject<(() => void) | null>;
  team: TeamSpace;
  enabled: boolean;
  externalBusy: boolean;
  language: LanguageMode;
  api: TeamWorkspaceApi;
  onBusy(value: boolean): void;
  onPush(): void;
  onSynced(report: TeamPullReport): void;
}) {
  const l = (en: string, zh: string) => (language === "zh" ? zh : en);
  const [report, setReport] = useState<TeamPullReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [trust, setTrust] = useState<TrustItem[] | null>(null);
  const [notice, setNotice] = useState("");
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [confirmResetTrust, setConfirmResetTrust] = useState(false);
  const alive = useRef(false);
  const running = useRef(false);
  const version = useRef(0);
  const containerRef = useRef<HTMLElement>(null);
  const scope = { teamId: team.id, repository: team.repository };

  useEffect(() => {
    alive.current = true;
    const current = ++version.current;
    void api.request({ action: "sync-status", scope }).then((reply) => {
      if (!alive.current || current !== version.current) return;
      if (!reply.ok) setError(reply.error.message);
      else if (reply.data.kind === "sync-status") setReport(reply.data.value);
    }).catch(() => {
      if (alive.current && current === version.current) {
        setError(l("Could not read the last sync result.", "无法读取上次同步结果。"));
      }
    });
    return () => {
      alive.current = false;
      version.current += 1;
      if (running.current) void api.request({ action: "cancel-sync" }).catch(() => undefined);
    };
  }, [api, team.id, team.repository]);

  useEffect(() => {
    if (!popoverOpen && !notice) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setPopoverOpen(false);
        setNotice("");
        setConfirmResetTrust(false);
        // Errors stay visible until explicitly dismissed or retried.
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopoverOpen(false);
        setNotice("");
        setConfirmResetTrust(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [notice, popoverOpen]);

  async function sync(decision?: TrustDecision) {
    if (running.current) return;
    running.current = true;
    version.current += 1;
    setBusy(true);
    setError("");
    setNotice("");
    onBusy(true);
    try {
      const reply = await api.request({ action: "sync", scope, ...(decision ? { trust: decision } : {}) });
      if (!alive.current) return;
      if (!reply.ok && reply.error.code === "TRUST_REQUIRED" && Array.isArray(reply.error.details?.items)) {
        setTrust(reply.error.details.items as TrustItem[]);
      } else if (!reply.ok) {
        setError(reply.error.message);
        // Resources were already applied; only shared sessions are incomplete, so pages must still reload the new team version.
        if (reply.error.code === "TEAM_SESSION_SYNC_INCOMPLETE") {
          const status = await api.request({ action: "sync-status", scope });
          if (alive.current && status.ok && status.data.kind === "sync-status" && status.data.value) {
            setReport(status.data.value);
            onSynced(status.data.value);
          }
        }
      } else if (reply.data.kind === "sync-result") {
        setReport(reply.data.value);
        onSynced(reply.data.value);
        const resultItems = reply.data.value.directories.flatMap((directory) => directory.items);
        if (reply.data.value.status === "partial" || resultItems.some((item) => item.status === "skipped")) {
          setPopoverOpen(true);
        }
      }
    } catch {
      if (alive.current) setError(l("Sync result is uncertain. Retry to check the files already written.", "同步结果未确认。重试会重新核对已写入的文件。"));
    } finally {
      running.current = false;
      if (alive.current) {
        setBusy(false);
        onBusy(false);
      }
    }
  }

  const syncRef = useRef<() => void>(() => undefined);
  syncRef.current = () => {
    void sync();
  };

  useEffect(() => {
    if (!pullTriggerRef) return;
    pullTriggerRef.current = () => syncRef.current();
    return () => {
      pullTriggerRef.current = null;
    };
  }, [pullTriggerRef]);

  async function resetTrust() {
    const reply = await api.request({ action: "trust-reset", scope }).catch(() => null);
    if (!alive.current) return;
    if (!reply) setError(l("Trust records could not be reset.", "信任记录未能清除，请重试。"));
    else if (!reply.ok) setError(reply.error.message);
    else setNotice(l("Trust decisions cleared. The next Pull asks again.", "已清除信任记录，下次 Pull 会重新询问。"));
  }

  const counts = report?.directories.flatMap((directory) => directory.items) ?? [];
  const changed = counts.filter((item) => ["installed", "updated", "retired"].includes(item.status)).length;
  const issues = counts.filter((item) => item.status === "conflict" || item.status === "failed").length;
  const skipped = [...new Set(counts.filter((item) => item.status === "skipped").map((item) => `${item.kind === "mcp" ? "MCP" : "Skill"} ${item.id}`))];
  const hasProblems = report?.status === "partial";
  const statusLabel = !report
    ? ""
    : report.status === "complete"
      ? changed > 0
        ? l(`Synced · ${changed} changes`, `已同步 · ${changed} 项`)
        : l("Synced · Up to date", "已同步 · 已是最新")
      : report.status === "no-directories"
        ? l("Fetched · no directories", "已拉取 · 未接入目录")
        : report.status === "cancelled"
          ? l("Cancelled", "同步已取消")
          : l(`Some updates pending · ${issues}`, `部分内容未同步 · ${issues} 项`);

  return (
    <section ref={containerRef} className="team-sync-control" aria-label={l("Team synchronization", "团队同步")}>
      {report ? (
        <div className="team-sync-status-wrap">
          <button
            type="button"
            className={`team-sync-pill${hasProblems ? " is-warning" : ""}`}
            aria-expanded={popoverOpen}
            title={l("Sync details", "同步详情")}
            onClick={() => setPopoverOpen((value) => !value)}
          >
            {hasProblems ? <AlertCircle size={13} aria-hidden="true" /> : <CheckCircle2 size={13} aria-hidden="true" />}
            <span role="status">{statusLabel}</span>
          </button>

          {popoverOpen ? (
            <div className="team-sync-result-popover">
              <div className="team-sync-popover-head">
                <strong>{l("Last sync", "上次同步")}</strong>
                <time>{new Date(report.finishedAt).toLocaleString(language === "zh" ? "zh-CN" : "en-US", language === "zh" ? { hour12: false } : undefined)}</time>
              </div>
              {skipped.length > 0 ? (
                <p className="team-sync-skipped">
                  <ShieldAlert size={13} aria-hidden="true" />
                  <span>{l("Skipped as untrusted: ", "未信任而跳过：")}{skipped.join("、")}</span>
                </p>
              ) : null}
              {report.directories.map((directory) => (
                <div key={directory.id} className="team-sync-directory-item">
                  <strong>{directory.path}</strong>
                  <small>
                    {directory.status === "complete"
                      ? l("Completed", "已完成")
                      : directory.status === "skipped"
                        ? l("Disabled, skipped", "已停用，未同步")
                        : directory.status === "cancelled"
                          ? l("Cancelled", "已取消")
                          : l("Needs attention", "需要处理")}
                  </small>
                  {directory.items
                    .filter((item) => item.status === "failed" || item.status === "conflict" || item.backup)
                    .map((item, index) => (
                      <p key={index}>
                        {item.id}{item.target ? ` · ${item.target}` : ""} — {item.message ?? (item.status === "retired" ? l("Retired, backup kept", "已退役，备份保留") : l("Updated, backup kept", "已更新，备份保留"))}
                        {item.backup ? <small>{l("Backup: ", "备份：")}{item.backup}</small> : null}
                      </p>
                    ))}
                </div>
              ))}
              {confirmResetTrust ? (
                <div className="team-sync-confirm-reset" role="group" aria-label={l("Confirm resetting trust decisions", "确认清除信任记录")}>
                  <span>{l("Clear saved trust decisions? Next Pull will ask again.", "清除已保存的信任记录？下次 Pull 将重新确认。")}</span>
                  <div className="team-space-actions">
                    <button
                      type="button"
                      className="team-button"
                      onClick={() => {
                        setConfirmResetTrust(false);
                        void resetTrust();
                      }}
                    >
                      {l("Confirm clear", "确认清除")}
                    </button>
                    <button type="button" className="team-text-button" onClick={() => setConfirmResetTrust(false)}>
                      {l("Cancel", "取消")}
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className="team-text-button" onClick={() => setConfirmResetTrust(true)}>
                  {l("Review Skill and MCP trust again", "重新确认 Skill 与 MCP 信任")}
                </button>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="team-sync-control-main">
        <div className="team-space-actions">
          {busy ? (
            <button
              type="button"
              className="team-text-button"
              onClick={() => void api.request({ action: "cancel-sync" }).catch(() => setError(l("Cancellation could not be confirmed.", "取消未确认，请等待操作结束。")))}
            >
              {l("Cancel", "取消")}
            </button>
          ) : null}
          <div className="team-transfer-actions" role="group" aria-label={l("Team resource actions", "团队资源操作")}>
            <button
              type="button"
              aria-label={busy ? l("Pulling team resources", "拉取中…") : l("Pull team resources", "Pull 拉取")}
              title={l("Pull · Update local team resources", "Pull 拉取 · 更新本地团队资源")}
              disabled={!enabled || busy || externalBusy}
              onClick={() => void sync()}
            >
              {busy ? <LoaderCircle size={14} className="team-transfer-spinner" aria-hidden="true" /> : <ArrowDown size={14} aria-hidden="true" />}
              <span>{busy ? l("Pulling…", "拉取中…") : "Pull"}</span>
            </button>
            <button
              type="button"
              className={pendingCount > 0 ? "is-highlighted" : undefined}
              aria-label={l("Push selected resources", "Push 推送")}
              title={l("Push · Choose changes to publish", "Push 推送 · 选择要发布的变更")}
              disabled={!enabled || busy || externalBusy}
              onClick={onPush}
            >
              <ArrowUp size={14} aria-hidden="true" />
              <span>Push{pendingCount > 0 ? ` · ${pendingCount}` : ""}</span>
            </button>
          </div>
        </div>
      </div>

      {error ? (
        <div className="team-workspace-error team-sync-popover-alert" role="alert">
          <span>{error}</span>
          <div className="team-sync-alert-actions">
            <button
              type="button"
              className="team-text-button"
              disabled={!enabled || busy || externalBusy}
              onClick={() => void sync()}
            >
              {l("Retry", "重试")}
            </button>
            <button type="button" className="team-banner-dismiss" aria-label={l("Dismiss error", "关闭错误")} onClick={() => setError("")}><X size={13} /></button>
          </div>
        </div>
      ) : null}
      {notice ? (
        <div className="team-workspace-notice team-sync-popover-alert" role="status">
          <span>{notice}</span>
          <button type="button" className="team-banner-dismiss" aria-label={l("Dismiss notice", "关闭提示")} onClick={() => setNotice("")}><X size={13} /></button>
        </div>
      ) : null}
      {trust ? (
        <TeamTrustDialog
          items={trust}
          language={language}
          onClose={() => setTrust(null)}
          onConfirm={(decision) => {
            setTrust(null);
            void sync(decision);
          }}
        />
      ) : null}
    </section>
  );
}
