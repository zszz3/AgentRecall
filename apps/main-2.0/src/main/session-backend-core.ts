import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defaultSettings, mergeAppSettings, type AppSettings } from "../core/platform";
import { OPTIONAL_SESSION_SOURCE_DESCRIPTORS, sessionSourcesForOptionalSetting } from "../core/session-sources";
import type { IndexStatus } from "../core/indexer";
import { redactConnectionText, toSqliteConnectionUrl, type SqliteDatabase } from "../core/sqlite/database";
import { SessionStore } from "../core/session-store";
import { isLocalSessionStorage, isSharedSessionSourceDatabase } from "../core/session-environment";
import type { SessionSearchResult } from "../core/types";
import { createIndexRunCoordinator } from "../core/index-run-coordinator";
import { WorkspaceError, WorkspaceService } from "@agentrecall/workspace-core";
import { ResourceRequestError, ResourceSearchService } from "./services/resource-search-service";
import { LocalSessionIndexService } from "./services/local-session-index-service";
import {
  openInitializedSqliteDatabase,
  resolveSqliteDatabasePath,
} from "./services/sqlite-storage";
import type { SessionIndexWorkerOptions } from "./session-index-worker-protocol";
import { SessionBackendRequestError, type KnowledgeAction, type SessionBackend } from "./session-backend-host";
import { searchLocalKnowledge } from "./session-backend-search";
import { parseReadRequest } from "../core/session-read-request";

const searchInput = z.object({
  query: z.string().trim().max(1000).default(""),
  scope: z.literal("local").optional(),
  source: z.string().max(100).optional(), project: z.string().max(32768).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  callerSessionIds: z.array(z.string().min(1).max(256)).max(3).optional(),
}).strict();
const readInput = z.object({
  sessionKey: z.string().trim().min(1).max(4096),
  indexVersion: z.string().min(1).max(128).optional(),
  offset: z.number().int().min(0).max(200000).default(0),
  maxMessages: z.number().int().min(1).max(200).default(40),
  turnIndex: z.number().int().min(0).max(200000).optional(),
}).strict();

/** Searches this soon after a refresh started reuse it instead of scanning every source again. */
const RECENT_REFRESH_MS = 5_000;

interface UsableRefresh {
  startedAt: number;
  /** Content written after this moment may be missing from the index. */
  indexUpdatedAt: string;
  sources: string;
  warning?: string;
}

interface SearchVersion {
  id: string;
  dataVersion: number;
  expiresAt: number;
  sources: string;
  sessionKeys: Set<string>;
}

function enabledSources(settings: AppSettings): string {
  return OPTIONAL_SESSION_SOURCE_DESCRIPTORS.filter(item => settings[item.optionalSetting]).map(item => item.id).join(",");
}

async function matchesIndexedFile(session: SessionSearchResult): Promise<boolean> {
  if (!isLocalSessionStorage(session) || isSharedSessionSourceDatabase(session)
    || !session.sourceAvailable || session.hidden || !path.isAbsolute(session.filePath)) return false;
  try {
    const file = await fs.stat(session.filePath);
    return file.isFile() && file.size === session.fileSize && Math.abs(file.mtimeMs - session.fileMtimeMs) < 1;
  } catch (error) {
    // A removed or inaccessible transcript must go through normal discovery and pruning.
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

async function readObject(file: string): Promise<Record<string, unknown>> {
  let contents: string;
  try { contents = await fs.readFile(file, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  if (Buffer.byteLength(contents) > 1024 * 1024) throw new Error("搜索设置文件过大，请在桌面设置中检查配置。");
  const result: unknown = JSON.parse(contents);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("搜索设置文件无效，请在桌面设置中检查配置。");
  return result as Record<string, unknown>;
}

/** Reads the same settings files as Electron without loading Electron or writing defaults. */
export async function readSessionBackendSettings(userDataPath: string): Promise<AppSettings> {
  const raw = await readObject(path.join(userDataPath, "config.json"));
  for (const key of ["sessionSearchMcpEnabled", "skillMcpEnabled", "codexIncludeArchived", ...OPTIONAL_SESSION_SOURCE_DESCRIPTORS.map((item) => item.optionalSetting)]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new Error(`搜索设置 ${key} 必须为布尔值。`);
  }
  return mergeAppSettings(defaultSettings, raw);
}

async function assertToolsEnabled(userDataPath: string, enabled: boolean, runtimeFile: string, tools: readonly string[]): Promise<void> {
  const runtime = await readObject(path.join(userDataPath, runtimeFile));
  if (runtime.disabledTools !== undefined && (!Array.isArray(runtime.disabledTools) || !runtime.disabledTools.every((item) => typeof item === "string"))) {
    throw new Error("MCP 工具设置无效，请在桌面设置中检查配置。");
  }
  const disabled = runtime.disabledTools as string[] | undefined;
  const blocked = tools.find((tool) => !enabled || disabled?.includes(tool));
  if (blocked) throw new SessionBackendRequestError(403, `MCP 工具已关闭：${blocked}。请在 AgentRecall 设置中启用后重试。`);
}

function assertSessionToolEnabled(userDataPath: string, settings: AppSettings, tool: string): Promise<void> {
  return assertToolsEnabled(userDataPath, settings.sessionSearchMcpEnabled, "mcp-runtime.json", [tool]);
}

/** Resource tools expose Skill content, so they also need the matching Skill tool, as in the desktop Gateway. */
const KNOWLEDGE_TOOLS: Record<KnowledgeAction, readonly string[]> = {
  "list-skills": ["list_skills"],
  "get-skill": ["get_skill"],
  "search-resources": ["list_skills", "search_resources"],
  "get-resource": ["get_skill", "get_resource"],
};

/** Owns only local indexing and read APIs; no models, Agent runtime or remote synchronisation. */
export async function createSessionBackend(options: { userDataPath: string; homeDir: string; workerPath: string }): Promise<SessionBackend> {
  let database: SqliteDatabase | null = null;
  let indexer: LocalSessionIndexService | null = null;
  try {
    const sqlitePath = resolveSqliteDatabasePath(options.userDataPath);
    database = await openInitializedSqliteDatabase(sqlitePath, { cacheSizeKiB: 8_000 });
    const connectionUrl = toSqliteConnectionUrl(sqlitePath);
    const store = new SessionStore(database, Promise.resolve(), path.join(options.userDataPath, "session-attachments"));
    indexer = new LocalSessionIndexService(options.workerPath, { connectionUrl, userDataPath: options.userDataPath });
    const ownedIndexer = indexer;
    const ownedDatabase = database;
    const resources = new ResourceSearchService({
      workspace: new WorkspaceService(process.env.AGENTRECALL_HOME ?? path.join(options.homeDir, ".agentrecall-cli")),
      skills: { libraryRoot: path.join(options.userDataPath, "skills"), homeDir: options.homeDir, codexHome: process.env.CODEX_HOME },
    });
    const prune = async (settings: AppSettings) => {
      const disabled = OPTIONAL_SESSION_SOURCE_DESCRIPTORS.flatMap((item) => settings[item.optionalSetting] ? [] : sessionSourcesForOptionalSetting(item.optionalSetting));
      await store.deleteSessionsBySource([...new Set(disabled)]);
    };
    const coordinator = createIndexRunCoordinator<IndexStatus>({
      afterRun: async () => { if (!stopped) await prune(await readSessionBackendSettings(options.userDataPath)); },
    });
    let current: IndexStatus = { running: false, indexed: 0, skipped: 0, total: 0, lastIndexedAt: null, error: null };
    let stopped = false;
    let stopping: Promise<void> | null = null;
    let lastSearch: SearchVersion | undefined;
    let refreshGeneration = 0;
    let refreshesInFlight = 0;
    /** Unset until a refresh succeeds, and after a failure. */
    let lastRefresh: UsableRefresh | undefined;
    const dataVersion = () => ownedDatabase.get<{ data_version: number }>("pragma data_version")!.data_version;
    const runIndex = async (retryFailures: boolean): Promise<IndexStatus> => {
      if (stopped) throw new Error("搜索后台正在退出，请重试。");
      const startedAt = performance.now();
      const indexUpdatedAt = new Date().toISOString();
      const settings = await readSessionBackendSettings(options.userDataPath);
      await prune(settings);
      const loadOptions: SessionIndexWorkerOptions = { homeDir: options.homeDir, codexIncludeArchived: settings.codexIncludeArchived };
      for (const item of OPTIONAL_SESSION_SOURCE_DESCRIPTORS) loadOptions[item.optionalSetting] = settings[item.optionalSetting];
      current = { running: true, indexed: 0, skipped: 0, total: 0, lastIndexedAt: current.lastIndexedAt, error: null };
      try {
        current = await ownedIndexer.run(loadOptions, retryFailures, {
          onProgress: (status) => { current = { ...status, lastIndexedAt: current.lastIndexedAt }; },
          onEnvironmentsChanged: () => undefined, // The desktop reloads environment state after its refresh request.
        });
        const { error, failedSessions, total } = current;
        // Unchanged sessions count toward total even when no new rows were written.
        lastRefresh = error && (!failedSessions || failedSessions >= total) ? undefined : {
          startedAt, indexUpdatedAt, sources: enabledSources(settings),
          // Detailed diagnostics may include local paths. Keep them in the index status.
          ...(error ? { warning: `${failedSessions} 条会话未能更新索引，结果可能不完整。请在桌面端查看索引状态并重试。` } : {}),
        };
        return current;
      } catch (error) {
        current = { ...current, running: false, error: redactConnectionText(error instanceof Error ? error.message : String(error)) };
        throw new Error(current.error!);
      }
    };
    const refresh = (retryFailures = false): Promise<IndexStatus> => {
      // Invalidate before queuing, including runs which fail before the worker starts.
      lastSearch = undefined;
      refreshGeneration++;
      refreshesInFlight++;
      return coordinator.request(() => runIndex(retryFailures))
        .catch((error: unknown) => { lastRefresh = undefined; throw error; })
        .finally(() => { refreshesInFlight--; });
    };
    const refreshForRead = async (): Promise<UsableRefresh> => {
      const { error } = await refresh();
      if (!lastRefresh) throw new Error(`索引未完成：${error}`);
      return lastRefresh;
    };
    const searchIndex = async (args: z.infer<typeof searchInput>, settings: AppSettings, usable: UsableRefresh) => {
      const generation = refreshGeneration;
      const version = dataVersion();
      const result = {
        ...await searchLocalKnowledge(store, args),
        indexUpdatedAt: usable.indexUpdatedAt,
        ...(usable.warning ? { warning: usable.warning } : {}),
      };
      const reusable = !usable.warning && result.sessions.length > 0
        && generation === refreshGeneration && version === dataVersion();
      return { result, remember: () => {
        if (!reusable) return result;
        lastSearch = {
          id: randomUUID(), dataVersion: version, expiresAt: performance.now() + 30_000,
          sources: enabledSources(settings), sessionKeys: new Set(result.sessions.map(s => s.sessionKey)),
        };
        return { ...result, indexVersion: lastSearch.id };
      } };
    };
    return {
      connectionUrl,
      refresh,
      status: () => ({ ...current }),
      search: async (input) => {
        const parsed = searchInput.safeParse(input);
        if (!parsed.success) throw new SessionBackendRequestError(400, "搜索参数无效，请检查字段、范围和结果数量。");
        const args = parsed.data;
        const settings = await readSessionBackendSettings(options.userDataPath);
        await assertSessionToolEnabled(options.userDataPath, settings, "search_sessions");
        if (lastRefresh?.sources === enabledSources(settings)) {
          const usable = lastRefresh;
          const existing = await searchIndex(args, settings, usable);
          // The index may have yet to see a session with every word, so only full matches skip the wait.
          if (existing.result.sessions.some((session) => !session.missingTerms)) {
            if (!stopped && refreshesInFlight === 0 && performance.now() - usable.startedAt > RECENT_REFRESH_MS) {
              // The status keeps the error, and the cleared lastRefresh makes the next search wait and report it.
              void refresh().catch(() => undefined);
            }
            // The refresh above clears lastSearch; its commits still invalidate this version through data_version.
            return existing.remember();
          }
        }
        const usable = await refreshForRead();
        return (await searchIndex(args, settings, usable)).remember();
      },
      get: async (input) => {
        let args: z.infer<typeof readInput>;
        try {
          args = parseReadRequest(readInput, input);
        } catch (error) {
          throw new SessionBackendRequestError(400, (error as Error).message);
        }
        const settings = await readSessionBackendSettings(options.userDataPath);
        await assertSessionToolEnabled(options.userDataPath, settings, "get_session");

        const readSession = async () => {
          const session = await store.getSession(args.sessionKey);
          if (!session) throw new SessionBackendRequestError(404, "会话不存在，请重新搜索。");
          if (OPTIONAL_SESSION_SOURCE_DESCRIPTORS.some((item) =>
            !settings[item.optionalSetting] && sessionSourcesForOptionalSetting(item.optionalSetting).includes(session.source))) {
            throw new SessionBackendRequestError(403, "该会话来源已在设置中关闭。");
          }
          return session;
        };
        const readMessages = () => store.getMessages(args.sessionKey, args.offset, args.maxMessages, args.turnIndex);
        const version = lastSearch;
        const reuse = async () => {
          if (!version || version.id !== args.indexVersion || !version.sessionKeys.has(args.sessionKey)
            || version.expiresAt <= performance.now() || version.sources !== enabledSources(settings)
            || version.dataVersion !== dataVersion()) return;
          const session = await readSession();
          if (!await matchesIndexedFile(session)) return;
          const messages = await readMessages();
          // Discard the read if a refresh started or another connection committed during I/O.
          if (version === lastSearch && version.dataVersion === dataVersion()) return { session, messages };
        };
        const reused = args.indexVersion ? await reuse() : undefined;
        const warning = reused ? undefined : (await refreshForRead()).warning;
        const session = reused?.session ?? await readSession();
        const messages = reused?.messages ?? await readMessages();
        return { ...(warning ? { warning } : {}), sessionKey: session.sessionKey, title: session.displayTitle, source: session.source, project: session.projectPath,
          timestamp: session.timestamp, summary: session.aiSummary, totalMessages: session.messageCount,
          messages: messages.map((message) => ({ index: message.index, role: message.role, content: message.content })) };
      },
      readKnowledge: async (action, input) => {
        const settings = await readSessionBackendSettings(options.userDataPath);
        await assertToolsEnabled(options.userDataPath, settings.skillMcpEnabled, "skill-mcp-runtime.json", KNOWLEDGE_TOOLS[action]);
        try {
          switch (action) {
            case "list-skills": return resources.listSkills();
            case "get-skill": return resources.getSkill(input);
            case "search-resources": return await resources.searchResources(input);
            case "get-resource": return await resources.getResource(input);
          }
        } catch (error) {
          if (error instanceof z.ZodError) throw new SessionBackendRequestError(400, `参数无效：${z.prettifyError(error)}`);
          if (error instanceof ResourceRequestError || error instanceof WorkspaceError) throw new SessionBackendRequestError(400, error.message);
          throw error;
        }
      },
      compact: (reclaimSpace) => reclaimSpace
        ? ownedDatabase.withoutMemoryMap(() => ownedIndexer.compact(true))
        : ownedIndexer.compact(false),
      close: () => {
        stopped = true;
        stopping ??= (async () => {
          try { await ownedIndexer.stop(); }
          finally { await ownedDatabase.close(); }
        })();
        return stopping;
      },
    };
  } catch (error) {
    try { await indexer?.stop(); }
    finally { await database?.close(); }
    throw error;
  }
}
