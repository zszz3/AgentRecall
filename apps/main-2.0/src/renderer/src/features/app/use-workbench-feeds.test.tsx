// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWorkbenchFeeds } from "./use-workbench-feeds";

it("opens the workbench without scheduling a Skills scan that can outlive the window", async () => {
  const listSkills = vi.fn(async () => ({ skills: [], roots: [], scannedAt: 1 }));
  const listMcpServers = vi.fn(async () => []);
  const listSavedProviders = vi.fn(async () => []);
  function Workbench() {
    useWorkbenchFeeds({ activePage: "workbench", listMcpServers });
    return null;
  }
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("sessionSearch", { listSkills, listSavedProviders });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Workbench />));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(listSavedProviders).toHaveBeenCalledOnce();
    expect(listSkills).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
it("reuses recently loaded static feeds across rapid tab switches back to Workbench", async () => {
  const listMcpServers = vi.fn(async () => []);
  const listSavedProviders = vi.fn(async () => []);
  const listAgentModelImports = vi.fn(async () => ({ imports: [], problems: [] }));
  const getPoolQuotas = vi.fn(async () => ({ generatedAt: "2026-07-01T00:00:00.000Z", entries: {} }));
  function Harness({ page }: { page: "workbench" | "sessions" }) {
    useWorkbenchFeeds({ activePage: page, listMcpServers });
    return null;
  }
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("sessionSearch", { listSavedProviders, listAgentModelImports, getPoolQuotas });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Harness page="workbench" />));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(listMcpServers).toHaveBeenCalledTimes(1);
    expect(listSavedProviders).toHaveBeenCalledTimes(1);
    expect(listAgentModelImports).toHaveBeenCalledTimes(1);
    expect(getPoolQuotas).toHaveBeenCalledTimes(1);

    // Leaving Workbench and returning within the freshness window does not re-trigger the 4 IPC scans.
    await act(async () => root.render(<Harness page="sessions" />));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Harness page="workbench" />));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(listMcpServers).toHaveBeenCalledTimes(1);
    expect(listSavedProviders).toHaveBeenCalledTimes(1);
    expect(listAgentModelImports).toHaveBeenCalledTimes(1);
    expect(getPoolQuotas).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("records lastUpdatedAt only after loads resolve and propagates fetch errors instead of stamping freshness", async () => {
  const listMcpServers = vi.fn(async () => {
    throw new Error("mcp unavailable");
  });
  const listSavedProviders = vi.fn(async () => {
    throw new Error("saved unavailable");
  });
  const listAgentModelImports = vi.fn(async () => {
    throw new Error("imports unavailable");
  });
  const getPoolQuotas = vi.fn<() => Promise<{ generatedAt: string; entries: Record<string, unknown> }>>()
    .mockRejectedValueOnce(new Error("quota offline"));
  let latest: ReturnType<typeof useWorkbenchFeeds> | null = null;
  function Harness({ page }: { page: "workbench" | "sessions" }) {
    latest = useWorkbenchFeeds({ activePage: page, listMcpServers });
    return null;
  }
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("sessionSearch", { listSavedProviders, listAgentModelImports, getPoolQuotas });
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<Harness page="workbench" />));
    expect(latest!.lastUpdatedAt).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(latest!.lastUpdatedAt).toBeNull();
    expect(latest!.poolQuotaError).toBe("quota offline");
    expect(latest!.feedError).toContain("mcp unavailable");
    expect(latest!.feedError).toContain("quota offline");

    // Because all loads failed, returning to Workbench retries instead of treating failed feeds as fresh.
    await act(async () => root.render(<Harness page="sessions" />));
    getPoolQuotas.mockResolvedValueOnce({ generatedAt: "2026-07-01T00:00:00.000Z", entries: {} });
    await act(async () => root.render(<Harness page="workbench" />));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(getPoolQuotas).toHaveBeenCalledTimes(2);
    expect(latest!.lastUpdatedAt).not.toBeNull();
    expect(latest!.poolQuotaError).toBeNull();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
