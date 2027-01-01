import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestRecord } from "../shared/ipc/model-gateway";
import { LocalModelGateway, type GatewayLiveEvent } from "./model-gateway";

describe("LocalModelGateway", () => {
  const runningGateways: LocalModelGateway[] = [];

  afterEach(async () => {
    await Promise.all(runningGateways.splice(0).map((gw) => gw.stop()));
  });

  it("translates Anthropic /agent/claude-code/v1/messages to an OpenAI Chat upstream, falls back on 429, and emits live completion events", async () => {
    const records: GatewayRequestRecord[] = [];
    const liveEvents: GatewayLiveEvent[] = [];
    const succeeded: string[] = [];
    let callCount = 0;

    const fakeFetch: typeof fetch = vi.fn(async (input, init) => {
      callCount += 1;
      const url = String(input);
      if (callCount === 1) {
        expect(url).toBe("https://primary.test/v1/chat/completions");
        return new Response("rate limited sk-primary-secret", { status: 429 });
      }
      expect(url).toBe("https://backup.test/v1/chat/completions");
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sent.model).toBe("deepseek-chat");
      return new Response(JSON.stringify({
        id: "chatcmpl_ok",
        model: "deepseek-chat",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "修复完成" } }],
        usage: { prompt_tokens: 500, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 300 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });

    const gateway = new LocalModelGateway({
      port: 0,
      localToken: "ar-gw-local-test",
      resolveRoutes: async () => [
        {
          providerId: "p1",
          providerName: "Primary",
          protocol: "openai_chat",
          baseUrl: "https://primary.test/v1",
          apiKey: "sk-primary-secret",
          model: "gpt-primary",
        },
        {
          providerId: "p2",
          providerName: "DeepSeek Backup",
          protocol: "openai_chat",
          baseUrl: "https://backup.test/v1",
          apiKey: "sk-backup-secret",
          model: "deepseek-chat",
        },
      ],
      listModels: async () => [{ id: "deepseek-chat", ownedBy: "DeepSeek Backup" }],
      onRequestRecord: (record) => records.push(record),
      onSuccessfulRoute: (route) => succeeded.push(route.providerId),
      onLiveEvent: (event) => liveEvents.push(event),
      fetchImpl: fakeFetch,
    });
    runningGateways.push(gateway);

    const status = await gateway.start();
    expect(status.running).toBe(true);

    const healthResponse = await fetch(`${status.baseUrl}/health`);
    expect(healthResponse.status).toBe(200);
    const healthBody = await healthResponse.json() as { ok: boolean; status: Record<string, unknown> };
    expect(healthBody.ok).toBe(true);
    expect(healthBody.status.running).toBe(true);
    expect(healthBody.status.localToken).toBeUndefined();

    const response = await fetch(`${status.baseUrl}/agent/claude-code/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "ar-gw-local-test",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 512,
        messages: [{ role: "user", content: "Fix it" }],
      }),
    });

    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.stop_reason).toBe("end_turn");
    expect(body.content).toEqual([{ type: "text", text: "修复完成" }]);

    expect(records).toHaveLength(1);
    expect(succeeded).toEqual(["p2"]);
    expect(records[0]).toMatchObject({
      agentId: "claude-code",
      upstreamProviderName: "DeepSeek Backup",
      upstreamModel: "deepseek-chat",
      fallbackUsed: true,
      statusCode: 200,
      inputTokens: 200,
      cachedInputTokens: 300,
      outputTokens: 40,
    });

    expect(liveEvents.map((e) => e.phase)).toEqual(["start", "complete"]);
    expect(liveEvents[1]).toMatchObject({
      agentId: "claude-code",
      hasToolCall: false,
      summary: "修复完成",
    });
  });

  it("redacts upstream API keys if all routes fail", async () => {
    const gateway = new LocalModelGateway({
      port: 0,
      localToken: "ar-gw-local-test",
      resolveRoutes: async () => [{
        providerId: "p1",
        providerName: "Only",
        protocol: "openai_chat",
        baseUrl: "https://fail.test/v1",
        apiKey: "sk-top-secret-999",
        model: "m1",
      }],
      listModels: async () => [],
      fetchImpl: async () => new Response("Invalid key sk-top-secret-999", { status: 401 }),
    });
    runningGateways.push(gateway);
    const status = await gateway.start();

    const response = await fetch(`${status.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ar-gw-local-test" },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toContain("sk-top-secret-999");
    expect(text).toContain("[redacted]");
  });

  it("does not mark a partial stream ending in response.failed as recent successful use", async () => {
    const success = vi.fn();
    const gateway = new LocalModelGateway({
      port: 0, localToken: "ar-gw-test", onSuccessfulRoute: success,
      listModels: async () => [],
      resolveRoutes: async () => [{
        providerId: "relay", providerName: "Relay", protocol: "openai_responses",
        baseUrl: "https://relay.test/v1", apiKey: "fixture-key", model: "gpt-5",
      }],
      fetchImpl: async () => new Response([
        'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        'data: {"type":"response.failed","response":{"status":"failed"}}\n\n',
      ].join(""), { headers: { "content-type": "text/event-stream" } }),
    });
    runningGateways.push(gateway);
    const { baseUrl } = await gateway.start();
    for (const route of ["responses", "chat/completions", "messages"]) {
      const response = await fetch(`${baseUrl}/agent/codex/v1/${route}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer ar-gw-test" },
        body: JSON.stringify({ model: "gpt-5", stream: true, messages: [{ role: "user", content: "Hello" }] }),
      });
      expect(await response.text()).toContain("partial");
    }
    expect(success).not.toHaveBeenCalled();
  });

  it("streams OpenAI Chat SSE upstream back to Codex as valid OpenAI Responses SSE events", async () => {
    const sseChunks = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hello "},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Codex"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":12,"prompt_tokens_details":{"cached_tokens":60}}}\n\n',
      "data: [DONE]\n\n",
    ];
    const records: GatewayRequestRecord[] = [];
    const gateway = new LocalModelGateway({
      port: 0,
      localToken: "ar-gw-local-test",
      resolveRoutes: async () => [{
        providerId: "ds",
        providerName: "DeepSeek",
        protocol: "openai_chat",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds",
        model: "deepseek-chat",
      }],
      listModels: async () => [],
      onRequestRecord: (r) => records.push(r),
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    runningGateways.push(gateway);
    const status = await gateway.start();

    const response = await fetch(`${status.baseUrl}/agent/codex/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ar-gw-local-test" },
      body: JSON.stringify({
        model: "gpt-5",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Say hi" }] }],
      }),
    });
    expect(response.status).toBe(200);
    const sseBody = await response.text();
    expect(sseBody).toContain("event: response.created");
    expect(sseBody).toContain("event: response.output_text.delta");
    expect(sseBody).toContain('"delta":"Hello "');
    expect(sseBody).toContain('"delta":"Codex"');
    expect(sseBody).toContain("event: response.completed");
    expect(records[0]).toMatchObject({
      agentId: "codex",
      inputTokens: 40,
      cachedInputTokens: 60,
      outputTokens: 12,
    });
  });

  it("extracts zero-PII wire prompt composition, session IDs from Claude/Codex payloads, and cacheCreationInputTokens", async () => {
    const records: GatewayRequestRecord[] = [];
    const gateway = new LocalModelGateway({
      port: 0,
      localToken: "ar-gw-local-test",
      resolveRoutes: async () => [{
        providerId: "ant",
        providerName: "Anthropic",
        protocol: "anthropic",
        baseUrl: "https://anthropic.example.test",
        apiKey: "sk-ant-test",
        model: "claude-opus-5-5",
      }],
      listModels: async () => [],
      onRequestRecord: (r) => records.push(r),
      fetchImpl: async () => new Response(JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 150,
          cache_read_input_tokens: 12_000,
          cache_creation_input_tokens: 4_500,
          output_tokens: 90,
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    runningGateways.push(gateway);
    const status = await gateway.start();

    const res = await fetch(`${status.baseUrl}/agent/claude-code/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "ar-gw-local-test" },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        metadata: { user_id: "user_abc_account_def_session_8f3e92a1-1234-4567-89ab-cdef01234567" },
        system: [{ type: "text", text: "S".repeat(1_000) }],
        tools: [
          { name: "Read", description: "Read file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
          { name: "Bash", description: "Run shell", input_schema: { type: "object", properties: { command: { type: "string" } } } },
        ],
        messages: [
          { role: "user", content: "Inspect file" },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t1", content: "R".repeat(4_000) }],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.sessionId).toBe("8f3e92a1-1234-4567-89ab-cdef01234567");
    expect(rec.cacheCreationInputTokens).toBe(4_500);
    expect(rec.attemptCount).toBe(1);
    expect(rec.wirePrompt).toMatchObject({
      systemChars: 1_000,
      toolCount: 2,
      messageCount: 2,
    });
    expect(rec.wirePrompt!.toolSchemaChars).toBeGreaterThan(120);
    expect(rec.wirePrompt!.toolResultChars).toBeGreaterThanOrEqual(4_000);
  });

  it("rejects unauthenticated requests to /v1/models and inference routes with 401", async () => {
    const gateway = new LocalModelGateway({
      port: 0,
      localToken: "ar-gw-secret-token",
      resolveRoutes: async () => [],
      listModels: async () => [{ id: "m1", ownedBy: "test" }],
    });
    runningGateways.push(gateway);
    const status = await gateway.start();

    const modelsRes = await fetch(`${status.baseUrl}/v1/models`);
    expect(modelsRes.status).toBe(401);
    const chatRes = await fetch(`${status.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatRes.status).toBe(401);
    const authedModels = await fetch(`${status.baseUrl}/v1/models`, {
      headers: { authorization: "Bearer ar-gw-secret-token" },
    });
    expect(authedModels.status).toBe(200);
  });
  it("records mid-stream SSE errors via onRequestRecord and emits a live error event", async () => {
    const records: GatewayRequestRecord[] = [];
    const liveEvents: GatewayLiveEvent[] = [];

    const fakeFetch: typeof fetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"));
        },
        pull() {
          throw new Error("upstream stream reset sk-stream-secret");
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const gateway = new LocalModelGateway({
      port: 0,
      localToken: "ar-gw-local-test",
      resolveRoutes: async () => [{
        providerId: "p1",
        providerName: "StreamProvider",
        protocol: "openai_chat",
        baseUrl: "https://stream.test/v1",
        apiKey: "sk-stream-secret",
        model: "gpt-stream",
      }],
      listModels: async () => [{ id: "gpt-stream", ownedBy: "StreamProvider" }],
      onRequestRecord: (record) => records.push(record),
      onLiveEvent: (event) => liveEvents.push(event),
      fetchImpl: fakeFetch,
    });
    runningGateways.push(gateway);
    const status = await gateway.start();

    const response = await fetch(`${status.baseUrl}/agent/codex/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer ar-gw-local-test",
      },
      body: JSON.stringify({
        model: "gpt-stream",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(response.status).toBe(200);
    await response.text().catch(() => "");

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      agentId: "codex",
      upstreamProviderName: "StreamProvider",
      upstreamModel: "gpt-stream",
      statusCode: 502,
    });
    expect(records[0]!.error).toContain("upstream stream reset");
    expect(records[0]!.error).not.toContain("sk-stream-secret");
    expect(liveEvents.map((event) => event.phase)).toEqual(["start", "error"]);
    expect(liveEvents[1]).toMatchObject({
      agentId: "codex",
      model: "gpt-stream",
    });
    expect(liveEvents[1]!.summary).not.toContain("sk-stream-secret");
  });
});
