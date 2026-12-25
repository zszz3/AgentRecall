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

it("hibernates idle stats workers automatically and respawns cleanly on later queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "stats-worker-idle-"));
  const script = join(root, "session-stats-worker.js");
  const service = new SessionStatsService(root, "sqlite::memory:", 30);
  try {
    await writeFile(script, `
      const { parentPort, threadId } = require('node:worker_threads');
      parentPort.on('message', request => {
        if (!request) parentPort.close();
        else parentPort.postMessage({ id: request.id, result: { agents: [{ harnessId: String(threadId) }] } });
      });
    `);
    const first = await service.getRecentAgentObservability();
    const secondImmediate = await service.getRecentAgentObservability();
    expect(secondImmediate.agents[0]?.harnessId).toBe(first.agents[0]?.harnessId);

    await new Promise((resolve) => setTimeout(resolve, 90));
    const afterHibernate = await service.getRecentAgentObservability();
    expect(afterHibernate.agents[0]?.harnessId).not.toBe(first.agents[0]?.harnessId);
  } finally {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("answers problem lists and their steps from one worker, apart from usage queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "stats-worker-issues-"));
  const service = new SessionStatsService(root, "sqlite::memory:");
  try {
    await writeFile(join(root, "session-stats-worker.js"), `
      const { parentPort, threadId } = require('node:worker_threads');
      parentPort.on('message', request => {
        if (!request) return parentPort.close();
        const result = request.type === 'issues' ? { issues: [], sessionTitles: { thread: String(threadId) }, agents: [] }
          : request.type === 'issueSteps' ? { question: threadId + ':' + request.turnId + ':' + request.spanId, steps: [] }
            : { total: threadId };
        parentPort.postMessage({ id: request.id, result });
      });
    `);
    const usage = await service.getStats({});
    const { sessionTitles } = await service.listObservabilityIssues("thirtyDay");
    expect(sessionTitles.thread).not.toBe(String(usage.total));
    const { question } = await service.getObservabilityIssueSteps({ turnId: "turn", spanId: "span" });
    expect(question).toBe(`${sessionTitles.thread}:turn:span`);
  } finally {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  }
});
