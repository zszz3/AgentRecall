import { parentPort, workerData } from "node:worker_threads";
import { SqliteObservabilityIssuesRepository } from "../core/sqlite/observability-issues-repository";
import type { StatsRequest, StatsResponse } from "./services/session-stats-service";
import { SessionStatsSnapshots } from "./services/session-stats-snapshots";
import { connectSqliteDatabase } from "./services/sqlite-storage";

const port = parentPort;
if (!port || typeof workerData !== "string") throw new Error("Session statistics worker requires a database and parent port.");

// The usage repository maintains the existing daily rollup. Schema migrations belong to the search backend.
const database = connectSqliteDatabase(workerData, { cacheSizeKiB: 8192 });
const snapshots = new SessionStatsSnapshots(database);
const issues = new SqliteObservabilityIssuesRepository(database);

function answer(request: StatsRequest) {
  switch (request.type) {
    case "usage":
      return snapshots.getStats(request.options, request.fresh);
    case "recent":
      return snapshots.getRecentAgentObservability(request.fresh);
    case "issues":
      return issues.list(request.scope);
    case "issueSteps":
      return issues.steps(request);
  }
}

port.on("message", async (request: StatsRequest | null) => {
  if (!request) {
    await database.close();
    port.close();
    return;
  }
  try {
    port.postMessage({ id: request.id, result: await answer(request) } satisfies StatsResponse);
  } catch (error) {
    port.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) } satisfies StatsResponse);
  }
});
