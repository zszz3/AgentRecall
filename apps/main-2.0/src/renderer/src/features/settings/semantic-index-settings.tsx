import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { Trash2 } from "lucide-react";

import type { AppSettings, AppSettingsUpdate } from "../../../../core/platform";
import type { SemanticIndexStatus } from "../../../../shared/ipc/similar-sessions";
import { localize, type LanguageMode } from "../../language";
import { errorText } from "../status/status-messages";

/**
 * Opt-in local BGE-small question index. Enabling it downloads the model and indexes existing
 * questions in the background (main process); the row reports that run and offers removal.
 */
export function SemanticIndexSettings({ language, settings, onSettingsChange }: {
  language: LanguageMode;
  settings: AppSettings | null;
  onSettingsChange: (settings: AppSettingsUpdate) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [status, setStatus] = useState<SemanticIndexStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const api = window.sessionSearch;

  useEffect(() => {
    const unsubscribe = api.onSemanticIndexStatus(setStatus);
    void api.semanticIndex("status").then(setStatus, (cause: unknown) => setError(errorText(cause)));
    return () => { unsubscribe(); };
  }, [api]);

  const act = async (action: "retry" | "remove"): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.semanticIndex(action);
      setStatus(next);
      if (action === "remove" && !next.installed && settings?.semanticIndexEnabled) {
        onSettingsChange({ semanticIndexEnabled: false });
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const progress = status ? `${status.done.toLocaleString()} / ${status.total.toLocaleString()}` : "";
  const state = !status ? "" : status.phase === "downloading" ? l("Downloading and verifying the model…", "正在下载并校验模型…")
    : status.phase === "indexing" ? l(`Indexing questions in the background: ${progress}`, `正在后台建立索引：${progress}`)
    : status.phase === "ready" ? (settings?.semanticIndexEnabled
      ? l(`Ready: ${status.total.toLocaleString()} questions indexed.`, `已完成：已索引 ${status.total.toLocaleString()} 条提问。`)
      : l(`Paused (${status.total.toLocaleString()} indexed questions kept locally).`, `已停用（本机保留 ${status.total.toLocaleString()} 条已索引提问）。`))
    : status.phase === "failed" ? (status.failure === "download"
      ? l("Model download failed. Check your network and retry.", "模型下载失败，请检查网络后重试。")
      : l(`Indexing stopped at ${progress}. Retry to continue.`, `索引在 ${progress} 处中断，重试可继续。`))
    : "";

  return (
    <>
      <label className="settings-field settings-toggle">
        <div className="settings-field-text">
          <span className="settings-field-title">{l("Local semantic index", "本机语义索引")}</span>
          <span className="settings-field-sub">
            {l(
              "Similar sessions also match by meaning. Turning this on downloads BGE-small and its CPU runtime (~36 MB) and indexes existing questions in the background; the first run can take a few minutes and up to ~400 MB of memory. Everything stays on this device.",
              "相似会话会同时按意思推荐。开启后下载 BGE-small 及其运行时（约 36 MB），并在后台为已有提问建立索引；首次可能需要几分钟，期间最多占用约 400 MB 内存。数据只保存在本机。",
            )}
          </span>
          {state ? <span className="settings-field-sub" role="status">{state}</span> : null}
          {error ? <p className="settings-error" role="alert">{error}</p> : null}
        </div>
        <input
          type="checkbox"
          className="switch"
          checked={Boolean(settings?.semanticIndexEnabled)}
          disabled={!settings || busy}
          onChange={(event) => onSettingsChange({ semanticIndexEnabled: event.currentTarget.checked })}
        />
      </label>
      {status?.phase === "failed" || status?.installed ? (
        <div className="settings-field">
          <div className="settings-field-text">
            <span className="settings-field-title">{l("Local index data", "本机索引数据")}</span>
            <span className="settings-field-sub">{l("Remove the downloaded semantic model and vectors to free disk space.", "删除已下载的语义模型与向量文件以释放空间。")}</span>
          </div>
          {status.phase === "failed" ? (
            <button type="button" className="settings-action-button" disabled={busy} onClick={() => void act("retry")}>
              {l("Retry", "重试")}
            </button>
          ) : null}
          {status.installed ? (
            <button type="button" className="settings-action-button" disabled={busy} onClick={() => void act("remove")}>
              <Trash2 size={14} /> {busy ? l("Deleting...", "删除中...") : l("Delete model and vectors", "删除模型与向量")}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
