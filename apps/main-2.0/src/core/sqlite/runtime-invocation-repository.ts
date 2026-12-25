import type { SqliteDatabase } from "./database";

/** Settles Runtime invocations recorded by versions that still ran Agents; new ones are never written. */
export class SqliteRuntimeInvocationRepository {
  constructor(private readonly database: SqliteDatabase) {}

  /** Marks invocations left pending by a previous application process as failed. */
  async recoverPending(finishedAt: number): Promise<number> {
    const result = this.database.run(
      `
        UPDATE runtime_invocations
        SET status = 'failed',
            finished_at = ?,
            error = 'AgentRecall stopped before this Runtime invocation finished.'
        WHERE status = 'pending'
      `,
      Math.floor(finishedAt),
    );
    return result.changes;
  }
}
