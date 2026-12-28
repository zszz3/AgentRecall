// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStats, UsageQuotaSnapshot } from "../../../../core/types";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../../../shared/ipc/providers";
import {
  buildQuotaPoolRows,
  computeWorkbenchEconomics,
} from "./workbench-economics";
import { WorkbenchPage } from "./workbench-page";

const sampleStats: SessionStats = {
  total: {
    sessionCount: 10,
    messageCount: 120,
    inputTokens: 5_000_000,
    outputTokens: 1_000_000,
    cachedInputTokens: 20_000_000,
    cacheCreationInputTokens: 1_000_000,
    reasoningOutputTokens: 0,
    totalTokens: 27_000_000,
  },
  bySource: [
    {
      source: "claude-cli",
      sessionCount: 6,
      messageCount: 80,
      inputTokens: 3_000_000,
      outputTokens: 600_000,
      cachedInputTokens: 15_000_000,
      cacheCreationInputTokens: 1_000_000,
      reasoningOutputTokens: 0,
      totalTokens: 19_600_000,
    },
    {
      source: "codex-cli",
      sessionCount: 4,
      messageCount: 40,
      inputTokens: 2_000_000,
      outputTokens: 400_000,
      cachedInputTokens: 5_000_000,
      reasoningOutputTokens: 0,
      totalTokens: 7_400_000,
    },
  ],
  dailyTokenUsage: [],
  previousTotal: null,
  range: { period: "today", since: 0, until: 1000 },
};

describe("workbench economics and multi-account quota pool", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("computes real USD cost and cache savings", () => {
    const econ = computeWorkbenchEconomics(sampleStats);
    expect(econ.costUsd).toBeGreaterThan(30);
    expect(econ.cacheSavedUsd).toBeGreaterThan(50);
  });

  it("aggregates 6+ accounts into one scrollable pool", async () => {
    const quotas: UsageQuotaSnapshot = {
      generatedAt: new Date().toISOString(),
      providers: [
        {
          provider: "claude-code",
          displayName: "Claude Code",
          status: "supported",
          plan: "Max",
          quotas: [
            { key: "five_hour", label: "5h", remainingPercent: 18, usedPercent: 82, remainingDisplay: "18%", usedDisplay: "82%" },
            { key: "seven_day", label: "7d", remainingPercent: 54, usedPercent: 46, remainingDisplay: "54%", usedDisplay: "46%" },
          ],
        },
        {
          provider: "codex",
          displayName: "Codex",
          status: "supported",
          plan: "Pro",
          quotas: [
            { key: "five_hour", label: "5h", remainingPercent: 76, usedPercent: 24, remainingDisplay: "76%", usedDisplay: "24%" },
          ],
        },
      ],
    };

    const gatewaySnapshot: GatewaySnapshot = {
      status: { running: true, host: "127.0.0.1", port: 4325, baseUrl: "http://127.0.0.1:4325/v1", localToken: "t", error: null, startedAt: 1, totalRequests: 12, activeRequests: 0 },
      config: {
        enabled: true,
        port: 4325,
        primary: { providerId: "gw-1", model: "claude-opus-4-6" },
        fallbacks: [{ providerId: "gw-2", model: "gpt-5.4" }],
        agentModels: {},
        providers: [
          { id: "gw-1", name: "Claude Max #2", protocol: "anthropic", baseUrl: "https://api.anthropic.com", defaultModel: "claude-opus-4-6", models: ["claude-opus-4-6"], enabled: true, hasApiKey: true },
          { id: "gw-2", name: "Codex Team #2", protocol: "openai_responses", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-5.4", models: ["gpt-5.4"], enabled: true, hasApiKey: true },
          { id: "gw-3", name: "DeepSeek Fallback", protocol: "openai_chat", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", models: ["deepseek-chat"], enabled: true, hasApiKey: true },
        ],
      },
      agents: [],
      requests: [],
    };

    const savedProviders: SavedProvider[] = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Claude Backup #3",
        target: "claude",
        config: {
          activeProvider: "custom",
          customProviderId: "custom",
          customConfigDir: "",
          customProviderName: "Claude Backup #3",
          customBaseUrl: "https://proxy.example.com",
          customApiKey: "",
          customModel: "claude-sonnet-4-6",
          customHaikuModel: "",
          customSonnetModel: "",
          customOpusModel: "",
          customApiFormat: "anthropic",
          customApiKeyField: "ANTHROPIC_AUTH_TOKEN",
        },
      },
    ];

    const poolQuotas = {
      generatedAt: new Date().toISOString(),
      entries: {
        "gateway:gw-3": {
          key: "gateway:gw-3",
          kind: "balance" as const,
          currency: "CNY" as const,
          remaining: 86.42,
        },
        "saved:11111111-1111-4111-8111-111111111111": {
          key: "saved:11111111-1111-4111-8111-111111111111",
          kind: "quota" as const,
          currency: "USD" as const,
          remaining: 38.5,
          used: 11.5,
          total: 50,
          remainingPercent: 77,
        },
      },
    };

    const built = buildQuotaPoolRows({ quotas, gatewaySnapshot, savedProviders, poolQuotas, language: "zh" });
    expect(built).toHaveLength(6);
    // Low-quota account (18%) sorts to the very top for immediate attention and shows explicit 5h & 周 windows
    expect(built[0]?.name).toContain("Claude Code");
    expect(built[0]?.fiveHourLabel).toBe("5h 18%");
    expect(built[0]?.sevenDayLabel).toBe("周 54%");
    expect(built.find((r) => r.id === "quota:codex")?.fiveHourLabel).toBe("5h 76%");
    expect(built.find((r) => r.id === "quota:codex")?.sevenDayLabel).toBe("周 —");
    expect(built.find((r) => r.id === "gateway:gw-3")?.fiveHourLabel).toContain("¥86.42");
    expect(built.find((r) => r.id === "saved:11111111-1111-4111-8111-111111111111")?.fiveHourLabel).toBe("$38.50");

    await act(async () => {
      root.render(
        <WorkbenchPage
          stats={sampleStats}
          statsPeriod="today"
          statsRefreshing={false}
          statsFeedback={null}
          recentAgents={null}
          recentAgentsFailed={false}
          quotas={quotas}
          quotaLoading={false}
          quotaFeedback={null}
          sessions={[
            {
              sessionKey: "claude:1",
              rawId: "1",
              source: "claude-cli",
              projectPath: "/workspace/agentrecall",
              filePath: "/tmp/1.jsonl",
              originalTitle: "Refactor workbench",
              customTitle: null,
              displayTitle: "Refactor workbench",
              firstQuestion: "Refactor workbench",
              messageCount: 8,
              timestamp: 1_000,
              lastActivityAt: 2_000,
              fileMtimeMs: 2_000,
              fileSize: 512,
              prUrl: null,
              prNumber: null,
              environmentId: "local",
              environmentKind: "local",
              environmentLabel: "Local",
              tokenUsage: {
                inputTokens: 12_000,
                outputTokens: 3_000,
                cachedInputTokens: 40_000,
                reasoningOutputTokens: 0,
                totalTokens: 55_000,
              },
              models: [
                { model: "anthropic/claude-opus-4-6", calls: 4, totalTokens: 45_000, estimatedCostUsd: 0.42 },
                { model: "claude-haiku-4-5", calls: 2, totalTokens: 10_000, estimatedCostUsd: 0.02 },
              ],
              favorited: false,
              hidden: false,
              tags: [],
              matchSnippet: null,
              lastOpenedAt: null,
              lastResumedAt: null,
              aiSummary: null,
              aiSummaryStale: false,
            },
          ]}
          language="zh"
          onStatsPeriodChange={vi.fn()}
          onRefreshStats={vi.fn()}
          onRefreshQuotas={vi.fn()}
          onShowSessions={vi.fn()}
          onShowProject={vi.fn()}
          onSelectTrendDay={vi.fn()}
          gatewaySnapshot={gatewaySnapshot}
          savedProviders={savedProviders}
        />,
      );
    });

    expect(host.querySelector(".workbench-pool-scroll > .is-head")?.textContent).toContain("剩余");
    expect(host.querySelector(".workbench-pool-scroll > .is-head")?.textContent).toContain("已用 / 周余");
    expect(host.querySelectorAll(".workbench-pool-scroll [role=listitem]")).toHaveLength(6);

    // The pool lists every account together in the primary top grid beside per-model spend; the redundant page header is gone.
    expect(host.querySelector(".workbench-page-head")).toBeNull();
    expect(host.querySelector('[aria-label="筛选账号池"]')).toBeNull();
    expect(host.querySelector(".workbench-usage-grid > .workbench-quota-card")).not.toBeNull();
    expect(host.querySelector('[aria-label="花费总览"]')).not.toBeNull();
    expect(host.querySelector('[aria-label="本机 Agent"]')).toBeNull();
    expect(host.querySelector('[aria-label="共用配置"]')).toBeNull();

    // Top KPI strip keeps Today and Recent 7-day usage side by side; the secondary card defaults to Daily bars and toggles to Heatmap.
    const kpiLabels = [...host.querySelectorAll(".workbench-kpi-card dt")].map((el) => el.textContent);
    expect(kpiLabels).toEqual(["今日花费", "近 7 天消耗", "缓存节省", "可用号池"]);
    const trendTab = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent === label);
    expect(trendTab("每日")?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector(".workbench-daily-card")?.textContent).toContain("近 30 天暂无 Token 消耗记录。");
    await act(async () => trendTab("热力图")?.click());
    expect(trendTab("热力图")?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector(".workbench-token-trend")).not.toBeNull();

    // Renders the global per-model spend overview when stats.byModel is populated and routes clicks to Session filter
    const onShowSessions = vi.fn();
    const onShowProject = vi.fn();
    const project = (projectPath: string, estimatedCostUsd: number) => ({
      environmentId: "local", projectPath, sessionCount: 3, estimatedCostUsd,
      inputTokens: 1_000_000, cachedInputTokens: 3_000_000, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 4_000_000,
    });
    await act(async () => {
      root.render(
        <WorkbenchPage
          stats={{
            ...sampleStats,
            byProject: [project("/work/a/app", 30), project("/work/b/app", 9), project("/work/site", 1), project("", 0)],
            byModel: [
              {
                model: "claude-opus-5-5",
                sessionCount: 6,
                callCount: 140,
                inputTokens: 3_000_000,
                outputTokens: 600_000,
                cachedInputTokens: 15_000_000,
                cacheCreationInputTokens: 1_000_000,
                reasoningOutputTokens: 0,
                totalTokens: 19_600_000,
                estimatedCostUsd: 32.0,
                cacheSavingsUsd: 57.0,
                toolCallCount: 560,
                cleanTurnCount: 133,
                evaluatedTurnCount: 140,
                avgTurnDurationMs: 14_500,
              },
              {
                model: "gpt-5.4",
                sessionCount: 4,
                callCount: 45,
                inputTokens: 2_000_000,
                outputTokens: 400_000,
                cachedInputTokens: 5_000_000,
                reasoningOutputTokens: 0,
                totalTokens: 7_400_000,
                estimatedCostUsd: 12.25,
                cacheSavingsUsd: 11.25,
                toolCallCount: 180,
                cleanTurnCount: 36,
                evaluatedTurnCount: 45,
                avgTurnDurationMs: 22_000,
              },
            ],
          }}
          statsPeriod="today"
          statsRefreshing={false}
          statsFeedback={null}
          recentAgents={null}
          recentAgentsFailed={false}
          quotas={quotas}
          quotaLoading={false}
          quotaFeedback={null}
          sessions={[]}
          language="zh"
          onStatsPeriodChange={vi.fn()}
          onRefreshStats={vi.fn()}
          onRefreshQuotas={vi.fn()}
          onShowSessions={onShowSessions}
          onShowProject={onShowProject}
          onSelectTrendDay={vi.fn()}
        />,
      );
    });
    expect(host.querySelector(".workbench-model-scroll > .is-head")).toBeTruthy();
    const modelRows = [...host.querySelectorAll<HTMLButtonElement>(".workbench-model-row.is-interactive")];
    expect(modelRows).toHaveLength(2);
    expect(modelRows[0]?.textContent).toContain("claude-opus-5-5");
    expect(modelRows[0]?.textContent).toContain("$32.00");
    await act(async () => modelRows[0]?.click());
    expect(onShowSessions).toHaveBeenCalledWith({ model: "claude-opus-5-5", range: sampleStats.range });

    await act(async () => trendTab("按项目")?.click());
    const projectRows = [...host.querySelectorAll<HTMLButtonElement>(".workbench-model-row.is-interactive")];
    // Folders of the same name are told apart by the one above them.
    expect(projectRows.map((row) => row.querySelector("code")?.textContent)).toEqual(["a/app", "b/app", "site", "没有项目"]);
    expect(projectRows[0]!.textContent).toContain("3 会话4M (75%)75%$30.00");
    await act(async () => projectRows[1]!.click());
    expect(onShowProject).toHaveBeenCalledWith({ path: "/work/b/app", environmentId: "local" }, sampleStats.range);
    expect(projectRows[3]!.disabled).toBe(true);

    // Agent health lives in the overview card; the separate Harness panel is gone.
    expect(host.textContent).not.toContain("Harness 架构观测");
  });

  it("deduplicates accounts sharing the same API key fingerprint and picks the best display name", () => {
    const emptyQuotas: UsageQuotaSnapshot = { generatedAt: new Date().toISOString(), providers: [] };
    const saved: SavedProvider[] = [
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Custom Claude",
        target: "claude",
        config: {
          activeProvider: "custom",
          customProviderId: "custom",
          customConfigDir: "",
          customProviderName: "Custom Claude",
          customBaseUrl: "http://203.0.113.10:3000",
          customApiKey: "",
          customModel: "claude-opus-5-5",
          customHaikuModel: "",
          customSonnetModel: "",
          customOpusModel: "",
          customApiFormat: "anthropic",
          customApiKeyField: "ANTHROPIC_AUTH_TOKEN",
        },
      },
    ];
    const modelImports = [
      {
        id: "imp-ip",
        name: "203.0.113.10:3000",
        host: "203.0.113.10:3000",
        sources: ["claude-code" as const],
        choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "http://203.0.113.10:3000", api: "anthropic-messages" as const } }],
      },
      {
        id: "imp-dsh",
        name: "Team Claude Pool",
        host: "relay-a.example.com",
        sources: ["dsh" as const],
        choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://relay-a.example.com/v1", api: "openai-completions" as const } }],
      },
      {
        id: "imp-zcode",
        name: "Team Claude Pool",
        host: "relay-b.example.com",
        sources: ["zcode" as const],
        choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://relay-b.example.com", api: "anthropic-messages" as const } }],
      },
    ];
    const poolQuotas = {
      generatedAt: new Date().toISOString(),
      entries: {
        "saved:22222222-2222-4222-8222-222222222222": {
          key: "saved:22222222-2222-4222-8222-222222222222",
          accountKeyId: "same-key-fp",
          kind: "quota" as const,
          currency: "USD" as const,
          remaining: 30,
          used: 10,
          total: 40,
          remainingPercent: 75,
        },
        "import:imp-ip": {
          key: "import:imp-ip",
          accountKeyId: "same-key-fp",
          kind: "quota" as const,
          currency: "USD" as const,
          remaining: 30,
          used: 10,
          total: 40,
          remainingPercent: 75,
        },
        "import:imp-dsh": {
          key: "import:imp-dsh",
          accountKeyId: "same-key-fp",
          kind: "quota" as const,
          currency: "USD" as const,
          remaining: 30,
          used: 10,
          total: 40,
          remainingPercent: 75,
        },
        "import:imp-zcode": {
          key: "import:imp-zcode",
          accountKeyId: "same-key-fp",
          kind: "quota" as const,
          currency: "USD" as const,
          remaining: 30,
          used: 10,
          total: 40,
          remainingPercent: 75,
        },
      },
    };

    const rows = buildQuotaPoolRows({
      quotas: emptyQuotas,
      savedProviders: saved,
      modelImports,
      poolQuotas,
      language: "zh",
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe("Team Claude Pool");
    expect(rows[0]?.fiveHourLabel).toBe("$30.00");
    expect(rows[0]?.sevenDayLabel).toBe("$10.00");

    const sharedWallet = { kind: "balance" as const, currency: "USD" as const, remaining: 208.8 };
    const sharedAccountRows = buildQuotaPoolRows({
      quotas: emptyQuotas,
      modelImports: [
        { id: "imp-xjx", name: "xjx", host: "relay.example.com", sources: ["dsh" as const], choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://relay.example.com", api: "anthropic-messages" as const } }] },
        { id: "imp-xjx1", name: "xjx1", host: "relay.example.com", sources: ["dsh" as const], choices: [{ label: "gemini-4-carbon", config: { provider: "custom", model: "gemini-4-carbon", baseUrl: "https://relay.example.com", api: "openai-completions" as const } }] },
      ],
      poolQuotas: {
        generatedAt: new Date().toISOString(),
        entries: {
          "import:imp-xjx": { key: "import:imp-xjx", accountKeyId: "shared-wallet", ...sharedWallet },
          "import:imp-xjx1": { key: "import:imp-xjx1", accountKeyId: "shared-wallet", ...sharedWallet },
        },
      },
      language: "zh",
    });
    expect(sharedAccountRows).toHaveLength(1);
    expect(sharedAccountRows[0]?.sublabel).toBe("claude-opus-5-5 · gemini-4-carbon");

    // Verify local spend estimation when upstream API only returns wallet balance (e.g. DeepSeek CNY balance)
    const dsRows = buildQuotaPoolRows({
      quotas: emptyQuotas,
      stats: {
        ...sampleStats,
        bySource: [
          {
            source: "deepseek-cli",
            sessionCount: 5,
            messageCount: 40,
            inputTokens: 2_000_000,
            outputTokens: 500_000,
            cachedInputTokens: 8_000_000,
            reasoningOutputTokens: 0,
            totalTokens: 10_500_000,
          },
        ],
      },
      modelImports: [
        {
          id: "imp-ds",
          name: "DeepSeek",
          host: "api.deepseek.com",
          sources: ["dsh"],
          choices: [{ label: "deepseek-flash", config: { provider: "deepseek", model: "deepseek-flash", baseUrl: "", api: "openai-completions" } }],
        },
      ],
      poolQuotas: {
        generatedAt: new Date().toISOString(),
        entries: {
          "import:imp-ds": {
            key: "import:imp-ds",
            kind: "balance",
            currency: "CNY",
            remaining: 35.82,
          },
        },
      },
      language: "zh",
    });

    expect(dsRows[0]?.fiveHourLabel).toBe("余额 ¥35.82");
    expect(dsRows[0]?.sevenDayLabel).toMatch(/^≈ ¥\d+\.\d{2}$/);
  });

  it("renders subscription 5h and weekly windows on a single aligned row and keeps only the Antigravity Gemini group", () => {
    const quota = (group: string, key: string, remainingPercent: number, resetsAt?: string) => ({
      key,
      label: `${group} ${key}`,
      group,
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      usedDisplay: `${100 - remainingPercent}%`,
      remainingDisplay: `${remainingPercent}%`,
      resetsAt,
    });
    const rows = buildQuotaPoolRows({
      quotas: {
        generatedAt: new Date().toISOString(),
        providers: [{
          provider: "claude-code",
          displayName: "Claude Code",
          status: "supported",
          plan: "Max",
          quotas: [quota("", "five_hour", 60), quota("", "seven_day", 20)],
        }, {
          provider: "antigravity",
          displayName: "Antigravity",
          status: "supported",
          plan: "Google AI Ultra",
          quotas: [
            quota("Gemini", "seven_day", 0, new Date(Date.now() + 30 * 60_000).toISOString()),
            quota("Claude/GPT", "seven_day", 75),
            quota("Claude/GPT", "five_hour", 40),
          ],
        }],
      },
      language: "zh",
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.name === "Claude Code (Max)")).toMatchObject({
      quotaStyle: "meter",
      tone: "low",
      fiveHourPercent: 60,
      fiveHourTone: "active",
      fiveHourLabel: "5h 60%",
      sevenDayLabel: "周 20%",
      sevenDayTone: "low",
    });
    expect(rows.find((row) => row.name.startsWith("Antigravity"))).toMatchObject({
      name: "Antigravity · Gemini",
      quotaStyle: "muted",
      tone: "cooling",
      fiveHourPercent: null,
      fiveHourTone: "standby",
      fiveHourLabel: "5h —",
      sevenDayLabel: "周 0%",
      sevenDayTone: "cooling",
    });

    // Weekly binding cap projects the weekly reset timer when 5h is full (100%) and weekly is exhausted (0%),
    // and weekly pace warns when consumption runs far ahead of elapsed time in the week.
    const paceAndCapRows = buildQuotaPoolRows({
      quotas: {
        generatedAt: new Date().toISOString(),
        providers: [{
          provider: "codex",
          displayName: "Codex",
          status: "supported",
          quotas: [
            quota("", "five_hour", 100, new Date(Date.now() + 2 * 3600_000).toISOString()),
            quota("", "seven_day", 0, new Date(Date.now() + 3 * 86_400_000).toISOString()),
          ],
        }, {
          provider: "antigravity",
          displayName: "Antigravity",
          status: "supported",
          quotas: [
            quota("Gemini", "five_hour", 100, new Date(Date.now() + 4 * 3600_000).toISOString()),
            // 5 days left in 7-day cycle (~29% elapsed), only 35% remaining (65% used -> +36% ahead of pace)
            quota("Gemini", "seven_day", 35, new Date(Date.now() + 5 * 86_400_000).toISOString()),
          ],
        }],
      },
      language: "zh",
    });
    expect(paceAndCapRows.find((row) => row.name === "Codex")?.sublabel).toContain("周限封顶");
    expect(paceAndCapRows.find((row) => row.name === "Antigravity · Gemini")).toMatchObject({
      sevenDayLabel: "周 35%",
      sevenDayTone: "low",
      sublabel: expect.stringContaining("周超速"),
      paceHint: expect.stringContaining("周配额消耗超速"),
    });

    const closed = buildQuotaPoolRows({
      quotas: {
        generatedAt: new Date().toISOString(),
        providers: [{ provider: "antigravity", displayName: "Antigravity", status: "error", errorKind: "transient", quotas: [] }],
      },
      language: "zh",
    });
    expect(closed).toMatchObject([{ name: "Antigravity", statusLabel: "未运行", tone: "standby" }]);
  });

  it("leaves out subscription cards without a usable login unless Claude Code is in use", () => {
    const quotas: UsageQuotaSnapshot = {
      generatedAt: new Date().toISOString(),
      providers: [
        { provider: "codex", displayName: "Codex", status: "unsupported_api_key", quotas: [] },
        { provider: "claude-code", displayName: "Claude Code", status: "not_configured", quotas: [] },
      ],
    };
    expect(buildQuotaPoolRows({ quotas, language: "zh" })).toEqual([]);

    const usedClaude = buildQuotaPoolRows({ quotas, sessions: [{ source: "claude-cli", lastActivityAt: 5_000 }], language: "zh" });
    expect(usedClaude.map((row) => [row.name, row.statusLabel, row.fiveHourLabel])).toEqual([["Claude Code", "待刷新", "5h —"]]);
  });

  it("orders pool rows by most recently used timestamp descending, keeping unused and disabled rows at the bottom", () => {
    const emptyQuotas: UsageQuotaSnapshot = { generatedAt: new Date().toISOString(), providers: [] };
    const rows = buildQuotaPoolRows({
      quotas: emptyQuotas,
      sessions: [
        { source: "claude-cli", lastActivityAt: 5_000 },
        { source: "deepseek-cli", lastActivityAt: 2_000 },
      ],
      gatewaySnapshot: {
        status: { running: true, host: "127.0.0.1", port: 4325, baseUrl: "http://127.0.0.1:4325/v1", localToken: "t", error: null, startedAt: 1, totalRequests: 1, activeRequests: 0 },
        config: {
          enabled: true,
          port: 4325,
          primary: { providerId: "gw-old", model: "deepseek-chat" },
          fallbacks: [],
          agentModels: {},
          providers: [
            { id: "gw-old", name: "Old Primary", protocol: "openai_chat", baseUrl: "https://old.example.com", defaultModel: "deepseek-chat", models: ["deepseek-chat"], enabled: true, hasApiKey: true },
            { id: "gw-disabled", name: "Disabled Relay", protocol: "openai_chat", baseUrl: "https://off.example.com", defaultModel: "gpt-5", models: ["gpt-5"], enabled: false, hasApiKey: true },
          ],
        },
        agents: [],
        requests: [
          {
            id: "r1",
            timestamp: 1_000,
            agentId: "external",
            sessionId: null,
            incomingFormat: "openai_chat",
            requestedModel: "deepseek-chat",
            upstreamProviderName: "Old Primary",
            upstreamModel: "deepseek-chat",
            fallbackUsed: false,
            statusCode: 200,
            ttftMs: 10,
            durationMs: 50,
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 10,
            stopReason: "end_turn",
            error: null,
          },
        ],
      },
      modelImports: [
        {
          id: "imp-unused",
          name: "Never Used Backup",
          host: "unused.example.com",
          sources: ["cc-switch"],
          choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://unused.example.com", api: "anthropic-messages" } }],
        },
        {
          id: "imp-dsh",
          name: "DeepSeek DSH",
          host: "api.deepseek.com",
          sources: ["dsh"],
          choices: [{ label: "deepseek-flash", config: { provider: "deepseek", model: "deepseek-flash", baseUrl: "", api: "openai-completions" } }],
        },
        {
          id: "imp-active-claude",
          name: "sub2api.example.com",
          host: "sub2api.example.com",
          sources: ["claude-code"],
          choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://sub2api.example.com", api: "anthropic-messages" } }],
        },
        {
          id: "imp-zcode-recent",
          name: "Astra Relay",
          host: "astra.example.com",
          sources: ["zcode"],
          choices: [{ label: "gpt-6-astra", config: { provider: "custom", model: "gpt-6-astra", baseUrl: "https://astra.example.com", api: "openai-completions" } }],
        },
      ],
      poolQuotas: {
        generatedAt: new Date().toISOString(),
        entries: {
          "import:imp-zcode-recent": {
            key: "import:imp-zcode-recent",
            kind: "balance",
            currency: "USD",
            remaining: 25,
            lastActiveAt: 9_000,
          },
          "import:imp-active-claude": {
            key: "import:imp-active-claude",
            kind: "quota",
            currency: "USD",
            remaining: 40,
            total: 50,
            remainingPercent: 80,
          },
        },
      },
      language: "zh",
    });

    expect(rows.map((r) => r.name)).toEqual([
      "Astra Relay",
      "sub2api.example.com",
      "DeepSeek DSH",
      "Old Primary",
      "Never Used Backup",
      "Disabled Relay",
    ]);

    // Standby accounts with a known balance still sort ahead of active rows with no found balance ("—" / pay-as-you-go)
    const rowsWithStandbyBalance = buildQuotaPoolRows({
      quotas: emptyQuotas,
      sessions: [{ source: "deepseek-cli", lastActivityAt: 8_000 }],
      modelImports: [
        {
          id: "imp-no-balance",
          name: "Unknown Balance Relay",
          host: "unknown.example.com",
          sources: ["dsh"],
          choices: [{ label: "deepseek-flash", config: { provider: "deepseek", model: "deepseek-flash", baseUrl: "", api: "openai-completions" } }],
        },
        {
          id: "imp-payg",
          name: "OpenAI PayGo",
          host: "api.openai.com",
          sources: ["codex"],
          choices: [{ label: "gpt-5.4", config: { provider: "openai", model: "gpt-5.4", baseUrl: "", api: "openai-responses" } }],
        },
        {
          id: "imp-standby-balance",
          name: "Standby Wallet",
          host: "wallet.example.com",
          sources: ["cc-switch"],
          choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://wallet.example.com", api: "anthropic-messages" } }],
        },
      ],
      poolQuotas: {
        generatedAt: new Date().toISOString(),
        entries: {
          "import:imp-payg": {
            key: "import:imp-payg",
            kind: "pay_as_you_go",
          },
          "import:imp-standby-balance": {
            key: "import:imp-standby-balance",
            kind: "balance",
            currency: "USD",
            remaining: 871.6,
          },
        },
      },
      language: "zh",
    });
    expect(rowsWithStandbyBalance.map((r) => r.name)).toEqual([
      "Standby Wallet",
      "Unknown Balance Relay",
      "OpenAI PayGo",
    ]);

    // Special CC recognition displays 5h and 7天 windows for Sub2API/CRS 5h+7d pools and explicit `cc` accounts
    const ccRows = buildQuotaPoolRows({
      quotas: emptyQuotas,
      modelImports: [
        {
          id: "imp-sub2-cc",
          name: "Sub2API Relay",
          host: "sub2.example.com",
          sources: ["cc-switch"],
          choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://sub2.example.com", api: "anthropic-messages" } }],
        },
        {
          id: "imp-cc-named",
          name: "cc",
          host: "cc.example.com",
          sources: ["cc-switch"],
          choices: [{ label: "claude-opus-5-5", config: { provider: "custom", model: "claude-opus-5-5", baseUrl: "https://cc.example.com", api: "anthropic-messages" } }],
        },
        {
          id: "imp-cc-unprobed",
          name: "cc-backup",
          host: "backup.example.com",
          sources: ["cc-switch"],
          choices: [{ label: "claude-sonnet-4-6", config: { provider: "custom", model: "claude-sonnet-4-6", baseUrl: "https://backup.example.com", api: "anthropic-messages" } }],
        },
      ],
      poolQuotas: {
        generatedAt: new Date().toISOString(),
        entries: {
          "import:imp-sub2-cc": {
            key: "import:imp-sub2-cc",
            kind: "quota",
            currency: "USD",
            remaining: 15,
            total: 20,
            remainingPercent: 75,
            secondaryPercent: 68,
            windowLabel: "5h",
            lastActiveAt: 9_000,
          },
          "import:imp-cc-named": {
            key: "import:imp-cc-named",
            kind: "quota",
            currency: "USD",
            remaining: 80,
            total: 100,
            remainingPercent: 80,
            lastActiveAt: 7_000,
          },
        },
      },
      language: "zh",
    });

    expect(ccRows.find((r) => r.name === "Sub2API Relay")).toMatchObject({
      quotaStyle: "meter",
      fiveHourLabel: "5h 75%",
      sevenDayLabel: "周 68%",
    });
    expect(ccRows.find((r) => r.name === "cc")).toMatchObject({
      quotaStyle: "meter",
      fiveHourLabel: "5h 80%",
      sevenDayLabel: "周 —",
    });
    expect(ccRows.find((r) => r.name === "cc-backup")).toMatchObject({
      quotaStyle: "muted",
      fiveHourLabel: "5h —",
      sevenDayLabel: "周 —",
    });
  });
});
