import { useState, type ReactElement } from "react";
import { X } from "lucide-react";
import type { EnvironmentUpsertInput, SessionEnvironment } from "../../../../core/types";
import { localize, type LanguageMode } from "../../language";
import { EnvironmentCollectionFields, useCollectionLimitsDraft } from "./environment-collection-fields";

export function EnvironmentSyncSettingsDialog({ environment, language, onSaveEnvironment, onClose }: {
  environment: SessionEnvironment;
  language: LanguageMode;
  onSaveEnvironment: (input: EnvironmentUpsertInput) => Promise<void>;
  onClose: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { draft, setDraft, readLimits } = useCollectionLimitsDraft(environment);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(): Promise<void> {
    if (saving) return;
    try {
      const limits = readLimits();
      setSaving(true);
      setError(null);
      await onSaveEnvironment({ ...environment, ...limits });
      onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}>
      <section className="command-dialog ssh-dialog" role="dialog" aria-modal="true" aria-label={l("Sync settings", "同步设置")} onMouseDown={(event) => event.stopPropagation()}>
        <div className="dialog-title">
          <span>{l("Sync settings", "同步设置")} · {environment.label}</span>
          <button type="button" className="icon-button" disabled={saving} onClick={onClose} aria-label={l("Close", "关闭")}><X size={16} /></button>
        </div>
        <div className="ssh-dialog-body"><EnvironmentCollectionFields draft={draft} setDraft={setDraft} language={language} disabled={saving} /></div>
        <div className="ssh-dialog-footer">
          <div className={`settings-feedback inline ${error ? "error" : ""}`} role="status">{error ?? ""}</div>
          <button type="button" className="primary" disabled={saving} onClick={() => void save()}>{l("Save", "保存")}</button>
        </div>
      </section>
    </div>
  );
}
