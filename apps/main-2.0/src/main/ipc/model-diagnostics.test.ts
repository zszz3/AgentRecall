import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createModelDiagnosticsApi } from "../../preload/model-diagnostics";
import type { DiagnosticProgress, DiagnosticReport } from "../../shared/ipc/model-diagnostics";
import { registerModelDiagnosticsIpc } from "./model-diagnostics";

describe("model diagnostics bridge", () => {
  it("accepts only opaque selections from the main frame and stops work on navigation", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const events = new EventEmitter();
    const owner = Object.assign(new EventEmitter(), {
      mainFrame: {}, isDestroyed: () => false,
      send: (channel: string, data: unknown) => events.emit(channel, {}, data),
    });
    const id = "a".repeat(64);
    let finish!: (reports: DiagnosticReport[]) => void;
    const service = {
      snapshot: vi.fn(),
      run: vi.fn(async (ids: string[], progress: (event: DiagnosticProgress) => void) => {
        progress({ targetId: ids[0], total: 33, completed: 0, phase: "identity" });
        return new Promise<DiagnosticReport[]>((resolve) => { finish = resolve; });
      }),
      cancel: vi.fn(async () => finish([])),
    };
    const dispose = registerModelDiagnosticsIpc({
      handle: (channel, listener) => handlers.set(channel, listener as (...args: unknown[]) => unknown),
      removeHandler: (channel) => handlers.delete(channel),
    }, service, () => owner as unknown as WebContents);
    let frame = {};
    const api = createModelDiagnosticsApi({
      invoke: async (channel, ...args) => handlers.get(channel)!({ sender: owner, senderFrame: frame }, ...args),
      on: events.on.bind(events), removeListener: events.removeListener.bind(events),
    } as Parameters<typeof createModelDiagnosticsApi>[0]);
    await expect(api.runModelDiagnostics([id])).rejects.toThrow(/main window/);
    frame = owner.mainFrame;
    await expect(api.runModelDiagnostics(["https://untrusted.test"])).rejects.toThrow(/Invalid input/);
    await expect(api.runModelDiagnostics([id, id])).rejects.toThrow(/Invalid input/);
    expect(service.run).not.toHaveBeenCalled();
    const listener = vi.fn();
    const unsubscribe = api.onModelDiagnosticProgress(listener);
    const running = api.runModelDiagnostics([id]);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ targetId: id }));
    owner.emit("did-start-navigation");
    expect(await running).toEqual([]);
    expect(service.cancel).toHaveBeenCalledOnce();
    expect(owner.eventNames()).toEqual([]);
    unsubscribe();
    dispose();
    expect(events.eventNames()).toEqual([]);
    expect(handlers.size).toBe(0);
  });
});
