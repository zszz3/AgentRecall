import { useState, type ReactElement } from "react";
import { ArrowRight, Play } from "lucide-react";
import type { GatewayAgentId, GatewayRouteTarget, GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import { Switch } from "../../components/ui/switch";
import type { LanguageMode } from "../../language";
import { localize } from "../../language";

const AGENT_BADGES: Record<GatewayAgentId, { short: string; tone: string }> = {
  "claude-code": { short: "CC", tone: "claude" },
  codex: { short: "CX", tone: "codex" },
  "deepseek-harness": { short: "DS", tone: "deepseek" },
  pi: { short: "PI", tone: "neutral" },
  opencode: { short: "OC", tone: "neutral" },
};

const routeValue = (target: GatewayRouteTarget): string => `${target.providerId}::${target.model}`;

type Feedback = { kind: "success" | "error"; text: string };

interface LocalAgentsCardProps {
  /** Null while the first gateway snapshot is still loading. */
  gatewaySnapshot: GatewaySnapshot | null;
  /** Failure of the initial snapshot read, shown instead of the loading state. */
  loadError: string | null;
  language: LanguageMode;
  onShowGateway?: () => void;
}

/**
 * Wires detected local coding agents to the model gateway and picks each agent's route.
 * Every action goes through the gateway IPC; the card re-renders from the pushed snapshot.
 */
export function LocalAgentsCard({ gatewaySnapshot, loadError, language, onShowGateway }: LocalAgentsCardProps): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [busyAgentId, setBusyAgentId] = useState<GatewayAgentId | null>(null);
  const [startingGateway, setStartingGateway] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const agents = (gatewaySnapshot?.agents ?? []).filter((agent) => agent.detected || agent.wired);
  const providers = (gatewaySnapshot?.config.providers ?? []).filter((provider) => provider.enabled);
  const gatewayRunning = Boolean(gatewaySnapshot?.status.running);
  const primary = gatewaySnapshot?.config.primary ?? null;
  const routeOptions = providers.flatMap((provider) =>
    (provider.models.length > 0 ? provider.models : [provider.defaultModel]).map((model) => ({
      value: routeValue({ providerId: provider.id, model }),
      label: `${provider.name} / ${model}`,
      target: { providerId: provider.id, model },
    })));
  const primaryLabel = primary
    ? `${providers.find((provider) => provider.id === primary.providerId)?.name ?? primary.providerId} / ${primary.model}`
    : null;

  const run = async (action: () => Promise<string | null>): Promise<void> => {
    setFeedback(null);
    try {
      const message = await action();
      if (message) setFeedback({ kind: "success", text: message });
    } catch (error) {
      setFeedback({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    }
  };

  const startGateway = async (): Promise<void> => {
    setStartingGateway(true);
    await run(async () => {
      await window.sessionSearch.setGatewayEnabled(true);
      return null;
    });
    setStartingGateway(false);
  };

  const withAgent = async (agentId: GatewayAgentId, action: () => Promise<string | null>): Promise<void> => {
    setBusyAgentId(agentId);
    await run(action);
    setBusyAgentId(null);
  };

  let body: ReactElement;
  if (!gatewaySnapshot && loadError) {
    body = (
      <p className="workbench-agents-state is-error" role="alert">
        {l(`Local agents could not be read: ${loadError}`, `无法读取本机 Agent：${loadError}`)}
      </p>
    );
  } else if (!gatewaySnapshot) {
    body = <p className="workbench-agents-state" role="status">{l("Loading local agents…", "正在读取本机 Agent…")}</p>;
  } else if (agents.length === 0) {
    body = (
      <p className="workbench-agents-state">
        {l("No supported coding agent was detected on this computer.", "未在本机检测到受支持的编码 Agent。")}
      </p>
    );
  } else {
    body = (
      <ul className="workbench-agent-list">
        {agents.map((agent) => {
          const badge = AGENT_BADGES[agent.agentId];
          const busy = busyAgentId === agent.agentId;
          const subtitle = agent.wired
            ? l("Routed through the gateway", "经本地网关路由")
            : agent.currentSummary.trim() || l("Uses its own configuration", "使用原生配置");
          const blockedReason = !agent.wired && providers.length === 0
            ? l("Add a model provider first", "请先添加模型服务")
            : undefined;
          return (
            <li key={agent.agentId} className="workbench-agent-row">
              <span className={`workbench-agent-badge is-${badge.tone}`} aria-hidden="true">{badge.short}</span>
              <span className="workbench-agent-copy">
                <strong>{agent.label}</strong>
                <small title={agent.currentSummary || subtitle}>{subtitle}</small>
              </span>
              {agent.wired && routeOptions.length > 0 ? (
                <select
                  className="workbench-agent-route"
                  disabled={busy}
                  value={agent.routeOverride ? routeValue(agent.routeOverride) : ""}
                  aria-label={l(`Model route for ${agent.label}`, `${agent.label} 的模型路由`)}
                  onChange={(event) => {
                    const target = routeOptions.find((option) => option.value === event.target.value)?.target ?? null;
                    void withAgent(agent.agentId, async () => {
                      await window.sessionSearch.setGatewayAgentModel(agent.agentId, target);
                      return null;
                    });
                  }}
                >
                  <option value="">
                    {primaryLabel ? l(`Default (${primaryLabel})`, `默认（${primaryLabel}）`) : l("Default route", "默认路由")}
                  </option>
                  {routeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              ) : null}
              <Switch
                size="sm"
                checked={agent.wired}
                disabled={busy || Boolean(blockedReason)}
                title={blockedReason}
                aria-label={agent.wired
                  ? l(`Stop routing ${agent.label} through the gateway`, `停止经网关路由 ${agent.label}`)
                  : l(`Route ${agent.label} through the gateway`, `经网关路由 ${agent.label}`)}
                onCheckedChange={(checked) => void withAgent(agent.agentId, async () => {
                  const result = checked
                    ? await window.sessionSearch.wireGatewayAgent(agent.agentId)
                    : await window.sessionSearch.restoreGatewayAgent(agent.agentId);
                  return result.message;
                })}
              />
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <section className="workbench-surface-card workbench-agents-card" aria-label={l("Local agents", "本机 Agent")}>
      <header className="workbench-panel-head">
        <div className="workbench-panel-title-group">
          <strong>{l("Local agents", "本机 Agent")}</strong>
          {gatewaySnapshot ? (
            gatewayRunning ? (
              <span className="workbench-pill is-compact is-emerald">{l("Gateway on", "网关运行中")}</span>
            ) : (
              <span className="workbench-pill is-compact is-neutral">{l("Gateway off", "网关未启动")}</span>
            )
          ) : null}
        </div>
        <div className="workbench-panel-actions">
          {gatewaySnapshot && !gatewayRunning && providers.length > 0 ? (
            <button type="button" className="workbench-inline-btn" disabled={startingGateway} onClick={() => void startGateway()}>
              <Play size={11} />
              <span>{startingGateway ? l("Starting…", "启动中…") : l("Start gateway", "启动网关")}</span>
            </button>
          ) : null}
          {onShowGateway ? (
            <button type="button" className="workbench-inline-btn" onClick={onShowGateway}>
              <span>{l("Models", "模型")}</span>
              <ArrowRight size={12} />
            </button>
          ) : null}
        </div>
      </header>
      {body}
      {feedback ? (
        <p className={`workbench-agents-feedback is-${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"}>
          {feedback.text}
        </p>
      ) : null}
    </section>
  );
}
