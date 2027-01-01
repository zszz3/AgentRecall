// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import { GatewayPanel } from "./gateway-panel";
import { ProviderPage } from "./provider-page";

function makeSnapshot(): GatewaySnapshot {
  return {
    config: {
      enabled: true,
      port: 4325,
      primary: { providerId: "gwp-1", model: "deepseek-chat" },
      fallbacks: [],
      agentModels: {},
      providers: [{
        id: "gwp-1",
        name: "DeepSeek",
        protocol: "openai_chat",
        baseUrl: "https://api.deepseek.com/v1",
        defaultModel: "deepseek-chat",
        models: ["deepseek-chat"],
        enabled: true,
        hasApiKey: true,
      }],
    },
    status: {
      running: true,
      host: "127.0.0.1",
      port: 4325,
      baseUrl: "http://127.0.0.1:4325",
      localToken: "ar-gw-synthetic",
      error: null,
      startedAt: 1000,
      totalRequests: 2,
      activeRequests: 0,
    },
    agents: [{
      agentId: "deepseek-harness",
      label: "DeepSeek Harness",
      detected: true,
      wired: false,
      hasBackup: false,
      configPath: "/tmp/.dsh/profiles/desktop/cordis.patch.yml",
      currentSummary: "默认 DeepSeek 配置",
      routeOverride: null,
      snippet: "",
    }, {
      agentId: "codex",
      label: "Codex",
      detected: false,
      wired: false,
      hasBackup: false,
      configPath: "/tmp/.codex/config.toml",
      currentSummary: "未检测到配置目录",
      routeOverride: null,
      snippet: "export OPENAI_BASE_URL=http://127.0.0.1:4325/agent/codex/v1",
    }, {
      agentId: "antigravity",
      label: "Antigravity",
      detected: true,
      wired: false,
      wireable: false,
      hasBackup: false,
      configPath: "/tmp/.gemini/antigravity",
      currentSummary: "官方账号 / 默认配置",
      routeOverride: null,
      snippet: "",
    }],
    requests: [],
  };
}

describe("GatewayPanel", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("shows proxy bar, services, routing, folded undetected agents, and confirms before wiring", async () => {
    const onWireAgent = vi.fn(async () => undefined);
    const onSetAgentRecallModel = vi.fn(async () => undefined);
    const onTestProvider = vi.fn(async () => ({
      ok: true,
      statusCode: 200,
      latencyMs: 85,
      message: "连接成功（HTTP 200，85ms）",
    }));

    await act(async () => {
      root.render(
        <GatewayPanel
          view="gateway-overview"
          snapshot={makeSnapshot()}
          imports={null}
          language="zh"
          busy={false}
          feedback={null}
          onSetEnabled={vi.fn(async () => undefined)}
          onSaveProvider={vi.fn(async () => undefined)}
          onRemoveProvider={vi.fn(async () => undefined)}
          onTestProvider={onTestProvider}
          onSetRouting={vi.fn(async () => undefined)}
          onSetAgentModel={vi.fn(async () => undefined)}
          onSetAgentRecallModel={onSetAgentRecallModel}
          onWireAgent={onWireAgent}
          onRestoreAgent={vi.fn(async () => undefined)}
          onClearRequests={vi.fn(async () => undefined)}
        />,
      );
    });

    expect(host.querySelector(".gateway-proxy-bar")).not.toBeNull();
    expect(host.textContent).toContain("模型服务");
    expect(host.textContent).toContain("模型路由");
    expect(host.textContent).toContain("本机 Agent");
    expect(host.textContent).toContain("AgentRecall 内置功能");
    expect(host.textContent).toContain("DeepSeek Harness");

    // Undetected agent is folded under <details>.
    const details = host.querySelector("details.gateway-undetected-details");
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain("未检测到的本机 Agent（1）");
    expect(details?.textContent).toContain("Codex");

    // Antigravity remains visible as a non-wireable row at the bottom.
    const antigravityRow = host.querySelector('[data-agent="antigravity"]');
    expect(antigravityRow).toBeTruthy();
    expect(antigravityRow?.classList.contains("gateway-agent-row")).toBe(true);
    expect(antigravityRow?.textContent).toContain("Antigravity");
    expect(antigravityRow?.textContent).toContain("内置官方模型直连");
    expect(antigravityRow?.textContent).toContain("配置 MCP →");

    // Copy label matches empty snippet (config path).
    const dshRow = host.querySelector('[data-agent="deepseek-harness"]');
    expect(dshRow?.textContent).toContain("路径");

    const builtInSelect = host.querySelector('[data-agent="agentrecall"] select') as HTMLSelectElement | null;
    expect(builtInSelect).toBeTruthy();
    await act(async () => {
      builtInSelect!.value = "gwp-1::deepseek-chat";
      builtInSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSetAgentRecallModel).toHaveBeenCalledWith({ providerId: "gwp-1", model: "deepseek-chat" });

    const testBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("测试"));
    expect(testBtn).toBeTruthy();
    await act(async () => testBtn!.click());
    expect(onTestProvider).toHaveBeenCalledWith("gwp-1");
    expect(host.textContent).toContain("连接成功（HTTP 200，85ms）");

    // Connect requires inline confirmation showing target config path before calling onWireAgent.
    const wireBtn = [...dshRow!.querySelectorAll("button")].find((btn) => btn.textContent?.includes("一键接入"));
    expect(wireBtn).toBeTruthy();
    await act(async () => wireBtn!.click());
    expect(onWireAgent).not.toHaveBeenCalled();
    expect(host.textContent).toContain("/tmp/.dsh/profiles/desktop/cordis.patch.yml");

    const confirmBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("确认接入"));
    expect(confirmBtn).toBeTruthy();
    await act(async () => confirmBtn!.click());
    expect(onWireAgent).toHaveBeenCalledWith("deepseek-harness");
  });

  it("opens a centered modal for adding a service with endpoint preview and protocol mismatch warning", async () => {
    const onSaveProvider = vi.fn(async () => true);
    await act(async () => {
      root.render(
        <GatewayPanel
          view="gateway-overview"
          snapshot={makeSnapshot()}
          imports={null}
          language="zh"
          busy={false}
          feedback={null}
          onSetEnabled={vi.fn(async () => undefined)}
          onSaveProvider={onSaveProvider}
          onRemoveProvider={vi.fn(async () => undefined)}
          onSetRouting={vi.fn(async () => undefined)}
          onSetAgentModel={vi.fn(async () => undefined)}
          onWireAgent={vi.fn(async () => undefined)}
          onRestoreAgent={vi.fn(async () => undefined)}
          onClearRequests={vi.fn(async () => undefined)}
        />,
      );
    });

    const addBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("添加服务"));
    expect(addBtn).toBeTruthy();
    await act(async () => addBtn!.click());

    const modal = host.querySelector('[role="dialog"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain("添加模型服务");

    const baseUrlInput = [...modal!.querySelectorAll("input")][1] as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(baseUrlInput, "https://api.anthropic.com");
      baseUrlInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(modal?.textContent).toContain("api.anthropic.com 通常使用 Anthropic Messages 协议");
    expect(modal?.textContent).toContain("https://api.anthropic.com/v1/chat/completions");

    const fixBtn = [...modal!.querySelectorAll("button")].find((btn) => btn.textContent?.includes("切换为 Anthropic Messages"));
    expect(fixBtn).toBeTruthy();
    await act(async () => fixBtn!.click());
    expect(modal?.textContent).toContain("https://api.anthropic.com/v1/messages");
  });

  it("preserves and edits multi-level fallbacks without wiping subsequent slots", async () => {
    const onSetRouting = vi.fn(async () => undefined);
    const snap = makeSnapshot();
    snap.config.providers[0]!.models = ["deepseek-chat", "deepseek-reasoner", "deepseek-v3"];
    snap.config.fallbacks = [
      { providerId: "gwp-1", model: "deepseek-reasoner" },
      { providerId: "gwp-1", model: "deepseek-v3" },
    ];

    await act(async () => {
      root.render(
        <GatewayPanel
          view="gateway-overview"
          snapshot={snap}
          imports={null}
          language="zh"
          busy={false}
          feedback={null}
          onSetEnabled={vi.fn(async () => undefined)}
          onSaveProvider={vi.fn(async () => undefined)}
          onRemoveProvider={vi.fn(async () => undefined)}
          onSetRouting={onSetRouting}
          onSetAgentModel={vi.fn(async () => undefined)}
          onWireAgent={vi.fn(async () => undefined)}
          onRestoreAgent={vi.fn(async () => undefined)}
          onClearRequests={vi.fn(async () => undefined)}
        />,
      );
    });

    expect(host.querySelectorAll(".gateway-fallback-item")).toHaveLength(2);
    const removeFirst = host.querySelector('button[aria-label="移除备用模型 1"]') as HTMLButtonElement;
    await act(async () => removeFirst.click());
    expect(onSetRouting).toHaveBeenCalledWith(
      snap.config.primary,
      [{ providerId: "gwp-1", model: "deepseek-v3" }],
    );
  });

  it("prevents starting an empty proxy when no enabled providers exist and supports provider toggle", async () => {
    const onSetEnabled = vi.fn(async () => undefined);
    const onSaveProvider = vi.fn(async () => true);
    const snap = makeSnapshot();
    snap.config.enabled = false;
    snap.status.running = false;
    snap.config.providers[0]!.enabled = false;
    snap.config.primary = null;

    await act(async () => {
      root.render(
        <GatewayPanel
          view="gateway-overview"
          snapshot={snap}
          imports={null}
          language="zh"
          busy={false}
          feedback={null}
          onSetEnabled={onSetEnabled}
          onSaveProvider={onSaveProvider}
          onRemoveProvider={vi.fn(async () => undefined)}
          onSetRouting={vi.fn(async () => undefined)}
          onSetAgentModel={vi.fn(async () => undefined)}
          onWireAgent={vi.fn(async () => undefined)}
          onRestoreAgent={vi.fn(async () => undefined)}
          onClearRequests={vi.fn(async () => undefined)}
        />,
      );
    });

    expect(host.textContent).toContain("已停用");
    const proxySwitch = host.querySelector('.gateway-proxy-bar [role="switch"]') as HTMLButtonElement;
    await act(async () => proxySwitch.click());
    expect(onSetEnabled).not.toHaveBeenCalled();
    expect(host.textContent).toContain("请先添加并启用至少 1 个模型服务");

    const providerSwitch = host.querySelector('.gateway-provider-row [role="switch"]') as HTMLButtonElement;
    await act(async () => providerSwitch.click());
    expect(onSaveProvider).toHaveBeenCalledWith(expect.objectContaining({ id: "gwp-1", enabled: true }));
  });

  it("filters request log by agent and error/fallback status and shows memory retention note", async () => {
    const snap = makeSnapshot();
    snap.requests = [
      {
        id: "r1",
        timestamp: 1000,
        agentId: "codex",
        sessionId: null,
        incomingFormat: "openai_chat",
        requestedModel: "gpt-5",
        upstreamProviderName: "DeepSeek",
        upstreamModel: "deepseek-chat",
        statusCode: 200,
        durationMs: 220,
        ttftMs: 90,
        inputTokens: 100,
        outputTokens: 40,
        cachedInputTokens: 0,
        fallbackUsed: false,
        stopReason: "stop",
        error: null,
      },
      {
        id: "r2",
        timestamp: 2000,
        agentId: "deepseek-harness",
        sessionId: null,
        incomingFormat: "openai_chat",
        requestedModel: "deepseek-chat",
        upstreamProviderName: "DeepSeek",
        upstreamModel: "deepseek-chat",
        statusCode: 502,
        durationMs: 140,
        ttftMs: null,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        fallbackUsed: true,
        stopReason: null,
        error: "upstream timeout",
      },
    ];

    await act(async () => {
      root.render(
        <GatewayPanel
          view="gateway-requests"
          snapshot={snap}
          imports={null}
          language="zh"
          busy={false}
          feedback={null}
          onSetEnabled={vi.fn(async () => undefined)}
          onSaveProvider={vi.fn(async () => undefined)}
          onRemoveProvider={vi.fn(async () => undefined)}
          onSetRouting={vi.fn(async () => undefined)}
          onSetAgentModel={vi.fn(async () => undefined)}
          onWireAgent={vi.fn(async () => undefined)}
          onRestoreAgent={vi.fn(async () => undefined)}
          onClearRequests={vi.fn(async () => undefined)}
        />,
      );
    });

    expect(host.textContent).toContain("仅保留最近 100 条内存记录，重启清空");
    expect(host.querySelectorAll(".gateway-request-row")).toHaveLength(2);

    const errCheckbox = host.querySelector('.gateway-log-filter-check input[type="checkbox"]') as HTMLInputElement;
    await act(async () => errCheckbox.click());
    expect(host.querySelectorAll(".gateway-request-row")).toHaveLength(1);
    expect(host.textContent).toContain("upstream timeout");
  });

  it("supports one-click import from detected local agents when no services exist", async () => {
    const onSaveProvider = vi.fn(async () => undefined);
    const emptySnapshot = makeSnapshot();
    emptySnapshot.config.providers = [];
    emptySnapshot.config.primary = null;

    await act(async () => {
      root.render(
        <GatewayPanel
          view="gateway-overview"
          snapshot={emptySnapshot}
          imports={{
            imports: [{
              id: "imp-1",
              name: "DeepSeek",
              host: "api.deepseek.com",
              sources: ["dsh"],
              choices: [{
                label: "deepseek-chat",
                config: { provider: "deepseek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
              }],
            }],
            problems: [],
          }}
          language="zh"
          busy={false}
          feedback={null}
          onSetEnabled={vi.fn(async () => undefined)}
          onSaveProvider={onSaveProvider}
          onRemoveProvider={vi.fn(async () => undefined)}
          onSetRouting={vi.fn(async () => undefined)}
          onSetAgentModel={vi.fn(async () => undefined)}
          onWireAgent={vi.fn(async () => undefined)}
          onRestoreAgent={vi.fn(async () => undefined)}
          onClearRequests={vi.fn(async () => undefined)}
        />,
      );
    });

    const importChip = [...host.querySelectorAll("button.gateway-import-chip")][0] as HTMLButtonElement | undefined;
    expect(importChip).toBeTruthy();
    await act(async () => importChip!.click());
    expect(onSaveProvider).toHaveBeenCalledWith(expect.objectContaining({
      name: "DeepSeek",
      protocol: "openai_chat",
      defaultModel: "deepseek-chat",
      importId: "imp-1",
    }));
  });

  it("keeps ProviderPage header read-only and puts proxy switch in the body bar with accurate port-save feedback", async () => {
    const stopped = makeSnapshot();
    stopped.config.enabled = false;
    stopped.status.running = false;

    const running = makeSnapshot();

    const setGatewayEnabled = vi.fn(async (_enabled: boolean, port?: number) => ({
      ...stopped,
      config: { ...stopped.config, port: port ?? 4325 },
    }));

    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: {
        getGatewaySnapshot: vi.fn(async () => stopped),
        listAgentModelImports: vi.fn(async () => ({ imports: [], problems: [] })),
        onGatewaySnapshot: vi.fn(() => () => undefined),
        setGatewayEnabled,
      },
    });

    await act(async () => {
      root.render(<ProviderPage language="zh" />);
    });
    expect(host.querySelector(".catalog-head .gateway-endpoint-pill")).toBeNull();
    expect(host.querySelector('.catalog-head [role="switch"]')).toBeNull();
    expect(host.querySelector(".catalog-head .gateway-status-pill")?.textContent).toContain("本地代理未启动");
    expect(host.querySelector('.gateway-proxy-bar [role="switch"]')).not.toBeNull();

    // Changing port while stopped gives accurate port-saved feedback instead of "stopped".
    const expandBtn = host.querySelector("button.gateway-proxy-expand") as HTMLButtonElement;
    await act(async () => expandBtn.click());
    const portInput = host.querySelector('.gateway-inline-field input[type="number"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(portInput, "4400");
      portInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const applyBtn = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("应用端口")) as HTMLButtonElement;
    await act(async () => applyBtn.click());
    expect(host.textContent).toContain("监听端口已保存为 4400（下次启动生效）");
    expect(host.textContent).not.toContain("本地代理网关已停止。");

    Object.defineProperty(window, "sessionSearch", {
      configurable: true,
      value: {
        getGatewaySnapshot: vi.fn(async () => running),
        listAgentModelImports: vi.fn(async () => ({ imports: [], problems: [] })),
        onGatewaySnapshot: vi.fn(() => () => undefined),
      },
    });

    await act(async () => {
      root.render(<ProviderPage key="running" language="zh" />);
    });
    expect(host.querySelector(".catalog-head .gateway-endpoint-pill code")?.textContent).toBe("127.0.0.1:4325");
    expect(host.querySelector('.catalog-head [role="switch"]')).toBeNull();
  });

  it("moves a known vendor to the address of the chosen protocol and leaves other addresses alone", async () => {
    const onSaveProvider = vi.fn(async () => undefined);
    const noop = vi.fn(async () => undefined);
    await act(async () => root.render(
      <GatewayPanel
        view="gateway-overview" snapshot={makeSnapshot()} imports={null} language="zh" busy={false} feedback={null}
        onSetEnabled={noop} onSaveProvider={onSaveProvider} onRemoveProvider={noop} onSetRouting={noop} onSetAgentModel={noop}
        onWireAgent={noop} onRestoreAgent={noop} onClearRequests={noop}
      />,
    ));
    const click = (label: string) => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === label)!.click());
    const protocol = () => host.querySelector(".gateway-stack-field select") as HTMLSelectElement;
    const address = () => host.querySelectorAll<HTMLInputElement>(".gateway-stack-field input")[1]!;
    const change = (element: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
      element.dispatchEvent(new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });

    await click("编辑");
    await change(protocol(), "anthropic");
    expect(address().value).toBe("https://api.deepseek.com/anthropic");
    await click("保存修改");
    expect(onSaveProvider).toHaveBeenCalledWith(expect.objectContaining({ protocol: "anthropic", baseUrl: "https://api.deepseek.com/anthropic" }));

    await click("编辑");
    await change(address(), "https://relay.test/v1");
    await change(protocol(), "anthropic");
    expect(address().value).toBe("https://relay.test/v1");
  });
});
