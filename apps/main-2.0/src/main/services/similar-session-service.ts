import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { SqliteDatabase } from "../../core/sqlite/database";
import type {
  SemanticIndexStatus, SimilarIndexBatch, SimilarMatch, SimilarRequest, SimilarResult, SimilarWorkerRequest,
} from "../../shared/ipc/similar-sessions";
import { hasBge, installBge, type ModelFetch } from "./bge-model";

/** Questions embedded per worker request; a search waits for at most one batch. */
const INDEX_BATCH = 16;
/** The worker holds the model (~150 MB); it is released after this much inactivity. */
const IDLE_RELEASE_MS = 60_000;

/**
 * Owns the similar-session worker: the opt-in background question index and the searches that
 * read it. Worker requests run one at a time, so searches interleave with index batches.
 */
export class SimilarSessionService {
  private readonly directory: string;
  private worker: Worker | undefined;
  private idle: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private indexRun: { controller: AbortController; finished: Promise<void> } | undefined;
  private pending = false;
  private removal: Promise<void> | undefined;
  private stopped = false;
  private status: SemanticIndexStatus;

  constructor(private readonly deps: {
    mainDir: string;
    userDataPath: string;
    connectionUrl: string;
    appDatabase: SqliteDatabase;
    isEnabled(): boolean;
    publish(status: SemanticIndexStatus): void;
    fetchModel: ModelFetch;
  }) {
    this.directory = join(deps.userDataPath, "bge-small-zh-v1.5");
    this.status = { phase: deps.isEnabled() ? "indexing" : "off", done: 0, total: 0, installed: false };
  }

  async getStatus(): Promise<SemanticIndexStatus> {
    const status = this.status;
    if (status.phase === "off") {
      const installed = await hasBge(this.directory);
      if (this.status === status) this.status = { ...status, installed };
    }
    return this.status;
  }

  /** Starts or stops the background index to follow the `semanticIndexEnabled` setting. */
  settingsChanged(): void {
    if (this.stopped || this.removal) return;
    if (this.deps.isEnabled()) {
      this.indexPending();
      return;
    }
    void this.cancelIndex();
    this.publish({ phase: "off", done: 0, total: 0, installed: this.status.installed });
  }

  /** Embeds questions added since the last run; a run already in progress picks them up. */
  indexPending(): void {
    if (this.stopped || this.removal || !this.deps.isEnabled()) return;
    if (this.indexRun) {
      this.pending = true;
      return;
    }
    const controller = new AbortController();
    const finished = this.runIndex(controller.signal).finally(() => {
      this.indexRun = undefined;
      if (this.pending) {
        this.pending = false;
        this.indexPending();
      }
    });
    this.indexRun = { controller, finished };
  }

  search(request: SimilarRequest): Promise<SimilarResult> {
    return this.enqueue(async () => {
      const semantic = !this.removal && this.deps.isEnabled() && this.status.installed && this.status.done > 0;
      const matches = await this.send<SimilarMatch[]>({ type: "search", request, semantic });
      return { matches, semantic };
    });
  }

  /** Deletes the model and every vector. The caller disables the setting first. */
  remove(): Promise<void> {
    this.removal ??= this.cancelIndex().then(async () => {
      await this.deps.appDatabase.transaction(async (tx) => { tx.run("DELETE FROM question_embeddings"); });
      await rm(this.directory, { recursive: true, force: true });
      if (!this.stopped) this.publish({ phase: "off", done: 0, total: 0, installed: false });
    }).finally(() => { this.removal = undefined; });
    return this.removal;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([this.cancelIndex(), this.removal]);
  }

  private async cancelIndex(): Promise<void> {
    this.pending = false;
    this.indexRun?.controller.abort();
    await Promise.all([this.releaseWorker(), this.indexRun?.finished]);
  }

  private publish(status: SemanticIndexStatus): void {
    this.status = status;
    this.deps.publish(status);
  }

  private async runIndex(signal: AbortSignal): Promise<void> {
    let failure: "download" | "index" = "download";
    try {
      const installed = await hasBge(this.directory);
      signal.throwIfAborted();
      if (!installed) {
        this.publish({ ...this.status, phase: "downloading", failure: undefined });
        await installBge(this.directory, signal, this.deps.fetchModel);
        signal.throwIfAborted();
      }
      failure = "index";
      this.publish({ ...this.status, phase: "indexing", failure: undefined, installed: true });
      let previous: SimilarIndexBatch | undefined;
      for (;;) {
        signal.throwIfAborted();
        // A refresh after this dispatch may have landed past the worker's final snapshot.
        this.pending = false;
        previous = await this.enqueue(() => {
          signal.throwIfAborted();
          return this.send<SimilarIndexBatch>({ type: "index", limit: INDEX_BATCH, previous });
        });
        signal.throwIfAborted();
        const { done, total } = previous;
        if (done === total && this.pending) {
          previous = undefined;
          continue;
        }
        const ready = done === total;
        this.publish({ done, total, phase: ready ? "ready" : "indexing", installed: true });
        if (ready) return;
      }
    } catch (error) {
      // Disabling, removal and shutdown abort the run; they publish their own state.
      if (signal.aborted) return;
      this.pending = false;
      console.error(`Semantic index ${failure} failed: ${error instanceof Error ? error.message : String(error)}`);
      this.publish({ ...this.status, phase: "failed", failure });
    }
  }

  private enqueue<Result>(run: () => Promise<Result>): Promise<Result> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private send<Result>(message: SimilarWorkerRequest): Promise<Result> {
    if (this.stopped) return Promise.reject(new Error("Local similarity search stopped"));
    clearTimeout(this.idle);
    if (!this.worker) {
      const created = new Worker(join(this.deps.mainDir, "similar-session-worker.js"), {
        workerData: { connectionUrl: this.deps.connectionUrl, directory: this.directory },
      });
      created.once("exit", () => {
        if (this.worker === created) this.worker = undefined;
      });
      this.worker = created;
    }
    const worker = this.worker;
    return new Promise<Result>((resolve, reject) => {
      const cleanup = () => {
        worker.off("message", receive);
        worker.off("error", stopped);
        worker.off("exit", stopped);
        if (this.worker === worker) this.idle = setTimeout(() => void this.releaseWorker(), IDLE_RELEASE_MS);
      };
      const receive = (reply: { result: Result } | { error: string }) => {
        cleanup();
        if ("error" in reply) reject(new Error(reply.error));
        else resolve(reply.result);
      };
      const stopped = () => {
        cleanup();
        reject(new Error("Local similarity worker stopped"));
      };
      worker.on("message", receive);
      worker.once("error", stopped);
      worker.once("exit", stopped);
      worker.postMessage(message);
    });
  }

  private async releaseWorker(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) this.queue = Promise.all([this.queue, worker.terminate()]);
    await this.queue;
  }
}
