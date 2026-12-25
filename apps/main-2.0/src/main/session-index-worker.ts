import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { syncDefaultSessionsInBatches } from "../core/indexer";
import { redactConnectionText } from "../core/sqlite/database";
import { indexPendingHanTurns } from "../core/sqlite/han-search";
import { compactStorage } from "../core/sqlite/storage-compaction";
import { SessionStore } from "../core/session-store";
import { SessionIndexFailures } from "../core/session-index-failures";
import { createSessionIndexFailureLogger } from "./session-index-failure-log";
import { connectSqliteDatabase } from "./services/sqlite-storage";
import type { SessionIndexWorkerData, SessionIndexWorkerRequest, SessionIndexWorkerResponse } from "./session-index-worker-protocol";

const port = parentPort;
if (!port) throw new Error("Session index worker requires a parent port.");
const data = workerData as SessionIndexWorkerData;
const failures = new SessionIndexFailures();
const logger = createSessionIndexFailureLogger(data.userDataPath);
let running = false;
// Short enough that a refresh queued behind one step barely waits.
const COMPACTION_BUDGET_MS = 500;
const emit = (response: SessionIndexWorkerResponse): void => port.postMessage(response);

port.on("message", (request: SessionIndexWorkerRequest) => {
  if (running) {
    emit({ type: "error", requestId: request.requestId, error: "Session indexing is already running." });
    return;
  }
  running = true;
  void (async (): Promise<SessionIndexWorkerResponse> => {
    if (request.type === "compact") {
      const database = connectSqliteDatabase(data.connectionUrl, { cacheSizeKiB: 8_000 });
      try {
        const state = compactStorage(database, { budgetMs: COMPACTION_BUDGET_MS, reclaimSpace: request.reclaimSpace });
        return { type: "compacted", requestId: request.requestId, state };
      } finally {
        await database.close();
      }
    }
    // Main finishes schema initialization before starting this worker. Each run
    // owns its connections; the thread retains only failure backoff between runs.
    const database = connectSqliteDatabase(data.connectionUrl, { cacheSizeKiB: 8_000 });
    const store = new SessionStore(database, Promise.resolve(), path.join(data.userDataPath, "session-attachments"));
    try {
      const status = await syncDefaultSessionsInBatches(store, {
        batchSize: 50,
        timeBudgetMs: 8,
        loadOptions: request.loadOptions,
        failureState: failures,
        retryFailures: request.retryFailures,
        indexFailureLogPath: logger.logPath,
        logIndexFailure: logger.write,
        onProgress: (status) => {
          if (status.running) emit({ type: "progress", requestId: request.requestId, status });
        },
        onEnvironmentsChanged: () => emit({ type: "environments-changed", requestId: request.requestId }),
      });
      await indexPendingHanTurns(database);
      return { type: "result", requestId: request.requestId, status };
    } finally {
      await store.close();
    }
  })().then((response) => {
    running = false;
    emit(response);
  }, (error: unknown) => {
    running = false;
    emit({ type: "error", requestId: request.requestId,
      error: redactConnectionText(error instanceof Error ? error.message : String(error)) });
  });
});
