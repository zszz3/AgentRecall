import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { IndexStatus } from "../core/indexer";
import { isSqliteConnectionUrl } from "../core/sqlite/database";

export interface SessionDatabaseRuntime {
  connectionUrl: string;
  managed: boolean;
  stop(): Promise<void>;
}

export interface SessionBackendClientOptions {
  userDataPath?: string;
  packagePath?: string;
  nodePath?: string;
  homeDir?: string;
  desktopPid?: number;
  start?: boolean;
  timeoutMs?: number;
  /** HTTP deadline for `/session/refresh` before falling back to `/session/status` liveness tracking. */
  refreshTimeoutMs?: number;
  /** Maximum awake time a post-timeout `/session/status` recovery waits without index progress. */
  refreshStallTimeoutMs?: number;
}
interface BackendClientModule {
  requestSessionBackend(action: string, body?: unknown, options?: SessionBackendClientOptions): Promise<unknown>;
}

function currentPackagePath(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(directory, "bin", "session-backend-client.cjs"))) {
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error("独立搜索组件未安装，请更新 AgentRecall V2。");
    directory = parent;
  }
  return directory;
}

export function requestLocalSessionBackend(action: string, body: unknown = {}, options: SessionBackendClientOptions = {}): Promise<unknown> {
  const packagePath = options.packagePath ?? currentPackagePath();
  const client = createRequire(import.meta.url)(path.join(packagePath, "bin", "session-backend-client.cjs")) as BackendClientModule;
  return client.requestSessionBackend(action, body, { ...options, packagePath });
}

const leaseSchema = z.object({
  connectionUrl: z.string().refine(
    (url) => isSqliteConnectionUrl(url),
    "Expected a SQLite connection URL.",
  ),
  leaseId: z.string().regex(/^[a-f0-9]{64}$/),
});
const indexSchema = z.object({ running: z.boolean(), indexed: z.number(), skipped: z.number(), total: z.number(), lastIndexedAt: z.number().nullable(), error: z.string().nullable() });

export interface DesktopSessionBackend extends SessionDatabaseRuntime {
  refresh(retryFailures: boolean, onProgress: (status: IndexStatus) => void): Promise<IndexStatus>;
}

const REFRESH_HTTP_TIMEOUT_MS = 30 * 60_000;
const STATUS_POLL_INTERVAL_MS = 500;
const STATUS_POLL_TIMEOUT_MS = 5_000;
const DEFAULT_REFRESH_STALL_TIMEOUT_MS = 120_000;

function isRecoverableRefreshDrop(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === "ETIMEDOUT"
    || code === "ECONNRESET"
    || error.message.includes("timed out after")
    || error.message.includes("socket hang up")
  );
}

/** A desktop lease pins the shared service; stop releases only this client, never PostgreSQL. */
export async function connectDesktopSessionBackend(options: SessionBackendClientOptions & { onError(message: string): void }): Promise<DesktopSessionBackend> {
  const clientOptions = { ...options, desktopPid: process.pid };
  const request = (action: string, body: unknown = {}, start = true, timeoutMs?: number) =>
    requestLocalSessionBackend(action, body, {
      ...clientOptions,
      start,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  let lease = leaseSchema.parse(await request("attach"));
  const connectionUrl = lease.connectionUrl;
  let stopped = false;
  let renewing: Promise<void> | null = null;
  const renew = async () => {
    if (stopped || renewing) return;
    renewing = (async () => {
      let value: unknown;
      try { value = await request("attach", { leaseId: lease.leaseId }); }
      catch {
        // A crashed service has lost its in-memory lease. Reattach instead of
        // retaining the old ID; the owner still validates package and version.
        if (stopped) return;
        value = await request("attach");
      }
      lease = leaseSchema.parse(value);
      if (lease.connectionUrl !== connectionUrl) throw new Error("搜索数据库连接已改变，请重新启动 AgentRecall。");
    })().catch((error: unknown) => options.onError(error instanceof Error ? error.message : String(error))).finally(() => { renewing = null; });
    await renewing;
  };
  const timer = setInterval(() => { void renew(); }, 30_000);
  timer.unref();
  let stopping: Promise<void> | null = null;
  return {
    connectionUrl, managed: false,
    refresh: async (retryFailures, onProgress) => {
      if (stopped) throw new Error("桌面已断开搜索后台。");
      const readStatus = async () => {
        const value = await request("status", {}, false, STATUS_POLL_TIMEOUT_MS);
        return z.object({ indexStatus: indexSchema }).parse(value).indexStatus;
      };
      let polling: Promise<void> | null = null;
      const poll = () => {
        if (polling) return;
        polling = readStatus().then((status) => {
          onProgress(status);
        }).catch((error: unknown) => options.onError(error instanceof Error ? error.message : String(error))).finally(() => { polling = null; });
      };
      const progressTimer = setInterval(poll, STATUS_POLL_INTERVAL_MS);
      try {
        try {
          return indexSchema.parse(
            await request("refresh", { retryFailures }, true, options.refreshTimeoutMs ?? REFRESH_HTTP_TIMEOUT_MS),
          );
        } catch (error) {
          // Across macOS sleep/wake or multi-minute index scans, the long-held HTTP request can time out
          // even while the persistent session-backend is alive and actively advancing. Follow `/session/status`
          // until completion as long as the backend remains responsive and makes forward progress.
          if (stopped || !isRecoverableRefreshDrop(error)) throw error;
          let latest = await readStatus().catch(() => null);
          if (!latest) throw error;
          const stallTimeoutMs = options.refreshStallTimeoutMs ?? DEFAULT_REFRESH_STALL_TIMEOUT_MS;
          let lastProgressKey = `${latest.indexed}:${latest.skipped}:${latest.total}`;
          let lastProgressAt = Date.now();
          while (latest.running && !stopped) {
            onProgress(latest);
            await new Promise((resolve) => setTimeout(resolve, STATUS_POLL_INTERVAL_MS));
            latest = await readStatus();
            const progressKey = `${latest.indexed}:${latest.skipped}:${latest.total}`;
            if (progressKey !== lastProgressKey) {
              lastProgressKey = progressKey;
              lastProgressAt = Date.now();
            } else if (Date.now() - lastProgressAt >= stallTimeoutMs) {
              throw error;
            }
          }
          return latest;
        }
      } finally {
        clearInterval(progressTimer);
        await polling;
      }
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
      stopping ??= (async () => {
        await renewing;
        await request("release", { leaseId: lease.leaseId }, false);
      })();
      return stopping;
    },
  };
}
