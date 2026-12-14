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
