import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FINGERPRINT_REQUESTS } from "../../core/model-fingerprint";
import type { GatewayConfig } from "../../shared/ipc/model-gateway";
import type { PoolAccountQuotaSnapshot } from "../../shared/ipc/quota";
import { ModelDiagnosticsService } from "./model-diagnostics-service";
import { hashAccountKey } from "./pool-quota-collector";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const first = { baseUrl: "https://first.test/v1", apiKey: "credential-one", protocol: "openai_chat" as const, model: "gpt-5.4" };
/** These fixtures report no token usage, so the hidden-prompt check never adds its request. */
const STANDARD_REQUESTS = FINGERPRINT_REQUESTS - 1;
const second = { ...first, baseUrl: "https://second.test", apiKey: "credential-two", protocol: "anthropic" as const };
let home: string;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "ar-checks-"));
  vi.stubGlobal("fetch", fetchMock.mockReset());
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

function fixture() {
  const storage = new Map<string, unknown>();
  const keys = [first.apiKey, second.apiKey];
  const pool: PoolAccountQuotaSnapshot = { generatedAt: new Date().toISOString(), entries: {} };
  const config: GatewayConfig = {
    enabled: false, primary: null, fallbacks: [], port: 4325, agentModels: {},
    providers: [first, second].map(({ baseUrl, protocol }, index) => ({
      baseUrl, protocol, id: String(index), name: `Provider ${index}`, defaultModel: "unused", models: [], enabled: true, hasApiKey: true,
    })),
  };
  const deps = {
    home, env: {}, storage, salt: "fixture", gateway: () => config,
    gatewayKey: async (id: string) => keys[Number(id)], saved: async () => [], balances: () => ({ pool, usage: null }),
    antigravityModels: async (): Promise<Array<{ model: string; lastUsedAt: number }>> => [],
  };
  return { service: new ModelDiagnosticsService(deps), deps, config, keys, pool, storage };
}

/** Channels PI-Desktop used just now; its keys are encrypted, so none is given here. */
async function putPiDesktop(channels: Array<{ name: string; style: string; baseUrl: string; model: string }>) {
  await mkdir(path.join(home, ".pi-desktop"));
  const usedAt = Date.now() - 1000;
  const db = new DatabaseSync(path.join(home, ".pi-desktop", "pi.sqlite"));
  try {
    db.exec(`create table providers (id text, name text, api_style text, base_url text, enabled integer);
      create table turns (id text, provider_id text, model_id text, usage_json text, started_at integer)`);
    for (const [index, { name, style, baseUrl, model }] of channels.entries()) {
      db.prepare("insert into providers values (?, ?, ?, ?, 1)").run(`p${index}`, name, style, baseUrl);
      db.prepare("insert into turns values (?, ?, ?, ?, ?)").run(`t${index}`, `p${index}`, model, JSON.stringify({ providerId: `p${index}`, modelId: model, outputTokens: 1 }), usedAt - index * 1000);
    }
  } finally {
    db.close();
  }
}

describe("local model diagnostics", () => {
  it("checks a PI-Desktop channel with the key another agent holds for the same address", async () => {
    const { service } = fixture();
    await mkdir(path.join(home, ".dsh/profiles/desktop"), { recursive: true });
    await writeFile(path.join(home, ".dsh/profiles/desktop/cordis.patch.yml"),
      "- id: llm-pi-ai\n  config:\n    providers:\n      relay: { displayName: Relay, api: anthropic-messages, baseURL: 'https://relay.test', models: [{ id: claude-x }] }\n");
    await writeFile(path.join(home, ".dsh/.credentials.yaml"), "refs:\n  RELAY_API_KEY: credential-dsh\n");
    await putPiDesktop([
      { name: "My relay", style: "anthropic_messages", baseUrl: "https://relay.test/v1/", model: "claude-opus-5-5" },
      // The same host through another API is another channel.
      { name: "Relay", style: "responses", baseUrl: "https://relay.test", model: "gpt-x" },
      { name: "Provider 0", style: "chat_completions", baseUrl: first.baseUrl, model: "gpt-5.4" },
    ]);
    const { targets, untestable } = await service.snapshot();
    expect(targets).toMatchObject([
      { name: "Relay", model: "claude-opus-5-5", source: "import", keyFrom: ["dsh"] },
      { name: "Provider 0", model: "gpt-5.4", source: "gateway", keyFrom: ["gateway"] },
    ]);
    expect(untestable).toEqual([{ name: "Relay", models: ["gpt-x"], reason: "key" }]);
    fetchMock.mockImplementation(async () => new Response(null, { status: 401 }));
    await service.run([targets[0]!.id], vi.fn());
    expect(fetchMock.mock.calls[0]![0]).toBe("https://relay.test/v1/messages");
    expect(fetchMock.mock.calls[0]![1]?.headers).toMatchObject({ "x-api-key": "credential-dsh" });
  });

  it("does not guess between two PI-Desktop channels at one address unless a name settles it", async () => {
    const { service, config } = fixture();
    config.providers[1]!.name = "main";
    await putPiDesktop([
      { name: "Main", style: "anthropic_messages", baseUrl: second.baseUrl, model: "claude-x" },
      { name: "Spare", style: "anthropic_messages", baseUrl: second.baseUrl, model: "claude-x" },
    ]);
    const { targets, untestable } = await service.snapshot();
    expect(targets).toMatchObject([{ name: "main", model: "claude-x" }]);
    expect(untestable).toEqual([{ name: "Spare", models: ["claude-x"], reason: "key" }]);
  });

  it("lists Antigravity models only when its command line tool is there to run them", async () => {
    const { deps } = fixture();
    const env: NodeJS.ProcessEnv = { PATH: path.join(home, "bin") };
    const service = new ModelDiagnosticsService({ ...deps, env, antigravityModels: async () => [{ model: "gemini-4-carbon-high", lastUsedAt: Date.now() - 1000 }] });
    expect(await service.snapshot()).toMatchObject({ targets: [], untestable: [{ name: "Antigravity", models: ["gemini-4-carbon-high"], reason: "cli" }] });
    await mkdir(path.join(home, "bin"));
    const command = path.join(home, "bin", process.platform === "win32" ? "agy.cmd" : "agy");
    await writeFile(command, "");
    await chmod(command, 0o755);
    expect(await service.snapshot()).toMatchObject({ targets: [{ name: "Antigravity", source: "antigravity", model: "gemini-4-carbon-high" }], untestable: [] });
  });

  it("uses an imported account's exact successful model, not its configured default", async () => {
    const { service } = fixture();
    await mkdir(path.join(home, ".claude"));
    const baseUrl = "https://relay.test/anthropic";
    const apiKey = "credential-imported";
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_MODEL: "default-model" },
    }));
    expect((await service.snapshot()).targets).toEqual([]);
    service.recordAgentModel({ provider: "custom", model: "other-model", api: "anthropic-messages", baseUrl }, apiKey);
    expect((await service.snapshot()).targets).toMatchObject([{ source: "import", model: "other-model" }]);
  });

  it("lists a local proxy under its own name even when its placeholder key matches that name", async () => {
    const { service, config, keys } = fixture();
    const proxy = { baseUrl: "http://127.0.0.1:3425/v1", apiKey: "magpie", protocol: "openai_chat" as const };
    Object.assign(config.providers[0], { name: "magpie", baseUrl: proxy.baseUrl });
    keys[0] = proxy.apiKey;
    service.recordRelay({ ...proxy, model: "gpt/gpt-6.2-sol" });
    expect((await service.snapshot()).targets).toMatchObject([{ source: "gateway", name: "magpie", model: "gpt/gpt-6.2-sol" }]);
  });

  it("binds recent successes to the exact account and model; listing never spends quota", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { service, keys, pool, config } = fixture();
    service.recordRelay({ ...first, model: "expired" });
    vi.setSystemTime(Date.now() + 7 * 86400000 + 1);
    service.recordRelay(first);
    service.recordRelay(first);
    service.recordRelay({ ...first, model: "second-model" });
    service.recordRelay(second);
    const { targets } = await service.snapshot();
    expect(targets.map((item) => item.model).sort()).toEqual(["gpt-5.4", "gpt-5.4", "second-model"]);
    pool.entries.test = { key: "test", accountKeyId: hashAccountKey("fixture", second.apiKey), kind: "balance", remaining: 0 };
    expect((await service.snapshot()).targets).toHaveLength(2);
    config.providers[0].enabled = false;
    expect((await service.snapshot()).targets).toEqual([]);
    config.providers[0].enabled = true;
    keys[0] = "rotated";
    await expect(service.run([targets[0].id], vi.fn())).rejects.toThrow(/Refresh/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pins each channel, shares one task seed and keeps only sanitized reports after restart", async () => {
    const { service, deps, storage } = fixture();
    service.recordRelay(first);
    service.recordRelay(second);
    const snapshot = await service.snapshot();
    expect(snapshot.requestsPerTarget).toBe(FINGERPRINT_REQUESTS);
    const activity = JSON.stringify(storage.get("activity"));
    const progress = vi.fn();
    fetchMock.mockImplementation(async (url) => Response.json(String(url).includes("first.test")
      ? { id: "chatcmpl-1", choices: [{ finish_reason: "stop", message: { content: "private-response" } }], model: "gpt-5-mini" }
      : { id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: "private-response" }], model: "gpt-5.4" }));
    const reports = await service.run(snapshot.targets.map((target) => target.id), progress);
    expect(fetchMock).toHaveBeenCalledTimes(2 * STANDARD_REQUESTS);
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ completed: 2 * FINGERPRINT_REQUESTS, total: 2 * FINGERPRINT_REQUESTS }));
    expect(new Set(reports.map((report) => report.seed)).size).toBe(1);
    expect(reports.every((report) => report.requests === STANDARD_REQUESTS && report.error === null)).toBe(true);
    const swapped = reports.find((report) => report.target.name === "Provider 0")!;
    expect(swapped.identity).toMatchObject({ returnedModels: ["gpt-5-mini"], level: "untrustworthy" });
    for (const [url, options] of fetchMock.mock.calls) {
      expect(JSON.parse(String(options?.body)).model).toBe(first.model);
      expect(options?.redirect).toBe("error");
      if (String(url).includes("first.test")) {
        expect(url).toBe("https://first.test/v1/chat/completions");
        expect(options?.headers).toMatchObject({ authorization: `Bearer ${first.apiKey}` });
      } else {
        expect(url).toBe("https://second.test/v1/messages");
        expect(options?.headers).toMatchObject({ "x-api-key": second.apiKey });
      }
    }
    expect(JSON.stringify(storage.get("activity"))).toBe(activity);
    expect((await new ModelDiagnosticsService(deps).snapshot()).history).toEqual(reports);
    expect(JSON.stringify([snapshot, ...storage.values()])).not.toMatch(/private-response|credential-|https:/);
  });

  it("stops spending on an account that fails authentication and keeps no response body", async () => {
    const { service } = fixture();
    service.recordRelay(first);
    service.recordRelay({ ...first, model: "another-model" });
    const { targets } = await service.snapshot();
    fetchMock.mockImplementation(async () => new Response("confidential", { status: 401 }));
    const reports = await service.run(targets.map((target) => target.id), vi.fn());
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
    expect(reports).toHaveLength(2);
    for (const report of reports) {
      expect(report).toMatchObject({ failed: STANDARD_REQUESTS, error: "auth", identity: null, ability: { inconclusive: true, score: null } });
    }
    expect(JSON.stringify(reports)).not.toContain("confidential");
  });

  it("snapshots batch channels before run so mid-batch account changes do not abort later models", async () => {
    const { service, config, keys } = fixture();
    config.providers[0].protocol = "openai_responses";
    service.recordRelay({ ...first, protocol: "openai_responses" });
    service.recordRelay(second);
    const { targets } = await service.snapshot();
    fetchMock.mockImplementation(async (url) => {
      keys[1] = "changed";
      return String(url).includes("first.test")
        ? Response.json({ id: "resp_1", status: "completed", model: first.apiKey, output: [{ type: "message", content: [{ type: "output_text", text: "0" }] }] })
        : Response.json({ id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: "0" }], model: first.model });
    });
    const ids = targets.sort((left, right) => left.name.localeCompare(right.name)).map((target) => target.id);
    const reports = await service.run(ids, vi.fn());
    expect(reports).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2 * STANDARD_REQUESTS);
    expect(fetchMock.mock.calls[0][0]).toBe("https://first.test/v1/responses");
    const { history } = await service.snapshot();
    expect(history).toHaveLength(2);
    expect(history.find((item) => item.target.name === "Provider 0")?.identity?.returnedModels).toEqual([]);
  });

  it("preserves per-model error details and finishes remaining checks in the batch", async () => {
    const { service } = fixture();
    service.recordRelay(first);
    service.recordRelay(second);
    const { targets } = await service.snapshot();
    const ids = targets.sort((left, right) => left.name.localeCompare(right.name)).map((target) => target.id);
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes("first.test")) {
        return new Response(`boom ${first.apiKey} https://first.test/secret`, { status: 400 });
      }
      return Response.json({ id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: "0" }], model: first.model });
    });
    const reports = await service.run(ids, vi.fn());
    expect(reports).toHaveLength(2);
    const failed = reports.find((item) => item.target.name === "Provider 0")!;
    expect(failed.error).toBe("unsupported");
    expect(failed.failed).toBeGreaterThan(0);
    expect(JSON.stringify(failed)).not.toContain(first.apiKey);
    expect(JSON.stringify(failed)).not.toContain("https://first.test/secret");
    const ok = reports.find((item) => item.target.name === "Provider 1")!;
    expect(ok.error).toBeNull();
  });

  it("aborts active requests, rejects concurrent batches and saves no unfinished report", async () => {
    const { service } = fixture();
    service.recordRelay(first);
    const ids = (await service.snapshot()).targets.map((target) => target.id);
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    fetchMock.mockImplementation((_url, options) => new Promise<Response>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
      started();
    }));
    const pending = service.run(ids, vi.fn());
    await ready;
    await expect(service.run(ids, vi.fn())).rejects.toThrow(/already running/);
    await service.cancel();
    expect(await pending).toEqual([]);
    const calls = fetchMock.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(4);
    expect((await service.snapshot()).history).toEqual([]);
  });
});
