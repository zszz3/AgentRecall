import { memo, useRef } from "react";
import type { MouseEvent, ReactElement } from "react";
import {
  Activity,
  Beaker,
  LayoutDashboard,
  Library,
  MessagesSquare,
  Moon,
  Radio,
  Search,
  Settings,
  Sun,
  UsersRound,
} from "lucide-react";
import type { LanguageMode } from "../language";
import type { ResolvedTheme } from "../theme";
import { sectionOfPage } from "./section-subnav";

const BRAND_LOGO_URL = new URL("../../../../assets/logo.png", import.meta.url).href;

export type AppPage =
  | "workbench"
  | "sessions"
  | "observability"
  | "evaluation"
  | "runtimes"
  | "mcp"
  | "memories"
  | "skills"
  | "instructions"
  | "providers"
  | "team-space";

const RAIL_ICON = { size: 19, strokeWidth: 1.75, "aria-hidden": true } as const;

/**
 * Icon rail. Library (Skills, MCP, Instructions, Memory) and Eval (Eval, Runtime) are single entries that
 * reopen the section page used last; SectionSubnav switches pages inside the section.
 */
export const AppNavigation = memo(function AppNavigation({
  activePage,
  settingsOpen,
  signalUpdate,
  language,
  platform = "darwin",
  resolvedTheme = "dark",
  liveSessionCount = 0,
  gatewayRunning = false,
  gatewayOffline = false,
  indexingRunning = false,
  onNavigate,
  onOpenSettings,
  onSelectTheme,
  onOpenCommandPalette,
}: {
  activePage: AppPage;
  settingsOpen: boolean;
  signalUpdate: boolean;
  language: LanguageMode;
  platform?: NodeJS.Platform;
  resolvedTheme?: ResolvedTheme;
  liveSessionCount?: number;
  gatewayRunning?: boolean;
  /** The Gateway is enabled in settings but its local server is not running. */
  gatewayOffline?: boolean;
  indexingRunning?: boolean;
  onNavigate(page: AppPage): void;
  onOpenSettings(): void;
  onSelectTheme?(theme: ResolvedTheme): void;
  onOpenCommandPalette?(): void;
}): ReactElement {
  const l = (en: string, zh: string): string => language === "zh" ? zh : en;
  const shortcutHint = platform === "darwin" ? "⌘K" : "Ctrl+K";
  const lastLibraryPageRef = useRef<AppPage>("skills");
  const lastEvalPageRef = useRef<AppPage>("evaluation");
  const section = sectionOfPage(activePage);
  if (section === "library") lastLibraryPageRef.current = activePage;
  if (section === "automation") lastEvalPageRef.current = activePage;
  const isActive = (match: boolean): boolean => !settingsOpen && match;

  return (
    <aside className="app-navigation nav-rail">
      <button type="button" className="nav-rail-logo" onClick={() => onNavigate("workbench")} aria-label="AgentRecall" title="AgentRecall">
        <svg viewBox="75 240 280 280" aria-hidden="true">
          <image href={BRAND_LOGO_URL} width="1800" height="796" />
        </svg>
      </button>

      {onOpenCommandPalette ? (
        <RailButton
          label={l("Search", "搜索")}
          title={l(`Search sessions or jump to a page (${shortcutHint})`, `搜索会话或跳转页面 (${shortcutHint})`)}
          icon={<Search {...RAIL_ICON} />}
          onClick={onOpenCommandPalette}
        />
      ) : null}

      <nav aria-label={l("Main navigation", "主导航")} className="nav-rail-list">
        <RailButton
          page="workbench"
          active={isActive(activePage === "workbench")}
          label={l("Home", "工作台")}
          title={l("Workbench", "工作台")}
          icon={<LayoutDashboard {...RAIL_ICON} />}
          onClick={() => onNavigate("workbench")}
        />
        <RailButton
          page="sessions"
          active={isActive(activePage === "sessions")}
          label="Session"
          title="Session"
          icon={<MessagesSquare {...RAIL_ICON} />}
          dot={liveSessionCount > 0 ? { tone: "success", label: l(`${liveSessionCount} live sessions`, `${liveSessionCount} 个活跃会话`) } : undefined}
          onClick={() => onNavigate("sessions")}
        />
        <RailButton
          page="observability"
          active={isActive(activePage === "observability")}
          label={l("Observe", "观测")}
          title={l("Observability", "Agent 观测")}
          icon={<Activity {...RAIL_ICON} />}
          onClick={() => onNavigate("observability")}
        />

        <div className="nav-rail-divider" aria-hidden="true" />

        <RailButton
          page="providers"
          active={isActive(activePage === "providers")}
          label={l("Models", "模型")}
          title={l("Models & Gateway", "模型与网关")}
          icon={<Radio {...RAIL_ICON} />}
          dot={gatewayRunning
            ? { tone: "success", label: l("Gateway running", "网关运行中") }
            : gatewayOffline
              ? { tone: "warning", label: l("Local gateway is off", "本地网关未启动") }
              : undefined}
          onClick={() => onNavigate("providers")}
        />
        <RailButton
          page={lastLibraryPageRef.current}
          active={isActive(section === "library")}
          label={l("Library", "资产库")}
          title={l("Library (Skills, MCP, Instructions, Memory)", "资产库（Skills · MCP · 指令 · Memory）")}
          icon={<Library {...RAIL_ICON} />}
          onClick={() => onNavigate(lastLibraryPageRef.current)}
        />

        <div className="nav-rail-divider" aria-hidden="true" />

        <RailButton
          page="team-space"
          active={isActive(activePage === "team-space")}
          label={l("Team", "团队")}
          title={l("Team Space", "团队空间")}
          icon={<UsersRound {...RAIL_ICON} />}
          onClick={() => onNavigate("team-space")}
        />
        <RailButton
          page={lastEvalPageRef.current}
          active={isActive(section === "automation")}
          label={l("Eval", "评测")}
          title={l("Eval & Runtime", "评测与 Runtime")}
          icon={<Beaker {...RAIL_ICON} />}
          onClick={() => onNavigate(lastEvalPageRef.current)}
        />
      </nav>

      <div className="nav-rail-footer">
        {indexingRunning ? (
          <div className="nav-rail-indexing" role="status" title={l("Indexing local sessions…", "正在索引本地会话…")}>
            <i aria-hidden="true" />
            <span>{l("Sync", "索引中")}</span>
          </div>
        ) : null}
        {onSelectTheme ? (
          <RailButton
            label={resolvedTheme === "dark" ? l("Light", "浅色") : l("Dark", "深色")}
            title={resolvedTheme === "dark" ? l("Switch to light theme", "切换到浅色外观") : l("Switch to dark theme", "切换到深色外观")}
            icon={resolvedTheme === "dark" ? <Sun {...RAIL_ICON} /> : <Moon {...RAIL_ICON} />}
            onClick={() => onSelectTheme(resolvedTheme === "dark" ? "light" : "dark")}
          />
        ) : null}
        <RailButton
          className="app-navigation-settings"
          active={settingsOpen}
          label={l("Settings", "设置")}
          title={l("Settings", "设置")}
          icon={<Settings {...RAIL_ICON} />}
          dot={signalUpdate ? { tone: "danger", label: l("Update available", "有新版本可用") } : undefined}
          onClick={(event) => {
            // Escape must not reveal focus left behind by a pointer click.
            if (event.detail > 0) event.currentTarget.blur();
            onOpenSettings();
          }}
        />
      </div>
    </aside>
  );
});

function RailButton({
  page,
  active = false,
  label,
  title,
  icon,
  dot,
  className,
  onClick,
}: {
  page?: AppPage;
  active?: boolean;
  label: string;
  title: string;
  icon: ReactElement;
  dot?: { tone: "success" | "warning" | "danger"; label: string };
  className?: string;
  onClick(event: MouseEvent<HTMLButtonElement>): void;
}): ReactElement {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      data-page={page}
      aria-current={page && active ? "page" : undefined}
      data-active={active || undefined}
      className={`nav-rail-item${className ? ` ${className}` : ""}`}
      onClick={onClick}
    >
      <span className="nav-rail-icon">
        {icon}
        {dot ? <i className={`nav-rail-dot is-${dot.tone}`} role="img" aria-label={dot.label} title={dot.label} /> : null}
      </span>
      <span className="nav-rail-label">{label}</span>
    </button>
  );
}
