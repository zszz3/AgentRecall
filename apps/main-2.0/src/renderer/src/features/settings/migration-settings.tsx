import type { ReactElement } from "react";

import type { AppSettings, AppSettingsUpdate } from "../../../../core/platform";
import { localize, type LanguageMode } from "../../language";

export function MigrationSettings({
  language,
  settings,
  onSettingsChange,
  onOpenApiConfig,
}: {
  language: LanguageMode;
  settings: AppSettings | null;
  onSettingsChange: (settings: AppSettingsUpdate) => void;
  onOpenApiConfig: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);

  return (
    <section className="settings-pane">
      <header className="settings-pane-head settings-pane-head-row">
        <div>
          <h3>{l("Session migration", "会话迁移")}</h3>
          <p>
            {l(
              "Long sessions are compressed by a model before migrating to another agent. Configure that provider in the API dialog (falls back to the Codex provider). Session content is sent to that provider.",
              "迁移到其他 Agent 前，长会话会先由模型压缩。在 API 弹窗里配置使用的 provider(未配则回落 Codex provider)。会话内容会发送给该 provider。",
            )}
          </p>
        </div>
        <button type="button" className="settings-action-button" onClick={onOpenApiConfig}>
          {l("Configure provider", "配置 provider")}
        </button>
      </header>
      <label className="settings-field">
        <div className="settings-field-text">
          <span className="settings-field-title">{l("Migration compression concurrency", "迁移压缩并发度")}</span>
          <span className="settings-field-sub">{l("Max chunk summaries run in parallel when compressing a long session for migration. Lower it if you hit provider rate limits.", "迁移压缩长会话时分片摘要的最大并行数。遇到 provider 限流就调低。")}</span>
        </div>
        <input
          type="number"
          min={1}
          max={32}
          className="settings-number"
          value={settings?.compressionConcurrency ?? 8}
          disabled={!settings}
          onChange={(event) => onSettingsChange({ compressionConcurrency: Number(event.currentTarget.value) })}
        />
      </label>
      <label className="settings-field">
        <div className="settings-field-text">
          <span className="settings-field-title">{l("Complete migration threshold", "完整迁移阈值")}</span>
          <span className="settings-field-sub">{l("Sessions within this estimated size migrate without compression. Unit: K Token.", "估算大小不超过该值时完整迁移。单位：K Token。")}</span>
        </div>
        <input
          type="number"
          min={10}
          max={1000}
          step={10}
          className="settings-number"
          value={(settings?.migrationCompleteTokenLimit ?? 100_000) / 1_000}
          disabled={!settings}
          onChange={(event) => onSettingsChange({
            migrationCompleteTokenLimit: Number(event.currentTarget.value) * 1_000,
          })}
        />
      </label>
    </section>
  );
}
