import { memo } from "react";
import type { ReactElement, ReactNode } from "react";
import {
  Activity,
  Beaker,
  BrainCircuit,
  Cpu,
  KeyRound,
  FileText,
  LayoutDashboard,
  MessagesSquare,
  Moon,
  PackageSearch,
  PlugZap,
  Search,
  Settings,
  Sun,
  UsersRound,
} from "lucide-react";
import type { LanguageMode } from "../language";
import type { ResolvedTheme } from "../theme";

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

export const AppNavigation = memo(function AppNavigation({
  activePage,
  settingsOpen,
  signalUpdate,
  language,
  platform = "darwin",
  resolvedTheme = "dark",
  liveSessionCount = 0,
  gatewayRunning = false,
  onNavigate,
  onOpenSettings,
  onSelectTheme,
  onQuickSearch,
}: {
  activePage: AppPage;
  settingsOpen: boolean;
  signalUpdate: boolean;
  language: LanguageMode;
  platform?: NodeJS.Platform;
  resolvedTheme?: ResolvedTheme;
  liveSessionCount?: number;
  gatewayRunning?: boolean;
  onNavigate(page: AppPage): void;
  onOpenSettings(): void;
  onSelectTheme?(theme: "dark" | "light"): void;
  onQuickSearch?(): void;
}): ReactElement {
  const l = (en: string, zh: string): string => language === "zh" ? zh : en;
  const shortcutHint = platform === "darwin" ? "⌘K" : "Ctrl+K";
  const item = (page: AppPage, icon: ReactElement, label: string, trailing?: ReactNode): ReactElement => (
    <NavigationItem page={page} activePage={activePage} onNavigate={onNavigate} language={language}>
      {icon}
      <span className="truncate max-[1060px]:hidden">{label}</span>
      {trailing}
    </NavigationItem>
  );
  return (
    <aside className="app-navigation relative z-[9] flex min-h-0 min-w-0 flex-col gap-1.5 bg-sidebar px-2 pt-10 pb-2.5 text-sidebar-foreground">
      <button
        className="mb-0.5 flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 text-left text-foreground outline-none transition-colors hover:bg-sidebar-accent max-[1060px]:justify-center max-[1060px]:px-0"
        onClick={() => onNavigate("workbench")}
        aria-label="AgentRecall"
      >
        <span className="flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-md bg-card shadow-(--control-shadow)" aria-hidden="true">
          <svg viewBox="75 240 280 280" className="block size-4">
            <image href={BRAND_LOGO_URL} width="1800" height="796" />
          </svg>
        </span>
        <strong className="whitespace-nowrap text-sm font-semibold max-[1060px]:hidden">AgentRecall</strong>
      </button>

      {onQuickSearch ? (
        <button
          type="button"
          onClick={onQuickSearch}
          title={l(`Search sessions (${shortcutHint})`, `快速搜索会话 (${shortcutHint})`)}
          aria-label={l("Quick search", "快速命令")}
          className="mb-1 flex h-[29px] w-full cursor-pointer items-center justify-between gap-1.5 rounded-lg border border-sidebar-border bg-card px-2 text-left text-xs text-muted-foreground shadow-(--card-shadow) outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring max-[1060px]:justify-center max-[1060px]:px-0"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <Search className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate max-[1060px]:hidden">{l("Quick search…", "快速命令…")}</span>
          </span>
          <kbd className="rounded border border-sidebar-border bg-muted px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground max-[1060px]:hidden">
            {shortcutHint}
          </kbd>
        </button>
      ) : null}

      <nav aria-label={l("Main navigation", "主导航")} className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto [scrollbar-width:none]">
        <GroupLabel first>{l("Workspace", "工作区")}</GroupLabel>
        {item("workbench", <LayoutDashboard />, l("Workbench", "工作台"))}
        {item(
          "sessions",
          <MessagesSquare />,
          "Session",
          liveSessionCount > 0 ? (
            <span className="ml-auto inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums text-success max-[1060px]:hidden" aria-label={l(`${liveSessionCount} live`, `${liveSessionCount} 个活跃`)}>
              <i className="size-1.5 rounded-full bg-success" aria-hidden="true" />
              {liveSessionCount}
            </span>
          ) : null,
        )}
        {item("observability", <Activity />, l("Observability", "Agent 观测"))}
        <GroupLabel>{l("Resources", "资源")}</GroupLabel>
        {item("memories", <BrainCircuit />, "Memory")}
        {item("instructions", <FileText />, l("Instructions", "指令"))}
        {item("skills", <PackageSearch />, "Skills")}
        {item("mcp", <PlugZap />, "MCP")}
        {item(
          "providers",
          <KeyRound />,
          l("Gateway", "网关"),
          gatewayRunning ? (
            <span className="ml-auto inline-flex items-center max-[1060px]:hidden" aria-label={l("Gateway running", "网关运行中")}>
              <i className="size-1.5 rounded-full bg-success" aria-hidden="true" />
            </span>
          ) : null,
        )}
        <GroupLabel>{l("Collaboration", "协作")}</GroupLabel>
        {item("team-space", <UsersRound />, l("Team Space", "团队空间"))}
        <GroupLabel>{l("Automation", "自动化")}</GroupLabel>
        {item("evaluation", <Beaker />, "Eval")}
        {item("runtimes", <Cpu />, "Runtime")}
      </nav>

      <div className="mt-1 flex flex-col gap-1.5 border-t border-sidebar-border pt-2">
        {onSelectTheme ? (
          <div
            role="group"
            aria-label={l("Appearance theme", "界面主题")}
            className="grid grid-cols-2 gap-0.5 rounded-lg border border-sidebar-border bg-muted p-0.5 max-[1060px]:grid-cols-1"
          >
            <button
              type="button"
              aria-pressed={resolvedTheme === "dark"}
              onClick={() => onSelectTheme("dark")}
              title={l("Dark theme", "深色主题")}
              className={`flex h-[23px] cursor-pointer items-center justify-center gap-1 rounded-md border-0 px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors ${
                resolvedTheme === "dark"
                  ? "bg-card text-foreground shadow-(--card-shadow)"
                  : "bg-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              <Moon className="size-3 shrink-0" aria-hidden="true" />
              <span className="max-[1060px]:hidden">{l("Dark", "深色")}</span>
            </button>
            <button
              type="button"
              aria-pressed={resolvedTheme === "light"}
              onClick={() => onSelectTheme("light")}
              title={l("Light theme", "浅色主题")}
              className={`flex h-[23px] cursor-pointer items-center justify-center gap-1 rounded-md border-0 px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors ${
                resolvedTheme === "light"
                  ? "bg-card text-foreground shadow-(--card-shadow)"
                  : "bg-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              <Sun className="size-3 shrink-0" aria-hidden="true" />
              <span className="max-[1060px]:hidden">{l("Light", "浅色")}</span>
            </button>
          </div>
        ) : null}

        <button
          className={`app-navigation-settings ${ROW}`}
          data-active={settingsOpen || undefined}
          aria-label={l("Settings", "设置")}
          title={l("Settings", "设置")}
          onClick={(event) => {
            // Escape must not reveal focus left behind by a pointer click.
            if (event.detail > 0) event.currentTarget.blur();
            onOpenSettings();
          }}
        >
          <Settings /><span className="truncate max-[1060px]:hidden">{l("Settings", "设置")}</span>
          {signalUpdate ? <i className="ml-auto size-1.5 shrink-0 rounded-full bg-destructive" aria-label={l("Update available", "有新版本可用")} /> : null}
        </button>
      </div>
    </aside>
  );
});

/** A sleek macOS sidebar row. Icons only below 1060 px. */
const ROW = "flex h-[30px] w-full cursor-pointer items-center gap-2 overflow-hidden rounded-lg border-0 bg-transparent px-2 text-left text-[13px] font-medium text-sidebar-foreground/75 outline-none transition-[background-color,color,box-shadow] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring data-[active]:bg-card data-[active]:text-foreground data-[active]:shadow-(--card-shadow) max-[1060px]:justify-center max-[1060px]:px-0 [&>svg]:size-[14px] [&>svg]:shrink-0 [&>svg]:text-muted-foreground/85 data-[active]:[&>svg]:text-[var(--accent-indigo)]";

function GroupLabel({ first = false, children }: { first?: boolean; children: string }): ReactElement {
  return (
    <div className={`app-navigation-label flex h-6 shrink-0 items-end px-2 pb-1 text-[11px] font-semibold text-muted-foreground/75 ${first ? "pt-0" : "pt-3"} max-[1060px]:mx-1.5 max-[1060px]:my-2 max-[1060px]:h-px max-[1060px]:overflow-hidden max-[1060px]:bg-sidebar-border max-[1060px]:p-0 max-[1060px]:text-transparent ${first ? "max-[1060px]:hidden" : ""}`}>
      {children}
    </div>
  );
}

function NavigationItem({
  page,
  activePage,
  onNavigate,
  language,
  children,
}: {
  page: AppPage;
  activePage: AppPage;
  onNavigate(page: AppPage): void;
  language: LanguageMode;
  children: ReactNode;
}): ReactElement {
  const labels: Record<AppPage, string> = { workbench: language === "zh" ? "工作台" : "Workbench", sessions: "Session", observability: language === "zh" ? "Agent 观测" : "Observability", evaluation: "Eval", runtimes: "Runtime", mcp: "MCP", memories: "Memory", skills: "Skills", instructions: language === "zh" ? "指令" : "Instructions", providers: language === "zh" ? "网关" : "Gateway", "team-space": language === "zh" ? "团队空间" : "Team Space" };
  return (
    <button
      title={labels[page]}
      aria-label={labels[page]}
      data-page={page}
      aria-current={activePage === page ? "page" : undefined}
      data-active={activePage === page || undefined}
      className={ROW}
      onClick={() => onNavigate(page)}
    >
      {children}
    </button>
  );
}
