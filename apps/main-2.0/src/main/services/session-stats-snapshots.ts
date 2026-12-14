import { HEALTH_MIN_TURNS, HEALTH_SAMPLE_SESSIONS } from "../../core/agent-observability-report";
import type { SqliteDatabase } from "../../core/sqlite/database";
import { SqliteSessionStatsRepository } from "../../core/sqlite/session-stats-repository";
import type { RecentAgentObservability, SessionStats, SessionStatsOptions, SessionStatsPeriod } from "../../core/types";

const SNAPSHOT_TTL_MS = 60_000;

/** Each worker owns one connection. All session edits, including background indexing, commit on other connections. */
export class SessionStatsSnapshots {
  private readonly repository: SqliteSessionStatsRepository;
  private readonly usage = new Map<SessionStatsPeriod, SessionStats>();
  private recent?: RecentAgentObservability;
  private version?: number;
  private validFrom = 0;
  private day = "";

  constructor(private readonly database: SqliteDatabase) {
    this.repository = new SqliteSessionStatsRepository(database);
  }

  private checkVersion(now: number): void {
    // Read before computing so a concurrent commit invalidates this result on the next request.
    const version = this.database.get<{ data_version: number }>("pragma data_version")!.data_version;
    const date = new Date(now);
    const day = `${date.toDateString()}:${date.getTimezoneOffset()}`;
    if (this.version === version && this.day === day && now >= this.validFrom && now - this.validFrom < SNAPSHOT_TTL_MS) return;
    this.usage.clear();
    this.recent = undefined;
    this.version = version;
    this.validFrom = now;
    this.day = day;
  }

  async getStats(options: SessionStatsOptions, fresh: boolean, now = Date.now()): Promise<SessionStats> {
    const { period } = options;
    if (options.includeObservability || options.origin !== "all" || options.dailyHistoryDays !== 365 || !options.excludeSubagents
      || (period !== "today" && period !== "sevenDay" && period !== "thirtyDay" && period !== "allTime")) {
      return this.repository.getStats(options, now);
    }
    this.checkVersion(now);
    if (fresh) this.usage.delete(period);
    const cached = this.usage.get(period);
    if (cached) return cached;
    const result = await this.repository.getStats(options, now);
    this.usage.set(period, result);
    return result;
  }

  async getRecentAgentObservability(fresh: boolean, now = Date.now()): Promise<RecentAgentObservability> {
    this.checkVersion(now);
    if (fresh) this.recent = undefined;
    return this.recent ??= await this.repository.getRecentAgentObservability({
      sessionsPerAgent: HEALTH_SAMPLE_SESSIONS,
      minTurns: HEALTH_MIN_TURNS,
      maxAgents: 3,
    }, now);
  }
}
