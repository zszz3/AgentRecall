import type { UsageQuotaSnapshot } from "../../core/types";
import { QUOTA_IPC, type PoolAccountQuotaSnapshot } from "../../shared/ipc/quota";
import { registerIpcHandler, type IpcMainRegistrar } from "./register-ipc-handler";

export interface QuotaIpcService {
  getSnapshot(force: boolean): Promise<UsageQuotaSnapshot>;
  getPoolSnapshot(force: boolean): Promise<PoolAccountQuotaSnapshot>;
}

export function registerQuotaIpc(ipc: IpcMainRegistrar, service: QuotaIpcService): () => void {
  const offGet = registerIpcHandler(ipc, QUOTA_IPC.get, (_event, force) => service.getSnapshot(force));
  const offPool = registerIpcHandler(ipc, QUOTA_IPC.pool, (_event, force) => service.getPoolSnapshot(force));
  return () => {
    offGet();
    offPool();
  };
}
