import { describe, expect, test, vi } from "vitest";

import { SessionCatalogService, type SessionCatalogServiceDependencies } from "../services/session-catalog-service";
import { registerSessionCatalogIpc } from "./session-catalog";

test("workbench reads and refreshes use background statistics with desktop visibility rules", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const stats = { getStats: vi.fn(), getRecentAgentObservability: vi.fn() };
  const service = new SessionCatalogService({
    store: { getStats: vi.fn(), getRecentAgentObservability: vi.fn() },
    stats,
    visibleStatsOptions: (options: object) => ({ ...options, excludeSubagents: true }),
  } as unknown as SessionCatalogServiceDependencies);
  registerSessionCatalogIpc({ handle: (key, listener) => {
    handlers.set(key, listener as (...args: unknown[]) => unknown);
  } }, service);
  await handlers.get("stats:get")?.({}, { period: "sevenDay" }, true);
  await handlers.get("stats:recent-agents")?.({}, true);
  expect(stats.getStats).toHaveBeenCalledWith({ period: "sevenDay", excludeSubagents: true }, true);
  expect(stats.getRecentAgentObservability).toHaveBeenCalledWith(true);
});

test("lists observability problems and reads the steps around one, rejecting malformed requests", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const stats = { listObservabilityIssues: vi.fn(), getObservabilityIssueSteps: vi.fn() };
  registerSessionCatalogIpc({ handle: (key, listener) => {
    handlers.set(key, listener as (...args: unknown[]) => unknown);
  } }, new SessionCatalogService({ stats, store: {} } as unknown as SessionCatalogServiceDependencies));
  const list = handlers.get("stats:issues")!;
  const steps = handlers.get("stats:issue-steps")!;
  list({}, "allTime");
  expect(stats.listObservabilityIssues).toHaveBeenCalledExactlyOnceWith("allTime");
  steps({}, { turnId: "turn", spanId: null });
  expect(stats.getObservabilityIssueSteps).toHaveBeenCalledExactlyOnceWith({ turnId: "turn", spanId: null });
  const around = { at: 2, previousAt: 1, isSubagent: false, callIds: ["call"], toolNames: ["Browser"] };
  steps({}, { turnId: "turn", spanId: null, around });
  expect(stats.getObservabilityIssueSteps).toHaveBeenLastCalledWith({ turnId: "turn", spanId: null, around });
  expect(() => list({}, "sevenDay")).toThrow(/Invalid input/);
  expect(() => steps({}, { turnId: "" , spanId: 3 })).toThrow(/Invalid input/);
});

test("passes the displayed usage window through search and rejects invalid model filters", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const searchSessionPage = vi.fn();
  const service = new SessionCatalogService({
    store: { searchSessionPage },
    visibleSearchOptions: (options: object) => ({ ...options, excludeSubagents: true }),
  } as unknown as SessionCatalogServiceDependencies);
  registerSessionCatalogIpc({ handle: (key, listener) => {
    handlers.set(key, listener as (...args: unknown[]) => unknown);
  } }, service);
  const search = handlers.get("search:session-page")!;
  const modelUsage = { model: "gpt-5", range: { period: "today", since: 100, until: 200 } };
  search({}, { modelUsage });
  expect(searchSessionPage).toHaveBeenCalledWith({ modelUsage, excludeSubagents: true });
  expect(() => search({}, { modelUsage: { ...modelUsage, model: " " } })).toThrow();
  expect(() => search({}, { modelUsage: { ...modelUsage, range: { ...modelUsage.range, since: null } } })).toThrow();
  expect(searchSessionPage).toHaveBeenCalledTimes(1);
});

describe("Session catalog IPC Runtime owner boundary", () => {
  test("accepts an exact bounded lookup and rejects malformed owner references", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const resolveRuntimeInvocationSession = vi.fn(async () => ({
      status: "found" as const,
      session: { sessionKey: "codex:one" },
    }));
    registerSessionCatalogIpc({
      handle: (channel, listener) => {
        handlers.set(channel, listener as (...args: unknown[]) => unknown);
        return undefined as never;
      },
    }, {
      resolveRuntimeInvocationSession,
    } as unknown as SessionCatalogService);
    const handler = handlers.get("session:resolve-runtime-owner");
    expect(handler).toBeTypeOf("function");

    await expect(handler?.({}, {
      surface: "workflow",
      role: "node",
      ownerReference: { workflowId: "workflow-1", runId: "run-1" },
    }))
      .resolves.toEqual({ status: "found", session: { sessionKey: "codex:one" } });
    expect(resolveRuntimeInvocationSession).toHaveBeenCalledWith({
      surface: "workflow",
      role: "node",
      ownerReference: { workflowId: "workflow-1", runId: "run-1" },
    });
    expect(() => handler?.({}, [])).toThrow(/must be an object/i);
    expect(() => handler?.({}, { ownerReference: { workflowId: 1 } })).toThrow(/invalid field/i);
    expect(() => handler?.({}, { ownerReference: {} })).toThrow(/between 1 and 32 fields/i);
    expect(() => handler?.({}, { surface: "unknown", ownerReference: { runId: "1" } })).toThrow(/invalid surface/i);
  });

  test("forwards a known origin to detected-source listing and rejects anything else", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const listDetectedSources = vi.fn(async () => ["claude", "gemini-cli"]);
    registerSessionCatalogIpc({
      handle: (channel, listener) => {
        handlers.set(channel, listener as (...args: unknown[]) => unknown);
        return undefined as never;
      },
    }, { listDetectedSources } as unknown as SessionCatalogService);
    const handler = handlers.get("sources:detected");

    await expect(handler?.({}, "ordinary")).resolves.toEqual(["claude", "gemini-cli"]);
    expect(listDetectedSources).toHaveBeenCalledWith("ordinary");
    await handler?.({}, "automatic");
    expect(listDetectedSources).toHaveBeenCalledWith("automatic");
    expect(() => handler?.({}, "remote")).toThrow(/Invalid input for IPC channel "sources:detected"/);
    expect(listDetectedSources).toHaveBeenCalledTimes(2);
  });
});
