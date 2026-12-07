import type { IpcRenderer, IpcRendererEvent } from "electron";
import type { UsageQuotaSnapshot } from "../core/types";
import { QUOTA_EVENTS, QUOTA_IPC, type PoolAccountQuotaSnapshot } from "../shared/ipc/quota";

export type QuotaIpcRenderer = Pick<IpcRenderer, "invoke" | "on" | "removeListener">;

export function createQuotaApi(ipc: QuotaIpcRenderer) {
  return {
    getQuotas: (force = false): Promise<UsageQuotaSnapshot> =>
      ipc.invoke(QUOTA_IPC.get.channel, force),
    getPoolQuotas: (force = false): Promise<PoolAccountQuotaSnapshot> =>
      ipc.invoke(QUOTA_IPC.pool.channel, force),
    onQuotaUpdated: (callback: (snapshot: UsageQuotaSnapshot) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, snapshot: UsageQuotaSnapshot) => callback(snapshot);
      ipc.on(QUOTA_EVENTS.updated, listener);
      return () => ipc.removeListener(QUOTA_EVENTS.updated, listener);
    },
    onPoolQuotaUpdated: (callback: (snapshot: PoolAccountQuotaSnapshot) => void): (() => void) => {
      const listener = (_event: IpcRendererEvent, snapshot: PoolAccountQuotaSnapshot) => callback(snapshot);
      ipc.on(QUOTA_EVENTS.poolUpdated, listener);
      return () => ipc.removeListener(QUOTA_EVENTS.poolUpdated, listener);
    },
  };
}

export type QuotaApi = ReturnType<typeof createQuotaApi>;
