import { useEffect, useId, useRef, useState } from "react";
import type { ReactElement } from "react";
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Pencil,
  Plus,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { AGENT_MODEL_IMPORT_SOURCE_LABELS, type AgentModelImport, type AgentModelImports } from "../../../../core/agent-model-config";
import { vendorBaseUrl } from "../../../../core/api-config";
import type { SessionSource } from "../../../../core/types";
import {
  DEFAULT_GATEWAY_PORT,
  type GatewayAgentId,
  type GatewayAgentWiringStatus,
  type GatewayProviderEntry,
  type GatewayProviderProtocol,
  type GatewayProviderTestResult,
  type GatewayRouteTarget,
  type GatewaySnapshot,
} from "../../../../shared/ipc/model-gateway";
import { localize, type LanguageMode } from "../../language";
import { Collapsible } from "../../ui/collapsible";
import { Badge, Button, Notice, Switch } from "../../ui/primitives";
import { useAnimatedPresence } from "../../ui/use-animated-presence";
import { AgentIcon } from "../sessions/agent-icon";

export type GatewaySectionView = "gateway-overview" | "gateway-requests";

export interface GatewayFeedback {
  kind: "success" | "info" | "warning" | "error";
  message: string;
  dismissible?: boolean;
}

const MAX_FALLBACKS = 8;

const AGENT_SOURCE_ICON: Record<GatewayAgentId, SessionSource> = {
  "claude-code": "claude-cli",
  codex: "codex-cli",
  "deepseek-harness": "deepseek-cli",
  pi: "pi-cli",
  opencode: "opencode-cli",
  antigravity: "antigravity",
};

const GATEWAY_PRESETS: ReadonlyArray<{
  label: string;
  name: string;
  protocol: GatewayProviderProtocol;
  baseUrl: string;
  defaultModel: string;
}> = [
  { label: "DeepSeek", name: "DeepSeek", protocol: "openai_chat", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat" },
  { label: "Anthropic", name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-6" },
  { label: "OpenAI", name: "OpenAI", protocol: "openai_responses", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-5" },
  { label: "Kimi / Moonshot", name: "Moonshot", protocol: "openai_chat", baseUrl: "https://api.moonshot.cn/v1", defaultModel: "kimi-k2.5" },
  { label: "OpenRouter", name: "OpenRouter", protocol: "openai_chat", baseUrl: "https://openrouter.ai/api/v1", defaultModel: "anthropic/claude-sonnet-4-6" },
  { label: "Ollama (本地)", name: "Ollama", protocol: "openai_chat", baseUrl: "http://127.0.0.1:11434/v1", defaultModel: "qwen3-coder" },
];

function encodeRoute(target: GatewayRouteTarget | null): string {
  return target ? `${target.providerId}::${target.model}` : "";
}

function decodeRoute(value: string): GatewayRouteTarget | null {
  if (!value) return null;
  const idx = value.indexOf("::");
  if (idx <= 0) return null;
  const providerId = value.slice(0, idx);
  const model = value.slice(idx + 2);
  return providerId && model ? { providerId, model } : null;
}

function protocolShort(protocol: GatewayProviderProtocol): string {
  if (protocol === "anthropic") return "Anthropic";
  if (protocol === "openai_responses") return "Responses";
  return "OpenAI Chat";
}

function mapImportApi(api: string): GatewayProviderProtocol {
  if (api === "anthropic-messages") return "anthropic";
  if (api === "openai-responses") return "openai_responses";
  return "openai_chat";
}

/** Mirrors `buildUpstreamUrl` in `core/model-gateway.ts` for inline endpoint preview. */
export function resolveGatewayEndpointPreview(protocol: GatewayProviderProtocol, baseUrl: string): string | null {
  const trimmed = baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(?:chat\/completions|responses|messages)$/i, "")
    .replace(/\/+$/, "");
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const suffix = protocol === "anthropic"
    ? "/messages"
    : protocol === "openai_responses"
      ? "/responses"
      : "/chat/completions";
  if (suffix === "/messages") {
    return /\/v1$/i.test(trimmed) ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
  }
  if (parsed.pathname.replace(/\/+$/, "") === "") {
    return `${trimmed}/v1${suffix}`;
  }
  return `${trimmed}${suffix}`;
}

function detectProtocolMismatch(protocol: GatewayProviderProtocol, baseUrl: string): {
  expected: GatewayProviderProtocol;
  expectedLabel: string;
  host: string;
} | null {
  const trimmed = baseUrl.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const host = new URL(trimmed).hostname.toLowerCase();
  if (host === "api.anthropic.com" && protocol !== "anthropic") {
    return { expected: "anthropic", expectedLabel: "Anthropic Messages", host };
  }
  if (host === "api.openai.com" && protocol === "anthropic") {
    return { expected: "openai_responses", expectedLabel: "OpenAI Responses", host };
  }
  return null;
}

function classifyCopyButton(snippet: string): "env" | "credentials" | "path" {
  const trimmed = snippet.trim();
  if (!trimmed) return "path";
  if (/^(export\s+|\$env:)/i.test(trimmed)) return "env";
  return "credentials";
}

function buildImportPayload(item: AgentModelImport): {
  name: string;
  protocol: GatewayProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  importId: string;
} | null {
  const first = item.choices[0];
  if (!first) return null;
  const models = [...new Set(item.choices.map((c) => c.config.model).filter(Boolean))];
  if (first.config.provider === "anthropic") {
    return {
      name: item.name,
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      defaultModel: first.config.model,
      models,
      importId: item.id,
    };
  }
  if (first.config.provider === "openai") {
    return {
      name: item.name,
      protocol: "openai_responses",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: first.config.model,
      models,
      importId: item.id,
    };
  }
  const baseUrl = first.config.baseUrl?.trim()
    || (first.config.api === "anthropic-messages" ? `https://${item.host}` : `https://${item.host}/v1`);
  return {
    name: item.name,
    protocol: mapImportApi(first.config.api),
    baseUrl,
    defaultModel: first.config.model,
    models,
    importId: item.id,
  };
}

type PendingAgentAction = {
  agentId: GatewayAgentId;
  kind: "wire" | "restore" | "resync";
};

export function GatewayPanel({
  view,
  snapshot,
  imports,
  language,
  busy,
  feedback,
  onDismissFeedback,
  onRequestToggleEnabled,
  onSetEnabled,
  onSaveProvider,
  onRemoveProvider,
  onTestProvider,
  onSetRouting,
  onSetAgentModel,
  onSetAgentRecallModel,
  onWireAgent,
  onRestoreAgent,
  onClearRequests,
  onOpenMcp,
}: {
  view: GatewaySectionView;
  snapshot: GatewaySnapshot | null;
  imports: AgentModelImports | null;
  language: LanguageMode;
  busy: boolean;
  feedback: GatewayFeedback | null;
  onDismissFeedback?: () => void;
  onRequestToggleEnabled?: (enabled: boolean, port?: number) => void;
  onSetEnabled: (enabled: boolean, port?: number) => Promise<void>;
  onSaveProvider: (input: {
    id?: string;
    name: string;
    protocol: GatewayProviderProtocol;
    baseUrl: string;
    defaultModel: string;
    models?: string[];
    enabled?: boolean;
    apiKey?: string;
    importId?: string;
  }) => Promise<boolean | void>;
  onRemoveProvider: (providerId: string) => Promise<void>;
  onTestProvider?: (providerId: string) => Promise<GatewayProviderTestResult>;
  onSetRouting: (primary: GatewayRouteTarget | null, fallbacks: GatewayRouteTarget[]) => Promise<void>;
  onSetAgentModel: (agentId: GatewayAgentId, target: GatewayRouteTarget | null) => Promise<void>;
  onSetAgentRecallModel?: (target: GatewayRouteTarget | null) => Promise<void>;
  onWireAgent: (agentId: GatewayAgentId) => Promise<void>;
  onRestoreAgent: (agentId: GatewayAgentId) => Promise<boolean | void>;
  onClearRequests: () => Promise<void>;
  onOpenMcp?: () => void;
}): ReactElement {
  const l = (en: string, zh: string) => localize(language, en, zh);
  const modalTitleId = useId();
  const [portInput, setPortInput] = useState(String(snapshot?.config.port ?? DEFAULT_GATEWAY_PORT));
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [emptyProxyWarning, setEmptyProxyWarning] = useState(false);
  const [pendingAgentAction, setPendingAgentAction] = useState<PendingAgentAction | null>(null);

  // Request log filters
  const [logAgentFilter, setLogAgentFilter] = useState<string>("all");
  const [logErrorsOnly, setLogErrorsOnly] = useState(false);

  // Centered modal for adding / editing a model service
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftProtocol, setDraftProtocol] = useState<GatewayProviderProtocol>("openai_chat");
  const [draftBaseUrl, setDraftBaseUrl] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftExtraModels, setDraftExtraModels] = useState("");
  const [draftApiKey, setDraftApiKey] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, GatewayProviderTestResult>>({});
  const modalRef = useRef<HTMLDivElement | null>(null);
  const modalPresence = useAnimatedPresence(editorOpen, 130);
  const lastModalTitleRef = useRef<string>("");
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (snapshot?.config.port !== undefined) {
      setPortInput(String(snapshot.config.port));
    }
  }, [snapshot?.config.port]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!editorOpen) return;
    const prev = document.activeElement;
    if (prev instanceof HTMLElement) returnFocusRef.current = prev;
    const frame = window.requestAnimationFrame(() => {
      const firstInput = modalRef.current?.querySelector<HTMLElement>("input:not(:disabled), select:not(:disabled)");
      firstInput?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.stopPropagation();
        resetEditor();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKeyDown);
      if (returnFocusRef.current && document.body.contains(returnFocusRef.current)) {
        returnFocusRef.current.focus();
      }
      returnFocusRef.current = null;
    };
  }, [editorOpen, busy]);

  if (!snapshot) {
    return (
      <div className="gateway-flow">
        <Collapsible open={Boolean(feedback && (feedback.kind === "error" || feedback.kind === "warning"))} animate>
          {feedback && (feedback.kind === "error" || feedback.kind === "warning") ? (
            <Notice kind={feedback.kind}>{feedback.message}</Notice>
          ) : null}
        </Collapsible>
        {!feedback || feedback.kind !== "error" ? (
          <section className="gateway-card">
            <p className="gateway-empty-text">
              {l("Loading local proxy gateway state…", "正在加载本地代理网关状态…")}
            </p>
          </section>
        ) : null}
      </div>
    );
  }

  const routeOptions: Array<{ value: string; label: string }> = [];
  for (const provider of snapshot.config.providers) {
    if (!provider.enabled) continue;
    const models = provider.models.length > 0 ? provider.models : [provider.defaultModel];
    for (const model of models) {
      routeOptions.push({
        value: encodeRoute({ providerId: provider.id, model }),
        label: `${provider.name} / ${model}`,
      });
    }
  }

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedId((cur) => (cur === key ? null : cur));
      }, 1600);
    }).catch(() => undefined);
  };

  if (view === "gateway-requests") {
    const okRequests = snapshot.requests.filter((r) => r.statusCode < 400);
    const sortedTtfts = okRequests
      .map((r) => r.ttftMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0)
      .sort((a, b) => a - b);
    const p50Ttft = sortedTtfts.length > 0
      ? sortedTtfts[Math.max(0, Math.ceil(sortedTtfts.length * 0.5) - 1)]!
      : null;
    const p95Ttft = sortedTtfts.length > 0
      ? sortedTtfts[Math.max(0, Math.ceil(sortedTtfts.length * 0.95) - 1)]!
      : null;
    const speeds = okRequests
      .map((r) => r.outputTokensPerSec)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
    const avgTokPerSec = speeds.length > 0
      ? Math.round((speeds.reduce((sum, v) => sum + v, 0) / speeds.length) * 10) / 10
      : null;
    const totalPromptTok = okRequests.reduce(
      (sum, r) => sum + r.inputTokens + r.cachedInputTokens + (r.cacheCreationInputTokens ?? 0),
      0,
    );
    const totalCachedTok = okRequests.reduce((sum, r) => sum + r.cachedInputTokens, 0);
    const cacheHitPct = totalPromptTok > 0 ? Math.round((totalCachedTok / totalPromptTok) * 100) : null;
    const fallbackCount = snapshot.requests.filter((r) => r.fallbackUsed).length;

    const agentLabelOf = (agentId: string) =>
      snapshot.agents.find((agent) => agent.agentId === agentId)?.label ?? agentId;
    const requestAgents = [...new Set(snapshot.requests.map((r) => r.agentId))];
    const filteredRequests = snapshot.requests.filter((req) => {
      if (logAgentFilter !== "all" && req.agentId !== logAgentFilter) return false;
      if (logErrorsOnly && req.statusCode < 400 && !req.fallbackUsed) return false;
      return true;
    });

    return (
      <div className="gateway-flow">
        <section className="gateway-card">
          <div className="gateway-section-banner">
            <div>
              <h3>{l("Gateway Request Log & Wire Profiler", "实时请求日志与报文剖析")}</h3>
              <p className="gateway-card-hint">
                {l(
                  "Wire-level TTFT, streaming tok/s, fallback rescues, and structural prompt breakdown. In-memory only — keeps the last 100 requests and clears on restart. Raw prompts and keys are never stored.",
                  "实时统计首字延迟（TTFT）、生成速率（tok/s）、故障切换与上下文报文构成。仅保留最近 100 条内存记录，重启清空；绝不落盘原始提示词与密钥。",
                )}
              </p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 size={13} />}
              disabled={busy || snapshot.requests.length === 0}
              onClick={() => void onClearRequests()}
            >
              {l("Clear log", "清空日志")}
            </Button>
          </div>
          {snapshot.requests.length === 0 ? (
            <p className="gateway-empty-text">
              {l(
                "No requests captured yet. Connect an agent in Setup and send a prompt to see live traffic here.",
                "暂无请求记录。在「网关配置」中接入任意 Agent 后发一条消息，实时流量和耗时就会显示在这里。",
              )}
            </p>
          ) : (
            <>
              <div className="gateway-telemetry-kpis" aria-label={l("Wire telemetry summary", "网关实时遥测概览")}>
                <div className="gateway-telemetry-kpi">
                  <span>{l("TTFT (P50 / P95)", "首字延迟 P50 / P95")}</span>
                  <strong>
                    {p50Ttft !== null
                      ? `${p50Ttft}ms / ${p95Ttft ?? p50Ttft}ms`
                      : "—"}
                  </strong>
                </div>
                <div className="gateway-telemetry-kpi">
                  <span>{l("Avg Throughput", "平均流式吐字")}</span>
                  <strong>{avgTokPerSec !== null ? `${avgTokPerSec} tok/s` : "—"}</strong>
                </div>
                <div className="gateway-telemetry-kpi">
                  <span>{l("Prompt Cache Hit", "前缀缓存命中")}</span>
                  <strong>{cacheHitPct !== null ? `${cacheHitPct}%` : "—"}</strong>
                </div>
                <div className="gateway-telemetry-kpi">
                  <span>{l("Calls / Fallbacks", "总调用 / 故障切备")}</span>
                  <strong>{`${snapshot.requests.length} / ${fallbackCount}`}</strong>
                </div>
              </div>

              <div className="gateway-log-filters" role="group" aria-label={l("Filter request log", "筛选请求日志")}>
                <label className="gateway-log-filter-field">
                  <span>{l("Agent", "来源 Agent")}</span>
                  <select
                    aria-label={l("Filter by agent", "按 Agent 筛选")}
                    value={logAgentFilter}
                    onChange={(event) => setLogAgentFilter(event.target.value)}
                  >
                    <option value="all">{l("All agents", "全部 Agent")}</option>
                    {requestAgents.map((agentId) => (
                      <option key={agentId} value={agentId}>{agentLabelOf(agentId)}</option>
                    ))}
                  </select>
                </label>
                <label className="gateway-log-filter-check">
                  <input
                    type="checkbox"
                    checked={logErrorsOnly}
                    onChange={(event) => setLogErrorsOnly(event.target.checked)}
                  />
                  <span>{l("Errors & fallbacks only", "仅看错误与切备")}</span>
                </label>
                <span className="gateway-log-filter-count">
                  {l(`${filteredRequests.length} / ${snapshot.requests.length} shown`, `显示 ${filteredRequests.length} / ${snapshot.requests.length} 条`)}
                </span>
              </div>

              {filteredRequests.length === 0 ? (
                <p className="gateway-empty-text">
                  {l("No requests match the current filter.", "当前筛选条件下没有匹配的请求记录。")}
                </p>
              ) : (
                <div className="gateway-request-list">
                  {filteredRequests.map((req) => {
                    const wp = req.wirePrompt;
                    const wpTotal = wp
                      ? wp.systemChars + wp.toolSchemaChars + wp.dialogueChars + wp.toolResultChars
                      : 0;
                    const schemaPct = wp && wpTotal > 0 ? Math.round((wp.toolSchemaChars / wpTotal) * 100) : null;
                    const toolOutPct = wp && wpTotal > 0 ? Math.round((wp.toolResultChars / wpTotal) * 100) : null;
                    const sysPct = wp && wpTotal > 0 ? Math.round((wp.systemChars / wpTotal) * 100) : null;
                    const cacheWrite = req.cacheCreationInputTokens ?? 0;

                    return (
                      <div key={req.id} className="gateway-request-row">
                        <div className="gateway-request-top">
                          <Badge tone={req.statusCode >= 400 ? "danger" : "success"}>HTTP {req.statusCode}</Badge>
                          <strong>{agentLabelOf(req.agentId)}</strong>
                          <span className="gateway-request-route">
                            {req.upstreamProviderName} / {req.upstreamModel}
                          </span>
                          {req.fallbackUsed ? (
                            <Badge tone="warning">
                              {req.attemptCount && req.attemptCount > 1
                                ? l(`Fallback #${req.attemptCount}`, `第 ${req.attemptCount} 路切备`)
                                : l("Fallback", "已切备用")}
                            </Badge>
                          ) : null}
                          <span className="gateway-request-time">
                            {new Date(req.timestamp).toLocaleTimeString(language === "zh" ? "zh-CN" : "en-US", language === "zh" ? { hour12: false } : undefined)}
                          </span>
                        </div>
                        <div className="gateway-request-metrics">
                          <span>{l("Duration", "总耗时")} {req.durationMs}ms</span>
                          {req.ttftMs !== null ? <span>TTFT {req.ttftMs}ms</span> : null}
                          {req.outputTokensPerSec ? (
                            <span className="gateway-request-speed">{req.outputTokensPerSec} tok/s</span>
                          ) : null}
                          <span>
                            {l("Tokens", "用量")} {req.inputTokens + req.cachedInputTokens + cacheWrite} in
                            {req.cachedInputTokens > 0 ? ` (${req.cachedInputTokens} cached)` : ""}
                            {cacheWrite > 0 ? ` (+${cacheWrite} write)` : ""} / {req.outputTokens} out
                          </span>
                          {wp && wpTotal > 0 ? (
                            <span className="gateway-request-wire">
                              {l(
                                `Wire: Sys ${sysPct}% · Tools ${schemaPct}% (${wp.toolCount}) · Outputs ${toolOutPct}%`,
                                `报文: 系统 ${sysPct}% · 工具定义 ${schemaPct}% (${wp.toolCount}个) · 工具输出 ${toolOutPct}%`,
                              )}
                            </span>
                          ) : null}
                          {req.stopReason ? <span>{req.stopReason}</span> : null}
                        </div>
                        {req.error ? <p className="gateway-request-error">{req.error}</p> : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    );
  }

  const routeOptionKeys = new Set(routeOptions.map((opt) => opt.value));
  const staleRefs: string[] = [];
  const describeStale = (label: string, target: GatewayRouteTarget | null | undefined) => {
    if (!target) return;
    if (!routeOptionKeys.has(encodeRoute(target))) {
      staleRefs.push(`${label} (${target.providerId}/${target.model})`);
    }
  };
  describeStale(l("Default model", "默认模型"), snapshot.config.primary);
  for (const fallback of snapshot.config.fallbacks) {
    describeStale(l("Fallback model", "备用模型"), fallback);
  }
  describeStale(l("Built-in AI", "内置功能"), snapshot.config.agentRecallModel);
  for (const agent of snapshot.agents) {
    describeStale(agent.label, agent.routeOverride);
  }

  const trimmedPort = portInput.trim();
  const parsedPort = Number(trimmedPort);
  const isPortValid = trimmedPort !== "" && Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535;
  const validPort = isPortValid ? parsedPort : snapshot.config.port;
  const hasProviders = snapshot.config.providers.length > 0;
  const enabledProviders = snapshot.config.providers.filter((provider) => provider.enabled);
  const hasEnabledProviders = enabledProviders.length > 0;
  const wiredAgents = snapshot.agents.filter((agent) => agent.wired);
  const hasWiredWhileStopped = !snapshot.status.running && wiredAgents.length > 0;
  const primaryValue = encodeRoute(snapshot.config.primary);
  const primaryLabel = snapshot.config.primary
    ? `${snapshot.config.providers.find((p) => p.id === snapshot.config.primary?.providerId)?.name ?? snapshot.config.primary.providerId} / ${snapshot.config.primary.model}`
    : "";
  const curlSnippet = `curl -s ${snapshot.status.baseUrl}/v1/models -H "Authorization: Bearer ${snapshot.status.localToken}"`;
  const fallbacks = snapshot.config.fallbacks;
  const fallbackKeys = new Set(fallbacks.map((item) => encodeRoute(item)));
  const remainingFallbackOptions = routeOptions.filter(
    (opt) => opt.value !== primaryValue && !fallbackKeys.has(opt.value),
  );

  // Filter local detected imports to ones not already added (by normalized host / name)
  const existingHosts = new Set(
    snapshot.config.providers.map((p) => {
      try { return new URL(p.baseUrl).host.toLowerCase(); } catch { return p.name.toLowerCase(); }
    }),
  );
  const suggestedImports = (imports?.imports ?? []).filter((item) => {
    const first = item.choices[0]?.config;
    if (!first || first.provider === "google") return false;
    return !existingHosts.has(item.host.toLowerCase());
  });

  function resetEditor() {
    setEditorOpen(false);
    setEditingId(null);
    setDraftName("");
    setDraftProtocol("openai_chat");
    setDraftBaseUrl("");
    setDraftModel("");
    setDraftExtraModels("");
    setDraftApiKey("");
    setLocalError(null);
  }

  const openAddEditor = () => {
    setEditingId(null);
    setDraftName("");
    setDraftProtocol("openai_chat");
    setDraftBaseUrl("");
    setDraftModel("");
    setDraftExtraModels("");
    setDraftApiKey("");
    setLocalError(null);
    setEmptyProxyWarning(false);
    setEditorOpen(true);
  };

  const openEditEditor = (provider: GatewayProviderEntry) => {
    setEditingId(provider.id);
    setDraftName(provider.name);
    setDraftProtocol(provider.protocol);
    setDraftBaseUrl(provider.baseUrl);
    setDraftModel(provider.defaultModel);
    setDraftExtraModels(provider.models.filter((m) => m !== provider.defaultModel).join(", "));
    setDraftApiKey("");
    setLocalError(null);
    setEditorOpen(true);
  };

  const handleSaveDraft = async () => {
    setLocalError(null);
    if (!draftName.trim() || !draftBaseUrl.trim() || !draftModel.trim()) {
      setLocalError(l("Fill in service name, base URL and model.", "请填写服务名称、接口地址和默认模型。"));
      return;
    }
    const extraModels = draftExtraModels
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    const saved = await onSaveProvider({
      ...(editingId ? { id: editingId } : {}),
      name: draftName.trim(),
      protocol: draftProtocol,
      baseUrl: draftBaseUrl.trim(),
      defaultModel: draftModel.trim(),
      ...(extraModels.length > 0 ? { models: [draftModel.trim(), ...extraModels] } : {}),
      ...(draftApiKey.trim() ? { apiKey: draftApiKey.trim() } : {}),
    });
    if (saved !== false) resetEditor();
  };

  const handleQuickImport = async (item: AgentModelImport) => {
    const payload = buildImportPayload(item);
    if (!payload) return;
    const saved = await onSaveProvider(payload);
    if (saved !== false && editorOpen) resetEditor();
  };

  const handleToggleProviderEnabled = async (provider: GatewayProviderEntry, enabled: boolean) => {
    await onSaveProvider({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      defaultModel: provider.defaultModel,
      models: provider.models,
      enabled,
    });
  };

  const handleTestProvider = async (providerId: string) => {
    if (!onTestProvider) return;
    setTestingId(providerId);
    try {
      const result = await onTestProvider(providerId);
      setTestResults((current) => ({ ...current, [providerId]: result }));
    } catch (error) {
      setTestResults((current) => ({
        ...current,
        [providerId]: {
          ok: false,
          statusCode: null,
          latencyMs: 0,
          message: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      setTestingId((cur) => (cur === providerId ? null : cur));
    }
  };

  const handleProxySwitch = (checked: boolean) => {
    if (checked && !hasEnabledProviders) {
      setEmptyProxyWarning(true);
      return;
    }
    setEmptyProxyWarning(false);
    if (onRequestToggleEnabled) {
      onRequestToggleEnabled(checked, validPort);
      return;
    }
    void onSetEnabled(checked, validPort);
  };

  const endpointPreview = resolveGatewayEndpointPreview(draftProtocol, draftBaseUrl);
  const protocolMismatch = detectProtocolMismatch(draftProtocol, draftBaseUrl);
  const editingProviderName = editingId
    ? snapshot.config.providers.find((item) => item.id === editingId)?.name ?? draftName
    : "";
  const currentModalTitle = editingId
    ? l(`Edit: ${editingProviderName}`, `编辑：${editingProviderName}`)
    : l("Add model service", "添加模型服务");
  if (editorOpen) {
    lastModalTitleRef.current = currentModalTitle;
  }

  // Separate primary local agents (detected or wired, with non-wireable Antigravity at the bottom)
  // from undetected agents folded at the bottom.
  const primaryAgents = snapshot.agents
    .filter((agent) => agent.detected || agent.wired || agent.wireable === false)
    .sort((left, right) => {
      const rank = (agent: GatewayAgentWiringStatus) => {
        if (agent.wireable === false) return 3;
        if (agent.wired) return 0;
        if (agent.detected) return 1;
        return 2;
      };
      return rank(left) - rank(right) || left.label.localeCompare(right.label);
    });
  const undetectedAgents = snapshot.agents
    .filter((agent) => !agent.detected && !agent.wired && agent.wireable !== false)
    .sort((left, right) => left.label.localeCompare(right.label));

  const renderAgentRow = (agent: GatewayAgentWiringStatus) => {
    const isReadOnly = agent.wireable === false;
    const isConfirming = pendingAgentAction?.agentId === agent.agentId ? pendingAgentAction : null;
    const copyKind = classifyCopyButton(agent.snippet);
    const copyLabel = copiedId === agent.agentId
      ? l("Copied", "已复制")
      : copyKind === "env"
        ? "Env"
        : copyKind === "credentials"
          ? l("Creds", "凭据")
          : l("Path", "路径");
    const copyTitle = copyKind === "env"
      ? l("Copy shell env snippet", "复制环境变量命令")
      : copyKind === "credentials"
        ? l("Copy Base URL & API Key", "复制 Base URL 与 API Key")
        : l(`Copy config path: ${agent.configPath}`, `复制配置文件路径：${agent.configPath}`);

    return (
      <div key={agent.agentId} className="gateway-agent-row-wrap">
        <div className="gateway-agent-row" data-agent={agent.agentId}>
          <div className="gateway-agent-info">
            <AgentIcon source={AGENT_SOURCE_ICON[agent.agentId]} size={18} />
            <div className="gateway-agent-copy">
              <div className="gateway-agent-title-row">
                <strong>{agent.label}</strong>
                {agent.wired ? (
                  <Badge tone="success">{l("Connected", "已接入")}</Badge>
                ) : agent.detected ? (
                  <span className="gateway-agent-subtle">{l("Direct", "本机直连")}</span>
                ) : (
                  <span className="gateway-agent-subtle">{l("Not installed", "未检测到")}</span>
                )}
              </div>
              <span className="gateway-agent-summary" title={agent.configPath}>
                {agent.currentSummary}
              </span>
            </div>
          </div>
          <div className="gateway-agent-controls is-agent-grid">
            {isReadOnly ? (
              <>
                <span
                  className="gateway-direct-pill"
                  title={l(
                    "Antigravity desktop uses its built-in Google language server directly and does not support custom model gateway proxies.",
                    "Antigravity 桌面端使用内置 Google 语言服务直连，不支持自定义模型网关代理。",
                  )}
                >
                  {l("Built-in official direct", "内置官方模型直连")}
                </span>
                <div className="gateway-span-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!onOpenMcp}
                    onClick={() => onOpenMcp?.()}
                  >
                    {l("Configure MCP →", "配置 MCP →")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                {routeOptions.length > 0 ? (
                  <select
                    aria-label={l(`${agent.label} model`, `${agent.label} 使用的模型`)}
                    className="gateway-route-select"
                    disabled={busy}
                    value={encodeRoute(agent.routeOverride)}
                    onChange={(event) => void onSetAgentModel(agent.agentId, decodeRoute(event.target.value))}
                  >
                    <option value="">{l("Follow default", "跟随默认")}</option>
                    {routeOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                ) : (
                  <span className="gateway-route-placeholder" aria-hidden="true" />
                )}
                {agent.wired ? (
                  agent.hasBackup ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<RotateCcw size={13} />}
                      disabled={busy}
                      onClick={() => setPendingAgentAction({ agentId: agent.agentId, kind: "restore" })}
                    >
                      {l("Restore", "还原")}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setPendingAgentAction({ agentId: agent.agentId, kind: "resync" })}
                    >
                      {l("Re-sync", "重新同步")}
                    </Button>
                  )
                ) : (
                  <span
                    className="gateway-btn-tooltip-wrap"
                    title={!hasEnabledProviders ? l("Add and enable a model service above first", "请先在上方「模型服务」中添加并启用服务") : undefined}
                  >
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || !hasEnabledProviders}
                      onClick={() => setPendingAgentAction({ agentId: agent.agentId, kind: "wire" })}
                    >
                      {l("Connect", "一键接入")}
                    </Button>
                  </span>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  icon={copiedId === agent.agentId ? <Check size={13} /> : <Copy size={13} />}
                  title={copyTitle}
                  onClick={() => copyText(agent.agentId, copyKind === "path" ? agent.configPath : agent.snippet)}
                >
                  {copyLabel}
                </Button>
              </>
            )}
          </div>
        </div>
        {isConfirming ? (
          <div className="gateway-agent-confirm" role="region" aria-label={l(`Confirm action for ${agent.label}`, `确认操作 ${agent.label}`)}>
            <div className="gateway-agent-confirm-copy">
              <strong>
                {isConfirming.kind === "wire"
                  ? l(`Connect ${agent.label} to local proxy?`, `将 ${agent.label} 接入本地代理网关？`)
                  : isConfirming.kind === "restore"
                    ? l(`Restore ${agent.label} original config?`, `还原 ${agent.label} 接入前的原配置？`)
                    : l(`Re-sync ${agent.label} gateway config?`, `重新同步 ${agent.label} 的网关配置？`)}
              </strong>
              <span>
                {l("Target file: ", "目标配置文件：")}
                <code>{agent.configPath}</code>
                {" · "}
                {isConfirming.kind === "wire"
                  ? l("The current file will be backed up automatically before writing.", "写入前会自动备份原配置，可随时还原。")
                  : isConfirming.kind === "restore"
                    ? l("Restores the snapshot saved before connecting.", "将恢复接入本地代理前保存的备份。")
                    : l("No pre-wiring backup exists; existing file will be updated without overwriting backups.", "当前未找到接入前备份，仅更新网关地址与模型，不会把当前文件误存为原备份。")}
              </span>
            </div>
            <div className="gateway-agent-confirm-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => {
                  const action = isConfirming;
                  setPendingAgentAction(null);
                  if (action.kind === "restore") {
                    void onRestoreAgent(action.agentId);
                  } else {
                    void onWireAgent(action.agentId);
                  }
                }}
              >
                {isConfirming.kind === "wire"
                  ? l("Confirm connect", "确认接入")
                  : isConfirming.kind === "restore"
                    ? l("Confirm restore", "确认还原")
                    : l("Confirm re-sync", "确认同步")}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPendingAgentAction(null)}>
                {l("Cancel", "取消")}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    );
  };

  const inlineFeedback = feedback && (feedback.kind === "error" || feedback.kind === "warning") ? feedback : null;

  return (
    <div className="gateway-flow">
      <Collapsible open={Boolean(inlineFeedback)} animate>
        {inlineFeedback ? (
          <Notice kind={inlineFeedback.kind}>
            <span className="gateway-notice-row">
              <span>{inlineFeedback.message}</span>
              {onDismissFeedback ? (
                <button
                  type="button"
                  className="gateway-notice-close"
                  aria-label={l("Dismiss notice", "关闭提示")}
                  onClick={onDismissFeedback}
                >
                  <X size={13} />
                </button>
              ) : null}
            </span>
          </Notice>
        ) : null}
      </Collapsible>
      {!editorOpen && localError ? <Notice kind="error">{localError}</Notice> : null}
      {snapshot.status.error && !(inlineFeedback?.kind === "error" && inlineFeedback.message.includes(snapshot.status.error)) ? (
        <Notice kind="error">{snapshot.status.error}</Notice>
      ) : null}
      {emptyProxyWarning ? (
        <Notice kind="warning">
          <span className="gateway-notice-row">
            <span>
              {l(
                "Add and enable at least 1 model service before turning on the local proxy gateway.",
                "请先添加并启用至少 1 个模型服务，再开启本地代理网关。",
              )}
            </span>
            <span className="gateway-notice-actions">
              <Button size="sm" variant="primary" disabled={busy} onClick={openAddEditor}>
                {l("Add service", "添加服务")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEmptyProxyWarning(false)}>
                {l("Dismiss", "关闭")}
              </Button>
            </span>
          </span>
        </Notice>
      ) : null}
      {staleRefs.length > 0 ? (
        <Notice kind="warning">
          {l(
            `Some routes reference unavailable or disabled models: ${staleRefs.join(", ")}. Re-select a model below to update them.`,
            `以下路由引用了不可用或已停用的模型：${staleRefs.join("、")}。请在下方重新选择模型。`,
          )}
        </Notice>
      ) : null}

      {hasWiredWhileStopped ? (
        <Notice kind="warning">
          <span className="gateway-notice-row">
            <span>
              {l(
                "Some agents point to the local proxy gateway while it is turned off.",
                "已有 Agent 接入了本地代理网关，但当前代理未开启。",
              )}
            </span>
            <span className="gateway-notice-actions">
              <Button size="sm" variant="primary" disabled={busy} onClick={() => handleProxySwitch(true)}>
                {l("Turn on proxy", "立即开启代理")}
              </Button>
              {wiredAgents.some((agent) => agent.hasBackup) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    void (async () => {
                      for (const agent of wiredAgents) {
                        if (agent.hasBackup) await onRestoreAgent(agent.agentId);
                      }
                    })();
                  }}
                >
                  {l("Restore connected agents", "一键还原已接入 Agent")}
                </Button>
              ) : null}
            </span>
          </span>
        </Notice>
      ) : null}

      {/* Dedicated Local Proxy Gateway control bar */}
      <section className="gateway-proxy-bar" aria-label={l("Local proxy gateway", "本地代理网关")}>
        <div className="gateway-proxy-main">
          <div className="gateway-proxy-info">
            <span className={`gateway-status-dot${snapshot.status.running ? " is-live" : ""}`} aria-hidden="true" />
            <div className="gateway-proxy-copy">
              <div className="gateway-proxy-title-row">
                <h4>{l("Local proxy gateway", "本地代理网关")}</h4>
                <code className="gateway-proxy-addr">
                  {snapshot.status.host}:{snapshot.config.port}
                </code>
                {wiredAgents.length > 0 ? (
                  <Badge tone="success">
                    {l(`${wiredAgents.length} wired`, `已接入 ${wiredAgents.length} 个 Agent`)}
                  </Badge>
                ) : null}
              </div>
              <p className="gateway-card-hint">
                {l(
                  "Proxies external local agents and captures live wire logs. Model services below work directly for AgentRecall built-in AI without starting the proxy.",
                  "供本机外部 Agent 代理与实时日志使用；下方模型服务可供 AgentRecall 内置 AI 直连，无需开启。",
                )}
              </p>
            </div>
          </div>
          <div className="gateway-proxy-controls">
            <button
              type="button"
              className="gateway-proxy-expand"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((open) => !open)}
            >
              <Settings2 size={13} aria-hidden="true" />
              <span>{l("Port & token", "端口与密钥")}</span>
              <ChevronRight size={13} className={`motion-chevron${showAdvanced ? " is-open" : ""}`} aria-hidden="true" />
            </button>
            <div className="gateway-proxy-switch">
              <span>{snapshot.status.running ? l("Running", "运行中") : l("Off", "未开启")}</span>
              <Switch
                checked={snapshot.config.enabled}
                disabled={busy}
                label={l("Enable local proxy gateway", "开启本地代理网关")}
                onChange={handleProxySwitch}
              />
            </div>
          </div>
        </div>
        <Collapsible open={showAdvanced} animate>
          <div className="gateway-proxy-drawer is-open">
            <div className="gateway-proxy-drawer-inner">
            <div className="gateway-port-row">
              <label className="gateway-inline-field">
                <span>{l("Port", "监听端口")}</span>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  aria-invalid={!isPortValid}
                  value={portInput}
                  disabled={busy}
                  onChange={(event) => setPortInput(event.target.value)}
                />
              </label>
              <Button
                size="sm"
                disabled={busy || !isPortValid || validPort === snapshot.config.port}
                onClick={() => void onSetEnabled(snapshot.config.enabled, validPort)}
              >
                {l("Apply", "应用端口")}
              </Button>
              {!isPortValid ? (
                <span className="gateway-port-error" role="alert">
                  {l("Enter a port between 1024 and 65535.", "请输入 1024 到 65535 之间的端口。")}
                </span>
              ) : null}
              <div className="gateway-card-head-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={copiedId === "curl" ? <Check size={13} /> : <Copy size={13} />}
                  onClick={() => copyText("curl", curlSnippet)}
                >
                  {copiedId === "curl" ? l("Copied curl", "已复制 curl") : l("Copy curl", "复制 curl")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={copiedId === "token" ? <Check size={13} /> : <Copy size={13} />}
                  onClick={() => copyText("token", snapshot.status.localToken)}
                >
                  {copiedId === "token" ? l("Copied token", "已复制密钥") : l("Copy token", "复制本地密钥")}
                </Button>
              </div>
            </div>
          </div>
        </div>
        </Collapsible>
      </section>

      <section className="gateway-card">
        <div className="gateway-card-head">
          <h4>{l("Model services", "模型服务")} <span>{snapshot.config.providers.length}</span></h4>
          <Button
            size="sm"
            variant={hasProviders ? "secondary" : "primary"}
            icon={<Plus size={13} />}
            disabled={busy}
            onClick={openAddEditor}
          >
            {l("Add service", "添加服务")}
          </Button>
        </div>

        {/* Show inline local discovery only when no services exist yet; otherwise tucked into the Add modal. */}
        {!hasProviders && suggestedImports.length > 0 ? (
          <div className="gateway-discovery">
            <div className="gateway-discovery-head">
              {l("Import from local agents (includes keys)", "从本机导入（含密钥）")}
            </div>
            <div className="gateway-discovery-chips">
              {suggestedImports.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="gateway-import-chip"
                  disabled={busy}
                  onClick={() => void handleQuickImport(item)}
                >
                  <Download size={12} aria-hidden="true" />
                  <strong>{item.name}</strong>
                  <span>{item.choices[0]?.config.model} · {item.sources.map((src) => AGENT_MODEL_IMPORT_SOURCE_LABELS[src]).join("/")}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {hasProviders ? (
          <div className="gateway-provider-list">
            {snapshot.config.providers.map((provider) => {
              const isPrimary = snapshot.config.primary?.providerId === provider.id;
              const testResult = testResults[provider.id];
              return (
                <div
                  key={provider.id}
                  className={`gateway-provider-row${provider.enabled ? "" : " is-disabled"}`}
                  data-provider={provider.id}
                >
                  <div className="gateway-provider-meta">
                    <div className="gateway-agent-title-row">
                      <strong>{provider.name}</strong>
                      <span className="gateway-agent-subtle">{protocolShort(provider.protocol)}</span>
                      {!provider.enabled ? <Badge tone="neutral">{l("Disabled", "已停用")}</Badge> : null}
                      {provider.enabled && isPrimary ? <Badge tone="accent">{l("Default", "默认")}</Badge> : null}
                      {!provider.hasApiKey ? <Badge tone="warning">{l("No key", "缺密钥")}</Badge> : null}
                    </div>
                    <span className="gateway-agent-summary" title={`${provider.models.join(", ")} · ${provider.baseUrl}`}>
                      {provider.models.join(", ")} · {provider.baseUrl}
                    </span>
                    {testResult ? (
                      <span className={`gateway-test-result ${testResult.ok ? "is-ok" : "is-fail"}`}>
                        {testResult.message}
                      </span>
                    ) : null}
                  </div>
                  <div className="gateway-agent-controls">
                    {!isPrimary && provider.enabled ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void onSetRouting(
                          { providerId: provider.id, model: provider.defaultModel },
                          snapshot.config.fallbacks.filter((f) => encodeRoute(f) !== encodeRoute({ providerId: provider.id, model: provider.defaultModel })),
                        )}
                      >
                        {l("Set default", "设为默认")}
                      </Button>
                    ) : null}
                    {onTestProvider ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Zap size={13} />}
                        disabled={busy || testingId === provider.id}
                        onClick={() => void handleTestProvider(provider.id)}
                      >
                        {testingId === provider.id ? l("Testing…", "测试中…") : l("Test", "测试")}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Pencil size={13} />}
                      disabled={busy}
                      onClick={() => openEditEditor(provider)}
                    >
                      {l("Edit", "编辑")}
                    </Button>
                    {confirmRemoveId === provider.id ? (
                      <span className="gateway-remove-confirm" role="group" aria-label={l(`Confirm removing ${provider.name}`, `确认删除 ${provider.name}`)}>
                        <span>{l("Remove?", "确认删除？")}</span>
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={busy}
                          onClick={() => {
                            setConfirmRemoveId(null);
                            if (editingId === provider.id) resetEditor();
                            void onRemoveProvider(provider.id);
                          }}
                        >
                          {l("Confirm", "删除")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => setConfirmRemoveId(null)}
                        >
                          {l("Cancel", "取消")}
                        </Button>
                      </span>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Trash2 size={13} />}
                        disabled={busy}
                        onClick={() => setConfirmRemoveId(provider.id)}
                      >
                        {l("Remove", "删除")}
                      </Button>
                    )}
                    <div className="gateway-provider-toggle" title={provider.enabled ? l("Disable service", "停用服务") : l("Enable service", "启用服务")}>
                      <Switch
                        checked={provider.enabled}
                        disabled={busy}
                        label={l(`Enable ${provider.name}`, `启用 ${provider.name}`)}
                        onChange={(checked) => void handleToggleProviderEnabled(provider, checked)}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : !suggestedImports.length ? (
          <p className="gateway-empty-text">
            {l(
              "Add a model service to choose a default model, use built-in AI, and connect local agents.",
              "添加模型服务后，即可选择默认模型、启用内置 AI 并接入本机 Agent。",
            )}
          </p>
        ) : null}
      </section>

      <section className="gateway-card">
        <div className="gateway-card-head">
          <h4>{l("Model routing", "模型路由")}</h4>
          <p className="gateway-card-hint">{l("Built-in AI calls model services directly, even with the proxy off.", "内置 AI 直连模型服务，无需开启代理。")}</p>
        </div>

        {routeOptions.length > 0 ? (
          <div className="gateway-route-rows">
            <div className="gateway-route-row">
              <div className="gateway-route-label">
                <strong>{l("Default model", "默认模型")}</strong>
                <span className="gateway-agent-summary">
                  {l("Primary route for agents following default", "跟随默认设置的请求将优先使用此模型")}
                </span>
              </div>
              <div className="gateway-route-control">
                <select
                  aria-label={l("Default model", "默认模型")}
                  className="gateway-route-select"
                  value={primaryValue}
                  disabled={busy}
                  onChange={(event) => {
                    const nextPrimary = decodeRoute(event.target.value);
                    const nextFallbacks = snapshot.config.fallbacks.filter((f) => encodeRoute(f) !== event.target.value);
                    void onSetRouting(nextPrimary, nextFallbacks);
                  }}
                >
                  <option value="">{l("Select…", "请选择…")}</option>
                  {routeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="gateway-route-row gateway-fallback-row">
              <div className="gateway-route-label">
                <strong title={l("On HTTP 429 or 5xx", "遇到限流或服务端错误时按顺序切换")}>
                  {l("Fallback chain", "备用模型")}
                </strong>
                <span className="gateway-agent-summary">
                  {routeOptions.length === 1
                    ? l("Add another model or service to configure automatic fallback", "添加更多模型或服务后可配置自动切备")
                    : l(
                        `Tried in order on HTTP 429 or 5xx (up to ${MAX_FALLBACKS})`,
                        `遇到限流或服务端错误时按顺序切换（最多 ${MAX_FALLBACKS} 级）`,
                      )}
                </span>
              </div>
              <div className="gateway-fallback-chain">
                {routeOptions.length === 1 ? (
                  <select className="gateway-route-select" disabled value="">
                    <option value="">{l("Unavailable (1 model)", "暂不可用（仅 1 个模型）")}</option>
                  </select>
                ) : (
                  <>
                    {fallbacks.map((target, index) => {
                      const currentVal = encodeRoute(target);
                      const availableForSlot = routeOptions.filter(
                        (opt) => opt.value !== primaryValue && (opt.value === currentVal || !fallbackKeys.has(opt.value)),
                      );
                      return (
                        <div key={`${currentVal}-${index}`} className="gateway-fallback-item">
                          <span className="gateway-fallback-index">#{index + 1}</span>
                          <select
                            aria-label={l(`Fallback model ${index + 1}`, `备用模型 ${index + 1}`)}
                            className="gateway-route-select"
                            value={currentVal}
                            disabled={busy}
                            onChange={(event) => {
                              const nextTarget = decodeRoute(event.target.value);
                              if (!nextTarget) return;
                              const nextList = fallbacks.map((item, i) => (i === index ? nextTarget : item));
                              void onSetRouting(snapshot.config.primary, nextList);
                            }}
                          >
                            {availableForSlot.map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="gateway-fallback-remove"
                            aria-label={l(`Remove fallback ${index + 1}`, `移除备用模型 ${index + 1}`)}
                            disabled={busy}
                            onClick={() => {
                              const nextList = fallbacks.filter((_, i) => i !== index);
                              void onSetRouting(snapshot.config.primary, nextList);
                            }}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      );
                    })}
                    {fallbacks.length < MAX_FALLBACKS && remainingFallbackOptions.length > 0 ? (
                      <div className="gateway-fallback-add-row">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Plus size={13} />}
                          disabled={busy}
                          onClick={() => {
                            const nextTarget = decodeRoute(remainingFallbackOptions[0]!.value);
                            if (!nextTarget) return;
                            void onSetRouting(snapshot.config.primary, [...fallbacks, nextTarget]);
                          }}
                        >
                          {fallbacks.length === 0 ? l("Add fallback", "添加备用模型") : l("Add next fallback", "添加下一级备用")}
                        </Button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          </div>
        ) : null}

        <div className="gateway-agent-list">
          <div className="gateway-agent-row" data-agent="agentrecall">
            <div className="gateway-agent-info">
              <span className="gateway-builtin-icon" aria-hidden="true">
                <Sparkles size={13} />
              </span>
              <div className="gateway-agent-copy">
                <div className="gateway-agent-title-row">
                  <strong>{l("AgentRecall Built-in AI", "AgentRecall 内置功能")}</strong>
                </div>
                <span className="gateway-agent-summary">
                  {l(
                    "Memory cards, AI search, migration compression & Skill discovery",
                    "Memory 经验卡、AI 找会话、迁移压缩、Skill 探索",
                  )}
                </span>
              </div>
            </div>
            <div className="gateway-agent-controls">
              {routeOptions.length > 0 && onSetAgentRecallModel ? (
                <select
                  aria-label={l("AgentRecall Built-in AI model", "AgentRecall 内置功能使用的模型")}
                  className="gateway-route-select"
                  disabled={busy}
                  value={encodeRoute(snapshot.config.agentRecallModel ?? null)}
                  onChange={(event) => void onSetAgentRecallModel(decodeRoute(event.target.value))}
                >
                  <option value="">{l("Follow default", "跟随默认")}</option>
                  {routeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              ) : (
                <span className="gateway-agent-subtle">
                  {hasEnabledProviders
                    ? (primaryLabel || l("Using default", "使用默认"))
                    : l("Add a model service above first", "请先在上方「模型服务」中添加服务")}
                </span>
              )}
            </div>
          </div>
        </div>
      </section>

      <section className="gateway-card">
        <div className="gateway-card-head">
          <h4>{l("Local agents", "本机 Agent")}</h4>
          <p className="gateway-card-hint">{l("Connecting backs up the original configuration for restore.", "接入时自动备份原配置，可随时还原。")}</p>
        </div>

        <div className="gateway-agent-list">
          {primaryAgents.map((agent) => renderAgentRow(agent))}
        </div>

        {undetectedAgents.length > 0 ? (
          <details className="gateway-undetected-details">
            <summary>
              <ChevronRight size={14} className="gateway-summary-chevron" aria-hidden="true" />
              <span>
                {l(
                  `Not detected on this machine (${undetectedAgents.length})`,
                  `未检测到的本机 Agent（${undetectedAgents.length}）`,
                )}
              </span>
            </summary>
            <div className="gateway-agent-list gateway-undetected-list">
              {undetectedAgents.map((agent) => renderAgentRow(agent))}
            </div>
          </details>
        ) : null}
      </section>

      {/* Centered Add / Edit Model Service Modal */}
      {modalPresence.mounted ? (
        <div
          className="gateway-modal-backdrop"
          data-state={modalPresence.state}
          onClick={(event) => {
            if (event.target === event.currentTarget && !busy) resetEditor();
          }}
        >
          <div
            ref={modalRef}
            className="gateway-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={modalTitleId}
          >
            <header className="gateway-modal-head">
              <h3 id={modalTitleId}>
                {editorOpen ? currentModalTitle : lastModalTitleRef.current}
              </h3>
              <button
                type="button"
                className="gateway-notice-close"
                aria-label={l("Close dialog", "关闭弹窗")}
                disabled={busy}
                onClick={resetEditor}
              >
                <X size={16} />
              </button>
            </header>

            <div className="gateway-modal-body">
              {localError ? <Notice kind="error">{localError}</Notice> : null}

              {!editingId && suggestedImports.length > 0 ? (
                <div className="gateway-discovery">
                  <div className="gateway-discovery-head">
                    {l("Quick import from local agents (includes keys)", "从本机快速导入（含密钥）")}
                  </div>
                  <div className="gateway-discovery-chips">
                    {suggestedImports.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="gateway-import-chip"
                        disabled={busy}
                        onClick={() => void handleQuickImport(item)}
                      >
                        <Download size={12} aria-hidden="true" />
                        <strong>{item.name}</strong>
                        <span>{item.choices[0]?.config.model} · {item.sources.map((src) => AGENT_MODEL_IMPORT_SOURCE_LABELS[src]).join("/")}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {!editingId ? (
                <div className="gateway-preset-row">
                  {GATEWAY_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      className="gateway-preset-chip"
                      disabled={busy}
                      onClick={() => {
                        setDraftName(preset.name);
                        setDraftProtocol(preset.protocol);
                        setDraftBaseUrl(preset.baseUrl);
                        setDraftModel(preset.defaultModel);
                        setDraftExtraModels("");
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="gateway-form-grid">
                <label className="gateway-stack-field">
                  <span>{l("Name", "名称")}</span>
                  <input
                    value={draftName}
                    disabled={busy}
                    placeholder={l("e.g. DeepSeek", "例如：DeepSeek")}
                    onChange={(event) => setDraftName(event.target.value)}
                  />
                </label>
                <label className="gateway-stack-field">
                  <span>{l("Protocol", "接口协议")}</span>
                  <select
                    value={draftProtocol}
                    disabled={busy}
                    onChange={(event) => {
                      const protocol = event.target.value as GatewayProviderProtocol;
                      setDraftProtocol(protocol);
                      // Vendors such as DeepSeek serve each protocol at its own address.
                      setDraftBaseUrl((current) => vendorBaseUrl(current, protocol) ?? current);
                    }}
                  >
                    <option value="openai_chat">OpenAI Chat Completions</option>
                    <option value="openai_responses">OpenAI Responses</option>
                    <option value="anthropic">Anthropic Messages</option>
                  </select>
                </label>
                <label className="gateway-stack-field gateway-span-full">
                  <span>{l("Base URL", "接口地址")}</span>
                  <input
                    value={draftBaseUrl}
                    disabled={busy}
                    placeholder="https://api.deepseek.com/v1"
                    onChange={(event) => setDraftBaseUrl(event.target.value)}
                  />
                  {endpointPreview ? (
                    <small className="gateway-endpoint-preview">
                      {l("Resolved endpoint: ", "实际请求地址：")}
                      <code>{endpointPreview}</code>
                    </small>
                  ) : null}
                </label>

                {protocolMismatch ? (
                  <div className="gateway-span-full">
                    <Notice kind="warning">
                      <span className="gateway-notice-row">
                        <span>
                          {l(
                            `${protocolMismatch.host} typically uses ${protocolMismatch.expectedLabel}, not ${protocolShort(draftProtocol)}.`,
                            `${protocolMismatch.host} 通常使用 ${protocolMismatch.expectedLabel} 协议，当前选择的是 ${protocolShort(draftProtocol)}。`,
                          )}
                        </span>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setDraftProtocol(protocolMismatch.expected);
                            setDraftBaseUrl((current) => vendorBaseUrl(current, protocolMismatch.expected) ?? current);
                          }}
                        >
                          {l(`Switch to ${protocolMismatch.expectedLabel}`, `切换为 ${protocolMismatch.expectedLabel}`)}
                        </Button>
                      </span>
                    </Notice>
                  </div>
                ) : null}

                <label className="gateway-stack-field">
                  <span>{l("Model", "默认模型")}</span>
                  <input
                    value={draftModel}
                    disabled={busy}
                    placeholder="deepseek-chat"
                    onChange={(event) => setDraftModel(event.target.value)}
                  />
                </label>
                <label className="gateway-stack-field">
                  <span>{l("More models (optional)", "其他可选模型（逗号分隔，可留空）")}</span>
                  <input
                    value={draftExtraModels}
                    disabled={busy}
                    placeholder="deepseek-reasoner"
                    onChange={(event) => setDraftExtraModels(event.target.value)}
                  />
                </label>
                <label className="gateway-stack-field gateway-span-full">
                  <span>{l("API Key", "API Key")}</span>
                  <input
                    type="password"
                    value={draftApiKey}
                    disabled={busy}
                    placeholder={editingId ? l("Leave blank to keep saved key", "留空保留现有密钥") : "sk-..."}
                    onChange={(event) => setDraftApiKey(event.target.value)}
                  />
                </label>
              </div>
            </div>

            <footer className="gateway-modal-foot">
              <Button size="sm" variant="ghost" disabled={busy} onClick={resetEditor}>
                {l("Cancel", "取消")}
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void handleSaveDraft()}>
                {editingId ? l("Save changes", "保存修改") : l("Save service", "保存服务")}
              </Button>
            </footer>
          </div>
        </div>
      ) : null}
    </div>
  );
}
