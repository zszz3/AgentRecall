import { useState } from "react";
import type { ReactElement } from "react";
import { EyeOff, Link2Off, MousePointerClick, RefreshCw } from "lucide-react";

import type { SkillTriggerLink } from "../../../../core/session-store";
import type { SkillPerformanceDetail } from "../../../../shared/ipc/skills";
import { formatRelativeTime } from "../../../../core/format-session";
import { localize, type LanguageMode } from "../../language";
import { errorText } from "../status/status-messages";
import type { SkillPerformance } from "./use-skill-performance";

export function SkillPerformanceView({
  language,
  performance,
  onOpenSession,
}: {
  language: LanguageMode;
  performance: SkillPerformance;
  onOpenSession: (sessionKey: string) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const { overview, skills, selected, detail, triggers, loading, error, refresh, selectSkill } = performance;
  const [hookBusy, setHookBusy] = useState(false);
  const [hookError, setHookError] = useState<string | null>(null);
  const installHook = async (): Promise<void> => {
    setHookBusy(true);
    setHookError(null);
    try {
      await window.sessionSearch.installSkillUsageHook();
      await refresh();
    } catch (cause) {
      setHookError(errorText(cause));
    } finally {
      setHookBusy(false);
    }
  };
  return (
    <>
      {overview && !overview.hookInstalled ? (
        <div className="skill-perf-observability-note">
          <EyeOff size={13} />
          <span>{l(
            "The Claude usage hook is not installed. Triggers are still detected from session history; only the skill version each one ran against is missing.",
            "Claude 使用统计 Hook 未安装。触发仍会从会话记录中探测到，仅缺少每次触发时运行的 Skill 版本。",
          )}</span>
          <button type="button" disabled={hookBusy} onClick={() => void installHook()}>
            {hookBusy ? l("Installing...", "安装中...") : l("Install hook", "安装 Hook")}
          </button>
        </div>
      ) : null}
      {hookError ? <p className="skill-perf-error" role="alert">{hookError}</p> : null}
      <div className="skill-perf-skills-layout">
        <aside className="skill-perf-skill-list">
          <header>
            <span>{l("Skills", "Skill 列表")}</span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void refresh()}
              aria-label={l("Refresh", "刷新")}
            >
              <RefreshCw size={14} className={loading ? "spinning" : undefined} />
            </button>
          </header>
          {overview === null ? (
            <p className="skill-perf-muted">{l("Loading...", "加载中...")}</p>
          ) : skills.length === 0 ? (
            <p className="skill-perf-muted">{l(
              "No skills installed or recorded yet.",
              "还没有已安装或有记录的 Skill。",
            )}</p>
          ) : (
            skills.map((item) => (
              <button
                key={item.skill}
                className={`skill-perf-skill-item ${selected?.skill === item.skill ? "active" : ""}`}
                onClick={() => selectSkill(item.skill)}
              >
                <span className="skill-perf-skill-name">{item.skill}</span>
                <span className="skill-perf-skill-meta">
                  {item.observation === "exercised" ? (
                    <>
                      {l(`${item.totalTriggers} triggers`, `${item.totalTriggers} 次触发`)}
                      {item.triggers7d > 0 ? ` · 7d ${item.triggers7d}` : ""}
                      {item.lastTriggeredAt ? ` · ${formatRelativeTime(item.lastTriggeredAt, language)}` : ""}
                    </>
                  ) : item.observation === "never-used" ? (
                    <span className="skill-perf-badge skill-perf-badge-warn">{l("Installed, never used", "已装未用")}</span>
                  ) : (
                    <span className="skill-perf-badge skill-perf-badge-dim">{l("Unobserved", "观测不到")}</span>
                  )}
                </span>
              </button>
            ))
          )}
        </aside>
        <section className="skill-perf-trigger-panel">
          {error ? <p className="skill-perf-error" role="alert">{error}</p> : null}
          {selected ? (
            <>
              <header>
                <h3>{selected.skill}</h3>
                <span className="skill-perf-muted">
                  {detail?.remoteVersion != null ? `v${detail.remoteVersion} · ` : ""}
                  {l("Live report", "实况报告")}
                </span>
              </header>
              {selected.observation === "unobserved" ? (
                <p className="skill-perf-muted">{l(
                  "This Claude skill has no records because the collection pipeline cannot see it yet. That is not evidence it was unused.",
                  "这个 Claude Skill 没有记录，是因为采集管道还观测不到它——这不构成\u201c没用过\u201d的证据。",
                )}</p>
              ) : (
                <>
                  <SignalsCard language={language} detail={detail} />
                  <VersionsCard language={language} detail={detail} />
                  <TriggersCard
                    language={language}
                    triggers={triggers}
                    onOpenSession={onOpenSession}
                  />
                </>
              )}
            </>
          ) : (
            <p className="skill-perf-muted">{l(
              "Select a skill to review its live report.",
              "选择一个 Skill 查看它的实况报告。",
            )}</p>
          )}
        </section>
      </div>
    </>
  );
}

// Descriptive Exercised-strength facts only: numbers next to a library-wide
// baseline, never a score.
function SignalsCard({
  language,
  detail,
}: {
  language: LanguageMode;
  detail: SkillPerformanceDetail | null;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const signals = detail?.signals ?? null;
  const enoughSamples = (signals?.sampleSize ?? 0) >= 3;
  return (
    <div className="skill-perf-card">
      <header>
        <h4>{l("Performance signals", "表现信号")}</h4>
        <span className="skill-perf-evidence-tag" title={l(
          "Facts from real linked turns; not a quality score.",
          "来自真实关联 turn 的事实，不是质量评分。",
        )}>
          {l("Linked samples", "关联样本")} · n={signals?.sampleSize ?? "…"}
        </span>
      </header>
      {signals === null ? (
        <p className="skill-perf-muted">{l("Loading...", "加载中...")}</p>
      ) : !enoughSamples ? (
        <p className="skill-perf-muted">{l(
          `Not enough linked-turn samples yet (${signals.sampleSize} of 3 needed). Signals appear once more triggers link to turns.`,
          `关联到 turn 的样本还不足（${signals.sampleSize}/3）。等更多触发关联到 turn 后这里会给出信号。`,
        )}</p>
      ) : (
        <ul className="skill-perf-signal-list">
          <li>
            <span>{l("Median tokens per trigger turn", "触发 turn token 中位数")}</span>
            <strong>{formatTokens(signals.medianTotalTokens)}</strong>
            <span className="skill-perf-baseline">{l("library median", "全库中位")} {formatTokens(signals.baselineMedianTotalTokens)}</span>
          </li>
          <li>
            <span>{l("Median trigger turn duration", "触发 turn 时长中位数")}</span>
            <strong>{formatDuration(signals.medianDurationMs)}</strong>
            <span className="skill-perf-baseline">{l("library median", "全库中位")} {formatDuration(signals.baselineMedianDurationMs)}</span>
          </li>
          <li>
            <span>{l("Trigger turns with errors", "触发 turn 带错误占比")}</span>
            <strong>{formatRatio(signals.errorTurnRatio)}</strong>
            <span className="skill-perf-baseline">{l("library", "全库")} {formatRatio(signals.baselineErrorTurnRatio)}</span>
          </li>
        </ul>
      )}
    </div>
  );
}

function VersionsCard({
  language,
  detail,
}: {
  language: LanguageMode;
  detail: SkillPerformanceDetail | null;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const versions = detail?.versions ?? null;
  return (
    <div className="skill-perf-card">
      <header>
        <h4>{l("Versions", "版本切分")}</h4>
      </header>
      {versions === null ? (
        <p className="skill-perf-muted">{l("Loading...", "加载中...")}</p>
      ) : versions.length === 0 ? (
        <p className="skill-perf-muted">{l("No triggers recorded yet.", "还没有触发记录。")}</p>
      ) : (
        <ul className="skill-perf-version-list">
          {versions.map((group) => (
            <li key={group.skillHash ?? "unknown"}>
              <code>{group.skillHash ? group.skillHash.slice(0, 10) : l("version unknown", "版本未知")}</code>
              {group.current ? <span className="skill-perf-badge skill-perf-badge-current">{l("current", "当前版本")}</span> : null}
              <span className="skill-perf-version-meta">
                {l(`${group.triggerCount} triggers`, `${group.triggerCount} 次触发`)}
                {" · "}
                {formatRelativeTime(group.firstTriggeredAt, language)} → {formatRelativeTime(group.lastTriggeredAt, language)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TriggersCard({
  language,
  triggers,
  onOpenSession,
}: {
  language: LanguageMode;
  triggers: SkillTriggerLink[] | null;
  onOpenSession: (sessionKey: string) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  return (
    <div className="skill-perf-card">
      <header>
        <h4><MousePointerClick size={14} /> {l("Recent triggers", "最近触发")}</h4>
      </header>
      {triggers === null ? (
        <p className="skill-perf-muted">{l("Loading...", "加载中...")}</p>
      ) : triggers.length === 0 ? (
        <p className="skill-perf-muted">{l("No triggers recorded yet.", "还没有触发记录。")}</p>
      ) : (
        <ul className="skill-perf-trigger-list">
          {triggers.map((trigger, index) => (
            <li key={`${trigger.occurredAt}-${index}`}>
              <span className="skill-perf-trigger-time">{formatRelativeTime(trigger.occurredAt, language)}</span>
              <span className="skill-perf-trigger-agent">{trigger.agent}</span>
              {trigger.sessionKey ? (
                <button
                  type="button"
                  className="skill-perf-trigger-session"
                  onClick={() => onOpenSession(trigger.sessionKey!)}
                >
                  {trigger.sessionTitle || trigger.sessionKey}
                </button>
              ) : (
                <span className="skill-perf-trigger-unlinked">
                  <Link2Off size={12} />{l("Not linked", "未关联")}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function formatTokens(value: number | null): string {
  if (value === null) return "—";
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(Math.round(value));
}

function formatDuration(value: number | null): string {
  if (value === null) return "—";
  const seconds = value / 1000;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
}

function formatRatio(value: number | null): string {
  if (value === null) return "—";
  return `${Math.round(value * 100)}%`;
}
