import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { IslandSignalEvent } from "../../core/island-monitor";
import { AgentModelNotReadyError } from "../../core/agent-model-config";
import { ModelGatewayService } from "./model-gateway-service";

describe("ModelGatewayService", () => {
  const tempDirs: string[] = [];
  const services: ModelGatewayService[] = [];

  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.shutdown()));
    await Promise.all(tempDirs.splice(0).map((d) => fsp.rm(d, { recursive: true, force: true })));
  });

  it("saves providers, runs local gateway, forwards completion to Island, and wires/restores Claude Code", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gw-svc-"));
    tempDirs.push(root);
    const homeDir = path.join(root, "home");
    const userDataPath = path.join(root, "userdata");
    await Promise.all([
      fsp.mkdir(path.join(homeDir, ".claude"), { recursive: true }),
      fsp.mkdir(userDataPath, { recursive: true }),
    ]);

    const settingsMap = new Map<string, unknown>();
    const keyMap = new Map<string, string>();
    const islandEvents: IslandSignalEvent[] = [];

    const service = new ModelGatewayService({
      homeDir,
      userDataPath,
      env: {},
      settings: {
        get: (k) => settingsMap.get(k),
        set: (k, v) => { settingsMap.set(k, v); },
      },
      keys: {
        get: async (id) => keyMap.get(id) ?? "",
        set: async (id, val) => { keyMap.set(id, val); },
      },
      onIslandEvent: (ev) => islandEvents.push(ev),
      fetchImpl: async () => new Response(JSON.stringify({
        id: "chatcmpl_1",
        model: "deepseek-chat",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "网关测试成功" } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    services.push(service);

    const afterSave = await service.saveProvider({
      name: "DeepSeek",
      protocol: "openai_chat",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      apiKey: "sk-test-123",
    });
    expect(afterSave.config.providers).toHaveLength(1);
    expect(afterSave.config.primary?.model).toBe("deepseek-chat");

    const testResult = await service.testProvider(afterSave.config.providers[0]!.id);
    expect(testResult.ok).toBe(true);
    expect(testResult.statusCode).toBe(200);

    const started = await service.setEnabled(true, 18425);
    expect(started.status.running).toBe(true);

    // Send a Claude Code Anthropic-format request through the gateway.
    const res = await fetch(`${started.status.baseUrl}/agent/claude-code/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": started.status.localToken },
      body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 128, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(200);
    expect(islandEvents.some((e) => e.source === "claude-cli" && e.status === "completed")).toBe(true);

    // Wire & restore Claude Code in temp HOME.
    const wired = await service.wireAgent("claude-code");
    expect(wired.snapshot.agents.find((a) => a.agentId === "claude-code")?.wired).toBe(true);
    const restored = await service.restoreAgent("claude-code");
    expect(restored.snapshot.agents.find((a) => a.agentId === "claude-code")?.wired).toBe(false);

    // AgentRecall built-in AI features resolve directly from Gateway providers even when gateway server is off.
    await service.setEnabled(false);
    const defaultRoute = await service.resolveAgentRecallRoute();
    expect(defaultRoute).toMatchObject({ providerName: "DeepSeek", model: "deepseek-chat", apiKey: "sk-test-123" });

    const second = await service.saveProvider({
      name: "Anthropic",
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      defaultModel: "claude-sonnet-4-6",
      apiKey: "sk-ant-456",
    });
    const antId = second.config.providers.find((p) => p.name === "Anthropic")!.id;
    await service.setAgentRecallModel({ providerId: antId, model: "claude-sonnet-4-6" });
    const overridden = await service.resolveAgentRecallRoute();
    expect(overridden).toMatchObject({ providerName: "Anthropic", model: "claude-sonnet-4-6", apiKey: "sk-ant-456" });

    await service.removeProvider(antId);
    const fallbackRoute = await service.resolveAgentRecallRoute();
    expect(fallbackRoute).toMatchObject({ providerName: "DeepSeek", model: "deepseek-chat" });

    // A remote provider without a key cannot answer, so AgentRecall's own calls stop with a setup message;
    // a provider on this computer may run without one.
    const keyless = await service.saveProvider({
      name: "Keyless",
      protocol: "openai_chat",
      baseUrl: "https://api.example.com/v1",
      defaultModel: "m1",
    });
    const keylessId = keyless.config.providers.find((p) => p.name === "Keyless")!.id;
    await service.setAgentRecallModel({ providerId: keylessId, model: "m1" });
    await expect(service.resolveAgentRecallRoute()).rejects.toThrow(AgentModelNotReadyError);
    await expect(service.resolveAgentRecallRoute()).rejects.toThrow('Save the API key of "Keyless" in Gateway, then try again.');
    const local = await service.saveProvider({
      name: "Local",
      protocol: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      defaultModel: "llama",
    });
    const localId = local.config.providers.find((p) => p.name === "Local")!.id;
    await service.setAgentRecallModel({ providerId: localId, model: "llama" });
    expect(await service.resolveAgentRecallRoute()).toMatchObject({ providerName: "Local", apiKey: "" });
  });

  it("handles disabled providers, port change while stopped, and multi-fallback sanitization", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gw-svc-edge-"));
    tempDirs.push(root);
    const homeDir = path.join(root, "home");
    const userDataPath = path.join(root, "userdata");
    await Promise.all([
      fsp.mkdir(path.join(homeDir, ".claude"), { recursive: true }),
      fsp.mkdir(userDataPath, { recursive: true }),
    ]);

    const settingsMap = new Map<string, unknown>();
    const keyMap = new Map<string, string>();
    const service = new ModelGatewayService({
      homeDir,
      userDataPath,
      env: {},
      settings: {
        get: (k) => settingsMap.get(k),
        set: (k, v) => { settingsMap.set(k, v); },
      },
      keys: {
        get: async (id) => keyMap.get(id) ?? "",
        set: async (id, val) => { keyMap.set(id, val); },
      },
    });
    services.push(service);

    const s1 = await service.saveProvider({
      name: "First",
      protocol: "openai_chat",
      baseUrl: "https://api.first.example/v1",
      defaultModel: "m1",
      models: ["m1", "m2", "m3"],
      apiKey: "k1",
    });
    const p1 = s1.config.providers[0]!.id;

    // Disabling the sole primary provider clears primary.
    const disabledOnly = await service.saveProvider({
      id: p1,
      name: "First",
      protocol: "openai_chat",
      baseUrl: "https://api.first.example/v1",
      defaultModel: "m1",
      models: ["m1", "m2", "m3"],
      enabled: false,
    });
    expect(disabledOnly.config.primary).toBeNull();

    // Adding a second enabled provider promotes it, never the disabled one.
    const s2 = await service.saveProvider({
      name: "Second",
      protocol: "openai_chat",
      baseUrl: "https://api.second.example/v1",
      defaultModel: "s1",
      models: ["s1", "s2"],
      apiKey: "k2",
    });
    const p2 = s2.config.providers.find((p) => p.name === "Second")!.id;
    expect(s2.config.primary).toEqual({ providerId: p2, model: "s1" });

    // Removing primary skips disabled p1 and sets primary to null.
    const afterRemove = await service.removeProvider(p2);
    expect(afterRemove.config.primary).toBeNull();

    // Re-enable p1 and verify setRouting dedupes, excludes primary, and drops disabled targets.
    const reenabled = await service.saveProvider({
      id: p1,
      name: "First",
      protocol: "openai_chat",
      baseUrl: "https://api.first.example/v1",
      defaultModel: "m1",
      models: ["m1", "m2", "m3"],
      enabled: true,
    });
    expect(reenabled.config.primary).toEqual({ providerId: p1, model: "m1" });
    const routed = await service.setRouting(
      { providerId: p1, model: "m1" },
      [
        { providerId: p1, model: "m1" },
        { providerId: p1, model: "m2" },
        { providerId: p1, model: "m2" },
        { providerId: "missing", model: "x" },
        { providerId: p1, model: "m3" },
      ],
    );
    expect(routed.config.fallbacks).toEqual([
      { providerId: p1, model: "m2" },
      { providerId: p1, model: "m3" },
    ]);

    // Changing port while stopped and then starting resyncs wired agent config.
    await service.setEnabled(true, 18431);
    await service.wireAgent("claude-code");
    await service.setEnabled(false, 18432);
    await service.setEnabled(true, 18432);
    const claudeSettings = JSON.parse(await fsp.readFile(path.join(homeDir, ".claude", "settings.json"), "utf8")) as { env: { ANTHROPIC_BASE_URL: string } };
    expect(claudeSettings.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:18432/agent/claude-code");
  });

  async function serviceAnswering(status: number, body: string) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gw-test-"));
    tempDirs.push(root);
    const settings = new Map<string, unknown>();
    const keys = new Map<string, string>();
    const service = new ModelGatewayService({
      homeDir: root, userDataPath: root, env: {},
      settings: { get: (key) => settings.get(key), set: (key, value) => { settings.set(key, value); } },
      keys: { get: async (id) => keys.get(id) ?? "", set: async (id, value) => { keys.set(id, value); } },
      fetchImpl: async () => new Response(body, { status }),
    });
    services.push(service);
    return service;
  }

  it.each([
    ["names the right address of a vendor it knows", "https://api.deepseek.com/v1", 404, '{"error":{"message":"Not Found (request_id: 1)"}}',
      "这个地址没有 Anthropic Messages 接口（HTTP 404）。请点「编辑」，把接口地址改成 https://api.deepseek.com/anthropic"],
    ["points at protocol and address for other hosts", "https://relay.test/api", 404, "<html>404</html>",
      "这个地址没有 Anthropic Messages 接口（HTTP 404）。请点「编辑」，检查接口协议和接口地址是否配套"],
    ["does not blame the address when the model is unknown", "https://api.deepseek.com/v1", 404, '{"error":{"message":"model: deepseek-flash not found"}}',
      "HTTP 404：model: deepseek-flash not found"],
    ["shows the reason instead of raw JSON", "https://api.deepseek.com/anthropic", 401, '{"error":{"message":"Authentication Fails"}}', "HTTP 401：Authentication Fails"],
  ])("explains a failed test: %s", async (_case, baseUrl, status, body, message) => {
    const service = await serviceAnswering(status, body);
    const saved = await service.saveProvider({ name: "DeepSeek", protocol: "anthropic", baseUrl, defaultModel: "deepseek-flash", apiKey: "sk-test" });
    expect(await service.testProvider(saved.config.providers[0]!.id)).toMatchObject({ ok: false, statusCode: status, message });
  });

  it("gives built-in AI an Anthropic address without /v1, which its client adds", async () => {
    const service = await serviceAnswering(200, "{}");
    await service.saveProvider({ name: "Relay", protocol: "anthropic", baseUrl: "https://relay.test/v1", defaultModel: "m", apiKey: "sk-test" });
    expect(await service.resolveAgentRecallRoute()).toMatchObject({ baseUrl: "https://relay.test" });
  });
});
