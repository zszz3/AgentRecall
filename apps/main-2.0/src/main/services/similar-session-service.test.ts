import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SqliteDatabase } from "../../core/sqlite/database";
import type { SemanticIndexStatus, SimilarRequest } from "../../shared/ipc/similar-sessions";
import { encoderVersion, type ModelFetch } from "./bge-model";
import { SimilarSessionService } from "./similar-session-service";

// Stands in for the built worker: 40 questions indexed in requested batches, searches echo their mode.
const fakeWorker = `const { parentPort } = require("node:worker_threads");
let done = 0;
parentPort.on("message", (message) => parentPort.postMessage(message.type === "index"
  ? { result: { done: done = Math.min(40, done + message.limit), total: 40 } }
  : { result: [message.semantic] }));`;

let root: string;
let db: SqliteDatabase;
let enabled: boolean;
let statuses: SemanticIndexStatus[];
let service: SimilarSessionService;
let fetchModel: ModelFetch;
const model = () => join(root, "bge-small-zh-v1.5");
const request: SimilarRequest = { query: "q", origin: "all", invocationSurface: "all", visibility: "default", exclude: [] };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "similar-service-"));
  await writeFile(join(root, "similar-session-worker.js"), fakeWorker);
  db = SqliteDatabase.open(":memory:");
  db.exec("CREATE TABLE question_embeddings (id INTEGER); INSERT INTO question_embeddings VALUES (1)");
  enabled = true;
  statuses = [];
  service = new SimilarSessionService({
    mainDir: root, userDataPath: root, connectionUrl: "sqlite::memory:", appDatabase: db,
    isEnabled: () => enabled, publish: status => statuses.push(status), fetchModel: (url, init) => fetchModel(url, init),
  });
});

afterEach(async () => {
  await service.stop();
  await db.close();
  await rm(root, { recursive: true, force: true });
});

const settled = (phase: SemanticIndexStatus["phase"]) => vi.waitFor(() => {
  expect(statuses.at(-1)?.phase).toBe(phase);
}, { timeout: 5_000 });

it("reports a failed download, then indexes in the background once the model is present", async () => {
  fetchModel = async () => new Response("truncated");
  service.indexPending();
  await settled("failed");
  expect(statuses.map(status => status.phase)).toEqual(["downloading", "failed"]);
  expect(statuses.at(-1)).toMatchObject({ failure: "download", installed: false });
  expect(await readdir(model())).toEqual([]);
  expect(await service.search(request)).toEqual({ matches: [false], semantic: false });

  await mkdir(join(model(), encoderVersion.split(":")[1]));
  service.indexPending();
  await settled("ready");
  expect(statuses.at(-1)).toEqual({ phase: "ready", done: 40, total: 40, installed: true });
  expect(statuses.filter(status => status.phase === "indexing").length).toBeGreaterThan(1);
  expect(await service.search(request)).toEqual({ matches: [true], semantic: true });

  enabled = false;
  service.settingsChanged();
  expect(statuses.at(-1)).toEqual({ phase: "off", done: 0, total: 0, installed: true });
  expect(await service.search(request)).toEqual({ matches: [false], semantic: false });
  await service.remove();
  expect(statuses.at(-1)).toEqual({ phase: "off", done: 0, total: 0, installed: false });
  expect(db.get("SELECT * FROM question_embeddings")).toBeUndefined();
  await expect(readdir(model())).rejects.toMatchObject({ code: "ENOENT" });
});

it("discards an obsolete model check and resumes a rapid re-enable", async () => {
  await mkdir(join(model(), encoderVersion.split(":")[1]), { recursive: true });
  service.indexPending();
  enabled = false;
  service.settingsChanged();
  enabled = true;
  service.settingsChanged();
  await settled("ready");
  expect(statuses.map(status => status.phase)).toEqual(["off", "indexing", "indexing", "indexing", "ready"]);
});

it("does not publish a late model check or restart during removal", async () => {
  await mkdir(join(model(), encoderVersion.split(":")[1]), { recursive: true });
  service.indexPending();
  enabled = false;
  service.settingsChanged();
  const removal = service.remove();
  enabled = true;
  service.settingsChanged();
  await removal;
  await service.stop();
  expect(statuses.map(status => status.phase)).toEqual(["off", "off"]);
  expect(db.get("SELECT * FROM question_embeddings")).toBeUndefined();
});

it("serves a queued search before rechecking a refresh during the final batch", async () => {
  await mkdir(join(model(), encoderVersion.split(":")[1]), { recursive: true });
  await writeFile(join(root, "similar-session-worker.js"), `
    const { parentPort, workerData, BroadcastChannel } = require("node:worker_threads");
    const gate = new BroadcastChannel(workerData.directory);
    let batches = 0;
    parentPort.on("message", message => {
      if (message.type === "search") return parentPort.postMessage({ result: [batches] });
      const reply = () => parentPort.postMessage({ result: { done: batches, total: batches } });
      if (++batches > 1) return reply();
      gate.onmessage = reply;
      gate.postMessage("snapshot");
    });`);
  const gate = new BroadcastChannel(model());
  try {
    const snapshot = once(gate, "message", { signal: AbortSignal.timeout(3000) });
    service.indexPending();
    await snapshot;
    service.indexPending();
    const search = service.search(request);
    gate.postMessage("finish");
    expect((await search).matches).toEqual([1]);
    await settled("ready");
    expect(statuses.filter(status => status.phase === "ready").map(status => status.done)).toEqual([2]);
  } finally {
    gate.close();
  }
});

it("terminates a blocked batch before restarting and never restarts after shutdown", async () => {
  await mkdir(join(model(), encoderVersion.split(":")[1]), { recursive: true });
  const worker = join(root, "similar-session-worker.js");
  await writeFile(worker, `require("node:worker_threads").parentPort.on("message", () =>
    require("node:fs").writeFileSync(require("node:path").join(__dirname, "started"), ""));`);
  service.indexPending();
  await vi.waitFor(async () => expect(await readdir(root)).toContain("started"));
  await writeFile(worker, fakeWorker);
  enabled = false;
  service.settingsChanged();
  enabled = true;
  service.settingsChanged();
  await settled("ready");
  expect(statuses.map(status => status.phase).slice(0, 3)).toEqual(["indexing", "off", "indexing"]);
  service.indexPending();
  await service.stop();
  service.settingsChanged();
  expect(statuses.at(-1)?.phase).toBe("ready");
});

it.each([false, true])("cancels an in-flight download (re-enable: %s)", async reopen => {
  let started!: () => void;
  const fetching = new Promise<void>(resolve => { started = resolve; });
  fetchModel = (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started();
  });
  service.indexPending();
  await fetching;
  if (reopen) await mkdir(join(model(), encoderVersion.split(":")[1]));
  enabled = false;
  service.settingsChanged();
  if (reopen) {
    enabled = true;
    service.settingsChanged();
    await settled("ready");
    expect(statuses.map(status => status.phase).slice(0, 3)).toEqual(["downloading", "off", "indexing"]);
  } else {
    await service.stop();
    expect(statuses.map(status => status.phase)).toEqual(["downloading", "off"]);
    expect(await readdir(model())).toEqual([]);
  }
});
