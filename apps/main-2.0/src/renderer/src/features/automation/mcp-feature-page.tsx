import { useState, type ReactElement } from "react";
import type { McpServerDefinition } from "../../../../automation/contracts";
import { McpPage } from "../../../../automation/engine/renderer/src/pages/mcp/McpPage";
import type { LanguageMode } from "../../language";
import { Segmented } from "../../ui/primitives";
import { AutomationPageState } from "./automation-page-state";
import { useAutomationDetails } from "./automation-provider";
import { ConfiguredMcpCatalog } from "./configured-mcp-catalog";
import { McpCallLogsPanel } from "./mcp-call-logs-panel";

type McpView = "gateway" | "logs" | "configured";

/**
 * AgentRecall's own MCP tool sources, live invocation logs, and a read-only view of the
 * servers agents, projects and teams already configure themselves.
 */
export function McpFeaturePage({
  language,
  onOpenTeamSpace,
  initialServers,
}: {
  language: LanguageMode;
  onOpenTeamSpace?(): void;
  initialServers?: readonly McpServerDefinition[] | null;
}): ReactElement {
  const { api, loading, error, refresh } = useAutomationDetails();
  const [view, setView] = useState<McpView>("gateway");
  const [visitedViews, setVisitedViews] = useState<ReadonlySet<McpView>>(() => new Set<McpView>(["gateway"]));
  const selectView = (next: McpView) => {
    setView(next);
    setVisitedViews((current) => {
      if (current.has(next)) return current;
      const updated = new Set(current);
      updated.add(next);
      return updated;
    });
  };
  const l = (en: string, zh: string) => language === "zh" ? zh : en;
  const switcher = <Segmented<McpView>
    label={l("MCP view", "MCP 视图")}
    value={view}
    onChange={selectView}
    options={[
      { value: "gateway", label: l("Gateway sources", "网关工具源") },
      { value: "logs", label: l("Call logs", "调用日志") },
      { value: "configured", label: l("In agents & teams", "本机与团队") },
    ]}
  />;
  return (
    <>
      <div className="app-page-slot" hidden={view !== "gateway"}>
        <div className="automation-page automation-mcp-page" data-page="mcp">
          <AutomationPageState loading={loading} error={error} language={language} onRetry={() => void refresh()}>
            <McpPage language={language} headerExtra={switcher} initialServers={initialServers} />
          </AutomationPageState>
        </div>
      </div>
      {visitedViews.has("logs") || view === "logs" ? (
        <div className="app-page-slot" hidden={view !== "logs"}>
          <McpCallLogsPanel language={language} switcher={switcher} api={api} />
        </div>
      ) : null}
      {visitedViews.has("configured") || view === "configured" ? (
        <div className="app-page-slot" hidden={view !== "configured"}>
          <ConfiguredMcpCatalog language={language} switcher={switcher} onOpenTeamSpace={onOpenTeamSpace} toolSources={api} />
        </div>
      ) : null}
    </>
  );
}
