import { createHash } from "node:crypto";
import { watch as watchFileSystem } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { classifyCodexQuotaError } from "../../core/quota";
import type {
  UsageQuotaCard,
  UsageQuotaFailureKind,
  UsageQuotaSnapshot,
} from "../../core/types";
import type { PoolAccountQuotaSnapshot } from "../../shared/ipc/quota";

const RETRY_DELAYS_MS = [0, 300, 900] as const;
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTH_CHANGE_DEBOUNCE_MS = 500;
const POOL_FRESH_TTL_MS = 30 * 60 * 1000;
const POOL_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const POOL_CACHE_SCHEMA_VERSION = 3;

export interface PoolQuotaCacheRecord {
  schemaVersion: typeof POOL_CACHE_SCHEMA_VERSION;
  savedAt: number;
  snapshot: PoolAccountQuotaSnapshot;
}

export interface QuotaCacheRecord {
  schemaVersion: 1;
  identity: string;
  savedAt: number;
  snapshot: UsageQuotaSnapshot;
}

export interface QuotaServiceDependencies {
  load(): Promise<UsageQuotaSnapshot>;
  authPath(): string | null;
  identity(path: string | null): Promise<string | null>;
  readCache(): Promise<QuotaCacheRecord | null>;
  writeCache(record: QuotaCacheRecord): Promise<void>;
  publish(snapshot: UsageQuotaSnapshot): void;
  delay(ms: number): Promise<void>;
  now(): number;
  watch(path: string, callback: () => void): () => void;
  loadPool?: (options: {
    force: boolean;
    previousSnapshot: PoolAccountQuotaSnapshot | null;
    onProgress: (snapshot: PoolAccountQuotaSnapshot) => void;
  }) => Promise<PoolAccountQuotaSnapshot>;
  readPoolCache?: () => Promise<PoolQuotaCacheRecord | null>;
  writePoolCache?: (record: PoolQuotaCacheRecord) => Promise<void>;
  publishPool?: (snapshot: PoolAccountQuotaSnapshot) => void;
}

interface QuotaFailure {
  kind: UsageQuotaFailureKind;
  message: string;
  snapshot?: UsageQuotaSnapshot;
}

export class QuotaService {
  private active: Promise<UsageQuotaSnapshot> | null = null;
  private activePool: Promise<PoolAccountQuotaSnapshot> | null = null;
  private usageGeneration = 0;
  private poolGeneration = 0;
  private cachedPool: { savedAt: number; snapshot: PoolAccountQuotaSnapshot } | null = null;
  private latestUsage: UsageQuotaSnapshot | null = null;
  private readonly providerCache = new Map<
    UsageQuotaCard["provider"],
    { savedAt: number; card: UsageQuotaCard; identity: string | null }
  >();
  private usageHydrated = false;
  private poolHydrated = false;
  private usageHydratePromise: Promise<void> | null = null;
  private poolHydratePromise: Promise<void> | null = null;
  private stopWatching: (() => void) | null = null;
  private authChangeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly dependencies: QuotaServiceDependencies) {
    // Hydrate disk caches eagerly so synchronous currentBalances() works on cold start.
    void this.hydratePoolFromDisk();
    void this.hydrateUsageFromDisk();
  }

  private hydratePoolFromDisk(): Promise<void> {
    if (this.poolHydrated || !this.dependencies.readPoolCache) return Promise.resolve();
    if (this.poolHydratePromise) return this.poolHydratePromise;
    this.poolHydratePromise = this.dependencies.readPoolCache()
      .then((disk) => {
        if (
          !this.cachedPool
          && disk?.schemaVersion === POOL_CACHE_SCHEMA_VERSION
          && this.dependencies.now() - disk.savedAt <= POOL_MAX_STALE_MS
        ) {
          this.cachedPool = { savedAt: disk.savedAt, snapshot: disk.snapshot };
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.poolHydrated = true;
        this.poolHydratePromise = null;
      });
    return this.poolHydratePromise;
  }

  private hydrateUsageFromDisk(): Promise<void> {
    if (this.usageHydrated) return Promise.resolve();
    if (this.usageHydratePromise) return this.usageHydratePromise;
    this.usageHydratePromise = Promise.all([
      this.dependencies.identity(this.dependencies.authPath()).catch(() => null),
      this.dependencies.readCache().catch(() => null),
    ])
      .then(([identity, disk]) => {
        if (
          disk?.schemaVersion === 1
          && this.dependencies.now() - disk.savedAt <= CACHE_MAX_AGE_MS
        ) {
          for (const card of disk.snapshot.providers) {
            if (card.status === "error" || this.providerCache.has(card.provider)) continue;
            if (card.provider === "codex" && (!identity || disk.identity !== identity)) continue;
            this.providerCache.set(card.provider, {
              savedAt: disk.savedAt,
              card,
              identity: card.provider === "codex" ? disk.identity : null,
            });
          }
          if (!this.latestUsage && (!identity || disk.identity === identity)) {
            this.latestUsage = disk.snapshot;
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.usageHydrated = true;
        this.usageHydratePromise = null;
      });
    return this.usageHydratePromise;
  }

  currentBalances() {
    const now = this.dependencies.now();
    return {
      pool: this.cachedPool && now - this.cachedPool.savedAt < POOL_FRESH_TTL_MS ? this.cachedPool.snapshot : null,
      usage: this.latestUsage && now - Date.parse(this.latestUsage.generatedAt) < POOL_FRESH_TTL_MS ? this.latestUsage : null,
    };
  }

  getSnapshot(force = false): Promise<UsageQuotaSnapshot> {
    if (this.active && !force) return this.active;
    const generation = ++this.usageGeneration;
    const request = this.loadWithFallback(force, generation).finally(() => {
      if (this.active === request) this.active = null;
    });
    this.active = request;
    return request;
  }

  async getPoolSnapshot(force = false): Promise<PoolAccountQuotaSnapshot> {
    if (!this.dependencies.loadPool) {
      return { generatedAt: new Date(this.dependencies.now()).toISOString(), entries: {} };
    }

    if (!this.cachedPool) {
      await this.hydratePoolFromDisk();
    }

    if (!force && this.cachedPool) {
      const age = this.dependencies.now() - this.cachedPool.savedAt;
      if (age <= POOL_FRESH_TTL_MS) {
        return this.cachedPool.snapshot;
      }
      // Stale-while-revalidate: return cached balances immediately on startup, refresh quietly in background.
      void this.refreshPool(false).catch(() => undefined);
      return this.cachedPool.snapshot;
    }

    return this.refreshPool(force);
  }

  private refreshPool(force: boolean): Promise<PoolAccountQuotaSnapshot> {
    if (this.activePool && !force) return this.activePool;
    const loader = this.dependencies.loadPool!;
    const previousSnapshot = this.cachedPool?.snapshot ?? null;
    const generation = ++this.poolGeneration;
    const request = loader({
      force,
      previousSnapshot,
      onProgress: (partial) => {
        if (generation === this.poolGeneration) this.dependencies.publishPool?.(partial);
      },
    })
      .then(async (snapshot) => {
        if (generation !== this.poolGeneration) return this.cachedPool?.snapshot ?? snapshot;
        const savedAt = this.dependencies.now();
        this.cachedPool = { savedAt, snapshot };
        await this.dependencies
          .writePoolCache?.({ schemaVersion: POOL_CACHE_SCHEMA_VERSION, savedAt, snapshot })
          .catch(() => undefined);
        if (generation === this.poolGeneration) {
          this.dependencies.publishPool?.(snapshot);
        }
        return snapshot;
      })
      .finally(() => {
        if (this.activePool === request) this.activePool = null;
      });
    this.activePool = request;
    return request;
  }

  start(): void {
    if (this.stopWatching) return;
    const authPath = this.dependencies.authPath();
    if (!authPath) return;
    this.stopWatching = this.dependencies.watch(authPath, () => {
      if (this.authChangeTimer) clearTimeout(this.authChangeTimer);
      this.authChangeTimer = setTimeout(() => {
        this.authChangeTimer = null;
        void this.getSnapshot(true);
      }, AUTH_CHANGE_DEBOUNCE_MS);
    });
  }

  stop(): void {
    if (this.authChangeTimer) clearTimeout(this.authChangeTimer);
    this.authChangeTimer = null;
    this.stopWatching?.();
    this.stopWatching = null;
  }

  private async loadWithFallback(_force: boolean, generation: number): Promise<UsageQuotaSnapshot> {
    await this.hydrateUsageFromDisk();
    const identity = await this.dependencies.identity(this.dependencies.authPath());
    let lastFailure: QuotaFailure | null = null;
    let lastLoaded: UsageQuotaSnapshot | null = null;

    for (const delayMs of RETRY_DELAYS_MS) {
      if (delayMs) await this.dependencies.delay(delayMs);
      if (generation !== this.usageGeneration) {
        return this.latestUsage ?? { generatedAt: new Date(this.dependencies.now()).toISOString(), providers: [] };
      }
      try {
        const loaded = await this.dependencies.load();
        if (generation !== this.usageGeneration) {
          return this.latestUsage ?? loaded;
        }
        lastLoaded = loaded;
        const now = this.dependencies.now();
        for (const card of loaded.providers) {
          if (card.status !== "error") {
            this.providerCache.set(card.provider, {
              savedAt: now,
              card,
              identity: card.provider === "codex" ? identity : null,
            });
          }
        }
        const codexFailure = loaded.providers.find(
          (card) => card.provider === "codex" && card.status === "error",
        );
        if (!codexFailure) {
          const merged = this.mergeProvidersWithFallback(loaded, identity, now);
          const next: UsageQuotaSnapshot = {
            ...loaded,
            providers: merged.providers,
            freshness: merged.usedFallback ? "stale" : "fresh",
            lastSuccessfulAt: loaded.generatedAt,
            error: undefined,
          };
          if (identity) {
            await this.dependencies.writeCache({
              schemaVersion: 1,
              identity,
              savedAt: now,
              snapshot: next,
            }).catch(() => undefined);
          }
          if (generation !== this.usageGeneration) return this.latestUsage ?? next;
          this.latestUsage = next;
          this.dependencies.publish(next);
          return next;
        }
        lastFailure = {
          kind: codexFailure.errorKind ?? "permanent",
          message: codexFailure.detail ?? "Codex 额度暂时不可用。",
          snapshot: loaded,
        };
      } catch (error) {
        lastFailure = {
          kind: classifyCodexQuotaError(error),
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (lastFailure.kind !== "transient") break;
    }

    if (generation !== this.usageGeneration) {
      return this.latestUsage ?? lastLoaded ?? { generatedAt: new Date(this.dependencies.now()).toISOString(), providers: [] };
    }
    const next = await this.cachedOrError(identity, lastFailure, lastLoaded);
    if (generation !== this.usageGeneration) return this.latestUsage ?? next;
    if (next.providers.some((card) => card.status !== "error")) {
      this.latestUsage = next;
    }
    this.dependencies.publish(next);
    return next;
  }

  private mergeProvidersWithFallback(
    loaded: UsageQuotaSnapshot,
    identity: string | null,
    now: number,
  ): { providers: UsageQuotaCard[]; usedFallback: boolean } {
    let usedFallback = false;
    const providers = loaded.providers.map((card) => {
      if (card.status !== "error") return card;
      const cached = this.providerCache.get(card.provider);
      const identityMatches = card.provider !== "codex" || (identity !== null && cached?.identity === identity);
      if (cached && identityMatches && now - cached.savedAt <= CACHE_MAX_AGE_MS) {
        usedFallback = true;
        return {
          ...cached.card,
          quotas: cached.card.quotas.map((item) => ({ ...item, stale: true })),
          detail: card.detail ?? cached.card.detail,
        };
      }
      return card;
    });
    return { providers, usedFallback };
  }

  private async cachedOrError(
    identity: string | null,
    failure: QuotaFailure | null,
    lastLoaded: UsageQuotaSnapshot | null,
  ): Promise<UsageQuotaSnapshot> {
    const now = this.dependencies.now();
    const cached = await this.dependencies.readCache().catch(() => null);
    if (cached?.schemaVersion === 1 && now - cached.savedAt <= CACHE_MAX_AGE_MS) {
      for (const card of cached.snapshot.providers) {
        if (card.status === "error" || this.providerCache.has(card.provider)) continue;
        if (card.provider === "codex" && (!identity || cached.identity !== identity)) continue;
        this.providerCache.set(card.provider, {
          savedAt: cached.savedAt,
          card,
          identity: card.provider === "codex" ? cached.identity : null,
        });
      }
    }

    if (lastLoaded) {
      const merged = this.mergeProvidersWithFallback(lastLoaded, identity, now);
      if (merged.usedFallback || merged.providers.some((card) => card.status !== "error")) {
        return {
          ...lastLoaded,
          generatedAt: new Date(now).toISOString(),
          providers: merged.providers,
          freshness: merged.usedFallback ? "stale" : failure?.kind === "auth" ? "auth-required" : "unavailable",
          lastSuccessfulAt: cached?.snapshot.lastSuccessfulAt
            ?? cached?.snapshot.generatedAt
            ?? (cached ? new Date(cached.savedAt).toISOString() : undefined),
          error: failure?.message,
        };
      }
    }

    if (this.providerCache.size > 0) {
      const providers = [...this.providerCache.values()]
        .filter((entry) => now - entry.savedAt <= CACHE_MAX_AGE_MS
          && (entry.card.provider !== "codex" || (identity !== null && entry.identity === identity)))
        .map((entry) => ({
          ...entry.card,
          quotas: entry.card.quotas.map((item) => ({ ...item, stale: true })),
        }));
      if (providers.length > 0) {
        return {
          generatedAt: new Date(now).toISOString(),
          providers,
          freshness: "stale",
          lastSuccessfulAt: cached?.snapshot.lastSuccessfulAt
            ?? cached?.snapshot.generatedAt
            ?? new Date(Math.min(...[...this.providerCache.values()].map((entry) => entry.savedAt))).toISOString(),
          error: failure?.message,
        };
      }
    }

    const generatedAt = new Date(now).toISOString();
    return {
      generatedAt,
      providers: failure?.snapshot?.providers ?? [],
      freshness: failure?.kind === "auth" ? "auth-required" : "unavailable",
      error: failure?.message,
    };
  }
}

export function codexAuthPath(
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const codexHome = env.CODEX_HOME?.trim();
  return path.join(codexHome || path.join(homeDir, ".codex"), "auth.json");
}

export async function readCodexAuthIdentity(authFile: string | null): Promise<string | null> {
  if (!authFile) return null;
  try {
    const raw = JSON.parse(await readFile(authFile, "utf8")) as {
      tokens?: { account_id?: string; access_token?: string };
    };
    const accountId = raw.tokens?.account_id?.trim();
    const subject = accountId || jwtSubject(raw.tokens?.access_token);
    return subject ? createHash("sha256").update(subject).digest("hex") : null;
  } catch {
    return null;
  }
}

function jwtSubject(token: string | undefined): string | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { sub?: unknown };
    return typeof parsed.sub === "string" && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

export function createQuotaCache(cachePath: string): Pick<QuotaServiceDependencies, "readCache" | "writeCache"> {
  return {
    async readCache() {
      try {
        return JSON.parse(await readFile(cachePath, "utf8")) as QuotaCacheRecord;
      } catch {
        return null;
      }
    },
    async writeCache(record) {
      await mkdir(path.dirname(cachePath), { recursive: true });
      const temporaryPath = `${cachePath}.${process.pid}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporaryPath, cachePath);
    },
  };
}

export function createPoolQuotaCache(
  cachePath: string,
): Pick<QuotaServiceDependencies, "readPoolCache" | "writePoolCache"> {
  return {
    async readPoolCache() {
      try {
        return JSON.parse(await readFile(cachePath, "utf8")) as PoolQuotaCacheRecord;
      } catch {
        return null;
      }
    },
    async writePoolCache(record) {
      await mkdir(path.dirname(cachePath), { recursive: true });
      const temporaryPath = `${cachePath}.${process.pid}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporaryPath, cachePath);
    },
  };
}

export function watchQuotaAuthFile(authFile: string, callback: () => void): () => void {
  try {
    const directory = path.dirname(authFile);
    const basename = path.basename(authFile);
    const watcher = watchFileSystem(directory, { persistent: false }, (_event, filename) => {
      if (!filename || filename.toString() === basename) callback();
    });
    return () => watcher.close();
  } catch {
    return () => undefined;
  }
}
