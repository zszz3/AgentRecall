import { EventEmitter } from "node:events";
import type { Client, ConnectConfig } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryStore } from "../../core/sqlite/test-session-store";
import { SshCommandService } from "./ssh-command-service";

describe("SSH collection command limits", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["timeout", "buffer", "exit", "channel error"] as const)("enforces password SSH %s limits and hides partial session output", async (failure) => {
    vi.useFakeTimers();
    const store = createInMemoryStore();
    const environment = await store.upsertEnvironment({ kind: "ssh", label: "synthetic", host: "test.invalid", user: "tester", authMode: "password" });
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), end: vi.fn() });
    const client = Object.assign(new EventEmitter(), {
      connect: vi.fn((_config: ConnectConfig) => queueMicrotask(() => client.emit("ready"))),
      exec: vi.fn((_command: string, callback: (error: null, stream: typeof channel) => void) => callback(null, channel)),
      end: vi.fn(),
    });
    const service = new SshCommandService({
      getPassword: () => "synthetic-password",
      createClient: () => client as unknown as Client,
      loadKnownHostKeys: async () => new Set(["synthetic-key"]),
    });
    try {
      const result = service.run(environment, "synthetic collector", { timeout: 600_000, maxBuffer: 1024 * 1024, redactOutput: true });
      const message = result.then(() => "unexpected success", (error: Error) => error.message);
      await vi.waitFor(() => expect(client.exec).toHaveBeenCalledOnce());
      channel.emit("data", Buffer.from('{"firstQuestion":"private-session"'));
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(600_000);
      else if (failure === "buffer") channel.stderr.emit("data", Buffer.alloc(1024 * 1024, "x"));
      else if (failure === "channel error") channel.emit("error", new Error("private-channel-error"));
      else {
        channel.stderr.emit("data", "private-stderr");
        channel.emit("exit", 1);
        channel.emit("close");
      }
      expect(await message).toMatch(failure === "timeout" ? /600s/ : failure === "buffer" ? /1 MiB/ : failure === "exit" ? /exit code 1/ : /sync failed/);
      expect(await message).toContain("payload output is hidden");
      expect(await message).not.toMatch(/private-|synthetic-password/);
      expect(client.end).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await store.close();
    }
  });
});
