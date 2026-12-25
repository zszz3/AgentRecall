import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ObservabilityIssueReport, ObservabilityIssueScope, ObservabilityIssueSteps } from "../../core/observability-issues";
import type { RecentAgentObservability, SessionStats, SessionStatsOptions } from "../../core/types";

export type StatsRequest = { id: number } & (
  | { type: "usage"; options: SessionStatsOptions; fresh: boolean }
  | { type: "recent"; fresh: boolean }
  | { type: "issues"; scope: ObservabilityIssueScope }
  | { type: "issueSteps"; turnId: string; spanId: string | null }
);
type StatsResult = SessionStats | RecentAgentObservability | ObservabilityIssueReport | ObservabilityIssueSteps;
export type StatsResponse = { id: number } & (
  | { result: StatsResult }
  | { error: string }
);
/** Steps are only read from a loaded problem list, so they can share its worker. */
type WorkerLane = "usage" | "recent" | "issues";

interface PendingQuery {
  worker: Worker;
  resolve(result: StatsResult): void;
  reject(error: Error): void;
}

const DEFAULT_STATS_WORKER_IDLE_MS = 300_000;

/** These queries do synchronous SQLite work, so each lane has a worker and none queues behind another. */
export class SessionStatsService {
  private readonly workers = new Map<WorkerLane, Worker>();
  private readonly idleTimers = new Map<WorkerLane, NodeJS.Timeout>();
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
    if (!("agents" in result) || "issues" in result) throw new Error("Unexpected recent agents response.");
    return result;
  }

  async listObservabilityIssues(scope: ObservabilityIssueScope): Promise<ObservabilityIssueReport> {
    const result = await this.query({ id: ++this.nextId, type: "issues", scope });
    if (!("issues" in result)) throw new Error("Unexpected problem list response.");
    return result;
  }

  async getObservabilityIssueSteps(target: { turnId: string; spanId: string | null }): Promise<ObservabilityIssueSteps> {
    const result = await this.query({ id: ++this.nextId, type: "issueSteps", ...target });
    if (!("steps" in result)) throw new Error("Unexpected steps response.");
    return result;
  }

  private clearIdleTimer(type: WorkerLane): void {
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

  private scheduleIdleRetire(type: WorkerLane, worker: Worker): void {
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

  private query(request: StatsRequest): Promise<StatsResult> {
    const lane = request.type === "issueSteps" ? "issues" : request.type;
    return new Promise((resolve, reject) => {
      if (this.stopping) throw new Error("Session statistics stopped.");
      this.clearIdleTimer(lane);
      const worker = this.workers.get(lane) ?? this.start(lane);
      worker.postMessage(request);
      this.pending.set(request.id, { worker, resolve, reject });
    });
  }

  private start(type: WorkerLane): Worker {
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
