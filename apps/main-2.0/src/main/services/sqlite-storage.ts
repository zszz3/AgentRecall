import path from "node:path";
import {
  parseSqliteConnectionUrl,
  SqliteDatabase,
  type SqliteDatabaseOptions,
} from "../../core/sqlite/database";
import { SQLITE_MIGRATIONS } from "../../core/sqlite/schema";
import { SqliteTeamSessionRepository } from "../../core/sqlite/team-session-repository";
import type { TeamSessionRepository } from "../../core/storage/repositories";

export const SQLITE_DATABASE_FILENAME = "agent-recall.sqlite";

export function resolveSqliteDatabasePath(userDataPath: string): string {
  return path.join(userDataPath, SQLITE_DATABASE_FILENAME);
}

/** Connects a SQLite database handle from a `sqlite:<path>` connection URL. */
export function connectSqliteDatabase(
  connectionUrl: string,
  options: { applyMigrations?: boolean; cacheSizeKiB?: number } = {},
): SqliteDatabase {
  const filePath = parseSqliteConnectionUrl(connectionUrl);
  return SqliteDatabase.open(filePath, {
    migrations: options.applyMigrations ? SQLITE_MIGRATIONS : [],
    ...(options.cacheSizeKiB !== undefined ? { cacheSizeKiB: options.cacheSizeKiB } : {}),
  });
}

export class UnsupportedSqliteSearchError extends Error {}

/** Opens and initializes a SQLite database handle with the unified AgentRecall schema. */
export async function openInitializedSqliteDatabase(
  filePath: string,
  options: Omit<SqliteDatabaseOptions, "migrations"> = {},
): Promise<SqliteDatabase> {
  const database = SqliteDatabase.open(filePath, {
    ...options,
    migrations: SQLITE_MIGRATIONS,
  });
  try {
    // Existing indexes may have no pending migrations that exercise the tokenizer.
    database.exec("CREATE VIRTUAL TABLE temp.search_probe USING fts5(text, tokenize='trigram'); DROP TABLE temp.search_probe;");
    await database.initialize();
    return database;
  } catch (error) {
    await database.close();
    if (error instanceof Error && /^(no such module: fts5|no such tokenizer: trigram)$/i.test(error.message)) {
      throw new UnsupportedSqliteSearchError(`搜索后台使用的 Node.js ${process.version}（${process.execPath}）缺少 SQLite FTS5 或 trigram 分词器。请切换到支持两者的 Node.js 构建（如 22.22.3 或 24.24.0），再运行 agent-recall。`, { cause: error });
    }
    throw error;
  }
}

/** Creates the team-session cache repository for the active SQLite database handle. */
export function createTeamSessionRepository(database: SqliteDatabase): TeamSessionRepository {
  return new SqliteTeamSessionRepository(database);
}
