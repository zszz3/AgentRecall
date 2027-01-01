import { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Check, Copy, X } from "lucide-react";
import type { AgentModelImports } from "../../../../core/agent-model-config";
import type {
  GatewayAgentId,
  GatewayProviderProtocol,
  GatewayRouteTarget,
  GatewaySnapshot,
} from "../../../../shared/ipc/model-gateway";
import { localize, type LanguageMode } from "../../language";
import { ActionToast } from "../../components/action-toast";
import { CatalogPage } from "../../ui/catalog";
import { Collapsible } from "../../ui/collapsible";
import { Button, Notice, Segmented } from "../../ui/primitives";
import { GatewayPanel, type GatewayFeedback, type GatewaySectionView } from "./gateway-panel";

/** Entries another page can ask the Gateway page to open. */
export type ProviderView = GatewaySectionView;

const TRANSIENT_FEEDBACK_MS = 3500;

export function ProviderPage({ language, requestedView, onRequestedViewConsumed, onOpenMcp, view: controlledView, onViewChange }: {
  language: LanguageMode;
  /** Opens a specific section on behalf of another page, such as Memory asking to configure a model. */
  requestedView?: ProviderView | null;
  onRequestedViewConsumed?: () => void;
  onOpenMcp?: () => void;
  view?: ProviderView;
  onViewChange?: (view: ProviderView) => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const [internalSelection, setInternalSelection] = useState<ProviderView>(requestedView ?? "gateway-overview");
  const selection = controlledView ?? internalSelection;
  const setSelection = (next: ProviderView) => {
    if (onViewChange) onViewChange(next);
    else setInternalSelection(next);
  };
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const alive = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);
  const [endpointCopied, setEndpointCopied] = useState(false);
  const [gatewaySnapshot, setGatewaySnapshot] = useState<GatewaySnapshot | null>(null);
  const [gatewayImports, setGatewayImports] = useState<AgentModelImports | null>(null);
  const [gatewayFeedback, setGatewayFeedback] = useState<GatewayFeedback | null>(null);

  const showFeedback = (next: GatewayFeedback | null) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setGatewayFeedback(next);
    if (next && (next.kind === "info" || next.kind === "success")) {
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        if (alive.current) setGatewayFeedback((current) => (current === next ? null : current));
      }, TRANSIENT_FEEDBACK_MS);
    }
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!requestedView) return;
    choose(requestedView);
    onRequestedViewConsumed?.();
  }, [requestedView]);

  useEffect(() => {
    let cancelled = false;
    void window.sessionSearch.getGatewaySnapshot?.().then((snap) => {
      if (!cancelled) setGatewaySnapshot(snap);
    }).catch((error) => {
      if (!cancelled) {
        showFeedback({
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
          dismissible: true,
        });
      }
    });
    void window.sessionSearch.listAgentModelImports?.().then((scanned) => {
      if (!cancelled) setGatewayImports(scanned);
    }).catch((error) => {
      if (!cancelled) {
        setGatewayFeedback((current) => current ?? {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
          dismissible: true,
        });
      }
    });
    const offGateway = window.sessionSearch.onGatewaySnapshot?.((snap) => {
      if (!cancelled) setGatewaySnapshot(snap);
    }) ?? (() => undefined);
    return () => {
      cancelled = true;
      offGateway();
    };
  }, []);

  async function run(operation: () => Promise<void>): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    showFeedback(null);
    try {
      await operation();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (alive.current) {
        showFeedback({ kind: "error", message, dismissible: true });
      }
      return false;
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  }

  function choose(next: ProviderView) {
    if (busyRef.current) return;
    setSelection(next);
    showFeedback(null);
  }

  const handleSetGatewayEnabled = async (enabled: boolean, port?: number) => {
    const prevEnabled = Boolean(gatewaySnapshot?.config.enabled);
    const prevPort = gatewaySnapshot?.config.port;
    await run(async () => {
      const next = await window.sessionSearch.setGatewayEnabled(enabled, port);
      if (!alive.current) return;
      setGatewaySnapshot(next);
      if (!enabled && !prevEnabled && port !== undefined && port !== prevPort) {
        showFeedback({
          kind: "info",
          message: l(
            `Listen port saved (${next.config.port}, applies on next start).`,
            `监听端口已保存为 ${next.config.port}（下次启动生效）。`,
          ),
          dismissible: true,
        });
        return;
      }
      if (next.status.running) {
        showFeedback({
          kind: "success",
          message: l(
            `Local proxy listening on ${next.status.baseUrl}`,
            `本地代理网关已启动：${next.status.baseUrl}`,
          ),
          dismissible: true,
        });
        return;
      }
      showFeedback({
        kind: "info",
        message: l("Local proxy gateway stopped.", "本地代理网关已停止。"),
        dismissible: true,
      });
    });
  };

  const handleSaveGatewayProvider = async (input: {
    id?: string;
    name: string;
    protocol: GatewayProviderProtocol;
    baseUrl: string;
    defaultModel: string;
    models?: string[];
    enabled?: boolean;
    apiKey?: string;
    importId?: string;
  }): Promise<boolean> => {
    return run(async () => {
      const next = await window.sessionSearch.saveGatewayProvider(input);
      if (!alive.current) return;
      setGatewaySnapshot(next);
      showFeedback({
        kind: "success",
        message: l("Model service saved.", "模型服务已保存。"),
        dismissible: true,
      });
    });
  };

  const handleTestGatewayProvider = async (providerId: string) => {
    return window.sessionSearch.testGatewayProvider(providerId);
  };

  const handleRemoveGatewayProvider = async (providerId: string) => {
    await run(async () => {
      const next = await window.sessionSearch.removeGatewayProvider(providerId);
      if (!alive.current) return;
      setGatewaySnapshot(next);
      showFeedback({
        kind: "info",
        message: l("Model service removed.", "模型服务已删除。"),
        dismissible: true,
      });
    });
  };

  const handleSetGatewayRouting = async (primary: GatewayRouteTarget | null, fallbacks: GatewayRouteTarget[]) => {
    await run(async () => {
      const next = await window.sessionSearch.setGatewayRouting(primary, fallbacks);
      if (!alive.current) return;
      setGatewaySnapshot(next);
      showFeedback({
        kind: "success",
        message: l("Model routing updated.", "模型路由已更新。"),
        dismissible: true,
      });
    });
  };

  const handleSetGatewayAgentModel = async (agentId: GatewayAgentId, target: GatewayRouteTarget | null) => {
    await run(async () => {
      const next = await window.sessionSearch.setGatewayAgentModel(agentId, target);
      if (!alive.current) return;
      setGatewaySnapshot(next);
    });
  };

  const handleSetGatewayAgentRecallModel = async (target: GatewayRouteTarget | null) => {
    await run(async () => {
      const next = await window.sessionSearch.setGatewayAgentRecallModel(target);
      if (!alive.current) return;
      setGatewaySnapshot(next);
    });
  };

  const handleWireGatewayAgent = async (agentId: GatewayAgentId) => {
    await run(async () => {
      if (gatewaySnapshot && !gatewaySnapshot.status.running) {
        const started = await window.sessionSearch.setGatewayEnabled(true, gatewaySnapshot.config.port);
        if (!alive.current) return;
        setGatewaySnapshot(started);
      }
      const result = await window.sessionSearch.wireGatewayAgent(agentId);
      if (!alive.current) return;
      setGatewaySnapshot(result.snapshot);
      showFeedback({ kind: "success", message: result.message, dismissible: true });
    });
  };

  const handleRestoreGatewayAgent = async (agentId: GatewayAgentId): Promise<boolean> => {
    return run(async () => {
      const result = await window.sessionSearch.restoreGatewayAgent(agentId);
      if (!alive.current) return;
      setGatewaySnapshot(result.snapshot);
      showFeedback({ kind: "success", message: result.message, dismissible: true });
    });
  };

  const handleClearGatewayRequests = async () => {
    await run(async () => {
      const next = await window.sessionSearch.clearGatewayRequests();
      if (!alive.current) return;
      setGatewaySnapshot(next);
    });
  };

  const wiredAgents = gatewaySnapshot?.agents.filter((agent) => agent.wired) ?? [];
  const gatewayPort = gatewaySnapshot?.config.port;
  const providerCount = gatewaySnapshot?.config.providers.length ?? 0;
  const requestCount = gatewaySnapshot?.requests.length ?? 0;
  const statusMeta = gatewaySnapshot
    ? l(`${providerCount} service(s)`, `${providerCount} 个模型服务`)
    : undefined;

  const copyEndpoint = () => {
    const url = gatewaySnapshot?.status.baseUrl;
    if (!url) return;
    void navigator.clipboard?.writeText(url).then(() => {
      if (!alive.current) return;
      setEndpointCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (alive.current) setEndpointCopied(false);
      }, 1600);
    }).catch(() => undefined);
  };

  const inlineFeedback = gatewayFeedback && (gatewayFeedback.kind === "error" || gatewayFeedback.kind === "warning")
    ? gatewayFeedback
    : null;
  const toastFeedback = gatewayFeedback && (gatewayFeedback.kind === "info" || gatewayFeedback.kind === "success")
    ? gatewayFeedback
    : null;

  return <CatalogPage
    centered
    title={l("Models & Gateway", "模型网关")}
    meta={statusMeta}
    actions={
      <div className="gateway-head-controls">
        {gatewaySnapshot ? (
          gatewaySnapshot.status.running ? (
            <button
              type="button"
              className="gateway-endpoint-pill"
              onClick={copyEndpoint}
              title={l("Copy local proxy address", "复制本地代理网关地址")}
            >
              <span className="gateway-status-dot is-live" aria-hidden="true" />
              <code>{gatewaySnapshot.status.baseUrl.replace(/^https?:\/\//, "")}</code>
              {endpointCopied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
            </button>
          ) : (
            <span className="gateway-status-pill" role="status">
              <span className="gateway-status-dot" aria-hidden="true" />
              {l("Proxy off", "本地代理未启动")}
            </span>
          )
        ) : null}
        <Segmented<ProviderView>
          label={l("Gateway view", "网关视图")}
          value={selection}
          disabled={busy}
          onChange={choose}
          options={[
            { value: "gateway-overview", label: l("Setup", "网关配置") },
            { value: "gateway-requests", label: l("Request log", "请求日志"), count: requestCount > 0 ? requestCount : undefined },
          ]}
        />
      </div>
    }
  >
    <div className="catalog-detail-pane provider-page gateway-page-body" data-page="providers">
      <div className="gateway-page-inner">
        <Collapsible open={Boolean(confirmDisableOpen && gatewaySnapshot)} animate>
          <div className="gateway-head-notice">
            <Notice kind="warning">
              <span className="gateway-notice-row">
                <span>
                  {l(
                    `${wiredAgents.length} agent(s) are still connected to the local proxy gateway. Restore them before turning it off?`,
                    `当前仍有 ${wiredAgents.length} 个 Agent 接入了本地代理网关，是否在关闭前一键还原其原配置？`,
                  )}
                </span>
                <span className="gateway-notice-actions">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => {
                      setConfirmDisableOpen(false);
                      void (async () => {
                        for (const agent of wiredAgents) {
                          if (!agent.hasBackup) continue;
                          const restored = await handleRestoreGatewayAgent(agent.agentId);
                          if (!restored) return;
                        }
                        await handleSetGatewayEnabled(false, gatewayPort);
                      })();
                    }}
                  >
                    {l("Restore & turn off", "关闭并还原 Agent")}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      setConfirmDisableOpen(false);
                      void handleSetGatewayEnabled(false, gatewayPort);
                    }}
                  >
                    {l("Turn off only", "仅关闭代理")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDisableOpen(false)}>
                    {l("Cancel", "取消")}
                  </Button>
                </span>
              </span>
            </Notice>
          </div>
        </Collapsible>
        <Collapsible open={Boolean(inlineFeedback && selection === "gateway-requests")} animate>
          {inlineFeedback ? (
            <div className="gateway-head-notice">
              <Notice kind={inlineFeedback.kind}>
                <span className="gateway-notice-row">
                  <span>{inlineFeedback.message}</span>
                  <button
                    type="button"
                    className="gateway-notice-close"
                    aria-label={l("Dismiss notice", "关闭提示")}
                    onClick={() => showFeedback(null)}
                  >
                    <X size={13} />
                  </button>
                </span>
              </Notice>
            </div>
          ) : null}
        </Collapsible>
        <GatewayPanel
          view={selection}
          snapshot={gatewaySnapshot}
          imports={gatewayImports}
          language={language}
          busy={busy}
          feedback={inlineFeedback}
          onDismissFeedback={() => showFeedback(null)}
          onRequestToggleEnabled={(checked, port) => {
            if (!checked && wiredAgents.length > 0) {
              setConfirmDisableOpen(true);
              return;
            }
            setConfirmDisableOpen(false);
            void handleSetGatewayEnabled(checked, port);
          }}
          onSetEnabled={handleSetGatewayEnabled}
          onSaveProvider={handleSaveGatewayProvider}
          onRemoveProvider={handleRemoveGatewayProvider}
          onTestProvider={handleTestGatewayProvider}
          onSetRouting={handleSetGatewayRouting}
          onSetAgentModel={handleSetGatewayAgentModel}
          onSetAgentRecallModel={handleSetGatewayAgentRecallModel}
          onWireAgent={handleWireGatewayAgent}
          onRestoreAgent={handleRestoreGatewayAgent}
          onClearRequests={handleClearGatewayRequests}
          onOpenMcp={onOpenMcp}
        />
      </div>
    </div>
    {toastFeedback ? (
      <ActionToast
        status={{ kind: toastFeedback.kind === "success" ? "success" : "info", message: toastFeedback.message }}
        language={language}
        onClose={() => showFeedback(null)}
      />
    ) : null}
  </CatalogPage>;
}
