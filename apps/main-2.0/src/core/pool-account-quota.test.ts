import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { probePoolAccountQuotas } from "./pool-account-quota";
import { doCodexUsagePythonRequest, loadUsageQuotaSnapshot } from "./quota";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("probePoolAccountQuotas", () => {
  it("parses DeepSeek, Sub2API, Claude-Relay-Service (:3000), NewAPI, OneAPI, CC-Switch, and merges by accountKeyId", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);

      if (url === "https://api.deepseek.com/user/balance") {
        return jsonResponse({
          is_available: true,
          balance_infos: [{ currency: "CNY", total_balance: "35.82" }],
        });
      }

      // Claude-Relay-Service on :3000
      if (url === "http://203.0.113.10:3000/apiStats/api/get-key-id" && init?.method === "POST") {
        return jsonResponse({ success: true, data: { id: "crs-key-1" } });
      }
      if (url === "http://203.0.113.10:3000/apiStats/api/user-stats" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            limits: { dailyCostLimit: 40, currentDailyCost: 10, totalCostLimit: 0 },
            usage: { total: { cost: 88.2 } },
          },
        });
      }

      // Sub2API (`/v1/usage?days=7`)
      if (url === "https://sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({
          isValid: true,
          planName: "Claude Max Pool",
          remaining: 64.5,
          used: 15.5,
          total: 80,
          unit: "USD",
        });
      }

      // NewAPI (`/api/usage/token` without trailing slash)
      if (url === "https://newapi.example.com/api/usage/token") {
        return jsonResponse({
          code: true,
          data: {
            object: "token_usage",
            total_granted: 25_000_000, // $50
            total_used: 5_750_000, // $11.50
            total_available: 19_250_000, // $38.50
            unlimited_quota: false,
            expires_at: 0,
          },
        });
      }
      if (url === "https://newapi.example.com/v1/dashboard/billing/subscription") {
        return jsonResponse({ hard_limit_usd: 50 });
      }

      // OneAPI billing
      if (url === "https://oneapi.example.com/v1/dashboard/billing/subscription") {
        return jsonResponse({ hard_limit_usd: 100 });
      }
      if (url.startsWith("https://oneapi.example.com/v1/dashboard/billing/usage")) {
        return jsonResponse({ total_usage: 2450 });
      }

      // CC-Switch NewAPI self
      if (url === "https://cc.example.com/api/user/self") {
        expect(headers.get("New-Api-User")).toBe("1024");
        return jsonResponse({
          success: true,
          data: {
            group: "vip",
            quota: 15_000_000,
            used_quota: 5_000_000,
          },
        });
      }

      return new Response("Not Found", { status: 404 });
    };

    const snapshot = await probePoolAccountQuotas(
      [
        {
          key: "gateway:ds",
          accountKeyId: "fp-ds",
          name: "DeepSeek",
          provider: "deepseek",
          baseUrl: "https://api.deepseek.com",
          apiKey: "sk-deepseek-test",
        },
        {
          key: "import:crs",
          accountKeyId: "fp-crs",
          name: "203.0.113.10:3000",
          baseUrl: "http://203.0.113.10:3000/api",
          apiKey: "cr_test_key",
        },
        {
          key: "import:sub2",
          accountKeyId: "fp-sub2",
          name: "sub2api.example.com",
          baseUrl: "https://sub2api.example.com",
          apiKey: "sk-sub2-test",
        },
        {
          key: "saved:dup-sub2",
          accountKeyId: "fp-sub2",
          name: "Custom Claude",
          baseUrl: "http://127.0.0.1:9999",
          apiKey: "sk-sub2-test",
        },
        {
          key: "import:newapi",
          name: "NewAPI",
          baseUrl: "https://newapi.example.com",
          apiKey: "sk-newapi-test",
        },
        {
          key: "import:oneapi",
          name: "OneAPI Relay",
          baseUrl: "https://oneapi.example.com/v1",
          apiKey: "sk-oneapi-test",
        },
        {
          key: "import:cc",
          name: "CC Switch Relay",
          baseUrl: "https://cc.example.com",
          apiKey: "sk-chat-key",
          ccSwitchUsage: { accessToken: "sys-token", userId: "1024", unit: "USD" },
        },
      ],
      { fetchImpl: mockFetch, now: () => 1_700_000_000_000 },
    );

    expect(snapshot.entries["gateway:ds"]).toMatchObject({
      kind: "balance",
      currency: "CNY",
      remaining: 35.82,
    });
    expect(snapshot.entries["import:crs"]).toMatchObject({
      kind: "quota",
      currency: "USD",
      remaining: 30,
      used: 10,
      total: 40,
      remainingPercent: 75,
    });
    expect(snapshot.entries["import:sub2"]).toMatchObject({
      kind: "quota",
      currency: "USD",
      remaining: 64.5,
      used: 15.5,
      total: 80,
      remainingPercent: 81,
    });
    // Duplicate key across different URL inherits the winning quota result via accountKeyId!
    expect(snapshot.entries["saved:dup-sub2"]).toMatchObject({
      accountKeyId: "fp-sub2",
      kind: "quota",
      remaining: 64.5,
    });
    expect(snapshot.entries["import:newapi"]).toMatchObject({
      kind: "quota",
      remaining: 38.5,
      used: 11.5,
      remainingPercent: 77,
    });
    expect(snapshot.entries["import:oneapi"]).toMatchObject({
      kind: "quota",
      remaining: 75.5,
      used: 24.5,
      remainingPercent: 76,
    });
    expect(snapshot.entries["import:cc"]).toMatchObject({
      kind: "quota",
      remaining: 30,
      used: 10,
      remainingPercent: 75,
    });
  });

  it("shows the account wallet of a NewAPI key without its own cap, and unlimited only when no wallet is reported", async () => {
    const token = { object: "token_usage", total_granted: 0, total_used: 4_930_839, total_available: -4_930_839, unlimited_quota: true, expires_at: 0 };
    const tokenByHost: Record<string, object> = {
      "display.example.com": { ...token, currency: "¥", total_used_display: 9.861678, user_balance: 5_069_161, user_balance_display: 10.138322 },
      "points.example.com": { ...token, currency: "¥", user_balance: 5_069_161, user_balance_display: null },
      "empty.example.com": { ...token, currency: "$", user_balance: 0, user_balance_display: 0 },
      "unlimited.example.com": token,
    };
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/usage/token") return jsonResponse({ code: true, data: tokenByHost[url.host] });
      if (url.pathname === "/v1/dashboard/billing/subscription") return jsonResponse({ hard_limit_usd: 100_000_000 });
      return new Response("Not Found", { status: 404 });
    };

    const snapshot = await probePoolAccountQuotas(
      Object.keys(tokenByHost).map((host) => ({ key: host, name: host, baseUrl: `https://${host}`, apiKey: `sk-${host}` })),
      { fetchImpl: mockFetch, now: () => 1_700_000_000_000 },
    );

    expect(snapshot.entries["display.example.com"]).toMatchObject({ kind: "balance", currency: "CNY", remaining: 10.138322, used: 9.861678 });
    expect(snapshot.entries["points.example.com"]).toMatchObject({ kind: "balance", currency: "USD", remaining: 10.138322, used: 9.861678 });
    expect(snapshot.entries["empty.example.com"]).toMatchObject({ kind: "balance", currency: "USD", remaining: 0 });
    expect(snapshot.entries["unlimited.example.com"]).toMatchObject({ kind: "unlimited", used: 9.861678 });
  });

  it("treats keys on one origin that report the same non-zero wallet as one account and sums their usage", async () => {
    // Sub2API-style wallet: the balance belongs to the account, the daily usage to the individual key.
    const walletByKey: Record<string, { balance: number; cost: number }> = {
      "sk-a": { balance: 207.41, cost: 600 },
      "sk-b": { balance: 207.41, cost: 12 },
      "sk-c": { balance: 207.41, cost: 0.5 },
      "sk-a-elsewhere": { balance: 207.41, cost: 1 },
      "sk-other-account": { balance: 15, cost: 3 },
      "sk-empty-1": { balance: 0, cost: 0 },
      "sk-empty-2": { balance: 0, cost: 0 },
    };
    const mockFetch: typeof fetch = async (input, init) => {
      const key = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      const wallet = walletByKey[key];
      if (!wallet || !String(input).endsWith("/v1/usage?days=7")) return new Response("Not Found", { status: 404 });
      return jsonResponse({
        mode: "unrestricted",
        isValid: true,
        planName: "钱包余额",
        remaining: wallet.balance,
        balance: wallet.balance,
        unit: "USD",
        daily_usage: [{ date: "2026-12-07", requests: 1, total_tokens: 1000, cost: wallet.cost, actual_cost: wallet.cost }],
      });
    };
    const relay = (key: string, apiKey: string, baseUrl = "https://relay.example.com") => ({
      key,
      accountKeyId: `fp-${apiKey}`,
      name: key,
      baseUrl,
      apiKey,
    });

    const snapshot = await probePoolAccountQuotas(
      [
        relay("import:a", "sk-a"),
        relay("import:b", "sk-b"),
        relay("import:c", "sk-c"),
        relay("import:other-account", "sk-other-account"),
        relay("import:other-origin", "sk-a-elsewhere", "https://elsewhere.example.com"),
        relay("import:empty-1", "sk-empty-1"),
        relay("import:empty-2", "sk-empty-2"),
      ],
      { fetchImpl: mockFetch, now: () => 1_700_000_000_000 },
    );

    const ids = Object.fromEntries(Object.entries(snapshot.entries).map(([key, entry]) => [key, entry.accountKeyId]));
    expect(ids).toMatchObject({
      "import:a": "fp-sk-a",
      "import:b": "fp-sk-a",
      "import:c": "fp-sk-a",
      "import:other-account": "fp-sk-other-account",
      "import:other-origin": "fp-sk-a-elsewhere",
      "import:empty-1": "fp-sk-empty-1",
      "import:empty-2": "fp-sk-empty-2",
    });
    for (const key of ["import:a", "import:b", "import:c"]) {
      expect(snapshot.entries[key]).toMatchObject({ kind: "balance", remaining: 207.41, used: 612.5 });
    }
    expect(snapshot.entries["import:other-origin"]).toMatchObject({ remaining: 207.41, used: 1 });
  });

  it("parses all Sub2API /v1/usage modes (rate_limits array, quota object, weekly/unlimited subscription, wallet daily_usage, and INVALID_API_KEY)", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00Z");
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://rate.sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({
          mode: "quota_limited",
          isValid: true,
          status: "active",
          rate_limits: [
            { window: "5h", limit: 20, used: 5, remaining: 15, reset_at: "2026-12-07T16:00:00Z" },
            { window: "7d", limit: 100, used: 30, remaining: 70, reset_at: "2026-12-12T00:00:00Z" },
          ],
          usage: {
            today: { requests: 8, total_tokens: 140_000, cost: 5, actual_cost: 4.2 },
            total: { requests: 120, total_tokens: 2_400_000, cost: 30, actual_cost: 26.5 },
          },
        });
      }

      if (url === "https://weekly.sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({
          mode: "unrestricted",
          isValid: true,
          planName: "Weekly Max",
          unit: "USD",
          remaining: 65,
          subscription: {
            daily_usage_usd: 0,
            weekly_usage_usd: 35,
            monthly_usage_usd: 35,
            daily_limit_usd: null,
            weekly_limit_usd: 100,
            monthly_limit_usd: null,
          },
        });
      }

      if (url === "https://unlimited.sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({
          mode: "unrestricted",
          isValid: true,
          planName: "Unlimited Group",
          unit: "USD",
          remaining: -1,
          usage: {
            today: { requests: 0, total_tokens: 0, cost: 0, actual_cost: 0 },
            total: { requests: 40, total_tokens: 800_000, cost: 18.4, actual_cost: 18.4 },
          },
          daily_usage: [
            { date: "2026-12-05", requests: 12, total_tokens: 250_000, cost: 6.4, actual_cost: 6.4 },
          ],
        });
      }

      if (url === "https://wallet.sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({
          mode: "unrestricted",
          isValid: true,
          planName: "钱包余额",
          remaining: 42.8,
          balance: 42.8,
          unit: "USD",
          daily_usage: [
            { date: "2026-12-06", requests: 5, total_tokens: 90_000, cost: 2.1, actual_cost: 2.1 },
            { date: "2026-12-07", requests: 9, total_tokens: 180_000, cost: 3.4, actual_cost: 3.4 },
          ],
        });
      }

      if (url === "https://expired.sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401);
      }

      return new Response("Not Found", { status: 404 });
    };

    const snapshot = await probePoolAccountQuotas(
      [
        { key: "import:rate", name: "rate", baseUrl: "https://rate.sub2api.example.com", apiKey: "sk-1" },
        { key: "import:weekly", name: "weekly", baseUrl: "https://weekly.sub2api.example.com", apiKey: "sk-2" },
        { key: "import:unlimited", name: "unlimited", baseUrl: "https://unlimited.sub2api.example.com", apiKey: "sk-3" },
        { key: "import:wallet", name: "wallet", baseUrl: "https://wallet.sub2api.example.com", apiKey: "sk-4" },
        { key: "import:expired", name: "expired", baseUrl: "https://expired.sub2api.example.com", apiKey: "sk-5" },
      ],
      { fetchImpl: mockFetch, now: () => nowMs },
    );

    expect(snapshot.entries["import:rate"]).toMatchObject({
      kind: "quota",
      currency: "USD",
      remaining: 15,
      total: 20,
      remainingPercent: 75,
      secondaryPercent: 70,
      windowLabel: "5h",
    });
    expect(snapshot.entries["import:rate"]?.lastActiveAt).toBeGreaterThan(Date.parse("2026-12-06T00:00:00Z"));

    expect(snapshot.entries["import:weekly"]).toMatchObject({
      kind: "quota",
      currency: "USD",
      remaining: 65,
      used: 35,
      total: 100,
      remainingPercent: 65,
      windowLabel: "7d",
    });

    expect(snapshot.entries["import:unlimited"]).toMatchObject({
      kind: "unlimited",
      currency: "USD",
      used: 6.4,
      lastActiveAt: Date.parse("2026-12-05"),
    });

    expect(snapshot.entries["import:wallet"]).toMatchObject({
      kind: "balance",
      currency: "USD",
      remaining: 42.8,
      used: 5.5,
      lastActiveAt: Date.parse("2026-12-07"),
    });

    expect(snapshot.entries["import:expired"]).toMatchObject({
      kind: "auth_error",
      detail: "INVALID_API_KEY",
    });
  });

  it("extracts 5h and 7d quotas for Anthropic OAuth tokens, Sub2API OAuth pools, CRS 5h/7d windows, and CC-Switch JS template URLs", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00Z");
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);

      // Official Anthropic OAuth token (`sk-ant-oat...`)
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        expect(headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
        return jsonResponse({
          five_hour: { utilization: 22, resets_at: "2026-12-07T16:00:00Z" },
          seven_day: { utilization: 41, resets_at: "2026-12-12T00:00:00Z" },
        });
      }

      // Sub2API host where `/v1/usage?days=7` returns unrestricted wrapper + activity, while `/api/oauth/usage` exposes 5h & 7d
      if (url === "https://ccpool.sub2api.example.com/v1/usage?days=7") {
        return jsonResponse({
          mode: "unrestricted",
          isValid: true,
          planName: "CC Max Pool",
          remaining: -1,
          daily_usage: [{ date: "2026-12-07", requests: 14, total_tokens: 320_000, cost: 4.8 }],
        });
      }
      if (url === "https://ccpool.sub2api.example.com/api/oauth/usage") {
        return jsonResponse({
          five_hour: { utilization: 15, resets_at: "2026-12-07T15:30:00Z" },
          seven_day: { utilization: 36, resets_at: "2026-12-13T00:00:00Z" },
        });
      }

      // CRS (`:3000`) with 5-hour sliding window (`rateLimitWindow: 300`) + 7-day Opus limit
      if (url === "http://198.51.100.20:3000/apiStats/api/get-key-id" && init?.method === "POST") {
        return jsonResponse({ success: true, data: { id: "crs-cc-5h" } });
      }
      if (url === "http://198.51.100.20:3000/apiStats/api/user-stats" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            limits: {
              rateLimitWindow: 300,
              rateLimitCost: 25,
              currentWindowCost: 5,
              weeklyOpusCostLimit: 120,
              currentWeeklyOpusCost: 30,
              windowRemainingSeconds: 7_200,
            },
            usage: { total: { cost: 48 } },
          },
        });
      }

      // CC-Switch JS template literal `${baseUrl}/api/oauth/usage`
      if (url === "https://tpl-cc.example.com/api/oauth/usage") {
        return jsonResponse({
          five_hour: { utilization: 32, resets_at: "2026-12-07T14:00:00Z" },
          seven_day_opus: { utilization: 50, resets_at: "2026-12-11T00:00:00Z" },
        });
      }

      return new Response("Not Found", { status: 404 });
    };

    const snapshot = await probePoolAccountQuotas(
      [
        {
          key: "import:oat",
          name: "cc-oauth",
          provider: "anthropic",
          baseUrl: "",
          apiKey: "sk-ant-oat01-synthetic-token",
        },
        {
          key: "import:sub2-cc",
          name: "Sub2API CC",
          baseUrl: "https://ccpool.sub2api.example.com",
          apiKey: "sk-sub2-cc",
        },
        {
          key: "import:crs-5h",
          name: "198.51.100.20:3000",
          baseUrl: "http://198.51.100.20:3000/api",
          apiKey: "cr_synthetic_5h",
        },
        {
          key: "import:tpl-cc",
          name: "cc-template",
          baseUrl: "https://tpl-cc.example.com",
          apiKey: "sk-tpl-cc",
          ccSwitchUsage: {
            customUrlTemplate: "${baseUrl}/api/oauth/usage",
            unit: "USD",
          },
        },
      ],
      { fetchImpl: mockFetch, now: () => nowMs },
    );

    expect(snapshot.entries["import:oat"]).toMatchObject({
      kind: "quota",
      windowLabel: "5h",
      remainingPercent: 78,
      secondaryPercent: 59,
    });
    expect(snapshot.entries["import:sub2-cc"]).toMatchObject({
      kind: "quota",
      windowLabel: "5h",
      remainingPercent: 85,
      secondaryPercent: 64,
      plan: "CC Max Pool",
      lastActiveAt: Date.parse("2026-12-07"),
    });
    expect(snapshot.entries["import:crs-5h"]).toMatchObject({
      kind: "quota",
      windowLabel: "5h",
      remainingPercent: 80,
      secondaryPercent: 75,
    });
    expect(snapshot.entries["import:tpl-cc"]).toMatchObject({
      kind: "quota",
      windowLabel: "5h",
      remainingPercent: 68,
      secondaryPercent: 50,
    });
  });

  it("reads 5h and weekly windows from Zhipu, Kimi Code and MiniMax coding plans", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00Z");
    const requested: Array<{ url: string; authorization: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requested.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      if (url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit") {
        return jsonResponse({
          data: {
            level: "pro",
            limits: [
              { type: "TIME_LIMIT", percentage: 90 },
              { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 30, nextResetTime: Date.parse("2026-12-07T15:00:00Z") },
              { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 60 },
            ],
          },
        });
      }
      if (url === "https://api.kimi.com/coding/v1/usages") {
        return jsonResponse({
          usage: { limit: 100, remaining: 25, resetTime: "2026-12-10T00:00:00Z" },
          limits: [{ detail: { limit: 200, used: 50, resetTime: "2026-12-07T14:00:00Z" } }],
        });
      }
      if (url === "https://api.minimaxi.com/v1/token_plan/remains") {
        return jsonResponse({
          model_remains: [{
            current_interval_total_count: 1500,
            current_interval_usage_count: 1200,
            remains_time: 3_600_000,
            current_weekly_total_count: 15000,
            current_weekly_usage_count: 3000,
          }],
        });
      }
      if (url === "https://api.z.ai/api/monitor/usage/quota/limit") {
        return jsonResponse({ error: "invalid key" }, 401);
      }
      return jsonResponse({}, 404);
    };

    const snapshot = await probePoolAccountQuotas(
      [
        { key: "import:glm", name: "GLM", baseUrl: "https://open.bigmodel.cn/api/anthropic", apiKey: "glm-synthetic" },
        { key: "import:kimi", name: "Kimi Code", baseUrl: "https://api.kimi.com/coding/v1", apiKey: "sk-kimi-synthetic" },
        { key: "import:minimax", name: "MiniMax", baseUrl: "https://api.minimaxi.com/anthropic", apiKey: "mm-synthetic" },
        { key: "import:zai", name: "Z.ai", baseUrl: "https://api.z.ai/api/anthropic", apiKey: "zai-synthetic" },
      ],
      { fetchImpl: mockFetch, now: () => nowMs },
    );

    expect(snapshot.entries["import:glm"]).toMatchObject({
      kind: "quota",
      plan: "pro",
      windowLabel: "5h",
      remainingPercent: 70,
      secondaryPercent: 40,
      expiresAt: "2026-12-07T15:00:00.000Z",
    });
    expect(requested.find((item) => item.url.includes("bigmodel"))?.authorization).toBe("glm-synthetic");
    expect(snapshot.entries["import:kimi"]).toMatchObject({
      kind: "quota",
      windowLabel: "5h",
      remainingPercent: 75,
      secondaryPercent: 25,
      expiresAt: "2026-12-07T14:00:00Z",
    });
    expect(snapshot.entries["import:minimax"]).toMatchObject({
      kind: "quota",
      windowLabel: "5h",
      remainingPercent: 80,
      secondaryPercent: 20,
      expiresAt: "2026-12-07T13:00:00.000Z",
    });
    expect(snapshot.entries["import:zai"]).toMatchObject({ kind: "auth_error", detail: "HTTP 401" });
  });

  it("falls back to Claude Code OAuth credentials in temporary HOME when statusline snapshot is absent", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "ar-claude-quota-test-"));
    try {
      const claudeDir = path.join(tempHome, ".claude");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "sk-ant-oat01-temp-fixture",
            subscriptionType: "max",
          },
        }),
        "utf8",
      );

      const snapshot = await loadUsageQuotaSnapshot({
        homeDir: tempHome,
        env: {},
        now: new Date("2026-12-07T12:00:00Z"),
        claudeFetcher: async (token) => {
          expect(token).toBe("sk-ant-oat01-temp-fixture");
          return {
            five_hour: { utilization: 20, resets_at: "2026-12-07T16:00:00Z" },
            seven_day: { utilization: 35, resets_at: "2026-12-12T00:00:00Z" },
          };
        },
      });

      expect(snapshot.providers.map((item) => [item.provider, item.status])).toEqual([
        ["codex", "not_configured"],
        ["claude-code", "supported"],
        ["antigravity", "not_configured"],
      ]);
      const claudeCard = snapshot.providers.find((item) => item.provider === "claude-code");
      expect(claudeCard).toMatchObject({
        status: "supported",
        plan: "Max",
      });
      expect(claudeCard?.quotas.find((q) => q.key === "five_hour")?.remainingPercent).toBe(80);
      expect(claudeCard?.quotas.find((q) => q.key === "seven_day")?.remainingPercent).toBe(65);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("reads per-group Antigravity limits from the running language server and reports a closed app", async () => {
    const tempHome = mkdtempSync(path.join(tmpdir(), "ar-antigravity-quota-test-"));
    try {
      const daemonDir = path.join(tempHome, ".gemini", "antigravity", "daemon");
      mkdirSync(daemonDir, { recursive: true });
      const hubFile = path.join(daemonDir, "hub_50372.json");
      writeFileSync(hubFile, JSON.stringify({ pid: process.pid, httpPort: 50372, csrfToken: "csrf-fixture" }), "utf8");

      const calls: string[] = [];
      const snapshot = await loadUsageQuotaSnapshot({
        homeDir: tempHome,
        env: {},
        now: new Date("2026-12-13T06:00:00Z"),
        antigravityFetcher: async (hub, method) => {
          expect(hub).toEqual({ pid: process.pid, httpPort: 50372, csrfToken: "csrf-fixture" });
          calls.push(method);
          if (method === "GetUserStatus") return { userStatus: { userTier: { name: "Google AI Ultra" }, email: "private" } };
          return {
            response: {
              groups: [
                {
                  displayName: "Gemini Models",
                  buckets: [
                    // Protobuf JSON omits a zero remainingFraction.
                    { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-12-13T06:16:22Z" },
                    { bucketId: "gemini-5h", window: "5h", remainingFraction: 1, disabled: true },
                  ],
                },
                {
                  displayName: "Claude and GPT models",
                  buckets: [
                    { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.75 },
                    { bucketId: "3p-5h", window: "5h", remainingFraction: 0.4, resetTime: "2026-12-13T09:00:00Z" },
                  ],
                },
              ],
            },
          };
        },
      });

      expect(calls.sort()).toEqual(["GetUserStatus", "RetrieveUserQuotaSummary"]);
      const card = snapshot.providers.find((item) => item.provider === "antigravity");
      expect(card).toMatchObject({ status: "supported", plan: "Google AI Ultra" });
      expect(card?.quotas.map((q) => [q.group, q.key, q.remainingPercent, q.resetsAt])).toEqual([
        ["Gemini", "seven_day", 0, "2026-12-13T06:16:22Z"],
        ["Claude/GPT", "seven_day", 75, undefined],
        ["Claude/GPT", "five_hour", 40, "2026-12-13T09:00:00Z"],
      ]);

      const exitedPid = spawnSync(process.execPath, ["-e", ""]).pid;
      writeFileSync(hubFile, JSON.stringify({ pid: exitedPid, httpPort: 50372, csrfToken: "csrf-fixture" }), "utf8");
      const closed = await loadUsageQuotaSnapshot({
        homeDir: tempHome,
        env: {},
        antigravityFetcher: async () => {
          throw new Error("must not call a language server that is not running");
        },
      });
      expect(closed.providers.find((item) => item.provider === "antigravity")).toMatchObject({
        status: "error",
        errorKind: "transient",
        quotas: [],
      });
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("loads Codex quota via Python urllib with strict SSL context fallback and forwards auth headers", async () => {
    const hasPython = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0;
    if (!hasPython) return;

    let capturedAuth: string | undefined;
    let capturedAccountId: string | undefined;
    const server = http.createServer((req, res) => {
      capturedAuth = req.headers.authorization;
      const accountHeader = req.headers["chatgpt-account-id"];
      capturedAccountId = Array.isArray(accountHeader) ? accountHeader[0] : accountHeader;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 12 },
          secondary_window: { used_percent: 28 },
        },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const usage = await doCodexUsagePythonRequest(`http://127.0.0.1:${port}/wham/usage`, "tok-test", "acct-42");
      expect(usage).toMatchObject({
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 12 },
          secondary_window: { used_percent: 28 },
        },
      });
      expect(capturedAuth).toBe("Bearer tok-test");
      expect(capturedAccountId).toBe("acct-42");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});
