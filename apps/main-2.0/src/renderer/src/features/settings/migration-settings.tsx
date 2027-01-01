import type { ReactElement } from "react";

import type { AppSettings, AppSettingsUpdate } from "../../../../core/platform";
import { localize, type LanguageMode } from "../../language";
import { SettingsNumberInput } from "./settings-text-input";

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
              "Long sessions are compressed by a model before migrating to another agent. Configure that model service in Models & Gateway. Session content is sent to that service.",
              "迁移到其他 Agent 前，长会话会先由模型压缩。在「模型网关」页配置压缩所使用的模型服务。会话内容会发送给该模型服务。",
            )}
          </p>
        </div>
        <button type="button" className="settings-action-button" onClick={onOpenApiConfig}>
          {l("Configure model", "配置模型")}
        </button>
      </header>
      <label className="settings-field">
        <div className="settings-field-text">
          <span className="settings-field-title">{l("Migration compression concurrency", "迁移压缩并发度")}</span>
          <span className="settings-field-sub">{l("Max chunk summaries run in parallel when compressing a long session for migration. Lower it if you hit provider rate limits.", "迁移压缩长会话时分片摘要的最大并行数。遇到模型服务限流时可调低。")}</span>
        </div>
        <SettingsNumberInput
          min={1}
          max={32}
          className="settings-number"
          value={settings?.compressionConcurrency ?? 8}
          disabled={!settings}
          onCommit={(value) => onSettingsChange({ compressionConcurrency: Math.round(value) })}
        />
      </label>
      <label className="settings-field">
        <div className="settings-field-text">
          <span className="settings-field-title">{l("Complete migration threshold", "完整迁移阈值")}</span>
          <span className="settings-field-sub">{l("Sessions within this estimated size migrate without compression. Unit: K Token.", "估算大小不超过该值时完整迁移。单位：K Token。")}</span>
        </div>
        <SettingsNumberInput
          min={10}
          max={1000}
          step={10}
          className="settings-number"
          value={(settings?.migrationCompleteTokenLimit ?? 100_000) / 1_000}
          disabled={!settings}
          onCommit={(value) => onSettingsChange({
            migrationCompleteTokenLimit: Math.round(value) * 1_000,
          })}
        />
      </label>
    </section>
  );
}
