import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { SIMILAR } from "../../shared/ipc/similar-sessions";
import { registerSimilarSessions } from "./similar-sessions";

it("serves only the main window and removes the index only after native confirmation", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sender = Object.assign(new EventEmitter(), { id: 1 });
  const order: string[] = [];
  const status = { phase: "off", done: 0, total: 0, installed: true } as const;
  const similarSessions = {
    search: vi.fn(), indexPending: vi.fn(), getStatus: vi.fn(async () => status),
    remove: vi.fn(async () => { order.push("remove"); }),
  };
  const confirmModelRemoval = vi.fn(async () => false);
  const applySettingsUpdate = vi.fn(async () => { order.push("disable"); return {} as never; });
  const dispose = registerSimilarSessions({
    handle: (channel, handler) => handlers.set(channel, handler as (...args: unknown[]) => unknown),
    removeHandler: channel => handlers.delete(channel),
  }, {
    similarSessions, applySettingsUpdate, nativeDialogs: { confirmModelRemoval },
    mainWindow: { getWindow: () => ({ webContents: sender }) as unknown as BrowserWindow },
  });
  const index = handlers.get(SIMILAR.index.channel)!;
  await expect(index({ sender: new EventEmitter() }, "remove")).rejects.toThrow("Main window required");
  expect(() => handlers.get(SIMILAR.search.channel)!({ sender }, { query: "test", environmentId: "ssh" })).toThrow("Invalid input");
  await expect(index({ sender }, "remove")).resolves.toBe(status);
  expect(() => handlers.get(SIMILAR.search.channel)!({ sender }, {
    query: "test", source: "stepcode", origin: "all", invocationSurface: "all", visibility: "default", exclude: [],
  })).toThrow("Invalid input");
  expect(order).toEqual([]);
  confirmModelRemoval.mockResolvedValue(true);
  await index({ sender }, "remove");
  expect(applySettingsUpdate).toHaveBeenCalledWith({ semanticIndexEnabled: false });
  expect(order).toEqual(["disable", "remove"]);
  await index({ sender }, "retry");
  expect(similarSessions.indexPending).toHaveBeenCalledOnce();
  dispose();
  expect(handlers.size).toBe(0);
});
