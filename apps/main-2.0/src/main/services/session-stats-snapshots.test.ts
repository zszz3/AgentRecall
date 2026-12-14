import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SqliteDatabase } from "../../core/sqlite/database";
import { openInitializedSqliteDatabase } from "./sqlite-storage";
import { SessionStatsSnapshots } from "./session-stats-snapshots";

it("reuses each workbench period until refresh, a database commit, expiry or midnight", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workbench-stats-"));
  const path = join(dir, "stats.sqlite");
  const writer = await openInitializedSqliteDatabase(path);
  const reader = SqliteDatabase.open(path);
  try {
    const snapshots = new SessionStatsSnapshots(reader);
    const options = { period: "allTime", dailyHistoryDays: 365, origin: "all", excludeSubagents: true } as const;
    const now = new Date(2026, 2, 10, 23, 58, 50).getTime();
    const load = (ms: number, fresh = false) => snapshots.getStats(options, fresh, now + ms);
    const first = await load(0);
    expect(first.total.sessionCount).toBe(0);
    expect((await snapshots.getStats({ ...options, period: "today" }, false, now)).range.period).toBe("today");
    expect((await load(1)).range.until).toBe(now);
    expect((await load(2, true)).range.until).toBe(now + 2);
    writer.run(`insert into sessions (session_key, raw_id, source, environment_id, project_path, file_path,
      original_title, first_question, started_at, file_mtime_ms, file_size, indexed_at)
      values ('s', 's', 'codex-cli', 'local', '', 'test', '', '', ?, ?, 1, ?)`, now, now, now);
    expect((await load(3)).total.sessionCount).toBe(1);
    expect((await load(61_000)).range.until).toBe(now + 61_000);
    expect((await load(71_000)).range.until).toBe(now + 71_000);
  } finally {
    await reader.close();
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
