import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import type { IndexStatus } from "../../core/indexer";
import type { StorageCompactionState } from "../../core/sqlite/storage-compaction";
import type { SessionIndexWorkerData, SessionIndexWorkerOptions, SessionIndexWorkerRequest, SessionIndexWorkerResponse } from "../session-index-worker-protocol";

interface IndexHandlers {
  onProgress(status: IndexStatus): void;
  onEnvironmentsChanged(): void;
}

const DEFAULT_INDEX_WORKER_IDLE_MS = 45_000;

export class LocalSessionIndexService {
  private worker: Worker | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private nextRequestId = 0;
  private pending: {
    requestId: number;
    onMessage(message: SessionIndexWorkerResponse): void;
    reject(error: Error): void;
  } | null = null;
  private compaction: Promise<StorageCompactionState> | null = null;
  /** The worker keeps per-file failure backoff, so it must outlive idle periods while any exist. */
  private hasIndexFailures = false;
  private stopped = false;
  private stopping: Promise<void> | null = null;
  private readonly retiring = new Set<Promise<number>>();

  constructor(
    private readonly workerPath: string,
    private readonly data: SessionIndexWorkerData,
    private readonly idleTimeoutMs = DEFAULT_INDEX_WORKER_IDLE_MS,
  ) {}

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleRetire(worker: Worker): void {
    this.clearIdleTimer();
    if (this.stopped || this.idleTimeoutMs <= 0 || this.worker !== worker || this.pending) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.stopped || this.worker !== worker || this.pending) return;
      this.worker = null;
      worker.removeAllListeners();
      const termination = worker.terminate();
      this.retiring.add(termination);
      void termination.then(() => this.retiring.delete(termination), () => this.retiring.delete(termination));
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  run(loadOptions: SessionIndexWorkerOptions, retryFailures: boolean, handlers: IndexHandlers): Promise<IndexStatus> {
    if (this.stopped) return Promise.reject(new Error("Session indexing has stopped."));
    if (this.compaction) {
      const retry = () => this.run(loadOptions, retryFailures, handlers);
      return this.compaction.then(retry, retry);
    }
    return this.send<IndexStatus>((requestId) => ({ type: "index", requestId, loadOptions, retryFailures }), (message, resolve) => {
      if (message.type === "progress") handlers.onProgress(message.status);
      else if (message.type === "environments-changed") handlers.onEnvironmentsChanged();
      else if (message.type === "result") {
        this.hasIndexFailures = message.status.error !== null;
        resolve(message.status);
      }
    });
  }

  /** Runs one compaction step on the worker, so it never competes with indexing for the write lock. */
  compact(reclaimSpace: boolean): Promise<StorageCompactionState> {
    if (this.stopped) return Promise.reject(new Error("Session indexing has stopped."));
    const compaction = this.send<StorageCompactionState>((requestId) => ({ type: "compact", requestId, reclaimSpace }), (message, resolve) => {
      if (message.type === "compacted") resolve(message.state);
    }).finally(() => { if (this.compaction === compaction) this.compaction = null; });
    this.compaction = compaction;
    return compaction;
  }

  private send<Result>(
    createRequest: (requestId: number) => SessionIndexWorkerRequest,
    onMessage: (message: SessionIndexWorkerResponse, resolve: (result: Result) => void) => void,
  ): Promise<Result> {
    if (this.pending) return Promise.reject(new Error("Session indexing is already running."));
    this.clearIdleTimer();
    const requestId = ++this.nextRequestId;
    return new Promise((resolve, reject) => {
      this.pending = { requestId, onMessage: (message) => onMessage(message, resolve), reject };
      try {
        if (!this.worker) {
          const worker = new Worker(pathToFileURL(this.workerPath), { workerData: this.data });
          this.worker = worker;
          worker.on("message", (message: SessionIndexWorkerResponse) => {
            if (this.worker !== worker || this.pending?.requestId !== message.requestId) return;
            const pending = this.pending;
            if (message.type === "error") {
              this.pending = null;
              pending.reject(new Error(message.error));
              return;
            }
            const settled = message.type === "result" || message.type === "compacted";
            if (settled) this.pending = null;
            pending.onMessage(message);
            if (settled && !this.hasIndexFailures) this.scheduleIdleRetire(worker);
          });
          worker.once("error", (error) => this.fail(worker, error));
          worker.once("exit", (code) => {
            if (this.worker !== worker) return;
            this.fail(worker, new Error(`Session index worker exited unexpectedly (code ${code}).`));
          });
        }
        this.worker.postMessage(createRequest(requestId));
      } catch (error) {
        this.pending = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.clearIdleTimer();
    if (this.worker) this.fail(this.worker, new Error("Session indexing has stopped."));
    // Termination closes the worker's sockets: PostgreSQL rolls back any open
    // transaction. Await it before the app stops its embedded database process.
    this.stopping = Promise.all([...this.retiring]).then(() => undefined);
    return this.stopping;
  }

  private fail(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.clearIdleTimer();
    const pending = this.pending;
    this.pending = null;
    const termination = worker.terminate();
    this.retiring.add(termination);
    void termination.then(() => this.retiring.delete(termination), () => this.retiring.delete(termination));
    pending?.reject(error);
  }
}
