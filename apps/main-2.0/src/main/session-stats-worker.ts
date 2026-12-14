import { parentPort, workerData } from "node:worker_threads";
import type { StatsRequest, StatsResponse } from "./services/session-stats-service";
import { SessionStatsSnapshots } from "./services/session-stats-snapshots";
import { connectSqliteDatabase } from "./services/sqlite-storage";

const port = parentPort;
if (!port || typeof workerData !== "string") throw new Error("Session statistics worker requires a database and parent port.");

// The usage repository maintains the existing daily rollup. Schema migrations belong to the search backend.
const database = connectSqliteDatabase(workerData, { cacheSizeKiB: 8192 });
const snapshots = new SessionStatsSnapshots(database);
port.on("message", async (request: StatsRequest | null) => {
  if (!request) {
    await database.close();
    port.close();
    return;
  }
  try {
    const result = request.type === "usage"
      ? await snapshots.getStats(request.options, request.fresh)
      : await snapshots.getRecentAgentObservability(request.fresh);
    port.postMessage({ id: request.id, result } satisfies StatsResponse);
  } catch (error) {
    port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies StatsResponse);
  }
});
