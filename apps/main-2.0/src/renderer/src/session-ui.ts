import type {
  MigrationSourceAgent,
  MigrationTarget,
  ProjectSummary,
  SearchOptions,
  SessionSearchResult,
  SessionSortBy,
  SessionSource,
  SessionSourceFilter,
  SessionSourceStats,
  SessionStatsPeriod,
  SessionStatsSummary,
} from "../../core/types";
import { formatCompactNumber } from "./format-count";
import { sshMigrationTarget, supportedMigrationTargets } from "../../core/session-migration";
import { enabledMigrationTargets, migrationTargetDescriptor, type MigrationTargetSettings } from "../../core/migration-targets";
import {
  OPTIONAL_SESSION_SOURCE_DESCRIPTORS,
  SESSION_SOURCE_DESCRIPTORS,
  isSessionSource,
  sessionSourceDescriptor,
  type SessionSourceUiFamily,
} from "../../core/session-sources";
import type { AppSettings } from "../../core/platform";
import type { ResumeRouteResult } from "../../core/resume-router";
import { localize, type LanguageMode } from "./language";
import { getLiveSessionState, liveStateLabel, type LiveSessionState, type LiveStatusFilter } from "./live-filter";
import { isLocalSessionEnvironment } from "../../core/session-environment";

export const SOURCE_LABEL = Object.fromEntries(
  SESSION_SOURCE_DESCRIPTORS.map(({ id, label }) => [id, label]),
) as Record<SessionSource, string>;

export function sessionAvailableSources(session: Pick<SessionSearchResult, "source" | "availableSources">): SessionSource[] {
  return [...new Set(session.availableSources?.length ? session.availableSources : [session.source])];
}

export interface UsageStatsDisplayRow extends SessionStatsSummary {
  key: string;
  label: string;
}

function usageStatsDisplayGroup(source: SessionSource): { key: string; label: string } {
  if (!isSessionSource(source)) return { key: String(source), label: String(source) };
  const descriptor = sessionSourceDescriptor(source);
  if (descriptor.statsGroup) {
    return { key: descriptor.statsGroup, label: descriptor.statsGroup === "claude" ? "Claude Code" : "Codex" };
  }
  // Sources sharing a product label, such as both Qoder layouts, are one row.
  return { key: descriptor.label, label: descriptor.label };
}

export function usageStatsDisplayRows(rows: SessionSourceStats[]): UsageStatsDisplayRow[] {
  const grouped = new Map<string, UsageStatsDisplayRow>();
  for (const row of rows) {
    const group = usageStatsDisplayGroup(row.source);
    const current = grouped.get(group.key) ?? {
      ...group,
      sessionCount: 0,
      messageCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    };
    current.sessionCount += row.sessionCount;
    current.messageCount += row.messageCount;
    current.inputTokens += row.inputTokens;
    current.outputTokens += row.outputTokens;
    current.cachedInputTokens += row.cachedInputTokens;
    current.cacheCreationInputTokens = (current.cacheCreationInputTokens ?? 0) + (row.cacheCreationInputTokens ?? 0);
    current.reasoningOutputTokens += row.reasoningOutputTokens;
    current.totalTokens += row.totalTokens;
    grouped.set(group.key, current);
  }
  return [...grouped.values()];
}

export function hasTokenUsage(value: Pick<SessionStatsSummary, "totalTokens">): boolean {
  return value.totalTokens > 0;
}

export type UsageDeltaKind = "new" | "up" | "down" | "flat";

export interface UsageDelta {
  kind: UsageDeltaKind;
  percent?: number;
  /** Current value divided by the previous one; set for increases. */
  ratio?: number;
}

export function usageDelta(
  current: number,
  previous: number | null | undefined,
): UsageDelta | null {
  if (previous === null || previous === undefined) return null;
  if (previous === 0) return current === 0 ? { kind: "flat" } : { kind: "new" };
  if (current === previous) return { kind: "flat" };
  const change = ((current - previous) / previous) * 100;
  return change > 0
    ? { kind: "up", percent: Math.round(change), ratio: current / previous }
    : { kind: "down", percent: Math.round(-change) };
}

/** Growth from at least ten times the previous value reads as a multiple so it stays short. */
const MULTIPLE_FROM_RATIO = 10;

export function formatUsageDelta(delta: UsageDelta): string {
  if (delta.kind === "new") return "NEW";
  if (delta.kind === "flat") return "0%";
  if (delta.kind === "up" && (delta.ratio ?? 0) >= MULTIPLE_FROM_RATIO) {
    return `×${formatCompactNumber(delta.ratio!)}`;
  }
  return `${delta.kind === "up" ? "+" : "-"}${delta.percent ?? 0}%`;
}

export function usageCacheRate(
  value: Pick<SessionStatsSummary, "inputTokens" | "cachedInputTokens" | "cacheCreationInputTokens">,
): number | null {
  const inputTokens = Math.max(0, value.inputTokens);
  const cachedInputTokens = Math.max(0, value.cachedInputTokens);
  const cacheCreationInputTokens = Math.max(0, value.cacheCreationInputTokens ?? 0);
  const totalInputTokens = inputTokens + cacheCreationInputTokens + cachedInputTokens;
  if (totalInputTokens === 0) return null;
  return Math.round((cachedInputTokens / totalInputTokens) * 1_000) / 10;
}

export const WORKBENCH_SESSION_LIMIT = 30;

export function selectWorkbenchSessions<
  T extends Pick<SessionSearchResult, "sessionKey" | "source" | "rawId" | "lastActivityAt">,
>(sessions: readonly T[], liveSessionKeys: Set<string>, liveDetectionFailed: boolean): T[] {
  const ordered = [...sessions].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const liveKeys = new Set(
    ordered
      .filter((session) => getLiveSessionState(session, liveSessionKeys, liveDetectionFailed) === "open")
      .map((session) => session.sessionKey),
  );
  return [
    ...ordered.filter((session) => liveKeys.has(session.sessionKey)),
    ...ordered.filter((session) => !liveKeys.has(session.sessionKey)),
  ].slice(0, WORKBENCH_SESSION_LIMIT);
}

type SourceFilterOption = { label: string; value: SearchOptions["source"] };

const BASE_SOURCE_FILTERS: SourceFilterOption[] = [
  { label: "All", value: "all" },
  { label: "Claude Code", value: "claude" },
  { label: "Codex", value: "codex" },
];

export function sourceFilters(settings: AppSettings | null): SourceFilterOption[] {
  return [
    ...BASE_SOURCE_FILTERS,
    ...OPTIONAL_SESSION_SOURCE_DESCRIPTORS.flatMap((descriptor) => {
      if (!settings?.[descriptor.optionalSetting]) return [];
      return [{ label: descriptor.label, value: descriptor.id }];
    }),
  ];
}

/** Latest answer to which sources the index holds; `loading` lasts only until the first answer arrives. */
export type DetectedSourcesState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; sources: readonly SessionSourceFilter[] };

/**
 * Narrows the enabled source filters to sources that have Sessions in the index. All, Claude Code and Codex
 * always stay, and so does the active selection: a Workbench card or saved search can select a source that
 * is not detected, and the user must still see and clear it. Until the first answer only those entries show,
 * so the list does not flash long and then shrink. A failed detection shows every enabled source so
 * filtering keeps working until the next refresh retries.
 */
export function detectedSourceFilters(
  enabled: readonly SourceFilterOption[],
  detected: DetectedSourcesState,
  active: SearchOptions["source"],
): SourceFilterOption[] {
  const detectedValues = new Set<SearchOptions["source"]>(detected.status === "ready" ? detected.sources : []);
  const visible = enabled.filter((item) =>
    item.value === active
    || BASE_SOURCE_FILTERS.some((base) => base.value === item.value)
    || detected.status === "failed"
    || detectedValues.has(item.value));
  if (isSessionSource(active) && !visible.some((item) => item.value === active)) {
    visible.push({ label: sessionSourceDescriptor(active).label, value: active });
  }
  return visible;
}

export function isBranchTag(tagName: string): boolean {
  return tagName.startsWith("branch:");
}

export function displayTagName(tagName: string): string {
  return tagName.startsWith("branch:") ? tagName.slice("branch:".length) : tagName;
}

export function sourceUiFamily(source: SessionSource): SessionSourceUiFamily {
  if (!isSessionSource(source)) return "other";
  return sessionSourceDescriptor(source).uiFamily;
}

export function supportsResumeSource(source: SessionSource): boolean {
  if (!isSessionSource(source)) return false;
  return sessionSourceDescriptor(source).capabilities.resume;
}

export function supportsOpenAppSource(source: SessionSource): boolean {
  if (!isSessionSource(source)) return false;
  return sessionSourceDescriptor(source).capabilities.openApp;
}

export function supportsMigrationSource(source: SessionSource): boolean {
  return supportedMigrationTargets(source).length > 0;
}

export function migrationTargetsForSource(source: SessionSource, settings: MigrationTargetSettings): MigrationTarget[] {
  if (!isSessionSource(source)) return [];
  return supportedMigrationTargets(source, enabledMigrationTargets(settings));
}

export function migrationTargetsForSession(
  session: Pick<SessionSearchResult, "source" | "environmentId" | "environmentKind">,
  settings: MigrationTargetSettings,
): MigrationTarget[] {
  if (session.environmentKind === "ssh") {
    const target = sshMigrationTarget(session.source);
    return target ? [target] : [];
  }
  if (session.environmentKind === "wsl") {
    return migrationTargetsForSource(session.source, settings).filter((target) =>
      target === "claude" || target === "codex" || target === "codebuddy" || target === "cursor");
  }
  return isLocalSessionEnvironment(session) ? migrationTargetsForSource(session.source, settings) : [];
}

export function canMigrateSession(
  session: Pick<SessionSearchResult, "source" | "environmentId" | "environmentKind">,
  settings: MigrationTargetSettings = {
    includeAntigravityCli: true,
    includeDeepSeekCli: true,
    includeTclaude: true,
    includeTcodex: true,
    includeOmp: true,
  },
): boolean {
  return migrationTargetsForSession(session, settings).length > 0;
}

export function migrationAgentLabel(target: MigrationTarget): string {
  return migrationTargetDescriptor(target).label;
}

export function sourceMigrationAgent(source: SessionSource): MigrationSourceAgent | null {
  if (!isSessionSource(source)) return null;
  return sessionSourceDescriptor(source).migrationAgent;
}

export function sessionSortTimestamp(
  session: Pick<SessionSearchResult, "timestamp" | "fileMtimeMs" | "lastActivityAt">,
  sortBy?: SessionSortBy,
): number {
  if (sortBy === "created") return session.timestamp || 0;
  return session.lastActivityAt || session.fileMtimeMs || session.timestamp || 0;
}

export function projectSortTimestamp(project: Pick<ProjectSummary, "createdAt" | "lastActivityAt">): number {
  return project.lastActivityAt || project.createdAt || 0;
}

export function isSidebarProjectVisible(
  project: Pick<ProjectSummary, "path" | "environmentId" | "sessionCount">,
  selectedProjectPath: string | undefined,
  selectedEnvironmentId: string | undefined,
): boolean {
  return project.sessionCount > 0
    || (project.path === selectedProjectPath && project.environmentId === selectedEnvironmentId);
}

export function projectDisplayLabel(
  project: Pick<ProjectSummary, "label" | "labelKind" | "labelSuffix">,
  language: LanguageMode,
): string {
  const opaqueLabel = /^[a-f\d]{8}(?:-[a-f\d]{4,})+$/iu.test(project.label.trim());
  const base = opaqueLabel
    ? localize(language, "Unnamed workspace", "未命名工作区")
    : project.labelKind === "codex-task-untitled"
    ? localize(language, "Untitled session", "未命名会话")
    : project.label;
  if (opaqueLabel) {
    const shortId = project.label.replace(/[^a-f\d]/giu, "").slice(-8);
    return `${base} · ${shortId}`;
  }
  return project.labelSuffix ? `${base} · ${project.labelSuffix}` : base;
}

export function statsPeriodLabel(value: SessionStatsPeriod, language: LanguageMode): string {
  if (value === "today") return localize(language, "Today", "今天");
  if (value === "sevenDay") return localize(language, "7D", "7 天");
  if (value === "thirtyDay") return localize(language, "30D", "30 天");
  return localize(language, "All", "全部");
}

export function liveStatusFilterLabel(value: LiveStatusFilter, language: LanguageMode): string {
  if (value === "open") return localize(language, "Open", "打开");
  if (value === "closed") return localize(language, "Closed", "关闭");
  return localize(language, "All", "全部");
}

export function sourceFilterLabel(item: { label: string; value: SearchOptions["source"] }, language: LanguageMode): string {
  return item.value === "all" ? localize(language, "All", "全部") : item.label;
}

export function localizedLiveStateLabel(state: LiveSessionState, language: LanguageMode): string {
  return localize(language, liveStateLabel(state), state === "open" ? "打开" : "关闭");
}

export function resumeRouteMessage(result: ResumeRouteResult, language: LanguageMode): string {
  switch (result.route) {
    case "app":
      return localize(language, "Codex task opened.", "已打开 Codex 会话。");
    case "desktop-app":
      return localize(
        language,
        "DeepSeek Harness Desktop brought to front. Select the session there.",
        "已切换到 DeepSeek Harness 桌面版，请在其中选择该会话。",
      );
    case "focus":
      return localize(language, "Terminal brought to front.", "终端已前置。");
    case "resume":
      return localize(language, "Resume command sent to terminal.", "Resume 命令已发送到终端。");
  }
}

export function resumeActionLabel(source: SessionSource, language: LanguageMode): string {
  return source === "codex-app"
    ? localize(language, "Opening in Codex", "正在 Codex 中打开")
    : localize(language, "Opening terminal", "正在打开终端");
}

export function isRemoteSession(session: Pick<SessionSearchResult, "environmentId" | "environmentKind">): boolean {
  return !isLocalSessionEnvironment(session);
}

export function environmentBadgeLabel(
  session: Pick<SessionSearchResult, "environmentKind" | "environmentLabel">,
  language: LanguageMode,
): string {
  if (session.environmentKind === "ssh") return `SSH · ${session.environmentLabel}`;
  if (session.environmentKind === "wsl") return `WSL · ${session.environmentLabel}`;
  return localize(language, "Local", "本地");
}

export function environmentBadgeTitle(
  session: Pick<SessionSearchResult, "environmentKind" | "environmentLabel">,
  language: LanguageMode,
): string {
  if (session.environmentKind === "ssh") {
    return localize(language, `Remote SSH environment: ${session.environmentLabel}`, `远程 SSH 环境：${session.environmentLabel}`);
  }
  if (session.environmentKind === "wsl") {
    return localize(language, `Local WSL environment: ${session.environmentLabel}`, `本地 WSL 环境：${session.environmentLabel}`);
  }
  return localize(language, "Local session on this computer", "这台电脑上的本地会话");
}

export function remoteRevealTitle(language: LanguageMode): string {
  return localize(language, "remote paths cannot be revealed locally.", "远程路径不能在本机显示。");
}

export function remoteOpenAppTitle(language: LanguageMode): string {
  return localize(language, "remote sessions do not open local native apps.", "远程会话不能打开本机原生应用。");
}

export function remoteMigrationTitle(language: LanguageMode): string {
  return localize(language, "Remote session migration is not supported yet.", "首版仅支持本地会话迁移。");
}

export function unsupportedMigrationTitle(language: LanguageMode): string {
  return localize(language, "This source cannot be migrated yet.", "暂不支持迁移这个来源。");
}
