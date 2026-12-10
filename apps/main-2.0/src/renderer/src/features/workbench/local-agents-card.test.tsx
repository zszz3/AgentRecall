// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayAgentWiringStatus, GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import { LocalAgentsCard } from "./local-agents-card";

function agent(overrides: Partial<GatewayAgentWiringStatus> & Pick<GatewayAgentWiringStatus, "agentId" | "label">): GatewayAgentWiringStatus {
  return {
    detected: true,
    wired: false,
    hasBackup: false,
    configPath: "/fixtures/config",
    currentSummary: "",
    routeOverride: null,
    snippet: "",
    ...overrides,
  };
}

function snapshot(overrides: { running?: boolean; agents?: GatewayAgentWiringStatus[]; withProvider?: boolean } = {}): GatewaySnapshot {
  return {
    status: { running: overrides.running ?? true, host: "127.0.0.1", port: 4325, baseUrl: "http://127.0.0.1:4325/v1", localToken: "t", error: null, startedAt: 1, totalRequests: 0, activeRequests: 0 },
    config: {
      enabled: true,
      port: 4325,
      primary: { providerId: "gw-1", model: "glm-5" },
      fallbacks: [],
      agentModels: {},
      providers: overrides.withProvider === false ? [] : [
        { id: "gw-1", name: "Zhipu", protocol: "anthropic", baseUrl: "https://open.bigmodel.cn/api/anthropic", defaultModel: "glm-5", models: ["glm-5", "glm-4.7"], enabled: true, hasApiKey: true },
        { id: "gw-off", name: "Disabled", protocol: "openai_chat", baseUrl: "https://example.test/v1", defaultModel: "x", models: [], enabled: false, hasApiKey: true },
      ],
    },
    agents: overrides.agents ?? [
      agent({ agentId: "claude-code", label: "Claude Code", wired: true, routeOverride: { providerId: "gw-1", model: "glm-4.7" } }),
      agent({ agentId: "codex", label: "Codex", currentSummary: "model = gpt-5.5" }),
      agent({ agentId: "pi", label: "Pi", detected: false }),
    ],
    requests: [],
  };
}

describe("LocalAgentsCard", () => {
  let container: HTMLDivElement;
  let root: Root;
  const api = {
    setGatewayEnabled: vi.fn(),
    setGatewayAgentModel: vi.fn(),
    wireGatewayAgent: vi.fn(),
    restoreGatewayAgent: vi.fn(),
  };

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    Object.values(api).forEach((mock) => mock.mockReset());
    Reflect.set(window, "sessionSearch", api);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, "sessionSearch");
  });

  const render = (props: Partial<Parameters<typeof LocalAgentsCard>[0]>) =>
    act(async () => root.render(createElement(LocalAgentsCard, { gatewaySnapshot: null, loadError: null, language: "en", ...props })));
  const switchFor = (label: string): HTMLButtonElement => container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label*="${label}"]`)!;

  it("shows loading, load-failure and no-agent states", async () => {
    await render({});
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading local agents…");

    await render({ loadError: "gateway unavailable" });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Local agents could not be read: gateway unavailable");

    await render({ gatewaySnapshot: snapshot({ agents: [agent({ agentId: "pi", label: "Pi", detected: false })] }) });
    expect(container.textContent).toContain("No supported coding agent was detected on this computer.");
  });

  it("lists detected agents with their wiring state and routes only from enabled providers", async () => {
    await render({ gatewaySnapshot: snapshot() });
    expect([...container.querySelectorAll(".workbench-agent-copy strong")].map((node) => node.textContent)).toEqual(["Claude Code", "Codex"]);
    expect(switchFor("Claude Code").getAttribute("aria-checked")).toBe("true");
    expect(switchFor("Codex").getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("model = gpt-5.5");

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Model route for Claude Code"]')!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Default (Zhipu / glm-5)", "Zhipu / glm-5", "Zhipu / glm-4.7"]);
    expect(select.value).toBe("gw-1::glm-4.7");

    api.setGatewayAgentModel.mockResolvedValue(snapshot());
    select.value = "";
    await act(async () => { select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(api.setGatewayAgentModel).toHaveBeenCalledWith("claude-code", null);
  });

  it("wires and restores agents, reports the result and keeps failures visible", async () => {
    await render({ gatewaySnapshot: snapshot() });
    let resolveWire: (value: { snapshot: GatewaySnapshot; message: string }) => void = () => undefined;
    api.wireGatewayAgent.mockReturnValue(new Promise((resolve) => { resolveWire = resolve; }));

    await act(async () => switchFor("Codex").click());
    expect(api.wireGatewayAgent).toHaveBeenCalledWith("codex");
    expect(switchFor("Codex").disabled).toBe(true);
    await act(async () => resolveWire({ snapshot: snapshot(), message: "Codex now routes through the gateway." }));
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Codex now routes through the gateway.");
    expect(switchFor("Codex").disabled).toBe(false);

    api.restoreGatewayAgent.mockRejectedValue(new Error("Backup is missing"));
    await act(async () => switchFor("Claude Code").click());
    expect(api.restoreGatewayAgent).toHaveBeenCalledWith("claude-code");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Backup is missing");
  });

  it("offers to start a stopped gateway and blocks wiring until a provider exists", async () => {
    api.setGatewayEnabled.mockResolvedValue(snapshot());
    await render({ gatewaySnapshot: snapshot({ running: false }) });
    expect(container.textContent).toContain("Gateway off");
    const start = [...container.querySelectorAll("button")].find((button) => button.textContent === "Start gateway")!;
    await act(async () => start.click());
    expect(api.setGatewayEnabled).toHaveBeenCalledWith(true);

    await render({ gatewaySnapshot: snapshot({ running: false, withProvider: false }) });
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Start gateway")).toBe(false);
    expect(switchFor("Codex").disabled).toBe(true);
    expect(switchFor("Codex").title).toBe("Add a model provider first");
  });
});
