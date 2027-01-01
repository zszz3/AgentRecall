import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { McpServerDefinition } from "../../../../automation/contracts";
import type { AgentModelImport } from "../../../../core/agent-model-config";
import type { IslandSnapshot } from "../../../../shared/ipc/island";
import type { GatewaySnapshot } from "../../../../shared/ipc/model-gateway";
import type { SavedProvider } from "../../../../shared/ipc/providers";
import type { PoolAccountQuotaSnapshot } from "../../../../shared/ipc/quota";
import type { AppPage } from "../../components/app-navigation";

export interface WorkbenchFeeds {
  gatewaySnapshot: GatewaySnapshot | null;
  gatewayBuiltInModelLabel: string | null;
  islandSnapshot: IslandSnapshot | null;
  workbenchMcpServers: McpServerDefinition[] | null;
  savedProviders: SavedProvider[] | null;
  modelImports: AgentModelImport[] | null;
  poolQuotas: PoolAccountQuotaSnapshot | null;
  poolQuotaLoading: boolean;
  poolQuotaError: string | null;
  feedError: string | null;
  lastUpdatedAt: number | null;
  refreshPoolQuotas: () => Promise<void>;
}

const STATIC_FEEDS_FRESH_TTL_MS = 30_000;

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useWorkbenchFeeds(options: {
  activePage: AppPage;
  listMcpServers: () => Promise<McpServerDefinition[]>;
}): WorkbenchFeeds {
  const { activePage, listMcpServers } = options;
  const [workbenchMcpServers, setWorkbenchMcpServers] = useState<McpServerDefinition[] | null>(null);
  const [islandSnapshot, setIslandSnapshot] = useState<IslandSnapshot | null>(null);
  const [gatewaySnapshot, setGatewaySnapshot] = useState<GatewaySnapshot | null>(null);
  const [savedProviders, setSavedProviders] = useState<SavedProvider[] | null>(null);
  const [modelImports, setModelImports] = useState<AgentModelImport[] | null>(null);
  const [poolQuotas, setPoolQuotas] = useState<PoolAccountQuotaSnapshot | null>(null);
  const [poolQuotaLoading, setPoolQuotaLoading] = useState(false);
  const [poolQuotaError, setPoolQuotaError] = useState<string | null>(null);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const staticFeedsLoadedAtRef = useRef(0);
  const hasPoolQuotasRef = useRef(false);
  const poolInflightRef = useRef(0);

  const refreshPoolQuotas = useCallback(async () => {
    if (!window.sessionSearch.getPoolQuotas) return;
    poolInflightRef.current += 1;
    setPoolQuotaLoading(true);
    setPoolQuotaError(null);
    setFeedError(null);
    const errors: string[] = [];
    try {
      const [poolResult, savedResult, importsResult] = await Promise.allSettled([
        window.sessionSearch.getPoolQuotas(true),
        window.sessionSearch.listSavedProviders?.() ?? Promise.resolve(null),
        window.sessionSearch.listAgentModelImports?.() ?? Promise.resolve(null),
      ]);
      let anySucceeded = false;
      if (poolResult.status === "fulfilled") {
        hasPoolQuotasRef.current = true;
        setPoolQuotas(poolResult.value);
        anySucceeded = true;
      } else {
        const message = errorMessageOf(poolResult.reason);
        setPoolQuotaError(message);
        errors.push(message);
      }
      if (savedResult.status === "fulfilled") {
        if (savedResult.value !== null) {
          setSavedProviders(savedResult.value);
          anySucceeded = true;
        }
      } else {
        errors.push(errorMessageOf(savedResult.reason));
      }
      if (importsResult.status === "fulfilled") {
        if (importsResult.value !== null) {
          setModelImports(importsResult.value.imports);
          anySucceeded = true;
        }
      } else {
        errors.push(errorMessageOf(importsResult.reason));
      }
      if (anySucceeded) {
        const resolvedAt = Date.now();
        staticFeedsLoadedAtRef.current = resolvedAt;
        setLastUpdatedAt(resolvedAt);
      }
      setFeedError(errors.length > 0 ? errors.join(" · ") : null);
    } finally {
      poolInflightRef.current = Math.max(0, poolInflightRef.current - 1);
      if (poolInflightRef.current === 0) setPoolQuotaLoading(false);
    }
  }, []);

  const gatewayBuiltInModelLabel = useMemo(() => {
    if (!gatewaySnapshot) return null;
    const { config } = gatewaySnapshot;
    const fallbackProvider = config.providers.find((provider) => provider.enabled);
    const target = config.agentRecallModel
      ?? config.primary
      ?? (fallbackProvider ? { providerId: fallbackProvider.id, model: fallbackProvider.defaultModel } : null);
    if (!target) return null;
    const provider = config.providers.find((item) => item.id === target.providerId);
    return provider ? `${provider.name} · ${target.model}` : target.model;
  }, [gatewaySnapshot]);

  useEffect(() => {
    let active = true;
    const offGateway = window.sessionSearch.onGatewaySnapshot?.((next) => {
      if (!active) return;
      setGatewaySnapshot(next);
    }) ?? (() => undefined);
    void window.sessionSearch.getGatewaySnapshot?.().then((snapshot) => {
      if (active) setGatewaySnapshot(snapshot);
    }).catch((error: unknown) => {
      if (active) setFeedError(errorMessageOf(error));
    });
    return () => {
      active = false;
      offGateway();
    };
  }, []);

  useEffect(() => {
    if (activePage !== "workbench") return;
    let active = true;
    const timers: number[] = [];
    const offIsland = window.sessionSearch.onIslandSnapshot?.((next) => {
      if (active) setIslandSnapshot(next);
    }) ?? (() => undefined);
    const offPoolQuota = window.sessionSearch.onPoolQuotaUpdated?.((next) => {
      if (active) {
        hasPoolQuotasRef.current = true;
        setPoolQuotas(next);
        setPoolQuotaError(null);
        setLastUpdatedAt(Date.now());
        if (poolInflightRef.current === 0) setPoolQuotaLoading(false);
      }
    }) ?? (() => undefined);
    void window.sessionSearch.getIslandSnapshot?.().then((snapshot) => {
      if (active) setIslandSnapshot(snapshot);
    }).catch((error: unknown) => {
      if (active) setFeedError(errorMessageOf(error));
    });

    const feedsFresh =
      staticFeedsLoadedAtRef.current > 0
      && Date.now() - staticFeedsLoadedAtRef.current < STATIC_FEEDS_FRESH_TTL_MS;
    if (feedsFresh) {
      return () => {
        active = false;
        offIsland();
        offPoolQuota();
      };
    }

    const batchPromises: Array<Promise<{ ok: boolean; error?: string }>> = [];
    if (window.sessionSearch.getPoolQuotas) {
      poolInflightRef.current += 1;
      if (!hasPoolQuotasRef.current) setPoolQuotaLoading(true);
      const poolTask = window.sessionSearch.getPoolQuotas(false).then((snapshot) => {
        if (active) {
          hasPoolQuotasRef.current = true;
          setPoolQuotas(snapshot);
          setPoolQuotaError(null);
        }
        return { ok: true };
      }).catch((error: unknown) => {
        const message = errorMessageOf(error);
        if (active) setPoolQuotaError(message);
        return { ok: false, error: message };
      }).finally(() => {
        poolInflightRef.current = Math.max(0, poolInflightRef.current - 1);
        if (active && poolInflightRef.current === 0) setPoolQuotaLoading(false);
      });
      batchPromises.push(poolTask);
    }

    const tasks: Array<() => Promise<{ ok: boolean; error?: string }>> = [
      async () => {
        try {
          const servers = await listMcpServers();
          if (active) setWorkbenchMcpServers(servers);
          return { ok: true };
        } catch (error: unknown) {
          return { ok: false, error: errorMessageOf(error) };
        }
      },
      async () => {
        if (!window.sessionSearch.listSavedProviders) return { ok: true };
        try {
          const nextProviders = await window.sessionSearch.listSavedProviders();
          if (active) setSavedProviders(nextProviders ?? []);
          return { ok: true };
        } catch (error: unknown) {
          return { ok: false, error: errorMessageOf(error) };
        }
      },
      async () => {
        if (!window.sessionSearch.listAgentModelImports) return { ok: true };
        try {
          const discovered = await window.sessionSearch.listAgentModelImports();
          if (active) setModelImports(discovered?.imports ?? []);
          return { ok: true };
        } catch (error: unknown) {
          return { ok: false, error: errorMessageOf(error) };
        }
      },
    ];

    const finalizeBatch = (results: Array<{ ok: boolean; error?: string }>) => {
      if (!active) return;
      const errors = results.flatMap((result) => (result.error ? [result.error] : []));
      setFeedError(errors.length > 0 ? errors.join(" · ") : null);
      if (results.some((result) => result.ok)) {
        const resolvedAt = Date.now();
        staticFeedsLoadedAtRef.current = resolvedAt;
        setLastUpdatedAt(resolvedAt);
      }
    };

    let frameId: number | null = window.requestAnimationFrame(() => {
      frameId = null;
      const scheduled = tasks.map((task, index) => new Promise<{ ok: boolean; error?: string }>((resolve) => {
        timers.push(window.setTimeout(() => {
          if (!active) {
            resolve({ ok: false });
            return;
          }
          void task().then(resolve);
        }, index * 50));
      }));
      void Promise.all([...batchPromises, ...scheduled]).then(finalizeBatch);
    });
    return () => {
      active = false;
      offIsland();
      offPoolQuota();
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [activePage, listMcpServers]);

  return {
    gatewaySnapshot,
    gatewayBuiltInModelLabel,
    islandSnapshot,
    workbenchMcpServers,
    savedProviders,
    modelImports,
    poolQuotas,
    poolQuotaLoading,
    poolQuotaError,
    feedError,
    lastUpdatedAt,
    refreshPoolQuotas,
  };
}
