import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { RecentAgentObservability, SessionStats, SessionStatsOptions } from "../../core/types";

export type StatsRequest = { id: number; fresh: boolean } & (
  | { type: "usage"; options: SessionStatsOptions }
  | { type: "recent" }
);
export type StatsResponse = { id: number } & (
  | { result: SessionStats | RecentAgentObservability }
  | { error: string }
);

interface PendingQuery {
  worker: Worker;
  resolve(result: SessionStats | RecentAgentObservability): void;
  reject(error: Error): void;
}

const DEFAULT_STATS_WORKER_IDLE_MS = 300_000;

/** The two queries do synchronous SQLite work and must not queue behind one another. */
export class SessionStatsService {
  private readonly workers = new Map<StatsRequest["type"], Worker>();
  private readonly idleTimers = new Map<StatsRequest["type"], NodeJS.Timeout>();
  private readonly pending = new Map<number, PendingQuery>();
  private nextId = 0;
  private stopping?: Promise<void>;

  constructor(
    private readonly mainDir: string,
    private readonly connectionUrl: string,
    private readonly idleTimeoutMs = DEFAULT_STATS_WORKER_IDLE_MS,
  ) {}

  async getStats(options: SessionStatsOptions, fresh = false): Promise<SessionStats> {
    const result = await this.query({ id: ++this.nextId, type: "usage", options, fresh });
    if (!("total" in result)) throw new Error("Unexpected usage response.");
    return result;
  }

  async getRecentAgentObservability(fresh = false): Promise<RecentAgentObservability> {
    const result = await this.query({ id: ++this.nextId, type: "recent", fresh });
    if (!("agents" in result)) throw new Error("Unexpected recent agents response.");
    return result;
  }

  private clearIdleTimer(type: StatsRequest["type"]): void {
    const timer = this.idleTimers.get(type);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(type);
    }
  }

  private hasPendingFor(worker: Worker): boolean {
    for (const query of this.pending.values()) {
      if (query.worker === worker) return true;
    }
    return false;
  }

  private scheduleIdleRetire(type: StatsRequest["type"], worker: Worker): void {
    this.clearIdleTimer(type);
    if (this.stopping || this.idleTimeoutMs <= 0 || this.workers.get(type) !== worker || this.hasPendingFor(worker)) {
      return;
    }
    const timer = setTimeout(() => {
      this.idleTimers.delete(type);
      if (this.stopping || this.workers.get(type) !== worker || this.hasPendingFor(worker)) return;
      this.workers.delete(type);
      const killTimer = setTimeout(() => { void worker.terminate(); }, 2_000);
      killTimer.unref();
      worker.once("exit", () => clearTimeout(killTimer));
      try {
        worker.postMessage(null);
      } catch {
        clearTimeout(killTimer);
        void worker.terminate();
      }
    }, this.idleTimeoutMs);
    timer.unref();
    this.idleTimers.set(type, timer);
  }

  private query(request: StatsRequest): Promise<SessionStats | RecentAgentObservability> {
    return new Promise((resolve, reject) => {
      if (this.stopping) throw new Error("Session statistics stopped.");
      this.clearIdleTimer(request.type);
      const worker = this.workers.get(request.type) ?? this.start(request.type);
      worker.postMessage(request);
      this.pending.set(request.id, { worker, resolve, reject });
    });
  }

  private start(type: StatsRequest["type"]): Worker {
    const worker = new Worker(join(this.mainDir, "session-stats-worker.js"), { workerData: this.connectionUrl });
    this.workers.set(type, worker);
    worker.on("message", (response: StatsResponse) => {
      const pending = this.pending.get(response.id);
      if (pending?.worker !== worker) return;
      this.pending.delete(response.id);
      if ("error" in response) pending.reject(new Error(response.error));
      else pending.resolve(response.result);
      this.scheduleIdleRetire(type, worker);
    });
    const fail = (error: Error) => {
      if (this.workers.get(type) === worker) {
        this.workers.delete(type);
        this.clearIdleTimer(type);
      }
      for (const [id, query] of this.pending) {
        if (query.worker !== worker) continue;
        this.pending.delete(id);
        query.reject(error);
      }
    };
    worker.once("error", fail);
    worker.once("exit", code => fail(new Error(`Session statistics worker exited (${code}).`)));
    return worker;
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    for (const type of this.idleTimers.keys()) this.clearIdleTimer(type);
    for (const query of this.pending.values()) query.reject(new Error("Session statistics stopped."));
    this.pending.clear();
    const activeWorkers = [...this.workers.values()];
    this.workers.clear();
    this.stopping = Promise.all(activeWorkers.map(worker => new Promise<void>(resolve => {
      // A busy connection may be waiting on another writer during quit.
      const timeout = setTimeout(() => void worker.terminate(), 2_000);
      worker.once("exit", () => { clearTimeout(timeout); resolve(); });
      worker.postMessage(null);
    }))).then(() => undefined);
    return this.stopping;
  }
}
