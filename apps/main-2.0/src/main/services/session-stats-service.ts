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

/** The two queries do synchronous SQLite work and must not queue behind one another. */
export class SessionStatsService {
  private readonly workers = new Map<StatsRequest["type"], Worker>();
  private readonly pending = new Map<number, PendingQuery>();
  private nextId = 0;
  private stopping?: Promise<void>;

  constructor(private readonly mainDir: string, private readonly connectionUrl: string) {}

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

  private query(request: StatsRequest): Promise<SessionStats | RecentAgentObservability> {
    return new Promise((resolve, reject) => {
      if (this.stopping) throw new Error("Session statistics stopped.");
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
    });
    const fail = (error: Error) => {
      if (this.workers.get(type) === worker) this.workers.delete(type);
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
    for (const query of this.pending.values()) query.reject(new Error("Session statistics stopped."));
    this.pending.clear();
    this.stopping = Promise.all([...this.workers.values()].map(worker => new Promise<void>(resolve => {
      // A busy connection may be waiting on another writer during quit.
      const timeout = setTimeout(() => void worker.terminate(), 2_000);
      worker.once("exit", () => { clearTimeout(timeout); resolve(); });
      worker.postMessage(null);
    }))).then(() => undefined);
    return this.stopping;
  }
}
