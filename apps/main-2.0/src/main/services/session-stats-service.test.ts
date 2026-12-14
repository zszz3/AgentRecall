import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionStatsService } from "./session-stats-service";

it("recovers from worker exit and rejects outstanding and future reads on shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "stats-worker-"));
  const script = join(root, "session-stats-worker.js");
  const service = new SessionStatsService(root, "sqlite::memory:");
  try {
    await writeFile(script, "process.exit(1)");
    await expect(service.getRecentAgentObservability()).rejects.toThrow(/exited/);
    await writeFile(script, `
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', request => {
        if (!request) parentPort.close();
        else if (request.type === 'recent') parentPort.postMessage({ id: request.id, result: { agents: [] } });
      });
    `);
    await expect(service.getRecentAgentObservability()).resolves.toEqual({ agents: [] });
    const pending = expect(service.getStats({})).rejects.toThrow(/stopped/);
    await service.stop();
    await pending;
    await expect(service.getRecentAgentObservability()).rejects.toThrow(/stopped/);
  } finally {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  }
});
